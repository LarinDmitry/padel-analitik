// Клиент локального API (FastAPI). Пути API абсолютные (/api/...), ассеты — относительные.

export let HEALTH = null;

/** доступен ли локальный сервер анализа (GET /api/health → {ok:true}) */
export async function detectServer() {
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 2500);
    const r = await fetch('/api/health', { cache: 'no-store', signal: ctl.signal });
    clearTimeout(timer);
    if (r.ok && (r.headers.get('content-type') || '').includes('json')) {
      const j = await r.json();
      if (j && j.ok) { HEALTH = j; return true; }
    }
  } catch { /* сервер не запущен */ }
  return false;
}

async function req(method, path, body) {
  const opt = { method, headers: {} };
  if (body !== undefined) { opt.body = JSON.stringify(body); opt.headers['Content-Type'] = 'application/json'; }
  const r = await fetch(path, opt);
  if (!r.ok) {
    let msg = `${r.status} ${r.statusText}`;
    try { const j = await r.json(); if (j.detail) msg = typeof j.detail === 'string' ? j.detail : JSON.stringify(j.detail); } catch { /* */ }
    const err = new Error(msg);
    err.status = r.status;
    throw err;
  }
  const ct = r.headers.get('content-type') || '';
  return ct.includes('json') ? r.json() : r.text();
}

const enc = encodeURIComponent;

export const api = {
  videos: () => req('GET', '/api/videos'),
  remove: (id) => req('DELETE', `/api/videos/${enc(id)}`),
  /** предпросмотр калибровки на сервере (учитывает дисторсию): {ok, rms_px, distortion, lines} | {ok:false, error} */
  calibrate: (id, points) => req('POST', `/api/videos/${enc(id)}/calibrate`, { points }),
  analyze: (id, body) => req('POST', `/api/videos/${enc(id)}/analyze`, body),
  status: (id) => req('GET', `/api/videos/${enc(id)}/status`),
  /** остановить анализ и построить отчёт по разобранной части */
  stop: (id) => req('POST', `/api/videos/${enc(id)}/stop`),
  /** продолжить прерванный анализ с места остановки */
  resume: (id) => req('POST', `/api/videos/${enc(id)}/resume`),
  result: (id) => req('GET', `/api/videos/${enc(id)}/result`),
  putEdits: (id, edits) => req('PUT', `/api/videos/${enc(id)}/edits`, edits),
  /** обучение классификатора типов ударов на правках: {labeled:{hits,videos,types}, model, status, error} */
  training: () => req('GET', '/api/training'),
  trainStart: () => req('POST', '/api/training/train'),
  frameUrl: (id, t) => `/api/videos/${enc(id)}/frame?t=${Number(t).toFixed(2)}`,
  videoUrl: (id) => `/api/videos/${enc(id)}/video`,

  /** загрузка видео с прогрессом; возвращает {promise, abort} */
  upload(file, onProgress) {
    const xhr = new XMLHttpRequest();
    const promise = new Promise((resolve, reject) => {
      xhr.open('POST', '/api/videos');
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total, e.loaded, e.total); };
      xhr.onload = () => {
        if (xhr.status >= 200 && xhr.status < 300) {
          try { resolve(JSON.parse(xhr.responseText)); } catch (e) { reject(e); }
        } else {
          let msg = `${xhr.status} ${xhr.statusText}`;
          try { const j = JSON.parse(xhr.responseText); if (j.detail) msg = String(j.detail); } catch { /* */ }
          reject(new Error(msg));
        }
      };
      xhr.onerror = () => reject(new Error('Сетевая ошибка при загрузке'));
      xhr.onabort = () => reject(new Error('Загрузка отменена'));
      const fd = new FormData();
      fd.append('file', file);
      xhr.send(fd);
    });
    return { promise, abort: () => xhr.abort() };
  },
};
