"""События матча: удары, отскоки, розыгрыши, победитель очка, тип и качество удара.

Всё строится на эвристиках поверх трёх сигналов:
  * траектория мяча в кадре (резкий излом = удар или отскок);
  * позы игроков (кто рядом с мячом, где запястье, удар сверху или снизу);
  * положение на корте через гомографию (зоны, глубина, направление).
"""
from __future__ import annotations

from dataclasses import dataclass, field

import numpy as np
from scipy.signal import savgol_filter

from .court import COURT_L, COURT_W, NET_Y, Court, inside_court, zone_of
from .players import L_SH, L_WR, NOSE, R_SH, R_WR, L_HIP, R_HIP, Det

TYPE_LABELS = {
    "serve": "Подача", "forehand": "Форхенд", "backhand": "Бэкхенд", "volley_fh": "Воллей справа",
    "volley_bh": "Воллей слева", "lob": "Свеча", "bandeja": "Бандеха", "vibora": "Вибора",
    "smash": "Смэш (плоский)", "smash_x3": "Смэш по 3 (за заднюю стену)", "smash_x4": "Смэш по 4 (за боковую)",
    "smash_kick": "Кик-смэш", "rulo": "Руло (рульо)", "gancho": "Ганча (ганчо)", "bajada": "Бахада", "chiquita": "Чикита", "dejada": "Дропшот (дежада)",
    "other": "Другое",
}
OVERHEAD_TYPES = ("bandeja", "vibora", "gancho", "smash", "smash_x3", "smash_x4", "smash_kick", "rulo", "bajada")
SMASH_TYPES = ("smash", "smash_x3", "smash_x4", "smash_kick", "rulo")


# ---------------------------------------------------------------- мяч
def clean_ball(ball: np.ndarray, fps: float, frame_w: int, threshold: float = 0.25) -> np.ndarray:
    """Убираем выбросы и лежащие мячи, заполняем короткие пропуски, сглаживаем.

    ball: (N,3) x,y,score. Возвращает (N,2) с nan там, где мяча нет.
    """
    n = len(ball)
    p = ball[:, :2].astype(np.float64).copy()
    ok = np.isfinite(p[:, 0]) & (ball[:, 2] >= threshold)
    s = frame_w / 1280.0
    max_step = 70 * s * (30.0 / fps)  # px за кадр

    # 1) лежащие/неподвижные мячи: детекция почти не двигается 0.5 с и дольше
    idx = np.flatnonzero(ok)
    static = np.zeros(n, bool)
    win = int(0.5 * fps)
    i = 0
    while i < len(idx):
        j = i
        while j + 1 < len(idx) and idx[j + 1] - idx[j] <= 3 and np.hypot(*(p[idx[j + 1]] - p[idx[i]])) < 4 * s:
            j += 1
        if idx[j] - idx[i] >= win:
            static[idx[i]:idx[j] + 1] = True
        i = j + 1
    ok &= ~static

    # 2) одиночные выбросы: точка далеко от обоих соседей
    idx = np.flatnonzero(ok)
    for k in range(len(idx)):
        f = idx[k]
        near = 0
        for m in (k - 1, k + 1):
            if 0 <= m < len(idx):
                g = idx[m]
                if abs(g - f) <= 4 and np.hypot(*(p[g] - p[f])) <= max_step * abs(g - f):
                    near += 1
        if near == 0:
            ok[f] = False

    # 3) треки: непрерывные куски; короткие (< 4 точек) выбрасываем; пропуски <= 4 кадра интерполируем
    out = np.full((n, 2), np.nan)
    idx = np.flatnonzero(ok)
    if len(idx) == 0:
        return out
    segs, cur = [], [idx[0]]
    for f in idx[1:]:
        if f - cur[-1] <= 5 and np.hypot(*(p[f] - p[cur[-1]])) <= max_step * (f - cur[-1]):
            cur.append(f)
        else:
            segs.append(cur)
            cur = [f]
    segs.append(cur)
    for seg in segs:
        if len(seg) < 4:
            continue
        a, b = seg[0], seg[-1]
        fr = np.arange(a, b + 1)
        xs = np.interp(fr, seg, p[seg, 0])
        ys = np.interp(fr, seg, p[seg, 1])
        if len(fr) >= 7:
            xs = savgol_filter(xs, 5, 2)
            ys = savgol_filter(ys, 5, 2)
        out[a:b + 1, 0] = xs
        out[a:b + 1, 1] = ys
    return out


# ---------------------------------------------------------------- структуры
US_ROLES = ("p1", "p2")


@dataclass
class FramePlayers:
    """Игроки на корте в кадре. p1/p2 — индексы опознанных игроков нашей пары (-1 — не найден),
    us_far — на какой стороне сетки сейчас наша пара (None — неизвестно)."""

    dets: list[Det]
    p1: int = -1
    p2: int = -1
    us_far: bool | None = None

    def idx(self, role: str) -> int:
        return self.p1 if role == "p1" else self.p2 if role == "p2" else -1

    def role(self, i: int) -> str:
        if i == self.p1:
            return "p1"
        if i == self.p2:
            return "p2"
        if self.us_far is not None and (self.dets[i].pos[1] >= NET_Y) == self.us_far:
            # игрок нашей стороны без опознания: это тот, кого в кадре не нашли
            return "p2" if self.p1 >= 0 else "p1"
        return "opp"


@dataclass
class Hit:
    frame: int
    det: Det
    role: str
    team: str
    strength: float
    id: int = -1
    info: dict = field(default_factory=dict)


@dataclass
class Bounce:
    frame: int
    pos: np.ndarray
    kind: str  # floor | wall
    in_court: bool


# ---------------------------------------------------------------- вспомогательное
def _reach(d: Det, bx: float, by: float) -> float | None:
    """Насколько мяч «в зоне досягаемости ракетки» игрока. None — далеко; меньше = ближе."""
    x1, y1, x2, y2 = d.box
    h = max(y2 - y1, 10.0)
    if not (x1 - 0.6 * h <= bx <= x2 + 0.6 * h and y1 - 0.45 * h <= by <= y2 - 0.1 * h):
        return None
    k = d.kpts
    best = None
    for w in (L_WR, R_WR):
        if k[w, 2] > 0.3:
            dist = np.hypot(k[w, 0] - bx, k[w, 1] - by) / h
            best = dist if best is None else min(best, dist)
    if best is None:
        cx, cy = (x1 + x2) / 2, y1 + 0.35 * h
        best = np.hypot(cx - bx, cy - by) / h
    return best


def _det_at(players: list[FramePlayers], f: int, team_side_far: bool, role: str | None = None,
            near_xy=None) -> Det | None:
    if not (0 <= f < len(players)):
        return None
    fp = players[f]
    best, bd = None, 1e9
    for i, d in enumerate(fp.dets):
        if (d.pos[1] >= NET_Y) != team_side_far:
            continue
        if role is not None and fp.role(i) != role:
            continue
        dd = 0 if near_xy is None else np.hypot(*(d.pos - near_xy))
        if dd < bd:
            best, bd = d, dd
    return best


# ---------------------------------------------------------------- удары и отскоки
def detect_events(ball: np.ndarray, players: list[FramePlayers], court: Court, fps: float,
                  frame_w: int, frame_h: int) -> tuple[list[Hit], list[Bounce]]:
    n = len(ball)
    s = frame_w / 1280.0
    k = max(2, int(round(3 * fps / 30)))
    valid = np.isfinite(ball[:, 0])

    acc = np.full(n, 0.0)
    vin = np.full((n, 2), np.nan)
    vout = np.full((n, 2), np.nan)
    for t in range(k, n - k):
        if valid[t] and valid[t - k] and valid[t + k]:
            vin[t] = ball[t] - ball[t - k]
            vout[t] = ball[t + k] - ball[t]
            acc[t] = np.hypot(*(vout[t] - vin[t]))
    # Порог зависит от глубины: на дальней половине мяч в кадре движется в 3–4 раза медленнее.
    # Нормируем излом на «пикселей в метре» в точке мяча (оценка по проекции на пол).
    ppm = np.full(n, np.nan)
    vidx = np.flatnonzero(valid)
    if len(vidx):
        cp = court.to_court(ball[vidx])
        cp[:, 0] = np.clip(cp[:, 0], 0, COURT_W)
        cp[:, 1] = np.clip(cp[:, 1], -1, COURT_L + 1)
        a = court.to_image(np.c_[cp[:, 0] - 0.5, cp[:, 1]])
        b = court.to_image(np.c_[cp[:, 0] + 0.5, cp[:, 1]])
        ppm[vidx] = np.hypot(*(a - b).T)
    ppm_ref = court.pixels_per_meter_at((COURT_W / 2, 3.05))
    rel = np.clip(np.nan_to_num(ppm / ppm_ref, nan=1.0), 0.2, 1.5)
    acc_n = acc / rel
    thr = 9.0 * s * (30.0 / fps) * (k / 3)
    peaks = [t for t in range(1, n - 1) if acc_n[t] > thr and acc_n[t] >= acc_n[max(0, t - k):t + k + 1].max()]
    acc = acc_n

    hits: list[Hit] = []
    bounces: list[Bounce] = []
    for t in peaks:
        bx, by = ball[t]
        fp = players[t] if t < len(players) else FramePlayers([])
        best, best_r, best_i = None, 9.0, -1
        for i, d in enumerate(fp.dets):
            r = _reach(d, bx, by)
            if r is not None and r < best_r:
                best, best_r, best_i = d, r, i
        if best is not None and best_r < 1.1:
            role = fp.role(best_i)
            team = "us" if role in US_ROLES else "them"
            hits.append(Hit(frame=t, det=best, role=role, team=team, strength=float(acc[t] / thr) / (0.3 + best_r)))
            continue
        # отскок: мяч летел вниз в кадре и пошёл вверх / резко замедлился вниз
        vi, vo = vin[t], vout[t]
        pos = court.to_court([[bx, by]])[0]
        floor_like = vi[1] > 0.5 * s * rel[t] and vo[1] < vi[1] * 0.35
        if inside_court(pos[0], pos[1], margin=0.3) and floor_like:
            bounces.append(Bounce(frame=t, pos=pos, kind="floor", in_court=inside_court(pos[0], pos[1], 0.05)))
        else:
            bounces.append(Bounce(frame=t, pos=pos, kind="wall", in_court=False))

    # Удары по позе выбранного игрока: замах рядом с мячом, когда излома траектории не видно
    hits += _junction_hits(ball, players, fps, hits)
    hits += _swing_hits(ball, players, fps, hits)
    hits.sort(key=lambda h: h.frame)
    hits = _dedupe_hits(hits, fps)
    for i, h in enumerate(hits):
        h.id = i
    return hits, bounces


def _wrist_speeds(players: list[FramePlayers], fps: float) -> list[list[float]]:
    """Скорость запястий каждого игрока (доля роста за кадр при 30 fps). Связь кадров — по позиции на корте."""
    out: list[list[float]] = []
    prev: list[Det] = []
    for fp in players:
        cur = []
        for d in fp.dets:
            best, bd = None, 0.6
            for p in prev:
                dd = float(np.hypot(*(d.pos - p.pos)))
                if dd < bd:
                    best, bd = p, dd
            sp = 0.0
            if best is not None:
                h = max(d.box[3] - d.box[1], 10.0)
                for w in (L_WR, R_WR):
                    if d.kpts[w, 2] > 0.3 and best.kpts[w, 2] > 0.3:
                        sp = max(sp, float(np.hypot(*(d.kpts[w, :2] - best.kpts[w, :2]))) / h * (fps / 30.0))
            cur.append(sp)
        out.append(cur)
        prev = fp.dets
    return out


def _swing_hits(ball, players, fps, existing: list[Hit]) -> list[Hit]:
    """Удар по замаху: пик скорости запястья, а мяч в зоне досягаемости в окне ±0.25 с."""
    n = len(players)
    speeds = _wrist_speeds(players, fps)
    win = int(0.25 * fps)
    taken = [h.frame for h in existing]
    out = []
    for f in range(win, n - win):
        fp = players[f]
        for i, d in enumerate(fp.dets):
            sp = speeds[f][i]
            if sp < 0.10:
                continue
            # локальный максимум у этого игрока (сосед по позиции в соседних кадрах)
            is_peak = True
            for g in range(f - win, f + win + 1):
                if g == f:
                    continue
                for j, e in enumerate(players[g].dets):
                    if np.hypot(*(e.pos - d.pos)) < 1.0 and speeds[g][j] > sp:
                        is_peak = False
                        break
                if not is_peak:
                    break
            if not is_peak or any(abs(f - t) <= int(0.35 * fps) for t in taken):
                continue
            best_r = None
            for g in range(f - win, f + win + 1):
                if np.isfinite(ball[g, 0]):
                    r = _reach(d, ball[g, 0], ball[g, 1])
                    if r is not None and (best_r is None or r < best_r):
                        best_r = r
            if best_r is None or best_r > 1.3:
                continue
            role = fp.role(i)
            out.append(Hit(frame=f, det=d, role=role, team="us" if role in US_ROLES else "them",
                           strength=0.5 + sp * 2 - best_r * 0.3))
            taken.append(f)
    return out


def _junction_hits(ball, players, fps, existing: list[Hit]) -> list[Hit]:
    """Мяч пропал рядом с игроком и появился снова, улетая от него: удар в момент пропажи."""
    n = len(ball)
    ok = np.isfinite(ball[:, 0])
    out = []
    taken = [h.frame for h in existing]
    f = 1
    while f < n:
        if ok[f - 1] and not ok[f]:
            g = f
            while g < n and not ok[g]:
                g += 1
            gap = g - f
            if g < n and 0 < gap <= int(0.7 * fps):
                a, b = ball[f - 1], ball[g]
                mid = (f + g) // 2
                fp = players[mid] if mid < len(players) else FramePlayers([])
                best, br, bi = None, 9.0, -1
                for i, d in enumerate(fp.dets):
                    ra, rb = _reach(d, *a), _reach(d, *b)
                    if ra is not None and rb is not None and ra + rb < br:
                        best, br, bi = d, ra + rb, i
                if best is not None and br < 2.0 and not any(abs(mid - t) <= int(0.35 * fps) for t in taken):
                    # направление до и после должно поменяться
                    vin = ball[f - 1] - ball[max(0, f - 4)] if ok[max(0, f - 4)] else None
                    vout = ball[min(n - 1, g + 3)] - ball[g] if ok[min(n - 1, g + 3)] else None
                    turn = True
                    if vin is not None and vout is not None and np.linalg.norm(vin) > 1 and np.linalg.norm(vout) > 1:
                        cos = float(np.dot(vin, vout) / np.linalg.norm(vin) / np.linalg.norm(vout))
                        turn = cos < 0.5
                    if turn:
                        role = fp.role(bi)
                        out.append(Hit(frame=mid, det=best, role=role,
                                       team="us" if role in US_ROLES else "them", strength=0.7 - br * 0.1))
                        taken.append(mid)
            f = g + 1
        else:
            f += 1
    return out


def _dedupe_hits(hits: list[Hit], fps: float) -> list[Hit]:
    """Команды бьют по очереди: два удара одной команды подряд в пределах ~1.1 с — дубль."""
    out: list[Hit] = []
    for h in hits:
        if out:
            p = out[-1]
            gap = (h.frame - p.frame) / fps
            if gap < 0.3 or (p.team == h.team and gap < 1.1):
                if h.strength > p.strength:
                    out[-1] = h
                continue
        out.append(h)
    return out


# ---------------------------------------------------------------- розыгрыши
def build_rallies(hits: list[Hit], bounces: list[Bounce], fps: float, n_frames: int) -> list[dict]:
    rallies = []
    if not hits:
        return rallies
    groups, cur = [], [hits[0]]
    for h in hits[1:]:
        # свеча + отскок от стекла легко дают 3–4 с без видимого удара, поэтому порог разрыва 4.5 с;
        # но подача после паузы > 2 с — это точно новый розыгрыш
        gap = (h.frame - cur[-1].frame) / fps
        if gap > 4.5 or (gap > 2.0 and _serve_pose(h)):
            groups.append(cur)
            cur = [h]
        else:
            cur.append(h)
    groups.append(cur)

    for g in groups:
        first = g[0]
        serve_like = abs(first.det.pos[1] - NET_Y) > 5.8 and (_serve_pose(first) or len(g) >= 3)
        if len(g) == 1 and not serve_like:
            continue  # перекидка мяча между розыгрышами
        if len(g) == 2 and not serve_like and (g[1].frame - g[0].frame) / fps > 2.0:
            continue
        rallies.append({"hits": g, "serve_like": serve_like})

    for ri, r in enumerate(rallies):
        g = r["hits"]
        last = g[-1]
        nxt = rallies[ri + 1]["hits"][0].frame if ri + 1 < len(rallies) else n_frames
        horizon = min(nxt - 1, last.frame + int(4.0 * fps))
        after = [b for b in bounces if last.frame < b.frame <= horizon]
        winner, conf, kind, reason = _point_outcome(last, after)
        start = max(0, g[0].frame - int(1.0 * fps))
        end_f = min(horizon, (after[-1].frame if after else last.frame) + int(1.0 * fps))
        if ri + 1 < len(rallies):
            end_f = min(end_f, max(0, rallies[ri + 1]["hits"][0].frame - int(1.0 * fps)) - 1)
        if ri > 0:
            start = max(start, rallies[ri - 1].get("end_frame", 0) + 1)
        r.update({"winner": winner, "conf": conf, "kind": kind, "reason": reason,
                  "start_frame": min(start, g[0].frame), "end_frame": max(end_f, last.frame + 1)})
        for h in g:
            h.info["rally"] = ri
        if r["serve_like"]:
            g[0].info["is_serve"] = True
            if len(g) > 1:
                g[1].info["is_return"] = True
    return rallies


def _serve_pose(h: Hit) -> bool:
    """Подача: игрок за линией подачи, бьёт снизу (обе кисти не выше пояса)."""
    d = h.det
    if abs(d.pos[1] - NET_Y) < 6.3:
        return False
    k = d.kpts
    if min(k[L_HIP, 2], k[R_HIP, 2]) < 0.3:
        return False
    hip_y = (k[L_HIP, 1] + k[R_HIP, 1]) / 2
    H = max(d.box[3] - d.box[1], 10.0)
    wr = [k[w, 1] for w in (L_WR, R_WR) if k[w, 2] > 0.3]
    return bool(wr) and min(wr) > hip_y - 0.08 * H


def _point_outcome(last: Hit, after: list[Bounce]):
    T = last.team
    other = "them" if T == "us" else "us"
    own_far = last.det.pos[1] >= NET_Y  # сторона ударившего
    who = "мы" if T == "us" else "соперники"
    floors = [b for b in after if b.kind == "floor"]
    first = after[0] if after else None
    if first is None:
        return other, 0.4, "unknown", f"после последнего удара ({who}) мяч потерян — вероятно ошибка"
    if first.kind == "wall":
        far = first.pos[1] >= NET_Y
        if far != own_far:
            return other, 0.6, "error", f"последний удар ({who}) — мяч попал в стекло/сетку без отскока от пола"
    if floors:
        b = floors[0]
        far = b.pos[1] >= NET_Y
        if far == own_far:
            return other, 0.7, "error", f"последний удар ({who}) — мяч не перелетел сетку"
        if not b.in_court:
            return other, 0.55, "error", f"последний удар ({who}) — аут"
        if len(floors) >= 2 and (floors[1].pos[1] >= NET_Y) == far:
            return T, 0.8, "winner", f"виннер: два отскока на стороне соперника ({who} выиграли)"
        return T, 0.6, "winner", f"соперник не вернул мяч после удара ({who} выиграли)"
    return other, 0.4, "unknown", f"после последнего удара ({who}) мяч ушёл в стекло — неясно"


# ---------------------------------------------------------------- признаки и тип удара
def _body_side(d: Det, cx: float, cy: float) -> float:
    """>0 — точка справа от игрока (с его точки зрения), <0 — слева."""
    k = d.kpts
    if k[L_SH, 2] > 0.3 and k[R_SH, 2] > 0.3:
        axis = k[R_SH, :2] - k[L_SH, :2]
        center = (k[L_SH, :2] + k[R_SH, :2]) / 2
        if np.linalg.norm(axis) > 0.12 * (d.box[3] - d.box[1]):
            return float(np.dot(np.array([cx, cy]) - center, axis) / np.linalg.norm(axis))
    # плечи почти совпали (стоит боком): смотрим, видно ли лицо (значит смотрит в камеру)
    facing_cam = k[NOSE, 2] > 0.5
    hip_x = (k[L_HIP, 0] + k[R_HIP, 0]) / 2 if k[L_HIP, 2] > 0.3 and k[R_HIP, 2] > 0.3 else (d.box[0] + d.box[2]) / 2
    dx = cx - hip_x
    return float(-dx if facing_cam else dx)


def classify_hits(hits: list[Hit], bounces: list[Bounce], ball: np.ndarray, players: list[FramePlayers],
                  court: Court, fps: float, frame_h: int, hands: dict[str, str]):
    """hands: {"p1": "right"|"left", "p2": ...} — ведущая рука игроков нашей пары."""
    floor_b = [b for b in bounces if b.kind == "floor"]
    wall_b = [b for b in bounces if b.kind == "wall"]
    for i, h in enumerate(hits):
        d = h.det
        prev_f = hits[i - 1].frame if i > 0 and hits[i - 1].info.get("rally") == h.info.get("rally") else h.frame - int(2.5 * fps)
        next_hit = hits[i + 1] if i + 1 < len(hits) and hits[i + 1].info.get("rally") == h.info.get("rally") else None
        next_f = next_hit.frame if next_hit else h.frame + int(3 * fps)
        side_far = d.pos[1] >= NET_Y

        bounced = any(prev_f < b.frame < h.frame and (b.pos[1] >= NET_Y) == side_far for b in floor_b)
        after_wall = any(prev_f < b.frame < h.frame and (b.pos[1] >= NET_Y) == side_far for b in wall_b)
        # первый отскок после удара
        nb = next((b for b in floor_b if h.frame < b.frame < next_f), None)

        # точка контакта и поза
        bx, by = ball[h.frame] if np.isfinite(ball[h.frame, 0]) else (np.nan, np.nan)
        k = d.kpts
        H = max(d.box[3] - d.box[1], 10.0)
        hand = hands.get(h.role)
        hand_i = (R_WR if hand == "right" else L_WR) if hand else None
        if hand_i is None:  # у остальных ведущая рука неизвестна — берём ту, что выше
            hand_i = R_WR if k[R_WR, 1] <= k[L_WR, 1] else L_WR
        wx, wy, wc = k[hand_i]
        cx, cy = (bx, by) if np.isfinite(bx) else (wx, wy)
        head_y = k[NOSE, 1] if k[NOSE, 2] > 0.3 else d.box[1] + 0.1 * H
        sh_y = (k[L_SH, 1] + k[R_SH, 1]) / 2 if min(k[L_SH, 2], k[R_SH, 2]) > 0.3 else d.box[1] + 0.2 * H
        # удар сверху: мяч или ведущее запястье выше головы в окне вокруг контакта
        overhead = (np.isfinite(by) and by < head_y) or (wc > 0.3 and wy < head_y)
        for g in range(max(0, h.frame - 3), min(len(players), h.frame + 3)):
            fp = players[g]
            j = fp.idx(h.role) if hand else -1
            if j >= 0:
                kk = fp.dets[j].kpts
                if kk[hand_i, 2] > 0.3 and kk[NOSE, 2] > 0.3 and kk[hand_i, 1] < kk[NOSE, 1] - 0.05 * H:
                    overhead = True
        side_val = _body_side(d, cx, cy)
        dominant_right = hand != "left"
        is_fh = (side_val >= 0) == dominant_right
        side = "forehand" if is_fh else "backhand"

        # куда ушёл мяч: первый отскок на стороне соперника, иначе — место, где соперник принял мяч
        speed = depth = direction = None
        bounce_info = landing = None
        if nb is not None:
            bounce_info = {"frame": nb.frame, "pos": [round(float(nb.pos[0]), 2), round(float(nb.pos[1]), 2)],
                           "in_court": bool(nb.in_court)}
            if (nb.pos[1] >= NET_Y) != side_far:
                landing = {"pos": bounce_info["pos"], "in_court": bool(nb.in_court), "source": "bounce"}
                dt = (nb.frame - h.frame) / fps
                if dt > 0.12:
                    speed = round(min(float(np.hypot(*(nb.pos - d.pos))) / dt * 3.6, 200), 0)
        if landing is None and next_hit is not None and next_hit.team != h.team:
            rp = next_hit.det.pos
            if (rp[1] >= NET_Y) != side_far:
                landing = {"pos": [round(float(rp[0]), 2), round(float(rp[1]), 2)], "in_court": True,
                           "source": "receiver"}
        if landing is not None:
            lx, ly = landing["pos"]
            depth = round(abs(ly - NET_Y), 1)
            if abs(lx - COURT_W / 2) < 1.3:
                direction = "center"
            elif abs(lx - d.pos[0]) < 2.5:
                direction = "parallel"
            else:
                direction = "cross"

        # свеча: мяч уходит высоко вверх в кадре или долго летит глубоко
        lob = False
        seg = ball[h.frame:min(len(ball), h.frame + int(0.8 * fps))]
        if np.isfinite(by) and np.isfinite(seg[:, 1]).any():
            rise = by - np.nanmin(seg[:, 1])
            lob = rise > 0.16 * frame_h
        if nb is not None and depth is not None and landing["source"] == "bounce" \
                and (nb.frame - h.frame) / fps > 1.5 and depth > 6.0:
            lob = True

        # где стоят соперники в момент удара (для дропшота/чикиты)
        fp = players[h.frame]
        opp_depths = [abs(o.pos[1] - NET_Y) for o in fp.dets if (o.pos[1] >= NET_Y) != side_far]
        opp_deep = bool(opp_depths) and min(opp_depths) >= 5.0
        opp_net = bool(opp_depths) and min(opp_depths) < 4.0
        short = depth is not None and depth <= 3.5
        slow = (speed or 0) < 50

        zone = zone_of(d.pos[1])
        if h.info.get("is_serve"):
            t = "serve"
        elif overhead and not lob:
            if after_wall:
                t = "bajada"
            elif short and slow and not _steep_down(ball, h.frame, fps, frame_h):
                t = "dejada"  # «бандеха», которая падает сразу за сеткой — укороченный сверху
            elif (speed or 0) >= 75 or (np.isfinite(by) and _steep_down(ball, h.frame, fps, frame_h)):
                t = "smash"
            elif _lateral_swing(players, h, hand_i, fps):
                # крюк сбоку с мячом, уходящим вниз, — ганча; плоский резаный — вибора
                t = "gancho" if (np.isfinite(by) and _steep_down(ball, h.frame, fps, frame_h * 0.7)) else "vibora"
            else:
                t = "bandeja"
        elif lob:
            t = "lob"
        elif short and slow and zone != "back" and opp_deep:
            t = "dejada"
        elif not bounced and not after_wall and zone != "back":
            t = "volley_fh" if is_fh else "volley_bh"
        elif short and zone != "net" and (opp_net or (speed or 99) < 45):
            t = "chiquita"
        else:
            t = "forehand" if is_fh else "backhand"

        h.info.update({
            "type": t, "side": side if t != "serve" and t not in OVERHEAD_TYPES else None,
            "after_wall": bool(after_wall), "zone": zone, "bounce": bounce_info, "landing": landing,
            "direction": direction,
            "depth_m": depth, "speed_kmh": speed, "overhead": bool(overhead),
        })


def _steep_down(ball, f, fps, frame_h) -> bool:
    seg = ball[f:min(len(ball), f + int(0.25 * fps))]
    ok = np.isfinite(seg[:, 1])
    if ok.sum() < 3:
        return False
    ys = seg[ok, 1]
    return (ys[-1] - ys[0]) > 0.12 * frame_h


def _lateral_swing(players, h: Hit, hand_i: int, fps: float) -> bool:
    """Вибора: запястье идёт заметно вбок (резаный удар сбоку), а не сверху вниз."""
    pts = []
    for g in range(max(0, h.frame - int(0.2 * fps)), min(len(players), h.frame + int(0.15 * fps))):
        fp = players[g]
        j = fp.idx(h.role) if h.role in US_ROLES else -1
        if j >= 0:
            kk = fp.dets[j].kpts
            if kk[hand_i, 2] > 0.3:
                pts.append(kk[hand_i, :2])
    if len(pts) < 4:
        return False
    pts = np.array(pts)
    d = pts[-1] - pts[0]
    return abs(d[0]) > 1.3 * abs(d[1])


# ---------------------------------------------------------------- смэш по 3 / по 4
def _kick_after_bounce(seg: np.ndarray, ok: np.ndarray) -> bool:
    """После отскока от пола мяч поднимается выше, чем был в начале падения, — «руло» (верхнее вращение)."""
    ys = seg[ok, 1]
    if len(ys) < 6:
        return False
    low = int(np.argmax(ys))  # самая нижняя точка в кадре ≈ отскок
    if low < 2 or low > len(ys) - 3:
        return False
    fall = ys[low] - ys[0]
    rise = ys[low] - ys[low:].min()
    return fall > 0 and rise > 0.9 * fall
def refine_smashes(hits: list[Hit], rallies: list[dict], ball: np.ndarray, court: Court, fps: float,
                   frame_w: int):
    """Победный смэш, после которого мяч ушёл из корта: вбок (по 4) или через заднюю стену (по 3).

    Только по траектории мяча в кадре после удара — грубая эвристика, её стоит проверять.
    """
    for r in rallies:
        if not r["hits"]:
            continue
        h = r["hits"][-1]
        if h.info.get("type") != "smash" or r.get("winner") != h.team:
            continue
        seg = ball[h.frame + int(0.15 * fps):min(len(ball), h.frame + int(2.5 * fps))]
        ok = np.isfinite(seg[:, 0])
        if ok.sum() < 4:
            continue
        xs, ys = seg[ok, 0], seg[ok, 1]
        far = h.det.pos[1] < NET_Y  # бьём от камеры на дальнюю сторону
        tgt_y = 20.0 if far else 0.0
        left = court.to_image(np.array([[0.0, tgt_y]]))[0][0]
        right = court.to_image(np.array([[COURT_W, tgt_y]]))[0][0]
        margin = 0.03 * frame_w
        if xs.max() > right + margin or xs.min() < left - margin:
            h.info["type"] = "smash_x4"
        elif _kick_after_bounce(seg, ok):
            h.info["type"] = "rulo"
        else:
            # мяч после отскока снова поднимается и уходит вверх из кадра / за стену
            low = int(np.argmax(ys))
            if low < len(ys) - 2 and ys[low] - ys[-1] > 0.15 * (ys.max() - ys.min() + 1) and ys[-1] < ys[0]:
                h.info["type"] = "smash_x3"


# ---------------------------------------------------------------- качество удара
def score_quality(hits: list[Hit], rallies: list[dict], players: list[FramePlayers] | None = None,
                  fps: float = 30.0):
    """Оценка 0..100 ударов нашей пары по правилам для каждого типа удара (см. docs/quality.md).

    Шкала: 0–39 слабый · 40–59 нейтральный · 60–79 хороший · 80–100 отличный.
    quality_notes объясняют, откуда взялись баллы.
    """
    def hitter_zone_later(h: Hit, sec: float):
        if players is None:
            return None
        f = min(len(players) - 1, h.frame + int(sec * fps))
        j = players[f].idx(h.role)
        return zone_of(players[f].dets[j].pos[1]) if j >= 0 else None

    for i, h in enumerate(hits):
        inf = h.info
        r = rallies[inf["rally"]] if inf.get("rally") is not None and inf["rally"] < len(rallies) else None
        same = lambda k: 0 <= k < len(hits) and hits[k].info.get("rally") == inf.get("rally")  # noqa: E731
        prv = hits[i - 1] if same(i - 1) else None
        nxt = hits[i + 1] if same(i + 1) else None
        last = r is not None and r["hits"] and r["hits"][-1] is h
        outcome = "in_play"
        if last and r["winner"] is not None:
            outcome = "winner" if r["winner"] == h.team else "error"
        inf["outcome"] = outcome
        if h.role not in US_ROLES:
            continue
        t = inf["type"]
        depth, speed = inf.get("depth_m"), inf.get("speed_kmh")
        lnd = inf.get("landing")
        notes: list[str] = []

        if outcome == "winner":
            q = 100 if t in ("smash_x3", "smash_x4") else 92
            inf["quality"], inf["quality_notes"] = q, ["выиграл очко"]
            continue
        if outcome == "error":
            # вынужденная: соперник перед этим атаковал (смэш, вибора, быстрый мяч) или мяч после стекла
            forced = prv is not None and prv.team != h.team and (
                prv.info.get("type") in SMASH_TYPES + ("vibora", "bajada") or (prv.info.get("speed_kmh") or 0) >= 70)
            if forced:
                inf["quality"], inf["quality_notes"] = 25, ["вынужденная ошибка: соперник атаковал"]
            else:
                inf["quality"], inf["quality_notes"] = 5, ["невынужденная ошибка"]
            continue

        q = 50.0
        pressure = nxt is not None and nxt.team != h.team and nxt.info.get("after_wall")
        opp_attacked = nxt is not None and nxt.team != h.team and nxt.info.get("type") in SMASH_TYPES + ("vibora",)
        opp_defended_deep = nxt is not None and nxt.team != h.team and nxt.info.get("zone") == "back"

        def add(v, note=None):
            nonlocal q
            q += v
            if note:
                notes.append(note)

        if t == "serve":
            if depth is not None and depth >= 6.0:
                add(12, "подача в глубину")
            if lnd and abs(lnd["pos"][0] - COURT_W / 2) > 3.0:
                add(5, "к боковому стеклу")
            if pressure:
                add(10, "приём после стекла")
            if nxt is not None and nxt.info.get("type") == "lob":
                add(5, "соперник ответил свечой")
        elif t == "lob":
            if depth is not None:
                if depth >= 7.5:
                    add(22, "глубокая свеча — до стекла")
                elif depth >= 5.0:
                    add(5)
                else:
                    add(-15, "короткая свеча")
            if opp_attacked:
                add(-20, "свечу атаковали смэшем/виборой")
            elif opp_defended_deep or pressure:
                add(10, "соперники отошли назад")
            if hitter_zone_later(h, 1.5) == "net":
                add(5, "после свечи вышел к сетке")
        elif t in ("volley_fh", "volley_bh"):
            if depth is not None and depth >= 6.5:
                add(12, "глубокий воллей")
            if inf.get("direction") == "cross":
                add(4)
            if speed is not None and speed >= 60:
                add(8, "быстро")
            if inf.get("zone") == "mid":
                add(-6, "из ничейной зоны")
            if pressure:
                add(8, "соперник отбивал после стекла")
            if opp_attacked:
                add(-10, "соперник атаковал в ответ")
        elif t in ("bandeja", "vibora", "gancho"):
            if depth is not None:
                if depth >= 7.5:
                    add(15, "в глубину, к стеклу")
                elif depth < 5.0:
                    add(-8, "коротко — легко атаковать")
            z = hitter_zone_later(h, 1.0)
            if z in ("net", "mid"):
                add(10, "удержал сетку")
            elif z == "back":
                add(-8, "после удара откатился назад")
            if t in ("vibora", "gancho") and speed is not None and speed >= 60:
                add(8, "резко")
            if pressure:
                add(8, "соперник отбивал после стекла")
            if opp_attacked:
                add(-10, "соперник атаковал в ответ")
        elif t in SMASH_TYPES:
            if speed is not None and speed >= 75:
                add(12, "мощно")
            if nxt is not None and nxt.team != h.team:
                add(-8, "смэш вернули")
                if opp_attacked:
                    add(-10)
        elif t == "bajada":
            if speed is not None and speed >= 60:
                add(12, "резко")
            if depth is not None and depth >= 6.0:
                add(8, "глубоко")
            if pressure:
                add(8)
        elif t in ("dejada", "chiquita"):
            if depth is not None and depth <= 3.0:
                add(15, "мягко сразу за сеткой" if t == "dejada" else "низко к ногам")
            elif depth is not None and depth > 5.0:
                add(-12, "длинно — не укороченный")
            if opp_attacked:
                add(-12, "соперник успел атаковать")
            if t == "chiquita" and nxt is not None and nxt.team != h.team and nxt.info.get("type") == "lob":
                add(6, "вынудил свечу")
        else:  # форхенд/бэкхенд с отскока (часто — защита)
            if inf.get("after_wall"):
                add(5, "сложный мяч после стекла сохранён в игре")
            if depth is not None:
                if depth >= 7.5:
                    add(12, "глубоко")
                elif depth <= 4.0 and nxt is not None and nxt.info.get("zone") == "net":
                    add(-6, "коротко под атаку у сетки")
            if speed is not None and speed >= 60:
                add(6, "быстро")
            if opp_attacked:
                add(-10, "соперник атаковал в ответ")
            if pressure:
                add(8, "соперник отбивал после стекла")
        if depth is None and len(notes) == 0:
            notes.append("мало данных о полёте мяча")
        inf["quality"] = int(max(0, min(100, round(q))))
        inf["quality_notes"] = notes
