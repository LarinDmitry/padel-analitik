"""Детекция мяча нейросетью WASB (HRNet, 3 кадра на вход -> 3 тепловые карты).

Модель и веса: https://github.com/nttcom/WASB-SBDT (MIT License, (c) 2023 NTT Communications).
Используются веса, обученные на теннисе: мяч для падела почти такой же.
"""
from __future__ import annotations

from pathlib import Path

import cv2
import numpy as np
import torch

from .models.hrnet import HRNet

INP_W, INP_H = 512, 288
FRAMES_IN = 3

_STAGE = lambda nb, ch, block="BASIC": {  # noqa: E731
    "NUM_MODULES": 1, "NUM_BRANCHES": len(ch), "BLOCK": block,
    "NUM_BLOCKS": nb, "NUM_CHANNELS": ch, "FUSE_METHOD": "SUM",
}
WASB_CFG = {
    "frames_in": FRAMES_IN,
    "frames_out": FRAMES_IN,
    "out_scales": [0],
    "MODEL": {
        "EXTRA": {
            "FINAL_CONV_KERNEL": 1,
            "PRETRAINED_LAYERS": ["*"],
            "STEM": {"INPLANES": 64, "STRIDES": [1, 1]},
            "STAGE1": _STAGE([1], [32], "BOTTLENECK"),
            "STAGE2": _STAGE([2, 2], [16, 32]),
            "STAGE3": _STAGE([2, 2, 2], [16, 32, 64]),
            "STAGE4": _STAGE([2, 2, 2, 2], [16, 32, 64, 128]),
            "DECONV": {"NUM_DECONVS": 0, "KERNEL_SIZE": [], "NUM_BASIC_BLOCKS": 2},
        },
        "INIT_WEIGHTS": True,
    },
}

class _Cfg(dict):
    """dict с доступом через точку (HRNet читает конфиг и так, и так)."""

    def __getattr__(self, k):
        v = self[k]
        return _Cfg(v) if isinstance(v, dict) else v


_MEAN = np.array([0.485, 0.456, 0.406], dtype=np.float32).reshape(3, 1, 1)
_STD = np.array([0.229, 0.224, 0.225], dtype=np.float32).reshape(3, 1, 1)


def _affine(w: int, h: int) -> tuple[np.ndarray, np.ndarray]:
    """Вписываем кадр в 512x288 с сохранением пропорций (как при обучении WASB)."""
    s = max(w, h) / INP_W
    tx = INP_W / 2 - (w / 2) / s
    ty = INP_H / 2 - (h / 2) / s
    fwd = np.array([[1 / s, 0, tx], [0, 1 / s, ty]], dtype=np.float32)
    inv = cv2.invertAffineTransform(fwd)
    return fwd, inv


class BallDetector:
    """Потоковый детектор. Окно из 3 кадров сдвигается на 1, тепловые карты кадра усредняются.

    Использование: begin(w, h) -> push(frame) для каждого кадра -> finish() -> массив (N, 3).
    """

    def __init__(self, weights: str | Path, device: str = "cuda", batch_size: int = 16, threshold: float = 0.25,
                 step: int = 3):
        model = HRNet(_Cfg(WASB_CFG))
        ckpt = torch.load(weights, map_location="cpu", weights_only=False)
        state = ckpt.get("model_state_dict", ckpt.get("state_dict", ckpt))
        state = {k.replace("module.", "", 1): v for k, v in state.items()}
        model.load_state_dict(state)
        self.device = device
        self.dtype = torch.float16 if device.startswith("cuda") else torch.float32
        self.model = model.to(device=device, dtype=self.dtype, memory_format=torch.channels_last).eval()
        torch.backends.cudnn.benchmark = True
        self.step = step  # 3 = окна без перекрытия (как в WASB), 1 = усреднение 3 предсказаний (медленнее)
        self.batch_size = batch_size
        self.threshold = threshold
        self.mean = torch.tensor(_MEAN, device=device, dtype=self.dtype)
        self.std = torch.tensor(_STD, device=device, dtype=self.dtype)

    # --- потоковый интерфейс ---
    def begin(self, w: int, h: int):
        self.fwd, self.inv = _affine(w, h)
        self.buf: dict[int, np.ndarray] = {}
        self.acc: dict[int, torch.Tensor] = {}
        self.cnt: dict[int, int] = {}
        self.pending: list[int] = []
        self.results: list[tuple[float, float, float]] = []
        self.n_read = 0
        self.next_out = 0

    def push(self, frame_bgr: np.ndarray):
        self.buf[self.n_read] = cv2.warpAffine(frame_bgr, self.fwd, (INP_W, INP_H), flags=cv2.INTER_LINEAR)
        self.n_read += 1
        s = self.n_read - FRAMES_IN
        if s >= 0 and s % self.step == 0:
            self.pending.append(s)
        if len(self.pending) >= self.batch_size:
            self._flush()

    def finish(self) -> np.ndarray:
        n = self.n_read
        # хвост: последнее окно, которое закрывает оставшиеся кадры (дополняем последним кадром)
        covered = (max(n - FRAMES_IN, -1) // self.step) * self.step + FRAMES_IN if n >= FRAMES_IN else 0
        if n > 0 and covered < n:
            s = n - FRAMES_IN if n >= FRAMES_IN else 0
            for k in range(n, s + FRAMES_IN):
                self.buf[k] = self.buf[n - 1]
            self.pending.append(s)
        self._flush(final=True)
        return np.array(self.results[:n], dtype=np.float32).reshape(-1, 3)

    def run(self, frames, frame_size: tuple[int, int]) -> np.ndarray:
        self.begin(*frame_size)
        for f in frames:
            self.push(f)
        return self.finish()

    def _flush(self, final: bool = False):
        L = FRAMES_IN
        if self.pending:
            starts = list(self.pending)
            self.pending.clear()
            first, last = starts[0], starts[-1] + L
            imgs = torch.from_numpy(np.stack([self.buf[f] for f in range(first, last)])).to(self.device)
            imgs = imgs.flip(-1).permute(0, 3, 1, 2).to(self.dtype).div_(255)  # BGR->RGB, NCHW
            imgs = (imgs - self.mean) / self.std
            idx = torch.tensor([[s - first + k for k in range(L)] for s in starts], device=self.device)
            xb = imgs[idx].flatten(1, 2).contiguous(memory_format=torch.channels_last)  # (B, 3*L, H, W)
            if xb.shape[0] < self.batch_size:
                # неполный пакет дополняем до полного: иначе cudnn.benchmark заново подбирает
                # алгоритмы под новую форму, а это минуты на «последнем кадре»
                pad = xb[-1:].expand(self.batch_size - xb.shape[0], *xb.shape[1:])
                xb = torch.cat([xb, pad]).contiguous(memory_format=torch.channels_last)
            with torch.no_grad():
                yb = self.model(xb)[0].float().sigmoid()
            for bi, s in enumerate(starts):
                for k in range(L):
                    f = s + k
                    self.acc[f] = self.acc[f] + yb[bi, k] if f in self.acc else yb[bi, k]
                    self.cnt[f] = self.cnt.get(f, 0) + 1
        limit = self.n_read if final else self.n_read - L - self.step + 1
        ready = []
        while self.next_out < limit and self.next_out in self.acc:
            f = self.next_out
            ready.append(self.acc.pop(f) / self.cnt.pop(f))
            self.buf.pop(f, None)
            self.next_out += 1
        if ready:
            self.results.extend(self._locate_batch(torch.stack(ready)))

    def _locate_batch(self, hms: torch.Tensor) -> list[tuple[float, float, float]]:
        """Пик тепловой карты + взвешенный центр в окне 9x9 вокруг пика (всё на GPU)."""
        n, H, W = hms.shape
        flat = hms.view(n, -1)
        mx, arg = flat.max(1)
        ys, xs = arg // W, arg % W
        r = 4
        pad = torch.nn.functional.pad(hms, (r, r, r, r))
        oy = torch.arange(-r, r + 1, device=hms.device)
        gy = (ys[:, None] + r + oy[None, :])  # (n, 9)
        gx = (xs[:, None] + r + oy[None, :])
        win = pad[torch.arange(n, device=hms.device)[:, None, None], gy[:, :, None], gx[:, None, :]]
        win = win * (win > self.threshold * 0.5)
        wsum = win.sum((1, 2)).clamp_min(1e-6)
        cy = (win.sum(2) * oy[None, :]).sum(1) / wsum + ys
        cx = (win.sum(1) * oy[None, :]).sum(1) / wsum + xs
        mx, cx, cy = mx.cpu().numpy(), cx.cpu().numpy(), cy.cpu().numpy()
        inv = self.inv
        out = []
        for m, x, y in zip(mx, cx, cy):
            # пик сохраняем всегда: порог применяется позже (clean_ball), чтобы его можно было менять без пересчёта
            if m < 0.08:
                out.append((np.nan, np.nan, float(m)))
            else:
                out.append((float(inv[0, 0] * x + inv[0, 1] * y + inv[0, 2]),
                            float(inv[1, 0] * x + inv[1, 1] * y + inv[1, 2]), float(m)))
        return out
