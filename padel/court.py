"""Геометрия корта для падела и перевод координат кадра в метры корта.

Система координат корта (метры), вид от камеры, стоящей за ближней задней стеной:
    x: 0 (левая боковая стена) .. 10 (правая боковая стена)
    y: 0 (ближняя задняя стена) .. 20 (дальняя задняя стена), сетка на y = 10
"""
from __future__ import annotations

from dataclasses import dataclass

import cv2
import numpy as np

COURT_W = 10.0
COURT_L = 20.0
NET_Y = 10.0
SERVICE_OFFSET = 6.95  # от сетки до линии подачи
NEAR_SERVICE_Y = NET_Y - SERVICE_OFFSET  # 3.05
FAR_SERVICE_Y = NET_Y + SERVICE_OFFSET  # 16.95

# Точки, которые пользователь может отметить на кадре. Достаточно любых 4+ (не на одной прямой).
KEYPOINTS: dict[str, tuple[float, float]] = {
    "near_left_corner": (0.0, 0.0),
    "near_right_corner": (COURT_W, 0.0),
    "near_service_left": (0.0, NEAR_SERVICE_Y),
    "near_service_center": (COURT_W / 2, NEAR_SERVICE_Y),
    "near_service_right": (COURT_W, NEAR_SERVICE_Y),
    "net_left": (0.0, NET_Y),
    "net_right": (COURT_W, NET_Y),
    "far_service_left": (0.0, FAR_SERVICE_Y),
    "far_service_center": (COURT_W / 2, FAR_SERVICE_Y),
    "far_service_right": (COURT_W, FAR_SERVICE_Y),
    "far_left_corner": (0.0, COURT_L),
    "far_right_corner": (COURT_W, COURT_L),
}

QUADRANTS = ("near_left", "near_right", "far_left", "far_right")


class Lens:
    """Однопараметрическая модель радиальной дисторсии (division model) вокруг центра кадра.

    undistort: p_u = c + (p_d - c) / (1 + lam * r^2),  r = |p_d - c| / norm
    """

    def __init__(self, w: int, h: int, lam: float = 0.0):
        self.c = np.array([w / 2, h / 2], dtype=np.float64)
        self.norm = float(np.hypot(w / 2, h / 2))
        self.lam = float(lam)

    def undistort(self, pts) -> np.ndarray:
        p = np.asarray(pts, dtype=np.float64).reshape(-1, 2)
        if self.lam == 0:
            return p
        d = (p - self.c) / self.norm
        r2 = (d ** 2).sum(1, keepdims=True)
        return self.c + d / (1 + self.lam * r2) * self.norm

    def distort(self, pts) -> np.ndarray:
        p = np.asarray(pts, dtype=np.float64).reshape(-1, 2)
        if self.lam == 0:
            return p
        u = (p - self.c) / self.norm
        ru = np.sqrt((u ** 2).sum(1, keepdims=True))
        # r_d / (1 + lam r_d^2) = r_u  ->  lam r_u r_d^2 - r_d + r_u = 0, берём меньший корень
        disc = np.clip(1 - 4 * self.lam * ru ** 2, 0, None)
        with np.errstate(divide="ignore", invalid="ignore"):
            rd = np.where(np.abs(self.lam * ru) > 1e-12, (1 - np.sqrt(disc)) / (2 * self.lam * ru), ru)
            scale = np.where(ru > 1e-12, rd / ru, 1.0)
        return self.c + u * scale * self.norm

    def to_dict(self):
        return {"cx": self.c[0], "cy": self.c[1], "norm": self.norm, "lambda": self.lam}


@dataclass
class Court:
    """Кадр -> корт (метры) и обратно, с учётом дисторсии объектива."""

    H: np.ndarray  # неискажённые пиксели -> корт
    H_inv: np.ndarray
    lens: "Lens"
    rms_px: float = 0.0

    @classmethod
    def from_points(cls, image_points: dict[str, tuple[float, float]], frame_size: tuple[int, int] | None = None,
                    fit_distortion: bool = True) -> "Court":
        names = [n for n in image_points if n in KEYPOINTS]
        if len(names) < 4:
            raise ValueError("Нужно отметить минимум 4 точки корта")
        src = np.array([image_points[n] for n in names], dtype=np.float64)
        dst = np.array([KEYPOINTS[n] for n in names], dtype=np.float64)
        if frame_size is None:
            frame_size = (int(src[:, 0].max() * 1.1) + 1, int(src[:, 1].max() * 1.1) + 1)
        w, h = frame_size

        def build(lam):
            lens = Lens(w, h, lam)
            und = lens.undistort(src)
            Hm, _ = cv2.findHomography(und, dst, 0)
            if Hm is None:
                return None, np.inf
            # ошибка в пикселях: корт -> кадр против кликов
            back = lens.distort(cv2.perspectiveTransform(dst.reshape(-1, 1, 2), np.linalg.inv(Hm)).reshape(-1, 2))
            err = float(np.sqrt(((back - src) ** 2).sum(1).mean()))
            return Hm, err

        best_lam, (Hm, err) = 0.0, build(0.0)
        if fit_distortion and len(names) >= 5:
            for lam in np.linspace(-0.6, 0.6, 121):
                H2, e2 = build(lam)
                if e2 < err - 1e-9:
                    best_lam, Hm, err = lam, H2, e2
            step = 0.01
            for _ in range(20):  # уточнение
                for lam in (best_lam - step, best_lam + step):
                    H2, e2 = build(lam)
                    if e2 < err - 1e-9:
                        best_lam, Hm, err = lam, H2, e2
                step /= 2
        if Hm is None:
            raise ValueError("Не удалось построить гомографию: точки на одной прямой?")
        return cls(H=Hm, H_inv=np.linalg.inv(Hm), lens=Lens(w, h, best_lam), rms_px=err)

    def to_court(self, pts) -> np.ndarray:
        """Пиксели (N,2) -> метры (N,2). Верно только для точек на полу."""
        p = np.asarray(pts, dtype=np.float64).reshape(-1, 2)
        if len(p) == 0:
            return np.zeros((0, 2))
        und = self.lens.undistort(p).reshape(-1, 1, 2)
        return cv2.perspectiveTransform(und, self.H).reshape(-1, 2)

    def to_image(self, pts) -> np.ndarray:
        p = np.asarray(pts, dtype=np.float64).reshape(-1, 1, 2)
        if len(p) == 0:
            return np.zeros((0, 2))
        und = cv2.perspectiveTransform(p, self.H_inv).reshape(-1, 2)
        return self.lens.distort(und)

    def court_lines_image(self, samples: int = 40) -> list[list[list[float]]]:
        """Линии корта в пикселях (полилинии, изогнутые с учётом дисторсии) — для превью калибровки."""
        segs = [
            ((0, 0), (COURT_W, 0)), ((COURT_W, 0), (COURT_W, COURT_L)), ((COURT_W, COURT_L), (0, COURT_L)),
            ((0, COURT_L), (0, 0)), ((0, NET_Y), (COURT_W, NET_Y)),
            ((0, NEAR_SERVICE_Y), (COURT_W, NEAR_SERVICE_Y)), ((0, FAR_SERVICE_Y), (COURT_W, FAR_SERVICE_Y)),
            ((COURT_W / 2, NEAR_SERVICE_Y), (COURT_W / 2, FAR_SERVICE_Y)),
        ]
        out = []
        for a, b in segs:
            t = np.linspace(0, 1, samples)[:, None]
            pts = np.array(a) * (1 - t) + np.array(b) * t
            img = self.to_image(pts)
            out.append([[round(float(x), 1), round(float(y), 1)] for x, y in img])
        return out

    def to_dict(self):
        return {"H": self.H.tolist(), "distortion": self.lens.to_dict(), "rms_px": round(self.rms_px, 2)}

    def pixels_per_meter_at(self, court_xy) -> float:
        """Сколько пикселей в метре (по горизонтали) в данной точке корта."""
        x, y = court_xy
        a, b = self.to_image([(x - 0.5, y), (x + 0.5, y)])
        return float(np.linalg.norm(a - b))


def side_of(y: float) -> str:
    return "near" if y < NET_Y else "far"


def quadrant_of(x: float, y: float) -> str:
    return f"{side_of(y)}_{'left' if x < COURT_W / 2 else 'right'}"


def zone_of(y: float) -> str:
    """Зона по расстоянию до сетки: net (атака), mid (ничейная), back (защита)."""
    d = abs(y - NET_Y)
    if d < 4.0:
        return "net"
    if d < 7.0:
        return "mid"
    return "back"


def inside_court(x: float, y: float, margin: float = 0.0) -> bool:
    return -margin <= x <= COURT_W + margin and -margin <= y <= COURT_L + margin
