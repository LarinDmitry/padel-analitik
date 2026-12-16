# Контракт данных: API и result.json

## HTTP API локального сервера (FastAPI, http://127.0.0.1:8765)

| Метод | Путь | Описание |
|---|---|---|
| GET | `/api/health` | `{"ok": true, "gpu": "NVIDIA ..."}`. Если запрос не удался, фронтенд работает в режиме **демо/просмотра** (GitHub Pages). |
| GET | `/api/videos` | `[{id, name, duration, fps, frames, width, height, status, created, has_result}]` |
| POST | `/api/videos` | multipart `file` → `{id, name, duration, fps, frames, width, height}` |
| GET | `/api/videos/{id}/frame?t=SEC` | JPEG кадра в исходном разрешении |
| GET | `/api/videos/{id}/video` | видео для плеера (mp4/H.264, поддерживает Range) |
| POST | `/api/videos/{id}/calibrate` | тело `{"points": {name: [x, y], ...}}` (≥ 4 точки) → `{"ok": true, "rms_px": 3.1, "distortion": 0.12, "lines": [[[x, y], [x, y], ...], ...]}` — линии корта, уже спроецированные в пиксели кадра (с учётом дисторсии «рыбий глаз», поэтому полилинии); при неудаче `{"ok": false, "error": "..."}`. Фронтенд вызывает его с задержкой ~300 мс после каждого изменения точек и рисует `lines` поверх кадра; если эндпоинта нет — запасной предпросмотр гомографией на JS (без дисторсии). |
| POST | `/api/videos/{id}/analyze` | тело `AnalyzeRequest` (ниже) → `{ok: true}`; запуск в фоне |
| GET | `/api/videos/{id}/status` | `{status: "idle"|"queued"|"running"|"done"|"error", stage: str, progress: 0..1, eta_sec: number|null, error: str|null}` |
| GET | `/api/videos/{id}/result` | `result.json` (ниже) |
| PUT | `/api/videos/{id}/edits` | тело = объект `edits` (ниже) → `{ok: true}` |
| DELETE | `/api/videos/{id}` | удалить видео и результаты |

### AnalyzeRequest
```json
{
  "calibration": {"points": {"near_service_left": [x, y], "net_left": [x, y], "...": [x, y]}},
  "target": {"t": 12.5, "point": [x, y], "quadrant": "near_left"},
  "hand": "right",
  "player_name": "Дима"
}
```
- Координаты — пиксели **исходного** видео (width × height из метаданных).
- Имена точек калибровки (нужно ≥ 4, не на одной прямой), координаты корта в метрах (x поперёк 0..10, y вдоль 0..20, y=0 — задняя стена у камеры, сетка y=10):
  - `near_left_corner` (0,0), `near_right_corner` (10,0)
  - `near_service_left` (0,3.05), `near_service_center` (5,3.05), `near_service_right` (10,3.05)
  - `net_left` (0,10), `net_right` (10,10) — где сетка касается боковой стены, на полу
  - `far_service_left` (0,16.95), `far_service_center` (5,16.95), `far_service_right` (10,16.95)
  - `far_left_corner` (0,20), `far_right_corner` (10,20)
  - «левый/правый» — с точки зрения камеры.
- `target.point` — клик по игроку на кадре в момент `t` (точнее всего); если нет — `target.quadrant` (`near_left|near_right|far_left|far_right`).

## result.json

```jsonc
{
  "version": 1,
  "video": {"id": "...", "name": "match.mp4", "fps": 30, "frames": 18000, "width": 1280, "height": 720, "duration": 600.0},
  "settings": {"hand": "right", "player_name": "Дима", "calibration": {"points": {...}}, "target": {...}},
  "court": {"H": [[...],[...],[...]]},      // гомография пиксели -> метры корта (3x3)
  "target_track": {                          // по каждому кадру, длина = frames; null = игрок не найден
    "box": [[x1,y1,x2,y2] | null, ...],       // пиксели, целые
    "pos": [[x,y] | null, ...]                // метры корта, 2 знака
  },
  "players": {                               // все игроки на корте, раз в `step` кадров (для мини-карты)
    "step": 5,
    "frames": [[{"pos": [x,y], "role": "target"|"partner"|"opp"}, ...], ...]
  },
  "ball": {"px": [[x,y] | null, ...]},       // пиксели, по каждому кадру
  "hits": [{
    "id": 12, "frame": 4410, "t": 147.0,
    "player": "target"|"partner"|"opp",
    "team": "us"|"them",                     // "us" = команда выбранного игрока
    "pos": [x,y],                            // где стоял ударивший (метры)
    "zone": "net"|"mid"|"back",
    "type": "serve"|"forehand"|"backhand"|"volley_fh"|"volley_bh"|"lob"|"bandeja"|"vibora"|"smash"|"bajada"|"chiquita"|"other",
    "side": "forehand"|"backhand"|null,
    "after_wall": false,                      // удар после отскока от стекла
    "is_return": false,                       // приём подачи
    "bounce": {"frame": 4440, "pos": [x,y], "in_court": true} | null,   // куда упал мяч после удара
    "direction": "parallel"|"cross"|"center"|null,
    "depth_m": 7.2 | null,                    // расстояние отскока от сетки на стороне соперника
    "speed_kmh": 54 | null,                   // средняя скорость полёта до отскока (оценка)
    "quality": 0..100 | null,                 // оценка удара (только для target, для остальных null)
    "quality_notes": ["глубоко", "быстро"],
    "outcome": "winner"|"error"|"in_play",
    "rally": 3,
    "conf": 0..1
  }],
  "bounces": [{"frame": 4440, "t": 148.0, "pos": [x,y], "side": "near"|"far", "in_court": true}],
  "rallies": [{
    "id": 3, "start_frame": 4300, "end_frame": 4700, "start": 143.3, "end": 156.7,
    "hits": [10, 11, 12],
    "server_team": "us"|"them"|null,
    "winner": "us"|"them"|null,               // авто-оценка
    "winner_conf": 0..1,
    "end_kind": "winner"|"error"|"unknown",
    "ender_hit": 12 | null,                    // последний удар
    "reason": "мяч в сетке после удара соперника"
  }],
  "edits": {                                 // ручные правки пользователя (поверх авто)
    "rallies": {"3": {"winner": "us"|"them", "deleted": false}},
    "hits": {"12": {"type": "lob", "deleted": false}}
  }
}
```

Фронтенд считает всю итоговую статистику (проценты, тепловую карту, зоны, дистанцию, рейтинги, рекомендации) сам из этих данных с учётом `edits`: правка победителя розыгрыша или типа удара сразу пересчитывает отчёт.
