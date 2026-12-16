"""Игроки: поза (YOLO11-pose), фильтр по корту, слежение за выбранным игроком.

Команда игрока определяется стороной сетки. Выбранного игрока ведём по непрерывности
позиции на корте и по «цветовому отпечатку» одежды (нужно при пересечениях с партнёром
и при смене сторон между геймами).
"""
from __future__ import annotations

from dataclasses import dataclass, field

import cv2
import numpy as np

from .court import COURT_L, COURT_W, NET_Y, Court

# COCO-17
NOSE, L_SH, R_SH, L_EL, R_EL, L_WR, R_WR, L_HIP, R_HIP, L_KN, R_KN, L_AN, R_AN = 0, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16


@dataclass(eq=False)
class Det:
    box: np.ndarray  # x1,y1,x2,y2 (пиксели)
    conf: float
    kpts: np.ndarray  # (17,3) x,y,conf
    foot_img: np.ndarray = field(default=None)  # точка опоры в кадре
    pos: np.ndarray = field(default=None)  # точка опоры на корте (м)
    hist: np.ndarray = field(default=None)


def foot_point(d: Det, frame_h: int) -> np.ndarray:
    """Точка опоры игрока: середина между лодыжками, иначе низ рамки."""
    k = d.kpts
    if k[L_AN, 2] > 0.4 and k[R_AN, 2] > 0.4:
        y = max(k[L_AN, 1], k[R_AN, 1])
        return np.array([(k[L_AN, 0] + k[R_AN, 0]) / 2, y + 0.02 * (d.box[3] - d.box[1])])
    x1, y1, x2, y2 = d.box
    if y2 >= frame_h - 3 and k[L_HIP, 2] > 0.4 and k[R_HIP, 2] > 0.4:
        # ноги обрезаны краем кадра: достраиваем по пропорциям тела (бедро ~ на половине роста)
        hip_y = (k[L_HIP, 1] + k[R_HIP, 1]) / 2
        sh_y = (k[L_SH, 1] + k[R_SH, 1]) / 2 if k[L_SH, 2] > 0.4 and k[R_SH, 2] > 0.4 else y1
        return np.array([(x1 + x2) / 2, hip_y + 1.6 * max(hip_y - sh_y, 1)])
    return np.array([(x1 + x2) / 2, y2])


def _color_hist(hsv: np.ndarray, floor_hsv: np.ndarray | None) -> np.ndarray | None:
    """28 бинов: 4 по яркости для ненасыщенных пикселей (белый/серый/чёрный) + 12x2 по тону."""
    px = hsv.reshape(-1, 3).astype(np.int16)
    if floor_hsv is not None:  # выкидываем пиксели цвета покрытия корта
        dh = np.abs(px[:, 0] - int(floor_hsv[0]))
        dh = np.minimum(dh, 180 - dh)
        floor = (dh < 12) & (np.abs(px[:, 1] - int(floor_hsv[1])) < 80) & (px[:, 1] > 60)
        px = px[~floor]
    if len(px) < 12:
        return None
    low = px[:, 1] < 55
    hist = np.zeros(28, np.float32)
    v = np.clip(px[low, 2] // 64, 0, 3)
    np.add.at(hist, v, 1)
    hb = np.clip(px[~low, 0] * 12 // 180, 0, 11)
    sb = (px[~low, 1] >= 150).astype(np.int16)
    np.add.at(hist, 4 + hb * 2 + sb, 1)
    return hist / hist.sum()


def torso_hist(frame: np.ndarray, d: Det, floor_hsv: np.ndarray | None = None) -> np.ndarray | None:
    """Отпечаток одежды: гистограмма футболки (плечи..бёдра) и шорт (бёдра..колени)."""
    x1, y1, x2, y2 = d.box.astype(int)
    h, w = y2 - y1, x2 - x1
    if h < 20 or w < 8:
        return None
    k = d.kpts
    Hf, Wf = frame.shape[:2]

    def y_of(a, b, frac):
        ya = k[a, 1] if k[a, 2] > 0.3 and k[b, 2] > 0.3 else None
        yb = k[b, 1] if ya is not None else None
        return (ya + (yb - ya) * frac) if ya is not None else None

    sh = (k[L_SH, 1] + k[R_SH, 1]) / 2 if min(k[L_SH, 2], k[R_SH, 2]) > 0.3 else y1 + 0.2 * h
    hp = (k[L_HIP, 1] + k[R_HIP, 1]) / 2 if min(k[L_HIP, 2], k[R_HIP, 2]) > 0.3 else y1 + 0.5 * h
    kn = (k[L_KN, 1] + k[R_KN, 1]) / 2 if min(k[L_KN, 2], k[R_KN, 2]) > 0.3 else y1 + 0.72 * h
    xa, xb = max(0, x1 + int(0.22 * w)), min(Wf, x2 - int(0.22 * w))
    parts = []
    for ya, yb in ((sh + 0.1 * (hp - sh), hp - 0.05 * (hp - sh)), (hp, hp + 0.6 * max(kn - hp, 1))):
        ya, yb = max(0, int(ya)), min(Hf, int(yb))
        crop = frame[ya:yb, xa:xb]
        if crop.size == 0:
            return None
        hist = _color_hist(cv2.cvtColor(crop, cv2.COLOR_BGR2HSV), floor_hsv)
        if hist is None:
            return None
        parts.append(hist)
    return np.concatenate(parts)


def floor_color(frame: np.ndarray, court: "Court") -> np.ndarray:
    """Медианный HSV покрытия корта по точкам сетки на полу."""
    pts = [(x, y) for x in np.linspace(1, 9, 9) for y in np.linspace(1, 19, 19)]
    img = court.to_image(pts).astype(int)
    Hf, Wf = frame.shape[:2]
    hsv = cv2.cvtColor(frame, cv2.COLOR_BGR2HSV)
    vals = [hsv[y, x] for x, y in img if 0 <= x < Wf and 0 <= y < Hf]
    return np.median(np.array(vals), axis=0) if vals else None


def hist_sim(a, b) -> float:
    if a is None or b is None:
        return 0.0
    return float(np.minimum(a, b).sum() / 2)  # пересечение (футболка + шорты), 0..1


def _iou(a: np.ndarray, b: np.ndarray) -> float:
    x1, y1 = max(a[0], b[0]), max(a[1], b[1])
    x2, y2 = min(a[2], b[2]), min(a[3], b[3])
    inter = max(0.0, x2 - x1) * max(0.0, y2 - y1)
    ua = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / ua if ua > 0 else 0.0


class PoseRunner:
    """YOLO11-pose по полному кадру + второй проход по увеличенной дальней половине корта.

    Дальние игроки с камеры за кортом бывают ростом 40–60 px: на полном кадре их легко потерять.
    """

    def __init__(self, model: str = "yolo11m-pose.pt", imgsz: int = 960, crop_imgsz: int = 640,
                 device: str = "cuda", batch: int = 8):
        from ultralytics import YOLO

        self.model = YOLO(model)
        self.imgsz = imgsz
        self.crop_imgsz = crop_imgsz
        self.device = 0 if device.startswith("cuda") else "cpu"
        self.quantize = 16 if device.startswith("cuda") else None
        self.batch = batch
        self.far_roi: tuple[int, int, int, int] | None = None

    def set_far_roi(self, court: Court, frame_w: int, frame_h: int):
        """Прямоугольник кадра, где стоят дальние игроки (дальняя половина + рост ~2.3 м)."""
        poly = court.to_image([(-0.5, NET_Y - 1.0), (COURT_W + 0.5, NET_Y - 1.0),
                               (COURT_W + 0.5, COURT_L + 0.3), (-0.5, COURT_L + 0.3)])
        x1, y1 = poly.min(0)
        x2, y2 = poly.max(0)
        ppm = court.pixels_per_meter_at((COURT_W / 2, COURT_L))
        y1 -= 2.4 * ppm
        x1, x2 = max(0, int(x1)), min(frame_w, int(x2))
        y1, y2 = max(0, int(y1)), min(frame_h, int(y2))
        # имеет смысл, только если область заметно меньше кадра
        if x2 - x1 > 40 and y2 - y1 > 40 and (x2 - x1) < 0.75 * frame_w:
            self.far_roi = (x1, y1, x2, y2)
            # увеличиваем фрагмент так, чтобы дальний игрок (~1.8 м) был ростом ~140 px
            factor = float(np.clip(140.0 / max(1.8 * ppm, 1.0), 1.0, 3.0))
            self.crop_imgsz = int(min(1920, max(640, round((x2 - x1) * factor / 32) * 32)))
        else:
            self.far_roi = None

    def _run(self, imgs, imgsz):
        # перебор алгоритмов cudnn (его включает детектор мяча) для YOLO на больших фрагментах
        # стоит минуты на каждую новую форму входа — здесь он не нужен
        import torch
        bench = torch.backends.cudnn.benchmark
        torch.backends.cudnn.benchmark = False
        try:
            return self._run_impl(imgs, imgsz)
        finally:
            torch.backends.cudnn.benchmark = bench

    def _run_impl(self, imgs, imgsz):
        res = self.model.predict(imgs, imgsz=imgsz, conf=0.25, iou=0.6, quantize=self.quantize,
                                 device=self.device, verbose=False, classes=[0])
        out = []
        for r in res:
            dets = []
            if r.boxes is not None and len(r.boxes):
                boxes = r.boxes.xyxy.cpu().numpy()
                confs = r.boxes.conf.cpu().numpy()
                kpts = r.keypoints.data.cpu().numpy() if r.keypoints is not None else np.zeros((len(boxes), 17, 3))
                for b, c, k in zip(boxes, confs, kpts):
                    dets.append(Det(box=b, conf=float(c), kpts=k))
            out.append(dets)
        return out

    def predict(self, frames: list[np.ndarray]) -> list[list[Det]]:
        full = self._run(frames, self.imgsz)
        if self.far_roi is None:
            return full
        x1, y1, x2, y2 = self.far_roi
        crops = [f[y1:y2, x1:x2] for f in frames]
        far = self._run(crops, self.crop_imgsz)
        off = np.array([x1, y1, x1, y1], dtype=np.float32)
        ch = y2 - y1
        merged = []
        for dets_full, dets_far in zip(full, far):
            # обрезанные краем фрагмента люди (верх ближних игроков у сетки) — не дальние игроки
            dets_far = [d for d in dets_far if d.box[3] < ch - 3 and d.conf >= 0.3]
            for d in dets_far:
                d.box = d.box + off
                d.kpts[:, 0] += x1
                d.kpts[:, 1] += y1
            # детекции с кропа точнее для мелких фигур: они заменяют пересекающиеся с полного кадра
            keep = [d for d in dets_full if all(_iou(d.box, e.box) < 0.4 for e in dets_far)]
            merged.append(keep + dets_far)
        return merged


def build_tracklets(frames_dets: list[list[Det]], fps: float, max_speed: float = 8.0,
                    max_gap_s: float = 0.5) -> list[dict]:
    """Короткие треки по непрерывности на корте + проверка цвета одежды (рвём трек при резкой смене)."""
    from scipy.optimize import linear_sum_assignment

    tracks: list[dict] = []
    active: list[int] = []
    max_gap = int(max_gap_s * fps)
    for f, dets in enumerate(frames_dets):
        active = [t for t in active if f - tracks[t]["last_f"] <= max_gap]
        if dets and active:
            C = np.full((len(active), len(dets)), 1e6)
            for a, ti in enumerate(active):
                tr = tracks[ti]
                gap = f - tr["last_f"]
                gate = max_speed * gap / fps + 0.35
                for b, d in enumerate(dets):
                    dist = float(np.hypot(*(d.pos - tr["last_pos"])))
                    if dist > gate:
                        continue
                    sim = hist_sim(d.hist, tr["app"]) if (d.hist is not None and tr["app"] is not None) else 0.6
                    if sim < 0.3:
                        continue
                    C[a, b] = dist / gate + (1 - sim)
            rows, cols = linear_sum_assignment(C)
            used = set()
            for a, b in zip(rows, cols):
                if C[a, b] >= 1e6:
                    continue
                tr = tracks[active[a]]
                d = dets[b]
                tr["frames"][f] = b
                tr["last_f"], tr["last_pos"] = f, d.pos.copy()
                if d.hist is not None:
                    tr["apps"].append(d.hist)
                    tr["app"] = d.hist if tr["app"] is None else (0.9 * tr["app"] + 0.1 * d.hist)
                used.add(b)
        else:
            used = set()
        for b, d in enumerate(dets):
            if b in used:
                continue
            tracks.append({"frames": {f: b}, "first_f": f, "last_f": f, "last_pos": d.pos.copy(), "first_pos": d.pos.copy(),
                           "app": d.hist, "apps": [d.hist] if d.hist is not None else []})
            active.append(len(tracks) - 1)
    for tr in tracks:
        tr["mean_app"] = np.median(np.stack(tr["apps"]), axis=0) if tr["apps"] else None
        fs = sorted(tr["frames"])
        tr["first_f"], tr["last_f"] = fs[0], fs[-1]
        tr["first_pos"] = frames_dets[fs[0]][tr["frames"][fs[0]]].pos
        tr["last_pos"] = frames_dets[fs[-1]][tr["frames"][fs[-1]]].pos
    return tracks


def identify_target(frames_dets: list[list[Det]], fps: float, seed_frame: int, seed_idx: int,
                    sim_thr: float = 0.5) -> list[int]:
    """Индекс выбранного игрока в каждом кадре (-1 — нет). Собираем треки, похожие на исходный."""
    n = len(frames_dets)
    tracks = build_tracklets(frames_dets, fps)
    seed = next(i for i, t in enumerate(tracks) if t["frames"].get(seed_frame) == seed_idx)
    template = tracks[seed]["mean_app"]
    selected = [seed]

    def feasible(cand: dict) -> bool:
        for si in selected:
            s = tracks[si]
            ov = min(s["last_f"], cand["last_f"]) - max(s["first_f"], cand["first_f"])
            if ov > 2:
                return False
        # скорость перехода к соседям по времени
        before = [tracks[i] for i in selected if tracks[i]["last_f"] < cand["first_f"]]
        after = [tracks[i] for i in selected if tracks[i]["first_f"] > cand["last_f"]]
        if before:
            b = max(before, key=lambda t: t["last_f"])
            dt = (cand["first_f"] - b["last_f"]) / fps
            if np.hypot(*(cand["first_pos"] - b["last_pos"])) > 7.0 * dt + 1.0:
                return False
        if after:
            a = min(after, key=lambda t: t["first_f"])
            dt = (a["first_f"] - cand["last_f"]) / fps
            if np.hypot(*(a["first_pos"] - cand["last_pos"])) > 7.0 * dt + 1.0:
                return False
        return True

    for _ in range(2):  # второй проход — с уточнённым шаблоном
        scored = []
        for i, t in enumerate(tracks):
            if i in selected or t["mean_app"] is None or template is None:
                continue
            sim = hist_sim(t["mean_app"], template)
            length = len(t["frames"])
            if sim >= sim_thr and length >= 3:
                scored.append((sim + min(length / (10 * fps), 0.1), i))
        for _, i in sorted(scored, reverse=True):
            if feasible(tracks[i]):
                selected.append(i)
        apps = [tracks[i]["mean_app"] * len(tracks[i]["frames"]) for i in selected if tracks[i]["mean_app"] is not None]
        if apps:
            template = np.sum(apps, axis=0) / sum(len(tracks[i]["frames"]) for i in selected if tracks[i]["mean_app"] is not None)

    result = [-1] * n
    for i in selected:
        for f, b in tracks[i]["frames"].items():
            result[f] = b
    return result


def wrist_of(kpts: np.ndarray, hand: str) -> np.ndarray:
    i = R_WR if hand == "right" else L_WR
    return kpts[i]


def body_scale(kpts: np.ndarray, box: np.ndarray) -> float:
    """Масштаб тела в пикселях (длина торса), чтобы нормировать скорости."""
    sh = kpts[[L_SH, R_SH]]
    hp = kpts[[L_HIP, R_HIP]]
    if sh[:, 2].min() > 0.3 and hp[:, 2].min() > 0.3:
        return float(max(np.linalg.norm(sh[:, :2].mean(0) - hp[:, :2].mean(0)), 5.0))
    return float(max((box[3] - box[1]) * 0.3, 5.0))
