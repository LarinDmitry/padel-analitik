"""Генератор синтетического demo-result.json для фронтенда (только stdlib).

Запуск:  python web/demo/make_demo.py
Данные следуют docs/result-schema.md: ~10 минут, 30 fps, 1280x720, ~25 розыгрышей,
два игрока нашей пары (p1 «Дима», правша; p2 «Никита», левша).
"""
import json
import math
import os
import random

random.seed(7)

FPS = 30
DUR = 600.0
N = int(FPS * DUR)
W, H = 1280, 720
OUT = os.path.join(os.path.dirname(os.path.abspath(__file__)), "demo-result.json")


# ---------- гомография ----------
def solve(a, b):
    n = len(b)
    m = [row[:] + [b[i]] for i, row in enumerate(a)]
    for c in range(n):
        p = max(range(c, n), key=lambda r: abs(m[r][c]))
        m[c], m[p] = m[p], m[c]
        for r in range(n):
            if r != c:
                f = m[r][c] / m[c][c]
                for k in range(c, n + 1):
                    m[r][k] -= f * m[c][k]
    return [m[i][n] / m[i][i] for i in range(n)]


def homography(src, dst):
    a, b = [], []
    for (x, y), (u, v) in zip(src, dst):
        a.append([x, y, 1, 0, 0, 0, -u * x, -u * y]); b.append(u)
        a.append([0, 0, 0, x, y, 1, -v * x, -v * y]); b.append(v)
    h = solve(a, b) + [1.0]
    return [h[0:3], h[3:6], h[6:9]]


def inv3(m):
    (a, b, c), (d, e, f), (g, h, i) = m
    det = a * (e * i - f * h) - b * (d * i - f * g) + c * (d * h - e * g)
    r = [[(e * i - f * h), -(b * i - c * h), (b * f - c * e)],
         [-(d * i - f * g), (a * i - c * g), -(a * f - c * d)],
         [(d * h - e * g), -(a * h - b * g), (a * e - b * d)]]
    r = [[v / det for v in row] for row in r]
    s = r[2][2]
    return [[v / s for v in row] for row in r]


def apply(m, x, y):
    w = m[2][0] * x + m[2][1] * y + m[2][2]
    return ((m[0][0] * x + m[0][1] * y + m[0][2]) / w,
            (m[1][0] * x + m[1][1] * y + m[1][2]) / w)


# камера за задней стеклянной стенкой ближней половины, ~4 м высоты
M2P = homography([(0, 0), (10, 0), (0, 20), (10, 20)],
                 [(-170, 840), (1450, 840), (452, 212), (828, 212)])
P2M = inv3(M2P)

KEYPOINTS = {
    "near_left_corner": (0, 0), "near_right_corner": (10, 0),
    "near_service_left": (0, 3.05), "near_service_center": (5, 3.05), "near_service_right": (10, 3.05),
    "net_left": (0, 10), "net_right": (10, 10),
    "far_service_left": (0, 16.95), "far_service_center": (5, 16.95), "far_service_right": (10, 16.95),
    "far_left_corner": (0, 20), "far_right_corner": (10, 20),
}


def m_per_px_scale(x, y):
    """сколько пикселей в 1 м по горизонтали в точке корта"""
    a = apply(M2P, x - 0.5, y)
    b = apply(M2P, x + 0.5, y)
    return math.hypot(b[0] - a[0], b[1] - a[1])


def to_px(x, y, h=0.0):
    u, v = apply(M2P, x, y)
    return u, v - h * m_per_px_scale(x, y)


# ---------- модель розыгрышей ----------
ROLES = ["p1", "p2", "opp_l", "opp_r"]
TEAM = {"p1": "us", "p2": "us", "opp_l": "them", "opp_r": "them"}
BASE_X = {"p1": 2.6, "p2": 7.4, "opp_l": 2.6, "opp_r": 7.4}
PLAYERS = [{"key": "p1", "name": "Дима", "hand": "right", "selected": True},
           {"key": "p2", "name": "Никита", "hand": "left", "selected": True}]
SPEED = {"serve": (60, 80), "forehand": (50, 78), "backhand": (45, 70), "volley_fh": (40, 65),
         "volley_bh": (38, 60), "lob": (30, 45), "bandeja": (52, 68), "vibora": (62, 85),
         "smash": (80, 110), "bajada": (60, 80), "chiquita": (25, 40), "other": (35, 55)}
SIDE = {"serve": "forehand", "forehand": "forehand", "backhand": "backhand", "volley_fh": "forehand",
        "volley_bh": "backhand", "bandeja": "forehand", "vibora": "forehand", "smash": "forehand",
        "bajada": "forehand", "chiquita": None, "other": None}


def ypos(team, d):
    return 10 - d if team == "us" else 10 + d


def dist_of(team, y):
    return 10 - y if team == "us" else y - 10


def clamp(v, a, b):
    return max(a, min(b, v))


hits, rallies, bounces = [], [], []
keys = {r: [] for r in ROLES}  # (frame, x, y)


def key(role, frame, x, y):
    keys[role].append((frame, clamp(x, 0.3, 9.7), clamp(y, 0.2, 19.8)))


t = 9.0
hit_id = 0
rally_id = 0
while rally_id < 28 and t < DUR - 25:
    rally_id += 1
    game = (rally_id - 1) // 5
    server_team = "us" if game % 2 == 0 else "them"
    if server_team == "us":
        server = "p1" if game % 4 == 0 else "p2"
    else:
        server = "opp_l" if game % 4 == 1 else "opp_r"
    side_flag = rally_id % 2  # подача справа/слева
    # позиции перед подачей
    d = {r: 2.8 for r in ROLES}
    d[server] = 8.0
    for r in ROLES:
        if TEAM[r] != server_team:
            d[r] = 8.3
    x = {r: BASE_X[r] for r in ROLES}
    start_frame = int(t * FPS)
    for r in ROLES:
        key(r, start_frame - 40, x[r], ypos(TEAM[r], d[r]))
    receiver = None
    # сам розыгрыш
    n_target = random.choice([4, 5, 6, 7, 8, 9, 10, 11, 12, 14, 16, 19, 23])
    hitter = server
    frame = start_frame + 15
    incoming_lob = False
    incoming_after_wall = False
    rally_hits = []
    prev_hitter_pos = None
    end_kind = "unknown"
    winner = None
    reason = ""
    i = 0
    while True:
        team = TEAM[hitter]
        hd = d[hitter]
        last = i >= n_target - 1
        # тип удара
        if i == 0:
            typ = "serve"
        elif hd < 4.2:
            if incoming_lob:
                typ = random.choice(["smash", "vibora", "bandeja", "bandeja"])
            else:
                typ = "volley_fh" if (x[hitter] < 5) == (random.random() < 0.35) else "volley_bh"
                if hitter == "p1":
                    typ = random.choice(["volley_fh", "volley_bh", "volley_bh"])
        elif incoming_lob and hd < 7.5:
            typ = random.choice(["bandeja", "vibora", "bandeja"])
        else:
            r = random.random()
            opp_at_net = sum(1 for q in ROLES if TEAM[q] != team and d[q] < 4.2) >= 1
            if incoming_lob and incoming_after_wall and r < 0.3:
                typ = "bajada"
            elif opp_at_net and r < 0.45:
                typ = "lob"
            elif opp_at_net and r < 0.55:
                typ = "chiquita"
            elif r < 0.6:
                typ = "forehand" if x[hitter] > 3.5 or random.random() < 0.4 else "backhand"
            else:
                typ = "backhand" if x[hitter] < 6.5 else "forehand"
            if random.random() < 0.03:
                typ = "other"
        # направление и точка падения на стороне соперника
        opp_team = "them" if team == "us" else "us"
        if typ == "serve":
            direction = "cross"
            lx = 7.4 if (x[hitter] < 5) else 2.6
            ld = random.uniform(4.5, 6.6)
        else:
            rr = random.random()
            direction = "cross" if rr < 0.5 else ("parallel" if rr < 0.8 else "center")
            if direction == "center":
                lx = random.uniform(4.2, 5.8)
            else:
                same = direction == "parallel"
                left = (x[hitter] < 5) == same
                lx = random.uniform(1.0, 3.6) if left else random.uniform(6.4, 9.0)
            depth_rng = {"lob": (6.5, 9.6), "chiquita": (1.5, 4.0), "volley_fh": (4.0, 8.5),
                         "volley_bh": (3.5, 8.0), "smash": (6.5, 9.5), "vibora": (6.0, 9.2),
                         "bandeja": (6.0, 9.3), "bajada": (5.5, 9.0)}.get(typ, (5.0, 9.4))
            if hitter == "p1" and typ == "lob":
                depth_rng = (5.5, 9.2)  # свечи у «нашего» игрока коротковаты — для рекомендаций
            ld = random.uniform(*depth_rng)
        ly = ypos(opp_team, ld)
        spd = random.uniform(*SPEED[typ])
        is_error = last and random.random() < 0.58
        is_winner = last and not is_error
        in_court = True
        bounce = None
        if is_error:
            kind = random.choice(["net", "out", "out", "net"])
            if kind == "net":
                reason = "мяч в сетке"
                ly = ypos(team, 0.3)
                in_court = False
            else:
                reason = "аут: мяч ушёл за пределы корта"
                ld = random.uniform(10.2, 11.5)
                ly = ypos(opp_team, ld)
                in_court = False
        # время полёта
        hx, hy = x[hitter], ypos(team, d[hitter])
        dist = math.hypot(lx - hx, ly - hy)
        flight = dist / (spd / 3.6)
        if typ == "lob":
            flight *= 1.9
        bframe = frame + max(6, int(flight * FPS))
        # следующий игрок
        cands = [q for q in ROLES if TEAM[q] == opp_team]
        nxt = min(cands, key=lambda q: abs(x[q] - lx) + random.uniform(0, 1.5))
        if i + 1 >= n_target - 1 and opp_team == "us" and random.random() < 0.65:
            nxt = "p1" if random.random() < 0.55 else "p2"  # чаще завершает розыгрыш наша пара — больше данных для демо
        volley_next = (not last) and d[nxt] < 4.2 and typ not in ("lob", "serve") and random.random() < 0.8
        if not is_error and not volley_next:
            bounce = {"frame": bframe, "pos": [round(lx, 2), round(ly, 2)], "in_court": in_court}
        elif is_error and reason.startswith("аут"):
            bounce = {"frame": bframe, "pos": [round(lx, 2), round(ly, 2)], "in_court": False}
        depth_m = round(ld, 1) if bounce and in_court else None
        hitter_dist = dist_of(team, hy)
        zone = "net" if hitter_dist < 4 else ("mid" if hitter_dist <= 7 else "back")
        quality = None
        notes = []
        if hitter in ("p1", "p2"):
            q = 55 if hitter == "p1" else 60
            if depth_m is not None:
                if typ in ("lob", "forehand", "backhand", "bandeja", "vibora", "smash", "bajada", "serve"):
                    q += (depth_m - 6.5) * 7
                    notes.append("глубоко" if depth_m >= 8 else ("коротко" if depth_m < 6 else "средняя глубина"))
                elif typ == "chiquita":
                    q += (3.5 - depth_m) * 8
                    notes.append("низко к ногам" if depth_m < 3 else "высоковато")
            q += (spd - sum(SPEED[typ]) / 2) * 0.6
            if spd >= SPEED[typ][1] - 6:
                notes.append("быстро")
            if direction == "parallel" and typ != "serve":
                q += 4
                notes.append("по линии")
            if is_error:
                q = random.uniform(8, 25)
                notes = ["ошибка"]
            elif is_winner:
                q = max(q, random.uniform(82, 96))
                notes.append("виннер")
            quality = int(clamp(q + random.gauss(0, 6), 0, 100))
        hit = {
            "id": hit_id, "frame": frame, "t": round(frame / FPS, 2),
            "player": hitter if hitter in ("p1", "p2") else "opp",
            "team": team,
            "pos": [round(hx, 2), round(hy, 2)],
            "zone": zone, "type": typ,
            "side": SIDE.get(typ, random.choice(["forehand", "backhand"])) if typ != "lob" else random.choice(["forehand", "backhand"]),
            "after_wall": bool(incoming_after_wall and typ not in ("volley_fh", "volley_bh", "smash", "vibora", "serve")),
            "is_return": i == 1,
            "bounce": bounce,
            "direction": direction if bounce else None,
            "depth_m": depth_m,
            "speed_kmh": int(spd) if random.random() > 0.08 else None,
            "quality": quality,
            "quality_notes": notes if hitter in ("p1", "p2") else [],
            "outcome": "error" if is_error else ("winner" if is_winner else "in_play"),
            "rally": rally_id,
            "conf": round(random.uniform(0.62, 0.98), 2),
        }
        hits.append(hit)
        rally_hits.append(hit_id)
        if bounce:
            bounces.append({"frame": bounce["frame"], "t": round(bounce["frame"] / FPS, 2),
                            "pos": bounce["pos"], "side": "near" if bounce["pos"][1] < 10 else "far",
                            "in_court": bounce["in_court"]})
        hit_id += 1
        # ключевые кадры игроков на момент удара
        for q in ROLES:
            key(q, frame, x[q], ypos(TEAM[q], d[q]))
        if last:
            if is_error:
                winner = opp_team
                end_kind = "error"
            else:
                winner = team
                end_kind = "winner"
                reason = random.choice(["мяч не вернули после удара", "два отскока на стороне соперника",
                                        "мяч ушёл в стекло и не был отбит"])
            end_frame = bframe + int(FPS * 1.2)
            break
        # тактика: после свечи атакующая команда идёт к сетке, другая назад
        if typ == "lob" and ld > 7:
            for q in ROLES:
                d[q] = random.uniform(2.3, 3.4) if TEAM[q] == team else random.uniform(7.8, 9.2)
        elif typ in ("smash", "vibora", "bandeja", "volley_fh", "volley_bh"):
            for q in ROLES:
                if TEAM[q] == team:
                    d[q] = random.uniform(2.4, 4.6) if typ != "bandeja" else random.uniform(3.5, 5.5)
        elif typ == "serve":
            d[hitter] = random.uniform(2.6, 3.4)  # подающий выходит к сетке
        elif typ == "chiquita":
            for q in ROLES:
                if TEAM[q] == team:
                    d[q] = random.uniform(3.0, 5.0)
        elif random.random() < 0.25:
            for q in ROLES:
                if TEAM[q] == team:
                    d[q] = clamp(d[q] + random.uniform(-2.5, 1.0), 2.3, 9.2)
        # ответный игрок перемещается к мячу
        incoming_lob = typ == "lob"
        if volley_next:
            x[nxt] = clamp(lx + random.uniform(-0.6, 0.6), 0.6, 9.4)
            incoming_after_wall = False
            nframe = bframe - max(3, int(flight * FPS * 0.3))
        else:
            back = ld + random.uniform(0.6, 1.8)
            incoming_after_wall = back > 9.0
            d[nxt] = clamp(back, 2.0, 9.6)
            if incoming_lob and random.random() < 0.45 and not incoming_after_wall:
                d[nxt] = clamp(ld - 0.5, 4.0, 7.2)  # играет свечу с лёта (бандеха/вибора)
            x[nxt] = clamp(lx + random.uniform(-0.5, 0.5), 0.6, 9.4)
            nframe = bframe + int(FPS * (random.uniform(0.3, 0.55) + (0.5 if incoming_after_wall else 0)))
        # партнёр смещается синхронно (одна линия)
        mate = [q for q in ROLES if TEAM[q] == opp_team and q != nxt][0]
        if random.random() < 0.75:
            d[mate] = clamp(d[nxt] + random.uniform(-1.0, 1.0), 2.3, 9.3)
        x[mate] = clamp(BASE_X[mate] + (x[nxt] - BASE_X[nxt]) * 0.4, 1.0, 9.0)
        frame = max(nframe, frame + 12)
        if i == 0:
            receiver = nxt
        hitter = nxt
        i += 1

    ender = rally_hits[-1]
    wconf = round(random.uniform(0.45, 0.97), 2)
    if rally_id in (7, 19):  # пара «не определено»
        winner, end_kind, wconf, reason = None, "unknown", 0.2, "не удалось определить конец розыгрыша"
    rallies.append({
        "id": rally_id, "start_frame": start_frame, "end_frame": end_frame,
        "start": round(start_frame / FPS, 2), "end": round(end_frame / FPS, 2),
        "hits": rally_hits, "server_team": server_team,
        "winner": winner, "winner_conf": wconf, "end_kind": end_kind,
        "ender_hit": ender, "reason": reason,
    })
    # после розыгрыша игроки расходятся
    for q in ROLES:
        key(q, end_frame + 30, BASE_X[q] + random.uniform(-1, 1), ypos(TEAM[q], random.uniform(5, 8.5)))
    t = end_frame / FPS + random.uniform(4, 8)

# финальные ключевые кадры
for q in ROLES:
    key(q, N + 10, BASE_X[q], ypos(TEAM[q], 6))
    keys[q].sort()


def interp(role, f):
    ks = keys[role]
    lo, hi = 0, len(ks) - 1
    if f <= ks[0][0]:
        return ks[0][1], ks[0][2]
    while hi - lo > 1:
        mid = (lo + hi) // 2
        if ks[mid][0] <= f:
            lo = mid
        else:
            hi = mid
    a, b = ks[lo], ks[hi]
    span = max(1, b[0] - a[0])
    u = (f - a[0]) / span
    u = u * u * (3 - 2 * u)
    ph = hash(role) % 100
    jx = 0.08 * math.sin(f / 11.0 + ph) + 0.05 * math.sin(f / 4.3 + ph)
    jy = 0.08 * math.cos(f / 13.0 + ph)
    return a[1] + (b[1] - a[1]) * u + jx, a[2] + (b[2] - a[2]) * u + jy


# ---------- дорожка выбранного игрока ----------
def make_track(role, seed):
    rnd = random.Random(seed)
    occl = set()
    for _ in range(14):
        st = rnd.randint(0, N - 60)
        for f in range(st, st + rnd.randint(8, 45)):
            occl.add(f)
    box, pos = [], []
    for f in range(N):
        if f in occl:
            box.append(None); pos.append(None); continue
        px_, py_ = interp(role, f)
        u, v = to_px(px_, py_)
        s = m_per_px_scale(px_, py_)
        hgt = 1.8 * s
        wdt = 0.55 * hgt
        box.append([int(u - wdt / 2), int(v - hgt), int(u + wdt / 2), int(v + 4)])
        pos.append([round(px_, 2), round(py_, 2)])
    return {"box": box, "pos": pos}


tracks = {"p1": make_track("p1", 11), "p2": make_track("p2", 23)}

STEP = 5
pframes = []
for f in range(0, N, STEP):
    row = []
    for q in ROLES:
        if q == "p2" and (f // 150) % 23 == 5:
            continue
        px_, py_ = interp(q, f)
        role = q if q in ("p1", "p2") else "opp"
        row.append({"pos": [round(px_, 2), round(py_, 2)], "role": role})
    pframes.append(row)

# ---------- мяч ----------
ball = [None] * N
hit_by_id = {h["id"]: h for h in hits}
for r in rallies:
    hs = [hit_by_id[i] for i in r["hits"]]
    for k, h in enumerate(hs):
        f0 = h["frame"]
        f1 = hs[k + 1]["frame"] if k + 1 < len(hs) else min(r["end_frame"], f0 + 60)
        sx, sy = h["pos"]
        start_h = 2.4 if h["type"] in ("serve", "smash", "vibora", "bandeja") else 0.9
        if h["bounce"]:
            bx, by = h["bounce"]["pos"]
            fb = h["bounce"]["frame"]
        else:
            nx = hs[k + 1]["pos"] if k + 1 < len(hs) else [sx, 10]
            bx, by = nx
            fb = f1
        peak = 6.5 if h["type"] == "lob" else (1.2 if h["type"] in ("smash", "vibora") else 1.6)
        nxt_pos = hs[k + 1]["pos"] if k + 1 < len(hs) else [bx, by]
        for f in range(f0, min(f1, N)):
            if random.random() < 0.15:
                continue
            if f <= fb:
                u = (f - f0) / max(1, fb - f0)
                gx, gy = sx + (bx - sx) * u, sy + (by - sy) * u
                hh = start_h * (1 - u) + 4 * peak * u * (1 - u)
                if not h["bounce"]:
                    hh = start_h * (1 - u) + 1.0 * u + 4 * peak * u * (1 - u)
            else:
                u = (f - fb) / max(1, f1 - fb)
                gx, gy = bx + (nxt_pos[0] - bx) * u, by + (nxt_pos[1] - by) * u
                hh = 4 * 1.4 * u * (1 - u) + 0.8 * u
            px_, py_ = to_px(gx, gy, hh)
            if -20 < px_ < W + 20 and -20 < py_ < H + 20:
                ball[f] = [int(px_), int(py_)]

calib = {name: [round(c, 1) for c in apply(M2P, *xy)] for name, xy in KEYPOINTS.items()
         if 0 <= apply(M2P, *xy)[0] <= W and 0 <= apply(M2P, *xy)[1] <= H}
t0 = 12.0
for pl in PLAYERS:
    bx = tracks[pl["key"]]["box"]
    tp = bx[int(t0 * FPS)] or bx[int(t0 * FPS) + 50]
    pl["t"] = t0
    pl["point"] = [(tp[0] + tp[2]) // 2, (tp[1] + tp[3]) // 2]
    pl["quadrant"] = "near_left" if pl["key"] == "p1" else "near_right"

result = {
    "version": 1,
    "video": {"id": "demo", "name": "demo-match.mp4", "fps": FPS, "frames": N, "width": W,
              "height": H, "duration": DUR},
    "settings": {"calibration": {"points": calib}, "players": PLAYERS},
    "court": {"H": [[round(v, 8) for v in row] for row in P2M]},
    "tracks": tracks,
    "players": {"step": STEP, "frames": pframes},
    "ball": {"px": ball},
    "hits": hits,
    "bounces": bounces,
    "rallies": rallies,
    "edits": {"rallies": {}, "hits": {}},
}

with open(OUT, "w", encoding="utf-8") as fh:
    json.dump(result, fh, ensure_ascii=False, separators=(",", ":"))
print("rallies", len(rallies), "hits", len(hits), "p1 hits", sum(1 for h in hits if h["player"] == "p1"),
      "p2 hits", sum(1 for h in hits if h["player"] == "p2"), "size KB", os.path.getsize(OUT) // 1024)
