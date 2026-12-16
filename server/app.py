"""Локальный сервер: API для веб-интерфейса + раздача статики из web/."""
from __future__ import annotations

import json
import queue
import shutil
import subprocess
import threading
import time
import traceback
import uuid
from pathlib import Path

import cv2
from fastapi import FastAPI, HTTPException, Request, UploadFile
from fastapi.responses import FileResponse, JSONResponse, Response
from fastapi.staticfiles import StaticFiles

from padel.court import Court
from padel.pipeline import ROOT, analyze, read_frame, video_meta

DATA = ROOT / "data" / "videos"
DATA.mkdir(parents=True, exist_ok=True)
WEB = ROOT / "web"

app = FastAPI(title="Padel Analytics")
_status: dict[str, dict] = {}
_jobs: "queue.Queue[tuple[str, dict]]" = queue.Queue()
_stop: dict[str, threading.Event] = {}
_lock = threading.Lock()


def _vdir(vid: str) -> Path:
    d = DATA / vid
    if not vid.isalnum() or not d.is_dir():
        raise HTTPException(404, "Видео не найдено")
    return d


def _info(vid: str) -> dict:
    return json.loads((_vdir(vid) / "info.json").read_text(encoding="utf-8"))


def _source(vid: str) -> Path:
    d = _vdir(vid)
    return next(p for p in d.iterdir() if p.name.startswith("source."))


def _set_status(vid: str, **kw):
    with _lock:
        st = _status.setdefault(vid, {"status": "idle", "stage": "", "progress": 0.0, "eta_sec": None, "error": None})
        st.update(kw)


def _get_status(vid: str) -> dict:
    with _lock:
        if vid in _status:
            return dict(_status[vid])
    has = (_vdir(vid) / "result.json").exists()
    return {"status": "done" if has else "idle", "stage": "", "progress": 1.0 if has else 0.0, "eta_sec": None, "error": None}


# ---------------------------------------------------------------- фоновая очередь (одна видеокарта — одна задача)
def _worker():
    while True:
        vid, settings = _jobs.get()
        try:
            _set_status(vid, status="running", stage="Старт", progress=0.0, error=None)

            def prog(stage, p, eta):
                _set_status(vid, stage=stage, progress=round(float(p), 4), eta_sec=None if eta is None else round(eta))

            d = DATA / vid
            ev = _stop.setdefault(vid, threading.Event())
            old_res = old_ed = None
            if (d / "edits.json").exists() and (d / "result.json").exists():
                # правки не теряем: архив (для обучения) + перенос на новый результат по времени
                old_res = json.loads((d / "result.json").read_text(encoding="utf-8"))
                old_ed = json.loads((d / "edits.json").read_text(encoding="utf-8"))
                arch = d / "labels" / time.strftime("%Y%m%d-%H%M%S")
                arch.mkdir(parents=True, exist_ok=True)
                shutil.copy2(d / "result.json", arch / "result.json")
                shutil.copy2(d / "edits.json", arch / "edits.json")
            res = analyze(_source(vid), d, settings, prog, should_stop=ev.is_set)
            if old_ed is not None:
                carried = carry_edits(old_res, old_ed, res)
                (d / "edits.json").write_text(json.dumps(carried, ensure_ascii=False), encoding="utf-8")
            part = res.get("partial")
            stage = f"Остановлено: разобрано {part['analyzed_sec'] / 60:.1f} мин" if part else "Готово"
            _set_status(vid, status="done", stage=stage, progress=1.0, eta_sec=0)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            _set_status(vid, status="error", error=str(e) or e.__class__.__name__)
        finally:
            _stop.pop(vid, None)
            _jobs.task_done()


def carry_edits(old: dict, ed: dict, new: dict) -> dict:
    """Перенос правок на новый результат: розыгрыши — по наибольшему пересечению по времени,
    удары — ближайший по времени (≤ 0.3 с, тот же игрок предпочтительнее); добавленные — как есть."""
    out = {"rallies": {}, "hits": {}, "added_hits": list(ed.get("added_hits") or [])}
    orl, nrl = old.get("rallies", []), new.get("rallies", [])
    for k, e in (ed.get("rallies") or {}).items():
        i = int(k)
        if i >= len(orl):
            continue
        a0, a1 = orl[i]["start"], orl[i]["end"]
        best, bo = None, 0.0
        for j, r in enumerate(nrl):
            ov = min(a1, r["end"]) - max(a0, r["start"])
            if ov > bo:
                best, bo = j, ov
        if best is not None and str(best) not in out["rallies"]:
            out["rallies"][str(best)] = e
    oh = {h["id"]: h for h in old.get("hits", [])}
    used = set()
    for k, e in (ed.get("hits") or {}).items():
        h = oh.get(int(k))
        if h is None:
            continue
        cands = [n for n in new.get("hits", []) if abs(n["t"] - h["t"]) <= 0.3 and n["id"] not in used]
        if not cands:
            if not e.get("deleted") and (e.get("type") or e.get("ok")):
                # удар пропал в новом анализе — сохраняем как добавленный вручную
                out["added_hits"].append({"uid": f"c{h['id']}", "t": e.get("t", h["t"]),
                                          "player": e.get("player", h["player"]), "type": e.get("type", h["type"]),
                                          "zone": e.get("zone", h.get("zone")), "to": e.get("to")})
            continue
        n = min(cands, key=lambda c: (c["player"] != h["player"], abs(c["t"] - h["t"])))
        used.add(n["id"])
        out["hits"][str(n["id"])] = e
    return out


threading.Thread(target=_worker, daemon=True).start()


def _make_proxy(vid: str):
    """Браузер играет H.264 в mp4. Остальное (HEVC, mov, avi...) перекодируем в фоне."""
    src = _source(vid)
    d = src.parent
    try:
        codec = subprocess.run(["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=codec_name",
                                "-of", "csv=p=0", str(src)], capture_output=True, text=True, timeout=60).stdout.strip()
    except Exception:  # noqa: BLE001
        return
    if codec == "h264" and src.suffix.lower() in (".mp4", ".m4v"):
        return
    out = d / "proxy.tmp.mp4"
    for enc in (["-c:v", "h264_nvenc", "-preset", "p4", "-cq", "26"], ["-c:v", "libx264", "-preset", "veryfast", "-crf", "24"]):
        cmd = ["ffmpeg", "-y", "-v", "error", "-i", str(src), *enc, "-vf", "scale=-2:'min(720,ih)'",
               "-c:a", "aac", "-movflags", "+faststart", str(out)]
        if subprocess.run(cmd, capture_output=True).returncode == 0:
            out.replace(d / "proxy.mp4")
            return


# ---------------------------------------------------------------- API
@app.get("/api/health")
def health():
    import torch

    gpu = torch.cuda.get_device_name(0) if torch.cuda.is_available() else None
    return {"ok": True, "gpu": gpu}


# ---------------------------------------------------------------- дообучение на правках (локально, CPU)
_train = {"status": "idle", "error": None}


@app.get("/api/training")
def training_info():
    from padel import learn

    return {"labeled": learn.summary(DATA), "model": learn.model_info(), "min_samples": learn.MIN_SAMPLES,
            **_train}


@app.post("/api/training/train")
def training_start():
    from padel import learn

    if _train["status"] == "running":
        raise HTTPException(409, "Обучение уже идёт")
    if learn.summary(DATA)["hits"] < learn.MIN_SAMPLES:
        raise HTTPException(400, f"Нужно ≥ {learn.MIN_SAMPLES} проверенных ударов")

    def job():
        try:
            learn.train(DATA)
            _train.update(status="idle", error=None)
        except Exception as e:  # noqa: BLE001
            traceback.print_exc()
            _train.update(status="error", error=str(e))

    _train.update(status="running", error=None)
    threading.Thread(target=job, daemon=True).start()
    return {"ok": True}


@app.get("/api/videos")
def list_videos():
    out = []
    for d in sorted(DATA.iterdir(), key=lambda p: p.stat().st_mtime, reverse=True):
        if not (d / "info.json").exists():
            continue
        info = json.loads((d / "info.json").read_text(encoding="utf-8"))
        st = _get_status(d.name)
        out.append({**info, "status": st["status"], "has_result": (d / "result.json").exists()})
    return out


@app.post("/api/videos")
async def upload(file: UploadFile):
    vid = uuid.uuid4().hex[:12]
    d = DATA / vid
    d.mkdir(parents=True)
    ext = (Path(file.filename or "video.mp4").suffix or ".mp4").lower()
    src = d / f"source{ext}"
    with open(src, "wb") as fh:
        while chunk := await file.read(8 << 20):
            fh.write(chunk)
    try:
        meta = video_meta(src)
    except Exception as e:  # noqa: BLE001
        shutil.rmtree(d, ignore_errors=True)
        raise HTTPException(400, f"Не удалось прочитать видео: {e}")
    info = {"id": vid, "name": file.filename, "created": time.strftime("%Y-%m-%d %H:%M"), **meta}
    (d / "info.json").write_text(json.dumps(info, ensure_ascii=False), encoding="utf-8")
    threading.Thread(target=_make_proxy, args=(vid,), daemon=True).start()
    return info


@app.delete("/api/videos/{vid}")
def delete(vid: str):
    d = _vdir(vid)
    if _get_status(vid)["status"] in ("queued", "running"):
        raise HTTPException(409, "Анализ ещё идёт")
    shutil.rmtree(d, ignore_errors=True)
    _status.pop(vid, None)
    return {"ok": True}


@app.get("/api/videos/{vid}/frame")
def frame(vid: str, t: float = 0.0):
    f = read_frame(_source(vid), t)
    if f is None:
        raise HTTPException(404, "Кадр не найден")
    ok, buf = cv2.imencode(".jpg", f, [cv2.IMWRITE_JPEG_QUALITY, 90])
    return Response(buf.tobytes(), media_type="image/jpeg", headers={"Cache-Control": "max-age=3600"})


@app.get("/api/videos/{vid}/video")
def video(vid: str):
    d = _vdir(vid)
    p = d / "proxy.mp4"
    if not p.exists():
        p = _source(vid)
    return FileResponse(p, media_type="video/mp4")


@app.post("/api/videos/{vid}/calibrate")
async def calibrate(vid: str, request: Request):
    body = await request.json()
    info = _info(vid)
    try:
        pts = {k: tuple(v) for k, v in (body.get("points") or {}).items()}
        court = Court.from_points(pts, (info["width"], info["height"]))
    except Exception as e:  # noqa: BLE001
        return {"ok": False, "error": str(e)}
    return {"ok": True, "rms_px": round(court.rms_px, 2), "distortion": round(court.lens.lam, 4),
            "lines": court.court_lines_image()}


@app.post("/api/videos/{vid}/analyze")
async def start(vid: str, request: Request):
    body = await request.json()
    info = _info(vid)
    pts = (body.get("calibration") or {}).get("points") or {}
    try:
        Court.from_points({k: tuple(v) for k, v in pts.items()}, (info["width"], info["height"]))
    except Exception as e:  # noqa: BLE001
        raise HTTPException(400, f"Калибровка: {e}")
    if _get_status(vid)["status"] in ("queued", "running"):
        raise HTTPException(409, "Анализ уже идёт")
    settings = {**body, "video_name": info["name"], "video_id": vid}
    (_vdir(vid) / "settings.json").write_text(json.dumps(settings, ensure_ascii=False), encoding="utf-8")
    _set_status(vid, status="queued", stage="В очереди", progress=0.0, eta_sec=None, error=None)
    _stop[vid] = threading.Event()
    _jobs.put((vid, settings))
    return {"ok": True}


@app.post("/api/videos/{vid}/stop")
def stop(vid: str):
    """Остановить анализ и построить отчёт по уже разобранной части (продолжить можно позже)."""
    _vdir(vid)
    st = _get_status(vid)
    if st["status"] not in ("queued", "running"):
        raise HTTPException(409, "Анализ не идёт")
    _stop.setdefault(vid, threading.Event()).set()
    _set_status(vid, stage="Останавливаю и собираю отчёт по разобранной части…")
    return {"ok": True}


@app.post("/api/videos/{vid}/resume")
def resume(vid: str):
    """Продолжить прерванный анализ с теми же настройками (с места остановки)."""
    d = _vdir(vid)
    p = d / "settings.json"
    if not p.exists():
        raise HTTPException(400, "Нет сохранённых настроек — запустите анализ заново")
    if _get_status(vid)["status"] in ("queued", "running"):
        raise HTTPException(409, "Анализ уже идёт")
    settings = json.loads(p.read_text(encoding="utf-8"))
    _set_status(vid, status="queued", stage="В очереди", progress=0.0, eta_sec=None, error=None)
    _stop[vid] = threading.Event()
    _jobs.put((vid, settings))
    return {"ok": True}


@app.get("/api/videos/{vid}/status")
def status(vid: str):
    _vdir(vid)
    return _get_status(vid)


@app.get("/api/videos/{vid}/settings")
def settings(vid: str):
    p = _vdir(vid) / "settings.json"
    return json.loads(p.read_text(encoding="utf-8")) if p.exists() else {}


@app.get("/api/videos/{vid}/result")
def result(vid: str):
    d = _vdir(vid)
    p = d / "result.json"
    if not p.exists():
        raise HTTPException(404, "Анализа ещё нет")
    res = json.loads(p.read_text(encoding="utf-8"))
    e = d / "edits.json"
    if e.exists():
        res["edits"] = json.loads(e.read_text(encoding="utf-8"))
    return JSONResponse(res)


@app.put("/api/videos/{vid}/edits")
async def put_edits(vid: str, request: Request):
    body = await request.json()
    if not isinstance(body, dict):
        raise HTTPException(400, "Ожидался объект edits")
    (_vdir(vid) / "edits.json").write_text(json.dumps(body, ensure_ascii=False), encoding="utf-8")
    return {"ok": True}


app.mount("/", StaticFiles(directory=WEB, html=True), name="web")
