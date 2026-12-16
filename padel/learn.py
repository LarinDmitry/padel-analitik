"""Дообучение на правках пользователя: тип удара.

Всё локально. Данные — уже разобранные видео в data/videos/{id}/ (кэш поз poses.pkl, result.json) и правки
пользователя edits.json. Метка удара = тип после правки, если удар проверен (✓ верно), исправлен или добавлен
вручную. Признаки — поза ударившего вокруг момента удара, полёт мяча, зона/глубина/скорость и тип, который
выдали правила (модель учится именно исправлять ошибки правил). Модель — градиентный бустинг scikit-learn
(обучается за секунды на ноутбуке), файл models/user/shot_type.pkl.
"""
from __future__ import annotations

import json
import pickle
import time
from pathlib import Path

import numpy as np

from .court import NET_Y, Court
from .players import L_WR, NOSE, R_WR, Det

ROOT = Path(__file__).resolve().parent.parent
MODEL_PATH = ROOT / "models" / "user" / "shot_type.pkl"
FEATURE_VERSION = 1
MIN_SAMPLES = 30
MIN_PROBA = 0.6  # модель заменяет тип от правил только при такой уверенности

ZONES = ("net", "mid", "back")
DIRS = ("parallel", "center", "cross")
AUTO_TYPES = ("serve", "forehand", "backhand", "volley_fh", "volley_bh", "lob", "bandeja", "vibora", "gancho",
              "smash", "smash_x3", "smash_x4", "smash_kick", "rulo", "bajada", "chiquita", "dejada", "other")


# ---------------------------------------------------------------- признаки
def _iou(a, b) -> float:
    x1, y1 = max(a[0], b[0]), max(a[1], b[1])
    x2, y2 = min(a[2], b[2]), min(a[3], b[3])
    inter = max(0.0, x2 - x1) * max(0.0, y2 - y1)
    ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / ua if ua > 0 else 0.0


def _follow(frames_dets: list[list[Det]], frame: int, box0, radius: int) -> dict[int, Det]:
    """Тот же человек в соседних кадрах: идём от кадра удара в обе стороны по максимальному IoU."""
    out: dict[int, Det] = {}
    n = len(frames_dets)
    for direction in (-1, 1):
        box = np.asarray(box0, float)
        for k in range(0, radius + 1):
            f = frame + direction * k
            if not 0 <= f < n:
                break
            best = max(frames_dets[f], key=lambda d: _iou(d.box, box), default=None)
            if best is None or _iou(best.box, box) < 0.3:
                continue
            out[f] = best
            box = best.box
    return out


def hit_features(frames_dets: list[list[Det]], ball: np.ndarray, frame: int, box0, fps: float, info: dict) -> np.ndarray:
    """Вектор признаков удара. ball — (N,2) пиксели (nan — нет мяча). info — поля удара."""
    s = fps / 30.0  # смещения в кадрах приводим к 30 к/с
    seq = _follow(frames_dets, frame, box0, int(round(10 * s)))
    d0 = seq.get(frame) or (min(seq.items(), key=lambda kv: abs(kv[0] - frame))[1] if seq else None)
    feats: list[float] = []
    if d0 is not None:
        x1, y1, x2, y2 = d0.box
        H = max(y2 - y1, 10.0)
        cx, cy = (x1 + x2) / 2, (y1 + y2) / 2
        k = d0.kpts
        for j in range(17):  # поза в момент удара относительно центра рамки, в ростах
            ok = k[j, 2] > 0.3
            feats += [(k[j, 0] - cx) / H if ok else np.nan, (k[j, 1] - cy) / H if ok else np.nan]
        # запястья: самая высокая точка относительно носа и скорость в окне ±0.33 с
        for wi in (R_WR, L_WR):
            rel, pts = [], []
            for f, d in sorted(seq.items()):
                kk = d.kpts
                if kk[wi, 2] > 0.3:
                    pts.append((f, kk[wi, 0], kk[wi, 1]))
                    if kk[NOSE, 2] > 0.3:
                        rel.append((kk[wi, 1] - kk[NOSE, 1]) / H)
            feats.append(min(rel) if rel else np.nan)
            if len(pts) >= 2:
                p = np.array(pts, float)
                v = np.hypot(np.diff(p[:, 1]), np.diff(p[:, 2])) / np.maximum(np.diff(p[:, 0]), 1) / H * s
                feats += [float(v.max()), float((p[-1, 1] - p[0, 1]) / H), float((p[-1, 2] - p[0, 2]) / H)]
            else:
                feats += [np.nan] * 3
    else:
        H, cx, cy = 100.0, np.nan, np.nan
        feats += [np.nan] * (34 + 8)
    # мяч относительно игрока: до и после удара
    for off in (-10, -6, -3, 0, 3, 6, 10, 15):
        f = frame + int(round(off * s))
        if 0 <= f < len(ball) and np.isfinite(ball[f, 0]) and np.isfinite(cx):
            feats += [(ball[f, 0] - cx) / H, (ball[f, 1] - cy) / H]
        else:
            feats += [np.nan, np.nan]
    # поля удара
    feats.append(1.0 if info.get("player") in ("p1", "p2") else 0.0)
    feats += [1.0 if info.get("zone") == z else 0.0 for z in ZONES]
    pos = info.get("pos")
    feats.append(abs(pos[1] - NET_Y) if pos else np.nan)
    feats.append(1.0 if info.get("after_wall") else 0.0)
    feats.append(info.get("depth_m") if info.get("depth_m") is not None else np.nan)
    feats.append(info.get("speed_kmh") if info.get("speed_kmh") is not None else np.nan)
    feats += [1.0 if info.get("direction") == z else 0.0 for z in DIRS]
    lnd = info.get("landing") or {}
    feats.append({"bounce": 2.0, "receiver": 1.0}.get(lnd.get("source"), 0.0))
    feats += [1.0 if info.get("auto_type") == t else 0.0 for t in AUTO_TYPES]
    return np.array(feats, dtype=np.float64)


# ---------------------------------------------------------------- сбор размеченных ударов
def _unpack(a: np.ndarray) -> list[Det]:
    return [Det(box=r[:4].astype(np.float64), conf=float(r[4]), kpts=r[5:].reshape(17, 3).astype(np.float64))
            for r in a]


def _label_sources(vdir: Path) -> list[Path]:
    """Текущие правки видео и архивные (сохраняются при повторном анализе в labels/<время>/)."""
    src = [vdir]
    if (vdir / "labels").exists():
        src += sorted(p for p in (vdir / "labels").iterdir() if p.is_dir())
    return src


def labeled_hits(vdir: Path) -> list[dict]:
    """Проверенные удары видео по всем источникам; одинаковые (t ± 0.2 с, тот же игрок) — один раз, новее важнее."""
    out: list[dict] = []
    for src in _label_sources(vdir):
        for lab in _labeled_hits_src(src):
            if not any(abs(o["t"] - lab["t"]) < 0.2 and o["player"] == lab["player"] for o in out):
                lab["src"] = src
                out.append(lab)
    return out


def _labeled_hits_src(vdir: Path) -> list[dict]:
    rp, ep = vdir / "result.json", vdir / "edits.json"
    if not rp.exists() or not ep.exists():
        return []
    res = json.loads(rp.read_text(encoding="utf-8"))
    ed = json.loads(ep.read_text(encoding="utf-8"))
    out = []
    he = ed.get("hits") or {}
    for h in res.get("hits", []):
        e = he.get(str(h["id"])) or {}
        if e.get("deleted"):
            continue
        changed = any(k in e for k in ("type", "player", "t"))
        if not (e.get("ok") or changed):
            continue
        out.append({"t": float(e.get("t", h["t"])), "player": e.get("player", h["player"]),
                    "type": e.get("type", h["type"]), "auto_type": h["type"], "hit": h,
                    "player_changed": "player" in e and e["player"] != h["player"]})
    for a in ed.get("added_hits") or []:
        if a.get("type") and a.get("t") is not None and a.get("player"):
            out.append({"t": float(a["t"]), "player": a["player"], "type": a["type"], "auto_type": None, "hit": None,
                        "player_changed": True})
    return out


def video_samples(vdir: Path) -> tuple[list[np.ndarray], list[str]]:
    pp = vdir / "poses.pkl"
    if not pp.exists():
        return [], []
    X, y = [], []
    with open(pp, "rb") as fh:
        raw = pickle.load(fh)
    frames_dets = [_unpack(a) for a in raw["persons"]]
    for src in _label_sources(vdir):
        labs = [lab for lab in labeled_hits(vdir) if lab["src"] == src]
        if labs:
            xs, ys = _samples(src, labs, frames_dets)
            X += xs
            y += ys
    return X, y


def _samples(src: Path, labs: list[dict], frames_dets: list[list[Det]]) -> tuple[list[np.ndarray], list[str]]:
    res = json.loads((src / "result.json").read_text(encoding="utf-8"))
    fps = float(res["video"]["fps"])
    n = len(frames_dets)
    ball = np.array([[np.nan, np.nan] if p is None else p for p in res["ball"]["px"]], float)
    tracks = res.get("tracks") or {}
    court = None
    cal = (res.get("settings") or {}).get("calibration") or {}
    if cal.get("points"):
        court = Court.from_points({k: tuple(v) for k, v in cal["points"].items()},
                                  (res["video"]["width"], res["video"]["height"]))
    X, y = [], []
    for lab in labs:
        f = min(max(int(round(lab["t"] * fps)), 0), n - 1)
        box = None
        role = lab["player"]
        if role in ("p1", "p2"):
            bx = (tracks.get(role) or {}).get("box") or []
            for k in sorted(range(f - 5, f + 6), key=lambda g: abs(g - f)):
                if 0 <= k < len(bx) and bx[k]:
                    box = bx[k]
                    break
        if box is None and frames_dets[f]:
            # соперник (или нет трека): авто-удар — ближайший к его позиции на корте; иначе — ближайший к мячу
            target = None
            h = lab["hit"]
            if h is not None and not lab["player_changed"] and court is not None and h.get("pos"):
                tp = np.array(h["pos"], float)
                target = min(frames_dets[f], key=lambda d: np.hypot(*(court.to_court(
                    np.array([[(d.box[0] + d.box[2]) / 2, d.box[3]]]))[0] - tp)))
            elif np.isfinite(ball[f, 0]):
                target = min(frames_dets[f], key=lambda d: np.hypot((d.box[0] + d.box[2]) / 2 - ball[f, 0],
                                                                   (d.box[1] + d.box[3]) / 2 - ball[f, 1]))
            box = target.box if target is not None else None
        if box is None:
            continue
        h = lab["hit"] or {}
        info = {**h, "player": role, "auto_type": lab["auto_type"]}
        X.append(hit_features(frames_dets, ball, f, box, fps, info))
        y.append(lab["type"])
    return X, y


# ---------------------------------------------------------------- обучение и применение
def summary(videos_dir: Path) -> dict:
    types: dict[str, int] = {}
    n = vids = 0
    for vd in sorted(p for p in videos_dir.iterdir() if p.is_dir()) if videos_dir.exists() else []:
        labs = labeled_hits(vd)
        if labs:
            vids += 1
            n += len(labs)
            for lab in labs:
                types[lab["type"]] = types.get(lab["type"], 0) + 1
    return {"hits": n, "videos": vids, "types": types}


def model_info() -> dict | None:
    if not MODEL_PATH.exists():
        return None
    with open(MODEL_PATH, "rb") as fh:
        m = pickle.load(fh)
    return {k: m[k] for k in ("trained_at", "n", "accuracy", "classes")}


def train(videos_dir: Path) -> dict:
    from sklearn.ensemble import HistGradientBoostingClassifier
    from sklearn.model_selection import StratifiedKFold, cross_val_score

    X, y = [], []
    for vd in sorted(p for p in videos_dir.iterdir() if p.is_dir()):
        xs, ys = video_samples(vd)
        X += xs
        y += ys
    if len(y) < MIN_SAMPLES:
        raise ValueError(f"Мало проверенных ударов: {len(y)} (нужно ≥ {MIN_SAMPLES})")
    X, y = np.stack(X), np.array(y)
    clf = HistGradientBoostingClassifier(max_iter=200, learning_rate=0.08, max_leaf_nodes=15,
                                         l2_regularization=1.0, min_samples_leaf=3, class_weight="balanced", random_state=0)
    counts = {c: int((y == c).sum()) for c in set(y)}
    # честная точность: перекрёстная проверка (редкие типы с 1–2 примерами sklearn допускает с предупреждением)
    import warnings

    acc = None
    if max(counts.values()) >= 3:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            acc = float(cross_val_score(clf, X, y, cv=StratifiedKFold(3, shuffle=True, random_state=0)).mean())
    clf.fit(X, y)
    m = {"model": clf, "classes": sorted(str(c) for c in counts), "n": int(len(y)), "accuracy": None if acc is None else round(acc, 3),
         "trained_at": time.strftime("%Y-%m-%d %H:%M"), "feature_version": FEATURE_VERSION}
    MODEL_PATH.parent.mkdir(parents=True, exist_ok=True)
    with open(MODEL_PATH.with_suffix(".tmp"), "wb") as fh:
        pickle.dump(m, fh)
    MODEL_PATH.with_suffix(".tmp").replace(MODEL_PATH)
    return {k: m[k] for k in ("trained_at", "n", "accuracy", "classes")}


def apply_model(hits, players, ball: np.ndarray, fps: float) -> int:
    """Уточнить типы ударов обученной моделью (если она есть). Возвращает число изменённых ударов."""
    if not MODEL_PATH.exists():
        return 0
    with open(MODEL_PATH, "rb") as fh:
        m = pickle.load(fh)
    if m.get("feature_version") != FEATURE_VERSION or not hits:
        return 0
    frames_dets = [fp.dets for fp in players]
    X = []
    for h in hits:
        inf = h.info
        info = {**inf, "player": h.role, "pos": [float(h.det.pos[0]), float(h.det.pos[1])],
                "auto_type": inf.get("type")}
        X.append(hit_features(frames_dets, ball, h.frame, h.det.box, fps, info))
    proba = m["model"].predict_proba(np.stack(X))
    classes = m["model"].classes_
    changed = 0
    for h, p in zip(hits, proba):
        j = int(np.argmax(p))
        if p[j] >= MIN_PROBA and classes[j] != h.info.get("type") and not h.info.get("is_serve"):
            h.info["rule_type"] = h.info.get("type")
            h.info["type"] = str(classes[j])
            h.info["type_source"] = "model"
            changed += 1
    return changed
