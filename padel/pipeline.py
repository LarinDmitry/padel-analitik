"""Полный анализ видео: детекция (один проход) -> слежение -> события -> result.json."""
from __future__ import annotations

import json
import pickle
import time
from pathlib import Path
from typing import Callable

import cv2
import numpy as np

from .ball import BallDetector
from .court import NET_Y, QUADRANTS, Court
from .events import FramePlayers, build_rallies, classify_hits, clean_ball, detect_events, refine_smashes, score_quality
from .players import Det, PoseRunner, floor_color, identify_target, torso_hist

ROOT = Path(__file__).resolve().parent.parent
MODELS = ROOT / "models"
POSE_MODEL = MODELS / "yolo11m-pose.pt"
BALL_MODEL = MODELS / "wasb_tennis.pth.tar"
MAX_W = 1920  # кадры шире уменьшаем

Progress = Callable[[str, float, float | None], None]  # stage, 0..1, eta_sec


def video_meta(path: str | Path) -> dict:
    cap = cv2.VideoCapture(str(path))
    if not cap.isOpened():
        raise ValueError("Не удалось открыть видео")
    fps = cap.get(cv2.CAP_PROP_FPS) or 30.0
    n = int(cap.get(cv2.CAP_PROP_FRAME_COUNT))
    w, h = int(cap.get(cv2.CAP_PROP_FRAME_WIDTH)), int(cap.get(cv2.CAP_PROP_FRAME_HEIGHT))
    cap.release()
    return {"fps": round(float(fps), 3), "frames": n, "width": w, "height": h, "duration": round(n / fps, 2)}


def read_frame(path: str | Path, t: float) -> np.ndarray | None:
    cap = cv2.VideoCapture(str(path))
    cap.set(cv2.CAP_PROP_POS_MSEC, max(0.0, t) * 1000)
    ok, f = cap.read()
    cap.release()
    return f if ok else None


# ---------------------------------------------------------------- проход детекторов
def _pack(dets: list[Det]) -> np.ndarray:
    if not dets:
        return np.zeros((0, 56), np.float32)
    return np.stack([np.concatenate([d.box, [d.conf], d.kpts.reshape(-1)]) for d in dets]).astype(np.float32)


def _unpack(a: np.ndarray) -> list[Det]:
    return [Det(box=r[:4].astype(np.float64), conf=float(r[4]), kpts=r[5:].reshape(17, 3).astype(np.float64)) for r in a]


CHECKPOINT_EVERY = 1500  # кадров между сохранениями промежуточного результата


def detect_pass(video: Path, court: Court, workdir: Path, progress: Progress, device: str = "cuda",
                should_stop: Callable[[], bool] | None = None) -> dict:
    """Позы всех людей + мяч по каждому кадру, один проход декодирования.

    Кэш: poses.pkl (зависит от калибровки — область дальней половины) и ball.npy (не зависит ни от чего).
    Повторный анализ того же видео (другой игрок, правка калибровки) идёт без нейросетей или только с одной.
    """
    meta = video_meta(video)
    scale = min(1.0, MAX_W / meta["width"])
    pw, ph = int(round(meta["width"] * scale)), int(round(meta["height"] * scale))
    proc_court = court if scale == 1.0 else _scaled_court(court, scale)
    pose = PoseRunner(str(POSE_MODEL), device=device)
    pose.set_far_roi(proc_court, pw, ph)
    key = {"roi": pose.far_roi, "scale": scale, "frames": meta["frames"], "v": 4, "crop": pose.crop_imgsz if pose.far_roi else None}
    pose_cache, ball_cache = workdir / "poses.pkl", workdir / "ball.npy"
    data = None
    if pose_cache.exists():
        try:
            with open(pose_cache, "rb") as fh:
                data = pickle.load(fh)
            if data.get("key") != key:
                data = None
        except Exception:  # noqa: BLE001
            data = None
    ball = None
    if ball_cache.exists():
        ball = np.load(ball_cache)
        if len(ball) == 0 or (data is not None and len(ball) != len(data["persons"])):
            ball = None
    need_pose, need_ball = data is None, ball is None
    if not need_pose and not need_ball:
        progress("Детекции взяты из кэша", 0.85, 0)
        return {**data, "ball": ball}

    # продолжение прерванного анализа (только для полного прохода: позы + мяч)
    partial_path = workdir / "partial.pkl"
    done = 0
    persons: list[np.ndarray] = []
    hists: list[list] = []
    ball_prev = np.zeros((0, 3), np.float32)
    if need_pose and need_ball and partial_path.exists():
        try:
            with open(partial_path, "rb") as fh:
                part = pickle.load(fh)
            if part.get("key") == key:
                done = int(part["done"])
                persons, hists = part["persons"][:done], part["hists"][:done]
                ball_prev = part["ball"][:done]
        except Exception:  # noqa: BLE001
            done = 0

    ball_det = None
    if need_ball:
        ball_det = BallDetector(str(BALL_MODEL), device=device)
        ball_det.begin(pw, ph)
    cap = cv2.VideoCapture(str(video))
    if done:
        cap.set(cv2.CAP_PROP_POS_FRAMES, done)
    n = meta["frames"]
    batch: list[np.ndarray] = []
    t0 = time.time()
    i = done
    floor = [None]
    what = "позы игроков и мяч" if need_pose and need_ball else ("позы игроков" if need_pose else "мяч")
    stopped = False

    def run_batch():
        res = pose.predict(batch)
        if floor[0] is None:
            floor[0] = floor_color(batch[0], proc_court)
        for fr, dets in zip(batch, res):
            persons.append(_pack(dets))
            hists.append([torso_hist(fr, d, floor[0]) for d in dets])
        batch.clear()

    def checkpoint():
        """Сохраняем то, что уже посчитано (мяч отстаёт на пару кадров — режем по меньшему)."""
        if not (need_pose and need_ball):
            return
        ball_now = np.concatenate([ball_prev, np.array(ball_det.results, np.float32).reshape(-1, 3)])
        upto = min(len(persons), len(ball_now))
        with open(partial_path.with_suffix(".tmp"), "wb") as fh:
            pickle.dump({"key": key, "done": upto, "persons": persons[:upto], "hists": hists[:upto],
                         "ball": ball_now[:upto]}, fh)
        partial_path.with_suffix(".tmp").replace(partial_path)

    while True:
        # остановка поддерживается для полного прохода (позы + мяч); догон одной сети идёт быстро
        if should_stop is not None and need_pose and need_ball and i % 15 == 0 and should_stop():
            stopped = True
            break
        ok, frame = cap.read()
        if not ok:
            break
        if scale != 1.0:
            frame = cv2.resize(frame, (pw, ph), interpolation=cv2.INTER_AREA)
        if need_ball:
            ball_det.push(frame)
        if need_pose:
            batch.append(frame)
            if len(batch) == pose.batch:
                run_batch()
        i += 1
        if i % 60 == 0:
            el = time.time() - t0
            frac = i / max(n, 1)
            frac_session = (i - done) / max(n - done, 1)
            eta = el / frac_session * (1 - frac_session) if frac_session > 0.02 else None
            progress(f"Нейросети ({what}): кадр {i} из {n}", 0.02 + 0.83 * frac, eta)
        if i % CHECKPOINT_EVERY == 0:
            if need_pose and batch:
                run_batch()
            checkpoint()
    if need_pose and batch:
        run_batch()
    cap.release()
    if need_ball:
        ball = np.concatenate([ball_prev, ball_det.finish()])
    processed = min(len(persons), len(ball)) if (need_pose and need_ball) else i
    if stopped:
        checkpoint()

    def finalize(arr_persons, arr_ball):
        """Масштаб обратно к исходному видео; при остановке — добиваем пустыми кадрами до конца видео."""
        b = arr_ball.copy()
        b[:, :2] /= scale
        out_p = []
        for a in arr_persons:
            a = a.copy()
            if len(a):
                a[:, :4] /= scale
                a[:, 5::3] /= scale
                a[:, 6::3] /= scale
            out_p.append(a)
        return out_p, b

    if stopped:
        p_out, b_out = finalize(persons[:processed], ball[:processed])
        pad = max(0, n - len(p_out))
        p_out = p_out + [np.zeros((0, 56), np.float32)] * pad
        h_out = hists[:processed] + [[]] * pad
        b_out = np.concatenate([b_out, np.full((pad, 3), np.nan, np.float32)])
        return {"key": key, "persons": p_out[:n], "hists": h_out[:n], "meta": meta, "ball": b_out[:n],
                "partial_frames": processed}

    if need_ball:
        b = ball.copy()
        b[:, :2] /= scale
        ball = b
        np.save(ball_cache, ball)
    if need_pose:
        persons, _ = finalize(persons, np.zeros((0, 3), np.float32))
        data = {"key": key, "persons": persons, "hists": hists, "meta": meta}
        with open(pose_cache, "wb") as fh:
            pickle.dump(data, fh)
    partial_path.unlink(missing_ok=True)
    return {**data, "ball": ball}


def _scaled_court(court: Court, scale: float) -> Court:
    """Та же калибровка для уменьшенного кадра."""
    S = np.diag([scale, scale, 1.0])
    from .court import Lens

    lens = Lens(1, 1, court.lens.lam)
    lens.c = court.lens.c * scale
    lens.norm = court.lens.norm * scale
    Hs = court.H @ np.linalg.inv(S)
    return Court(H=Hs, H_inv=np.linalg.inv(Hs), lens=lens, rms_px=court.rms_px)


# ---------------------------------------------------------------- выбор игрока
def find_seed(frames_dets: list[list[Det]], fps: float, seed: dict) -> tuple[int, int] | None:
    """Кадр и индекс детекции выбранного игрока: по клику на кадре или по четверти корта."""
    n = len(frames_dets)
    f0 = min(max(int(round(seed.get("t", 0) * fps)), 0), n - 1)
    order = sorted(range(n), key=lambda f: abs(f - f0))
    if seed.get("point"):
        px, py = seed["point"]
        for f in order[: int(2 * fps)]:
            best, bd = None, 1e9
            for i, d in enumerate(frames_dets[f]):
                x1, y1, x2, y2 = d.box
                dist = np.hypot(min(max(px, x1), x2) - px, min(max(py, y1), y2) - py)
                if dist < bd:
                    best, bd = i, dist
            if best is not None and bd < 60:
                return f, best
    q = seed.get("quadrant") or "near_left"
    if q not in QUADRANTS:
        q = "near_left"
    side, lr = q.split("_")
    for f in order:
        for i, d in enumerate(frames_dets[f]):
            if (d.pos[1] < NET_Y) == (side == "near") and (d.pos[0] < 5) == (lr == "left"):
                return f, i
    return None


def normalize_players(settings: dict) -> list[dict]:
    """settings.players (1–2 игрока) или старый формат target/hand/player_name -> [p1, p2]."""
    raw = settings.get("players")
    if not raw:
        raw = [{**(settings.get("target") or {}), "name": settings.get("player_name") or "Игрок",
                "hand": settings.get("hand", "right")}]
    out = []
    for i, p in enumerate(raw[:2]):
        out.append({"key": f"p{i + 1}", "name": (p.get("name") or f"Игрок {i + 1}").strip(),
                    "hand": "left" if p.get("hand") == "left" else "right", "selected": True,
                    "seed": {k: p.get(k) for k in ("t", "point", "quadrant")}})
    if len(out) == 1:
        out.append({"key": "p2", "name": "Партнёр", "hand": "right", "selected": False, "seed": None})
    return out


def _closer_next(known: list, f: int, n: int) -> bool:
    """Следующее известное значение ближе по времени, чем предыдущее?"""
    a = next((k for k in range(f, -1, -1) if known[k] is not None), None)
    b = next((k for k in range(f, n) if known[k] is not None), None)
    if a is None:
        return True
    if b is None:
        return False
    return (b - f) < (f - a)


def identify_pair(frames_dets: list[list[Det]], fps: float, pl: list[dict]) -> list[FramePlayers]:
    """Опознаём игроков пары по всему видео.

    1) первый — по одежде (identify_target);
    2) второй — по одежде среди остальных детекций, только на той же стороне сетки, что и первый
       (напарники всегда на одной стороне);
    3) пропуски заполняем по непрерывности движения на стороне пары (вперёд и назад по времени).
    """
    n = len(frames_dets)
    seed1 = find_seed(frames_dets, fps, pl[0]["seed"])
    if seed1 is None:
        raise ValueError(f"Не нашёл игрока «{pl[0]['name']}» на корте: проверьте калибровку и выбор игрока")
    p1 = identify_target(frames_dets, fps, *seed1)

    # сторона пары по первому игроку; пропуски — ближайшим известным значением
    known = [frames_dets[f][p1[f]].pos[1] >= NET_Y if p1[f] >= 0 else None for f in range(n)]
    sides: list[bool | None] = list(known)
    last = None
    for f in range(n):
        last = known[f] if known[f] is not None else last
        sides[f] = last
    nxt = None
    for f in range(n - 1, -1, -1):
        nxt = known[f] if known[f] is not None else nxt
        if known[f] is None and (sides[f] is None or (nxt is not None and _closer_next(known, f, n))):
            sides[f] = nxt

    p2 = [-1] * n
    if pl[1]["selected"]:
        # второго ищем только на стороне пары и не среди детекций первого
        maps = [[j for j, d in enumerate(ds) if j != p1[f] and (sides[f] is None or (d.pos[1] >= NET_Y) == sides[f])]
                for f, ds in enumerate(frames_dets)]
        rest = [[frames_dets[f][j] for j in maps[f]] for f in range(n)]
        seed2 = find_seed(rest, fps, pl[1]["seed"])
        if seed2 is None:
            raise ValueError(f"Не нашёл игрока «{pl[1]['name']}» на корте: проверьте выбор игрока")
        r2 = identify_target(rest, fps, *seed2)
        p2 = [maps[f][j] if j >= 0 else -1 for f, j in enumerate(r2)]

    # заполнение пропусков по непрерывности
    roles = {"p1": p1, "p2": p2}
    for order in (range(n), range(n - 1, -1, -1)):
        lastpos: dict[str, tuple[np.ndarray, int]] = {}
        for f in order:
            ds = frames_dets[f]
            for key, arr in roles.items():
                if arr[f] >= 0:
                    lastpos[key] = (ds[arr[f]].pos, f)
            for key, arr in roles.items():
                if arr[f] >= 0 or key not in lastpos or sides[f] is None:
                    continue
                taken = {p1[f], p2[f]}
                pos, f0 = lastpos[key]
                gate = 1.0 + 7.0 * abs(f - f0) / fps
                best, bd = -1, gate
                for j, d in enumerate(ds):
                    if j in taken or (d.pos[1] >= NET_Y) != sides[f]:
                        continue
                    dd = float(np.hypot(*(d.pos - pos)))
                    if dd < bd:
                        best, bd = j, dd
                if best >= 0:
                    arr[f] = best
                    lastpos[key] = (ds[best].pos, f)
    # партнёр не выбран: второй на стороне пары — это он
    if not pl[1]["selected"]:
        for f in range(n):
            if p2[f] < 0 and sides[f] is not None:
                for j, d in enumerate(frames_dets[f]):
                    if j != p1[f] and (d.pos[1] >= NET_Y) == sides[f]:
                        p2[f] = j
                        break
    return [FramePlayers(frames_dets[f], p1[f], p2[f], sides[f]) for f in range(n)]


# ---------------------------------------------------------------- главный вход
def analyze(video: Path, workdir: Path, settings: dict, progress: Progress, device: str = "cuda",
            should_stop: Callable[[], bool] | None = None) -> dict:
    workdir.mkdir(parents=True, exist_ok=True)
    meta = video_meta(video)
    fps, n, W, H = meta["fps"], meta["frames"], meta["width"], meta["height"]
    calib = settings["calibration"]["points"]
    court = Court.from_points({k: tuple(v) for k, v in calib.items()}, (W, H))
    progress("Подготовка нейросетей", 0.01, None)

    raw = detect_pass(video, court, workdir, progress, device, should_stop)
    n = len(raw["persons"])
    progress("Игроки на корте и слежение", 0.87, None)

    frames_dets: list[list[Det]] = []
    for a, hs in zip(raw["persons"], raw["hists"]):
        dets = _unpack(a)
        for d, hgram in zip(dets, hs):
            d.hist = hgram
        frames_dets.append(_court_filter(dets, court, H))
    pl = normalize_players(settings)
    players = identify_pair(frames_dets, fps, pl)

    progress("Мяч, удары и розыгрыши", 0.92, None)
    ball = clean_ball(raw["ball"], fps, W)
    hits, bounces = detect_events(ball, players, court, fps, W, H)
    rallies = build_rallies(hits, bounces, fps, n)
    # удары вне розыгрышей (перекидки) не считаем
    hits = [h for h in hits if "rally" in h.info]
    for i, h in enumerate(hits):
        h.id = i
    classify_hits(hits, bounces, ball, players, court, fps, H, {p["key"]: p["hand"] for p in pl})
    refine_smashes(hits, rallies, ball, court, fps, W)
    try:  # модель, дообученная на правках пользователя (если есть)
        from .learn import apply_model

        apply_model(hits, players, ball, fps)
    except Exception as e:  # noqa: BLE001 — модель не должна ломать анализ
        print("user model skipped:", e)
    score_quality(hits, rallies, players, fps)

    progress("Сборка отчёта", 0.97, None)
    result = _assemble(meta, settings, pl, court, players, ball, hits, bounces, rallies, fps)
    if raw.get("partial_frames") is not None:
        pf = int(raw["partial_frames"])
        result["partial"] = {"analyzed_frames": pf, "analyzed_sec": round(pf / fps, 1)}
    with open(workdir / "result.json", "w", encoding="utf-8") as fh:
        json.dump(result, fh, ensure_ascii=False, separators=(",", ":"))
    progress("Готово", 1.0, 0)
    return result


def _court_filter(dets: list[Det], court: Court, frame_h: int) -> list[Det]:
    from .court import inside_court
    from .players import foot_point

    keep = []
    for d in dets:
        d.foot_img = foot_point(d, frame_h)
        d.pos = court.to_court([d.foot_img])[0]
        if inside_court(d.pos[0], d.pos[1], margin=0.6):
            keep.append(d)
    near = sorted([d for d in keep if d.pos[1] < NET_Y], key=lambda d: -d.conf)[:2]
    far = sorted([d for d in keep if d.pos[1] >= NET_Y], key=lambda d: -d.conf)[:2]
    return near + far


def _r(v, nd=2):
    return None if v is None else round(float(v), nd)


def _assemble(meta, settings, pl, court, players, ball, hits, bounces, rallies, fps) -> dict:
    n = len(players)
    tracks = {}
    for key in ("p1", "p2"):
        box, pos = [], []
        for fp in players:
            i = fp.idx(key)
            if i >= 0:
                d = fp.dets[i]
                box.append([int(v) for v in d.box])
                pos.append([_r(d.pos[0]), _r(d.pos[1])])
            else:
                box.append(None)
                pos.append(None)
        tracks[key] = {"box": box, "pos": pos}
    step = max(1, int(round(fps / 6)))
    pframes = []
    for f in range(0, n, step):
        fp = players[f]
        pframes.append([{"pos": [_r(d.pos[0]), _r(d.pos[1])], "role": fp.role(i)} for i, d in enumerate(fp.dets)])
    bpx = [None if not np.isfinite(b[0]) else [int(round(b[0])), int(round(b[1]))] for b in ball]

    hits_out = []
    for h in hits:
        inf = h.info
        hits_out.append({
            "id": h.id, "frame": h.frame, "t": round(h.frame / fps, 2), "player": h.role, "team": h.team,
            "pos": [_r(h.det.pos[0]), _r(h.det.pos[1])], "zone": inf.get("zone"), "type": inf.get("type", "other"),
            "side": inf.get("side"), "after_wall": inf.get("after_wall", False), "is_return": inf.get("is_return", False),
            "bounce": inf.get("bounce"), "landing": inf.get("landing"),
            "type_source": inf.get("type_source", "rules"), "direction": inf.get("direction"), "depth_m": inf.get("depth_m"),
            "speed_kmh": inf.get("speed_kmh"), "quality": inf.get("quality"), "quality_notes": inf.get("quality_notes", []),
            "outcome": inf.get("outcome", "in_play"), "rally": inf.get("rally"), "conf": round(min(1.0, h.strength / 3), 2),
        })
    rallies_out = []
    for i, r in enumerate(rallies):
        g = r["hits"]
        rallies_out.append({
            "id": i, "start_frame": r["start_frame"], "end_frame": r["end_frame"],
            "start": round(r["start_frame"] / fps, 2), "end": round(r["end_frame"] / fps, 2),
            "hits": [h.id for h in g], "server_team": g[0].team if r["serve_like"] else None,
            "winner": r["winner"], "winner_conf": r["conf"], "end_kind": r["kind"],
            "ender_hit": g[-1].id, "reason": r["reason"],
        })
    bounces_out = [{"frame": b.frame, "t": round(b.frame / fps, 2), "pos": [_r(b.pos[0]), _r(b.pos[1])],
                    "side": "far" if b.pos[1] >= NET_Y else "near", "in_court": bool(b.in_court), "kind": b.kind}
                   for b in bounces]
    found = sum(1 for p in tracks["p1"]["pos"] if p is not None)
    return {
        "version": 1,
        "video": {**meta, "name": settings.get("video_name", ""), "id": settings.get("video_id", "")},
        "settings": {"calibration": settings.get("calibration"),
                     "players": [{k: p[k] for k in ("key", "name", "hand", "selected")} for p in pl]},
        "court": court.to_dict(),
        "quality_info": {"p1_found_share": round(found / max(n, 1), 3),
                         "p2_found_share": round(sum(1 for p in tracks["p2"]["pos"] if p) / max(n, 1), 3),
                         "ball_found_share": round(sum(1 for b in bpx if b) / max(n, 1), 3)},
        "tracks": tracks,
        "players": {"step": step, "frames": pframes},
        "ball": {"px": bpx},
        "hits": hits_out,
        "bounces": bounces_out,
        "rallies": rallies_out,
        "edits": {"rallies": {}, "hits": {}},
    }
