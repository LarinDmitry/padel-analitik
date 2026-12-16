"""Отладочный рендер: кадры с разметкой (игроки, мяч, удары, отскоки) -> mp4 или лист кадров."""
import json, sys, cv2, numpy as np
from pathlib import Path

def render(video, result_path, t0, t1, out, sheet_every=None):
    r = json.load(open(result_path, encoding="utf-8"))
    fps = r["video"]["fps"]; bpx = r["ball"]["px"]
    tracks = r.get("tracks") or {"p1": r["target_track"]}
    hits = {h["frame"]: h for h in r["hits"]}; bounces = {b["frame"]: b for b in r["bounces"]}
    cap = cv2.VideoCapture(video); f0 = int(t0 * fps); cap.set(cv2.CAP_PROP_POS_FRAMES, f0)
    W, H = r["video"]["width"], r["video"]["height"]
    vw = None if sheet_every else cv2.VideoWriter(out, cv2.VideoWriter_fourcc(*"mp4v"), fps, (W, H))
    tiles = []; label = ""; label_until = -1
    for f in range(f0, int(t1 * fps)):
        ok, img = cap.read()
        if not ok: break
        for key, col in (("p1", (0, 255, 255)), ("p2", (255, 200, 0))):
            b = tracks.get(key, {}).get("box", [None] * (f + 1))[f]
            if b:
                cv2.rectangle(img, tuple(b[:2]), tuple(b[2:]), col, 2)
                cv2.putText(img, key, (b[0], b[1] - 4), 0, 0.6, col, 2)
        for g in range(max(0, f - 6), f + 1):
            if bpx[g]: cv2.circle(img, tuple(bpx[g]), 4 if g == f else 2, (0, 0, 255), -1)
        for g in range(max(0, f - 10), f + 1):
            if g in bounces:
                b = bounces[g]; 
                if bpx[g]: cv2.drawMarker(img, tuple(bpx[g]), (255, 0, 255) if b["kind"] == "floor" else (255, 255, 0), cv2.MARKER_TILTED_CROSS, 18, 2)
        if f in hits:
            h = hits[f]; label = f"#{h['id']} {h['player']} {h['type']} q={h['quality']} {h['outcome']}"; label_until = f + int(fps)
        if f <= label_until: cv2.putText(img, label, (440, 40), 0, 1.0, (0, 255, 0), 2)
        cv2.putText(img, f"{f/fps:.2f}s f{f}", (440, 80), 0, 0.8, (255, 255, 255), 2)
        if vw: vw.write(img)
        elif (f - f0) % sheet_every == 0: tiles.append(cv2.resize(img, (426, 240)))
    if vw: vw.release()
    else:
        while len(tiles) % 3: tiles.append(np.zeros_like(tiles[0]))
        cv2.imwrite(out, np.vstack([np.hstack(tiles[i:i + 3]) for i in range(0, len(tiles), 3)]))

if __name__ == "__main__":
    a = sys.argv
    render(a[1], a[2], float(a[3]), float(a[4]), a[5], int(a[6]) if len(a) > 6 else None)
