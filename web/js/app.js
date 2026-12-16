// Точка входа: определение режима, маршрутизация по hash
import { h, clear, initTooltips, pickFile, readJsonFile, toast } from './util.js';
import { detectMode, api, HEALTH } from './api.js';
import { renderLibrary } from './library.js';
import { renderSetup } from './setup.js';
import { renderProgress } from './progress.js';
import { renderReport } from './report.js';
import { renderLanding } from './landing.js';

const app = document.getElementById('app');
let mode = 'viewer';
let cleanup = null;
let viewerData = null; // {result, videoUrl}

function setNav(active) {
  const nav = document.getElementById('topnav');
  clear(nav);
  const link = (href, label, key) => h(`a${active === key ? '.active' : ''}`, { href }, label);
  if (mode === 'local') nav.append(link('#/', 'Мои видео', 'home'), link('#/demo', 'Демо', 'demo'));
  else nav.append(link('#/', 'О проекте', 'home'), link('#/demo', 'Демо-отчёт', 'demo'));
}

async function openAnalysis() {
  const files = await pickFile('.json,application/json,video/*,.mp4,.mov,.mkv', true);
  if (!files || !files.length) return;
  const json = files.find((f) => /\.json$/i.test(f.name) || f.type === 'application/json');
  const vid = files.find((f) => f.type.startsWith('video/') || /\.(mp4|mov|mkv|webm|avi)$/i.test(f.name));
  if (!json) { toast('Выберите файл result.json (можно вместе с видео)', 4000); return; }
  let result;
  try { result = await readJsonFile(json); } catch (e) { toast(`Не удалось прочитать JSON: ${e.message}`, 5000); return; }
  if (!result || !result.video || !Array.isArray(result.hits)) { toast('Это не похоже на result.json анализатора', 5000); return; }
  if (viewerData?.videoUrl) URL.revokeObjectURL(viewerData.videoUrl);
  viewerData = { result, videoUrl: vid ? URL.createObjectURL(vid) : null };
  if (location.hash === '#/view') route(); else location.hash = '#/view';
}

function loadingView(text = 'Загрузка…') { clear(app).appendChild(h('div.boot', text)); }
function errorView(msg) {
  clear(app).appendChild(h('div.card', { style: { maxWidth: '640px', margin: '40px auto' } },
    h('div.error-box', msg), h('div.row', { style: { marginTop: '12px' } }, h('a.btn', { href: '#/' }, '← На главную'))));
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
  try {
    if (!page) {
      setNav('home');
      cleanup = mode === 'local' ? renderLibrary(app, { onOpenAnalysis: openAnalysis }) : renderLanding(app, { onOpenAnalysis: openAnalysis });
      return;
    }
    if (page === 'demo') {
      setNav('demo');
      loadingView('Загрузка демо-отчёта…');
      const r = await fetch('demo/demo-result.json');
      if (!r.ok) throw new Error(`Демо-данные не найдены (${r.status})`);
      const result = await r.json();
      cleanup = renderReport(app, { result, mode: 'viewer', editsKey: 'padel.edits.demo' });
      return;
    }
    if (page === 'view') {
      setNav('');
      if (!viewerData) { location.hash = '#/'; return; }
      cleanup = renderReport(app, { result: viewerData.result, mode: 'viewer', videoSrc: viewerData.videoUrl });
      return;
    }
    if (mode !== 'local') {
      setNav('');
      errorView('Эта страница доступна только при запущенном локальном сервере анализа. Установите программу по инструкции в README.');
      return;
    }
    setNav('home');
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
      cleanup = renderReport(app, { result, mode: 'local', videoId: id, videoSrc: api.videoUrl(id) });
    } else {
      errorView('Страница не найдена');
    }
  } catch (e) {
    console.error(e);
    errorView(`Ошибка: ${e.message}`);
  }
}

async function main() {
  initTooltips();
  mode = await detectMode();
  const badge = document.getElementById('modeBadge');
  badge.hidden = false;
  if (mode === 'local') {
    badge.textContent = HEALTH?.gpu ? `Локальный сервер · ${HEALTH.gpu}` : 'Локальный сервер';
    badge.classList.add('local');
  } else {
    badge.textContent = 'Режим просмотра';
    badge.setAttribute('data-tip', 'Сервер анализа не найден: доступны демо и просмотр готовых отчётов');
  }
  window.addEventListener('hashchange', route);
  route();
}

main();
