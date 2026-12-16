// Точка входа: проверка локального сервера, маршрутизация по hash
import { h, clear, initTooltips } from './util.js';
import { detectServer, api, HEALTH } from './api.js';
import { renderLibrary } from './library.js';
import { renderSetup } from './setup.js';
import { renderProgress } from './progress.js';
import { renderReport } from './report.js';

const app = document.getElementById('app');
let cleanup = null;

function setNav(active) {
  const nav = document.getElementById('topnav');
  clear(nav);
  nav.append(h(`a${active === 'home' ? '.active' : ''}`, { href: '#/' }, 'Мои видео'));
}

function loadingView(text = 'Загрузка…') { clear(app).appendChild(h('div.boot', text)); }
function errorView(msg) {
  clear(app).appendChild(h('div.card', { style: { maxWidth: '640px', margin: '40px auto' } },
    h('div.error-box', msg), h('div.row', { style: { marginTop: '12px' } }, h('a.btn', { href: '#/' }, '← На главную'))));
}

/** сервер анализа не отвечает */
function offlineView() {
  clear(document.getElementById('topnav'));
  const btn = h('button.btn.primary', {
    onclick: async () => {
      btn.disabled = true; btn.textContent = 'Проверяю…';
      if (await detectServer()) { start(); return; }
      btn.disabled = false; btn.textContent = 'Проверить снова';
    },
  }, 'Проверить снова');
  clear(app).appendChild(h('div.card', { style: { maxWidth: '640px', margin: '60px auto', textAlign: 'center' } },
    h('h1', 'Сервер не запущен — запустите start.bat'),
    h('p.muted', 'Анализатор работает только на этом компьютере: откройте папку программы и запустите start.bat ',
      '(или python run.py). После запуска страница откроется сама или нажмите кнопку ниже.'),
    btn));
}

async function findVideo(id) {
  const vids = await api.videos();
  const v = vids.find((x) => String(x.id) === String(id));
  if (!v) throw new Error('Видео не найдено');
  return v;
}

async function route() {
  if (cleanup) { try { cleanup(); } catch (e) { console.error(e); } cleanup = null; }
  window.scrollTo(0, 0);
  const hash = location.hash.replace(/^#/, '') || '/';
  const parts = hash.split('/').filter(Boolean).map(decodeURIComponent);
  const [page, id] = parts;
  setNav('home');
  try {
    if (!page) { cleanup = renderLibrary(app); return; }
    if (!id) { location.hash = '#/'; return; }
    loadingView();
    if (page === 'setup') {
      const v = await findVideo(id);
      cleanup = renderSetup(app, { video: v });
    } else if (page === 'progress') {
      const v = await findVideo(id);
      cleanup = renderProgress(app, { video: v });
    } else if (page === 'report') {
      const result = await api.result(id);
      cleanup = renderReport(app, { result, videoId: id, videoSrc: api.videoUrl(id) });
    } else {
      errorView('Страница не найдена');
    }
  } catch (e) {
    console.error(e);
    if (e instanceof TypeError && !(await detectServer())) { offlineView(); return; } // сервер остановили
    errorView(`Ошибка: ${e.message}`);
  }
}

let started = false;
function start() {
  const badge = document.getElementById('modeBadge');
  badge.hidden = false;
  badge.textContent = HEALTH?.gpu ? `Локальный сервер · ${HEALTH.gpu}` : 'Локальный сервер';
  badge.classList.add('local');
  if (!started) { window.addEventListener('hashchange', route); started = true; }
  route();
}

async function main() {
  initTooltips();
  if (await detectServer()) start();
  else offlineView();
}

main();
