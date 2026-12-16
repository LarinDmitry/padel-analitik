// Библиотека видео (локальный режим) + загрузка
import { h, clear, fmtTime, fmtBytes, toast } from './util.js';
import { api } from './api.js';
import { STATUS_LABEL } from './labels.js';

export function renderLibrary(root, { onOpenAnalysis }) {
  let alive = true, timer = null, uploading = null;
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
  root.append(
    h('div.lib-head', h('div.grow', h('h1', 'Мои видео'), h('div.muted', 'Анализ выполняется на этом компьютере — бесплатно и без отправки видео в интернет.')),
      h('button.btn', { onclick: onOpenAnalysis }, 'Открыть файл анализа…'), h('a.btn', { href: '#/demo' }, 'Демо-отчёт')),
    drop, fileInp, warn, upBox, list);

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
  refresh();
  return () => { alive = false; clearTimeout(timer); };
}
