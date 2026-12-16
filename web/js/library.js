// Библиотека видео (локальный режим) + загрузка
import { h, clear, fmtTime, fmtBytes, fmtPct, plural, toast } from './util.js';
import { api } from './api.js';
import { STATUS_LABEL, SHOT_LABEL } from './labels.js';

export function renderLibrary(root) {
  let alive = true, timer = null, uploading = null, trainTimer = null;
  clear(root);
  const fileInp = h('input', { type: 'file', accept: 'video/*,.mp4,.mov,.mkv,.avi', hidden: true, onchange: () => { if (fileInp.files[0]) upload(fileInp.files[0]); fileInp.value = ''; } });
  const upBar = h('div', { style: { width: '0%' } });
  const upText = h('div.small.muted');
  const upCancel = h('button.btn.small', { onclick: () => uploading && uploading.abort() }, 'Отмена');
  const upBox = h('div.card', { hidden: true }, h('div.row', h('b.grow', 'Загрузка видео…'), upCancel), h('div.progress', { style: { margin: '8px 0' } }, upBar), upText);
  const warn = h('div.note', { hidden: true, style: { marginTop: '10px' } });
  const drop = h('div.dropzone',
    h('div', { style: { fontSize: '16px', color: 'var(--text)', marginBottom: '6px' } }, 'Перетащите видео сюда'),
    h('div', 'или ', h('button.btn.primary', { onclick: () => fileInp.click() }, 'Выберите файл')),
    h('div.small', { style: { marginTop: '10px' } }, 'Лучше всего — ролик 10–15 минут (сет или несколько геймов), снятый неподвижной камерой сзади корта. MP4, MOV, MKV.'));
  for (const ev of ['dragenter', 'dragover']) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.add('drag'); });
  for (const ev of ['dragleave', 'drop']) drop.addEventListener(ev, (e) => { e.preventDefault(); drop.classList.remove('drag'); });
  drop.addEventListener('drop', (e) => { const f = e.dataTransfer.files[0]; if (f) upload(f); });

  const list = h('div.video-list');
  const trainBody = h('div', h('span.muted', 'Загрузка…'));
  const trainCard = h('div.card.train-card', { style: { marginTop: '18px' } },
    h('h3', 'Обучение на ваших правках'),
    h('div.muted.small', { style: { marginBottom: '8px' } },
      'Исправленные и отмеченные «✓ верно» удары в отчётах становятся примерами для классификатора типов ударов. Чем больше проверенных ударов — тем точнее следующий анализ.'),
    trainBody);
  root.append(
    h('div.lib-head', h('div.grow', h('h1', 'Мои видео'), h('div.muted', 'Анализ выполняется на этом компьютере — бесплатно и без отправки видео в интернет.')),
    ),
    drop, fileInp, warn, upBox, list, trainCard);

  async function checkDuration(file) {
    return new Promise((resolve) => {
      const v = document.createElement('video');
      const url = URL.createObjectURL(file);
      v.preload = 'metadata';
      v.onloadedmetadata = () => { resolve(v.duration); URL.revokeObjectURL(url); };
      v.onerror = () => { resolve(null); URL.revokeObjectURL(url); };
      v.src = url;
    });
  }

  async function upload(file) {
    if (uploading) { toast('Дождитесь окончания текущей загрузки'); return; }
    const dur = await checkDuration(file);
    warn.hidden = true;
    if (dur && dur > 20 * 60) {
      warn.textContent = `Видео длится ${fmtTime(dur)}. Рекомендуем нарезать матч на части по 10–15 минут (сет или несколько геймов) — так анализ быстрее, а ошибки проще проверить.`;
      warn.hidden = false;
    }
    upBox.hidden = false; upBar.style.width = '0%';
    upText.textContent = `${file.name} · ${fmtBytes(file.size)}`;
    const t0 = performance.now();
    uploading = api.upload(file, (p, loaded, total) => {
      upBar.style.width = `${(p * 100).toFixed(1)}%`;
      const sp = loaded / ((performance.now() - t0) / 1000);
      upText.textContent = `${file.name} · ${fmtBytes(loaded)} из ${fmtBytes(total)} · ${Math.round(p * 100)}%${sp > 0 ? ` · ${fmtBytes(sp)}/с` : ''}`;
    });
    try {
      const v = await uploading.promise;
      toast('Видео загружено');
      location.hash = `#/setup/${encodeURIComponent(v.id)}`;
    } catch (e) {
      toast(`Ошибка загрузки: ${e.message}`, 5000);
    } finally {
      uploading = null; upBox.hidden = true;
    }
  }

  async function refresh() {
    if (!alive) return;
    let vids;
    try { vids = await api.videos(); } catch (e) {
      clear(list).appendChild(h('div.error-box', `Не удалось получить список видео: ${e.message}`));
      return;
    }
    if (!alive) return;
    clear(list);
    if (!vids.length) list.appendChild(h('div.muted', 'Пока нет видео. Загрузите первый ролик.'));
    vids.sort((a, b) => String(b.created || '').localeCompare(String(a.created || '')));
    for (const v of vids) {
      const st = v.status || 'idle';
      const pillCls = st === 'done' ? 'win' : st === 'error' ? 'err' : st === 'running' || st === 'queued' ? 'warn' : '';
      const href = st === 'done' || v.has_result ? `#/report/${encodeURIComponent(v.id)}` : st === 'running' || st === 'queued' ? `#/progress/${encodeURIComponent(v.id)}` : `#/setup/${encodeURIComponent(v.id)}`;
      const thumb = h('img', { alt: '', loading: 'lazy', src: api.frameUrl(v.id, Math.min(5, (v.duration || 2) / 2)) });
      list.appendChild(h('div.video-item',
        h('a', { href }, thumb),
        h('div.body',
          h('div.name', v.name),
          h('div.small.muted', `${fmtTime(v.duration)} · ${v.width}×${v.height} · ${Math.round(v.fps || 0)} к/с`),
          h('div', h(`span.pill${pillCls ? `.${pillCls}` : ''}`, STATUS_LABEL[st] || st)),
          h('div.row', { style: { marginTop: 'auto' } },
            h('a.btn.primary.small', { href }, st === 'done' || v.has_result ? 'Отчёт' : st === 'running' || st === 'queued' ? 'Прогресс' : 'Настроить анализ'),
            v.has_result ? h('a.btn.small', { href: `#/setup/${encodeURIComponent(v.id)}` }, 'Новый анализ') : null,
            h('span.grow'),
            h('button.btn.small.danger', { onclick: () => del(v) }, 'Удалить')))));
    }
    clearTimeout(timer);
    if (vids.some((v) => v.status === 'running' || v.status === 'queued')) timer = setTimeout(refresh, 3000);
  }
  async function del(v) {
    if (!confirm(`Удалить «${v.name}» и результаты анализа?`)) return;
    try { await api.remove(v.id); toast('Удалено'); refresh(); } catch (e) { toast(`Не удалось удалить: ${e.message}`, 4000); }
  }
  // ---------- обучение ----------
  const MIN_TRAIN = 30;
  async function refreshTraining() {
    clearTimeout(trainTimer);
    if (!alive) return;
    let tr;
    try { tr = await api.training(); } catch (e) {
      if (!alive) return;
      clear(trainBody).appendChild(h('div.muted', e.status === 404 ? 'Сервер этой версии ещё не умеет обучаться — обновите программу.' : `Не удалось получить состояние обучения: ${e.message}`));
      return;
    }
    if (!alive) return;
    const L = tr.labeled || {}, M = tr.model;
    const n = L.hits || 0, nv = L.videos || 0;
    const running = tr.status === 'running';
    let modelTxt = 'модель не обучена';
    if (M) {
      const d = M.trained_at ? new Date(M.trained_at) : null;
      const dd = d && !isNaN(d) ? `${String(d.getDate()).padStart(2, '0')}.${String(d.getMonth() + 1).padStart(2, '0')}` : '';
      modelTxt = `модель обучена${dd ? ` ${dd}` : ''}${M.accuracy != null ? `, точность ~${fmtPct(M.accuracy > 1 ? M.accuracy / 100 : M.accuracy)}` : ''}${M.n ? ` на ${M.n} ${plural(M.n, ['примере', 'примерах', 'примерах'])}` : ''}`;
    }
    const btn = h('button.btn.primary', {
      disabled: running || n < MIN_TRAIN,
      onclick: async () => {
        btn.disabled = true;
        try { await api.trainStart(); toast('Обучение запущено'); } catch (e) { toast(`Не удалось запустить обучение: ${e.message}`, 5000); }
        refreshTraining();
      },
    }, running ? 'Обучается…' : 'Дообучить');
    const types = Object.entries(L.types || {}).sort((a, b) => b[1] - a[1]);
    clear(trainBody).append(
      h('div.row', { style: { alignItems: 'center' } },
        h('div.grow',
          h('div', `Размечено ${n} ${plural(n, ['удар', 'удара', 'ударов'])} в ${nv} ${plural(nv, ['видео', 'видео', 'видео'])}`),
          h('div.small.muted', modelTxt),
          types.length ? h('div.small.muted', types.map(([t, c]) => `${SHOT_LABEL[t] || t}: ${c}`).join(' · ')) : ''),
        btn),
      n < MIN_TRAIN ? h('div.small.muted', { style: { marginTop: '6px' } }, `Нужно ≥ ${MIN_TRAIN} проверенных ударов — поправьте типы в отчётах.`) : '',
      tr.status === 'error' ? h('div.error-box', { style: { marginTop: '8px' } }, `Ошибка обучения: ${tr.error || 'неизвестно'}`) : '');
    if (running) trainTimer = setTimeout(refreshTraining, 3000);
  }

  refresh();
  refreshTraining();
  return () => { alive = false; clearTimeout(timer); clearTimeout(trainTimer); };
}
