// Прогресс анализа: опрос /status каждые 1,5 с
import { h, clear, fmtDur } from './util.js';
import { api } from './api.js';

export function renderProgress(root, { video }) {
  let alive = true, timer = null;
  clear(root);
  const bar = h('div', { style: { width: '0%' } });
  const stage = h('div', { style: { fontSize: '16px' } }, 'Подготовка…');
  const meta = h('div.muted.small');
  const err = h('div.error-box', { hidden: true });
  const stopBtn = h('button.btn.primary', {
    hidden: true,
    'data-tip': 'Прервать анализ и сразу получить отчёт по уже разобранной части видео. Продолжить можно позже из отчёта.',
    onclick: async () => {
      stopBtn.disabled = true;
      stopBtn.textContent = 'Останавливаю…';
      try { await api.stop(video.id); } catch (e) { stopBtn.disabled = false; stopBtn.textContent = 'Остановить и показать результат'; meta.textContent = `Не удалось остановить: ${e.message}`; }
    },
  }, 'Остановить и показать результат');
  const actions = h('div.row', { style: { marginTop: '14px' } }, h('a.btn', { href: '#/' }, '← К списку'), stopBtn);
  root.append(h('div.card', { style: { maxWidth: '640px', margin: '40px auto' } },
    h('h1', 'Анализ видео'), h('div.muted', { style: { marginBottom: '16px' } }, video ? video.name : ''),
    stage, h('div.progress', { style: { margin: '12px 0' } }, bar), meta, err, actions,
    h('div.note', { style: { marginTop: '16px' } }, 'Можно закрыть эту страницу — анализ продолжится на сервере. Отчёт появится в списке видео.')));

  async function poll() {
    if (!alive) return;
    try {
      const s = await api.status(video.id);
      if (!alive) return;
      const p = Math.max(0, Math.min(1, s.progress || 0));
      bar.style.width = `${(p * 100).toFixed(1)}%`;
      stage.textContent = s.stage || ({ queued: 'В очереди…', running: 'Анализ…', idle: 'Анализ не запущен' }[s.status] || s.status);
      meta.textContent = `${Math.round(p * 100)}%${s.eta_sec != null && s.status === 'running' ? ` · осталось примерно ${fmtDur(s.eta_sec)}` : ''}`;
      stopBtn.hidden = !(s.status === 'running' || s.status === 'queued');
      if (s.status === 'done') { location.hash = `#/report/${encodeURIComponent(video.id)}`; return; }
      if (s.status === 'error') {
        err.textContent = `Ошибка анализа: ${s.error || 'неизвестная ошибка'}`;
        err.hidden = false;
        actions.appendChild(h('a.btn.primary', { href: `#/setup/${encodeURIComponent(video.id)}` }, 'Вернуться к настройке'));
        return;
      }
      if (s.status === 'idle') {
        actions.appendChild(h('a.btn.primary', { href: `#/setup/${encodeURIComponent(video.id)}` }, 'Настроить анализ'));
        return;
      }
    } catch (e) {
      meta.textContent = `Нет связи с сервером: ${e.message}. Повторяю…`;
    }
    timer = setTimeout(poll, 1500);
  }
  poll();
  return () => { alive = false; clearTimeout(timer); };
}
