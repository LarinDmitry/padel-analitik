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
from .events import FramePlayers, build_rallies, classify_hits, clean_ball, detect_events, score_quality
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


def detect_pass(video: Path, court: Court, workdir: Path, progress: Progress, device: str = "cuda") -> dict:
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

    ball_det = None
    if need_ball:
        ball_det = BallDetector(str(BALL_MODEL), device=device)
        ball_det.begin(pw, ph)
    cap = cv2.VideoCapture(str(video))
    n = meta["frames"]
    persons: list[np.ndarray] = []
    hists: list[list] = []
    batch: list[np.ndarray] = []
    t0 = time.time()
    i = 0
    floor = [None]
    what = "позы игроков и мяч" if need_pose and need_ball else ("позы игроков" if need_pose else "мяч")

    def run_batch():
        res = pose.predict(batch)
        if floor[0] is None:
            floor[0] = floor_color(batch[0], proc_court)
        for fr, dets in zip(batch, res):
            persons.append(_pack(dets))
            hists.append([torso_hist(fr, d, floor[0]) for d in dets])
        batch.clear()

    while True:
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
            eta = el / frac * (1 - frac) if frac > 0.02 else None
            progress(f"Нейросети ({what}): кадр {i} из {n}", 0.02 + 0.83 * frac, eta)
    if need_pose and batch:
        run_batch()
    cap.release()
    if need_ball:
        ball = ball_det.finish()
        ball[:, :2] /= scale  # обратно в пиксели исходного видео
        np.save(ball_cache, ball)
    if need_pose:
        for a in persons:
            if len(a):
                a[:, :4] /= scale
                a[:, 5::3] /= scale
                a[:, 6::3] /= scale
        data = {"key": key, "persons": persons, "hists": hists, "meta": meta}
        with open(pose_cache, "wb") as fh:
            pickle.dump(data, fh)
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


# ---------------------------------------------------------------- главный вход
def analyze(video: Path, workdir: Path, settings: dict, progress: Progress, device: str = "cuda") -> dict:
    workdir.mkdir(parents=True, exist_ok=True)
    meta = video_meta(video)
    fps, n, W, H = meta["fps"], meta["frames"], meta["width"], meta["height"]
    calib = settings["calibration"]["points"]
    court = Court.from_points({k: tuple(v) for k, v in calib.items()}, (W, H))
    progress("Подготовка нейросетей", 0.01, None)

    raw = detect_pass(video, court, workdir, progress, device)
    n = len(raw["persons"])
    progress("Игроки на корте и слежение", 0.87, None)

    frames_dets: list[list[Det]] = []
    for a, hs in zip(raw["persons"], raw["hists"]):
        dets = _unpack(a)
        for d, hgram in zip(dets, hs):
            d.hist = hgram
        frames_dets.append(_court_filter(dets, court, H))
    seed = find_seed(frames_dets, fps, settings.get("target", {}))
    if seed is None:
        raise ValueError("Не нашёл выбранного игрока на корте: проверьте калибровку и выбор игрока")
    tgt = identify_target(frames_dets, fps, *seed)
    players = [FramePlayers(d, t) for d, t in zip(frames_dets, tgt)]

    progress("Мяч, удары и розыгрыши", 0.92, None)
    ball = clean_ball(raw["ball"], fps, W)
    hits, bounces = detect_events(ball, players, court, fps, W, H)
    rallies = build_rallies(hits, bounces, fps, n)
    # удары вне розыгрышей (перекидки) не считаем
    hits = [h for h in hits if "rally" in h.info]
    for i, h in enumerate(hits):
        h.id = i
    classify_hits(hits, bounces, ball, players, court, fps, H, settings.get("hand", "right"))
    score_quality(hits, rallies)

    progress("Сборка отчёта", 0.97, None)
    result = _assemble(meta, settings, court, players, ball, hits, bounces, rallies, fps)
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


def _assemble(meta, settings, court, players, ball, hits, bounces, rallies, fps) -> dict:
    n = len(players)
    box, pos = [], []
    for fp in players:
        if fp.target >= 0:
            d = fp.dets[fp.target]
            box.append([int(v) for v in d.box])
            pos.append([_r(d.pos[0]), _r(d.pos[1])])
        else:
            box.append(None)
            pos.append(None)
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
            "bounce": inf.get("bounce"), "direction": inf.get("direction"), "depth_m": inf.get("depth_m"),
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
    found = sum(1 for p in pos if p is not None)
    return {
        "version": 1,
        "video": {**meta, "name": settings.get("video_name", ""), "id": settings.get("video_id", "")},
        "settings": {k: settings.get(k) for k in ("hand", "player_name", "calibration", "target")},
        "court": court.to_dict(),
        "quality_info": {"target_found_share": round(found / max(n, 1), 3),
                         "ball_found_share": round(sum(1 for b in bpx if b) / max(n, 1), 3)},
        "target_track": {"box": box, "pos": pos},
        "players": {"step": step, "frames": pframes},
        "ball": {"px": bpx},
        "hits": hits_out,
        "bounces": bounces_out,
        "rallies": rallies_out,
        "edits": {"rallies": {}, "hits": {}},
    }
