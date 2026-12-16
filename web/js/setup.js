// Экран настройки: калибровка корта + выбор игрока + запуск анализа
import { h, svg, clear, fmtTime, debounce, storage, toast, clamp } from './util.js';
import { api } from './api.js';
import { KEYPOINTS, KP_BY_ID, COURT_LINES, NET_LINE, QUADRANTS, QUAD_LABEL, quadrantOf, courtSvg } from './court.js';
import { computeHomography, applyH, inv3, reprojError, nearlyCollinear } from './homography.js';

// порядок, в котором удобнее ставить точки (ближние углы часто вне кадра)
const ORDER = ['near_service_left', 'near_service_center', 'near_service_right', 'net_left', 'net_right',
  'far_service_left', 'far_service_center', 'far_service_right', 'far_left_corner', 'far_right_corner', 'near_left_corner', 'near_right_corner'];
const PCOL = ['#338ced', '#9dc8f7']; // цвета игроков 1 и 2 (как в отчёте)
const SHORT = {
  near_left_corner: 'БЛУ', near_right_corner: 'БПУ', near_service_left: 'БЛП', near_service_center: 'БЦП', near_service_right: 'БПП',
  net_left: 'СЛ', net_right: 'СП', far_service_left: 'ДЛП', far_service_center: 'ДЦП', far_service_right: 'ДПП', far_left_corner: 'ДЛУ', far_right_corner: 'ДПУ',
};

export function renderSetup(root, { video }) {
  const W = video.width, H = video.height;
  const calibKey = `padel.calib.${W}x${H}`;
  // имена и руки игроков запоминаем между сессиями
  const old = storage.get('padel.player', null);
  const prefs = storage.get('padel.players', old ? [{ name: old.name, hand: old.hand }] : []);
  const mkPl = (i) => ({ name: prefs[i]?.name || '', hand: prefs[i]?.hand || 'right', point: null, t: null, quadrant: null, quadrantManual: false });
  const st = {
    t: Math.min(10, (video.duration || 20) / 2),
    points: {},           // id -> [x, y] в пикселях исходного видео
    sel: ORDER[0],
    step: 'calib',
    pl: [mkPl(0), mkPl(1)], // игрок 1 и партнёр: {name, hand, point, t, quadrant, quadrantManual}
    pick: 0,              // кого отмечаем кликом по кадру
    lines: null,          // полилинии корта в пикселях (с сервера или из JS)
    calibInfo: null,      // {source, rms, error}
    drag: null,
  };
  let alive = true;
  const img = new Image();
  let imgReady = false;

  clear(root);
  const canvas = h('canvas', { width: W, height: H, 'aria-label': 'Кадр видео' });
  const ctx = canvas.getContext('2d');
  const loading = h('div.loading', 'Загрузка кадра…');
  const loupeCanvas = h('canvas', { width: 150, height: 150 });
  const loupe = h('div.loupe', { hidden: true }, loupeCanvas);
  const wrap = h('div.frame-wrap', canvas, loading, loupe);

  const slider = h('input', { type: 'range', min: 0, max: Math.max(0.1, video.duration || 0), step: 0.1, value: st.t, 'aria-label': 'Время кадра' });
  const timeLbl = h('span.num.muted', { style: { minWidth: '90px' } });
  const frameCtl = h('div.frame-controls',
    h('button.btn.small', { onclick: () => setTime(st.t - 1) }, '−1 с'),
    slider,
    h('button.btn.small', { onclick: () => setTime(st.t + 1) }, '+1 с'),
    timeLbl);

  // ---- боковая панель ----
  const tabCalib = h('button', { onclick: () => setStep('calib') }, '1. Корт');
  const tabPlayer = h('button', { onclick: () => setStep('player') }, '2. Игроки');
  const kpList = h('ul.kp-list');
  const mini = courtSvg({ scale: 9, pad: 8 });
  mini.el.style.width = '120px';
  const calibStatus = h('div.status-line');
  const prevCalib = storage.get(calibKey);
  const calibPanel = h('div',
    h('div.row', { style: { alignItems: 'flex-start', flexWrap: 'nowrap' } }, kpList, mini.el),
    h('div', { style: { marginTop: '10px' } }, calibStatus),
    h('div.note', { style: { marginTop: '10px' } },
      'Выберите точку в списке и кликните по ней на кадре. Нужно минимум 4 точки, не на одной линии. ',
      'Ближние углы часто вне кадра — это нормально: линии подачи и точки у сетки подходят отлично.'),
    h('div.note', { style: { marginTop: '8px' } }, 'Камеры клубов часто «рыбий глаз»: отметьте 5+ точек, например все три точки линии подачи — программа сама выпрямит искажение.'),
    h('div.row', { style: { marginTop: '10px' } },
      prevCalib ? h('button.btn.small', { onclick: usePrev, 'data-tip': `Сохранена ${prevCalib.saved ? new Date(prevCalib.saved).toLocaleString('ru-RU') : ''} для ${W}×${H}` }, 'Использовать прошлую калибровку') : null,
      h('button.btn.small.ghost', { onclick: () => { st.points = {}; st.sel = ORDER[0]; pointsChanged(); } }, 'Очистить точки')));

  const cards = [0, 1].map(buildCard);
  const playerPanel = h('div',
    h('div.note', 'Найдите кадр, где хорошо видно игроков. Выберите карточку и кликните по игроку на кадре — или укажите квадрат, где он стоит в начале видео. Партнёра можно не отмечать, но тогда его статистика будет менее точной.'),
    h('div', { style: { marginTop: '12px' } }, ...cards.map((c) => c.el)));

  function buildCard(i) {
    const p = st.pl[i];
    const status = h('div.status-line', { style: { margin: '6px 0' } });
    const quadBtns = QUADRANTS.map((q) => h('button.btn.small', { onclick: (e) => { e.stopPropagation(); setQuadrant(i, q.id); } }, q.label));
    const handSeg = h('div.seg', { role: 'radiogroup', 'aria-label': 'Рабочая рука' },
      h('button', { onclick: (e) => { e.stopPropagation(); p.hand = 'right'; refreshPlayer(); } }, 'Правша'),
      h('button', { onclick: (e) => { e.stopPropagation(); p.hand = 'left'; refreshPlayer(); } }, 'Левша'));
    const nameInp = h('input', { type: 'text', placeholder: i ? 'Например, Никита' : 'Например, Дима', value: p.name, maxlength: 40,
      'aria-label': i ? 'Имя партнёра' : 'Имя игрока', oninput: (e) => { p.name = e.target.value; draw(); } });
    const pickBtn = h('button.btn.small', { onclick: (e) => { e.stopPropagation(); st.pick = i; setStep('player'); } }, 'Отметить на кадре');
    const clearBtn = h('button.btn.small.ghost', { onclick: (e) => { e.stopPropagation(); p.point = null; p.t = null; p.quadrant = null; p.quadrantManual = false; refreshPlayer(); draw(); } }, i ? 'Не выбирать' : 'Сбросить');
    const suggest = h('div.small', { style: { marginTop: '6px' } });
    const el = h('div.player-card', { onclick: () => { st.pick = i; refreshPlayer(); draw(); } },
      h('h4', h('i.swatch', { style: { background: PCOL[i], borderRadius: '50%' } }), i ? 'Игрок 2 — партнёр (необязательно)' : 'Игрок 1'),
      nameInp,
      h('div.row', { style: { marginTop: '8px' } }, handSeg, h('span.grow'), pickBtn, clearBtn),
      status,
      h('div.quad', ...quadBtns),
      suggest);
    return { el, status, quadBtns, handSeg, suggest };
  }
  function setQuadrant(i, q) {
    const p = st.pl[i];
    if (p.quadrant === q && p.quadrantManual) { p.quadrant = p.point ? deriveQuadrant(p.point) : null; p.quadrantManual = false; }
    else { p.quadrant = q; p.quadrantManual = true; }
    refreshPlayer();
  }
  const isSel = (p) => !!(p.point || p.quadrant);
  const OTHER_HALF = { near_left: 'near_right', near_right: 'near_left', far_left: 'far_right', far_right: 'far_left' };

  const errBox = h('div.error-box', { hidden: true });
  const runBtn = h('button.btn.primary', { onclick: run, style: { width: '100%', justifyContent: 'center', padding: '10px' } }, 'Запустить анализ');
  const runHint = h('div.small.muted', { style: { marginTop: '6px' } });
  const side = h('div.side-panel',
    h('div.card', h('div.seg.steps-tabs', tabCalib, tabPlayer), calibPanel, playerPanel),
    h('div.card', errBox, runBtn, runHint));

  root.append(
    h('div.report-head', h('div.grow', h('h1', 'Настройка анализа'), h('div.muted.small', `${video.name} · ${W}×${H} · ${fmtTime(video.duration)}`)),
      h('a.btn', { href: '#/' }, '← К списку')),
    video.status === 'error' && video.error ? h('div.error-box', { style: { marginBottom: '12px' } }, `Прошлый анализ завершился ошибкой: ${video.error}`) : '',
    h('div.setup', h('div', wrap, frameCtl), side));

  // ---- кадр ----
  const loadFrame = debounce(() => {
    loading.hidden = false;
    img.src = api.frameUrl(video.id, st.t);
  }, 200);
  img.onload = () => { if (!alive) return; imgReady = true; loading.hidden = true; draw(); };
  img.onerror = () => { loading.textContent = 'Не удалось загрузить кадр'; };
  function setTime(t) {
    st.t = clamp(Math.round(t * 10) / 10, 0, video.duration || 0);
    slider.value = st.t;
    timeLbl.textContent = fmtTime(st.t, true);
    loadFrame();
  }
  slider.addEventListener('input', () => setTime(Number(slider.value)));
  setTime(st.t);

  // ---- калибровка ----
  function placedIds() { return KEYPOINTS.map((k) => k.id).filter((id) => st.points[id]); }
  function jsHomography() {
    const ids = placedIds();
    if (ids.length < 4) return null;
    return computeHomography(ids.map((id) => KP_BY_ID[id].xy), ids.map((id) => st.points[id]));
  }
  function jsLines(Hm) {
    return [...COURT_LINES, NET_LINE].map(([a, b]) => {
      const out = [];
      for (let i = 0; i <= 10; i++) {
        const u = i / 10;
        const x = a[0] + (b[0] - a[0]) * u, y = a[1] + (b[1] - a[1]) * u;
        const w = Hm[2][0] * x + Hm[2][1] * y + Hm[2][2];
        if (w <= 0) continue;
        out.push(applyH(Hm, x, y));
      }
      return out;
    });
  }
  let calibSeq = 0;
  const serverCalib = debounce(async () => {
    const seq = ++calibSeq;
    const ids = placedIds();
    try {
      const r = await api.calibrate(video.id, Object.fromEntries(ids.map((id) => [id, st.points[id]])));
      if (!alive || seq !== calibSeq) return;
      if (r && r.ok) {
        st.lines = r.lines || null;
        st.calibInfo = { source: 'server', rms: r.rms_px, distortion: r.distortion };
      } else {
        st.lines = null;
        st.calibInfo = { source: 'server', error: (r && r.error) || 'Калибровка не удалась' };
      }
    } catch (e) {
      if (!alive || seq !== calibSeq) return;
      // сервер без /calibrate — запасной вариант на JS (без учёта дисторсии)
      fallbackJs(e.status === 404 || e.status === 405 ? null : e.message);
    }
    refreshCalib(); draw();
  }, 300);
  function fallbackJs(note) {
    const Hm = jsHomography();
    if (Hm) {
      const ids = placedIds();
      st.lines = jsLines(Hm);
      st.calibInfo = { source: 'js', rms: reprojError(Hm, ids.map((id) => KP_BY_ID[id].xy), ids.map((id) => st.points[id])), note };
    } else {
      st.lines = null;
      st.calibInfo = { source: 'js', error: 'Точки почти на одной прямой — добавьте точку с другой линии' };
    }
  }
  function pointsChanged() {
    const ids = placedIds();
    if (ids.length >= 4 && !nearlyCollinear(ids.map((id) => KP_BY_ID[id].xy))) {
      fallbackJs(); // мгновенный предпросмотр, затем уточнение с сервера
      serverCalib();
    } else {
      calibSeq++;
      st.lines = null;
      st.calibInfo = ids.length >= 4 ? { source: 'js', error: 'Точки на одной линии корта — добавьте точку с другой линии' } : null;
    }
    for (const p of st.pl) if (p.point && !p.quadrantManual) p.quadrant = deriveQuadrant(p.point) || p.quadrant;
    refreshCalib(); refreshPlayer(); draw();
  }
  function deriveQuadrant(pt) {
    const Hm = jsHomography();
    const inv = Hm && inv3(Hm);
    if (!inv) return null;
    const [x, y] = applyH(inv, pt[0], pt[1]);
    if (!isFinite(x) || !isFinite(y)) return null;
    return quadrantOf([x, y]);
  }
  function usePrev() {
    const p = storage.get(calibKey);
    if (!p || !p.points) return;
    st.points = { ...p.points };
    st.sel = ORDER.find((id) => !st.points[id]) || st.sel;
    pointsChanged();
    toast('Калибровка загружена — проверьте, что линии совпали с кортом');
  }

  function refreshCalib() {
    clear(kpList);
    for (const id of ORDER) {
      const k = KP_BY_ID[id];
      const li = h(`li${st.points[id] ? '.placed' : ''}${st.sel === id ? '.sel' : ''}`, { onclick: () => { st.sel = id; setStep('calib'); refreshCalib(); draw(); }, tabindex: 0, role: 'button', onkeydown: (e) => { if (e.key === 'Enter') { st.sel = id; refreshCalib(); draw(); } } },
        h('span.dot'), h('span', k.label),
        h('button.btn.small.ghost.x', { 'aria-label': 'Удалить точку', onclick: (e) => { e.stopPropagation(); delete st.points[id]; pointsChanged(); } }, '✕'));
      kpList.appendChild(li);
    }
    // мини-схема корта
    clear(mini.g);
    for (const k of KEYPOINTS) {
      const sel = k.id === st.sel;
      mini.g.appendChild(svg('circle', { cx: mini.sx(k.xy[0]), cy: mini.sy(k.xy[1]), r: sel ? 6 : 3.5, fill: st.points[k.id] ? '#0aac23' : sel ? '#338ced' : '#9ea4ad', stroke: sel ? '#fff' : 'none', 'stroke-width': 2 }));
    }
    const n = placedIds().length;
    const ci = st.calibInfo;
    calibStatus.className = 'status-line';
    if (n < 4) { calibStatus.textContent = `Отмечено точек: ${n} из минимум 4`; calibStatus.classList.add('bad'); }
    else if (ci && ci.error) { calibStatus.textContent = ci.error; calibStatus.classList.add('bad'); }
    else if (ci) {
      const rms = ci.rms != null ? `±${Math.max(0.1, ci.rms).toFixed(1).replace('.', ',')} px` : '';
      calibStatus.textContent = ci.source === 'server'
        ? `Точек: ${n}. Точность калибровки ${rms}${ci.distortion ? ` · дисторсия ${Number(ci.distortion).toFixed(2).replace('.', ',')}` : ''}`
        : `Точек: ${n}. Предпросмотр без учёта дисторсии, ошибка ${rms}${ci.note ? ` (${ci.note})` : ''}`;
      calibStatus.classList.add(ci.rms != null && ci.rms > 12 ? 'bad' : 'ok');
    }
    refreshRun();
  }

  function refreshPlayer() {
    tabCalib.classList.toggle('on', st.step === 'calib');
    tabPlayer.classList.toggle('on', st.step === 'player');
    calibPanel.hidden = st.step !== 'calib';
    playerPanel.hidden = st.step !== 'player';
    st.pl.forEach((p, i) => {
      const c = cards[i];
      c.el.classList.toggle('active', st.pick === i);
      QUADRANTS.forEach((q, k) => c.quadBtns[k].classList.toggle('on', p.quadrant === q.id));
      c.handSeg.children[0].classList.toggle('on', p.hand === 'right');
      c.handSeg.children[1].classList.toggle('on', p.hand === 'left');
      c.handSeg.children[0].setAttribute('aria-checked', String(p.hand === 'right'));
      c.handSeg.children[1].setAttribute('aria-checked', String(p.hand === 'left'));
      c.status.className = 'status-line';
      const quad = p.quadrant ? `${QUAD_LABEL[p.quadrant].toLowerCase()} квадрат` : '';
      if (p.point) { c.status.textContent = `Отмечен на кадре ${fmtTime(p.t, true)}${quad ? ` · ${quad}` : ''}`; c.status.classList.add('ok'); }
      else if (p.quadrant) { c.status.textContent = `Выбран ${quad}`; c.status.classList.add('ok'); }
      else { c.status.textContent = i ? 'Не выбран — определим по стороне корта' : 'Не выбран'; c.status.classList.add(i ? 'muted' : 'bad'); }
      clear(c.suggest);
      const q1 = st.pl[0].quadrant;
      if (i === 1 && !isSel(p) && q1) {
        const sug = OTHER_HALF[q1];
        c.suggest.append(h('span.muted', 'Скорее всего, партнёр стоит: '),
          h('button.btn.small', { onclick: (e) => { e.stopPropagation(); setQuadrant(1, sug); } }, QUAD_LABEL[sug].toLowerCase()));
      }
    });
    refreshRun();
  }
  function setStep(s) { st.step = s; refreshPlayer(); draw(); }

  function canRun() {
    const ids = placedIds();
    if (ids.length < 4) return 'Отметьте минимум 4 точки корта';
    if (st.calibInfo && st.calibInfo.error) return st.calibInfo.error;
    if (!isSel(st.pl[0])) return 'Отметьте игрока 1 на кадре или выберите его квадрат';
    return null;
  }
  function refreshRun() {
    const why = canRun();
    runBtn.disabled = !!why;
    const [a, b] = st.pl.map((p) => p.quadrant);
    let warn = '';
    if (a && b && a === b) warn = 'Оба игрока в одном квадрате — проверьте отметки. ';
    else if (a && b && a.split('_')[0] !== b.split('_')[0]) warn = 'Игрок 2 на другой стороне сетки — это точно партнёр? ';
    runHint.textContent = why || `${warn}Анализ 10-минутного ролика на видеокарте обычно занимает несколько минут.`;
  }

  // ---- отрисовка ----
  function draw() {
    ctx.clearRect(0, 0, W, H);
    if (imgReady) ctx.drawImage(img, 0, 0, W, H);
    else { ctx.fillStyle = '#000'; ctx.fillRect(0, 0, W, H); }
    const lw = Math.max(1.5, W / 640);
    if (st.lines) {
      ctx.strokeStyle = 'rgba(255, 214, 10, 0.95)'; ctx.lineWidth = lw * 1.3;
      ctx.shadowColor = 'rgba(0,0,0,0.6)'; ctx.shadowBlur = 3;
      for (const pl of st.lines) {
        if (!pl || pl.length < 2) continue;
        ctx.beginPath();
        pl.forEach(([x, y], i) => (i ? ctx.lineTo(x, y) : ctx.moveTo(x, y)));
        ctx.stroke();
      }
      ctx.shadowBlur = 0;
    }
    const r = Math.max(6, W / 180);
    ctx.font = `600 ${Math.round(r * 1.9)}px system-ui, sans-serif`;
    for (const id of ORDER) {
      const p = st.points[id];
      if (!p) continue;
      const sel = id === st.sel && st.step === 'calib';
      ctx.beginPath(); ctx.arc(p[0], p[1], sel ? r * 1.4 : r, 0, Math.PI * 2);
      ctx.fillStyle = sel ? 'rgba(51,140,237,0.35)' : 'rgba(10,172,35,0.3)'; ctx.fill();
      ctx.lineWidth = lw; ctx.strokeStyle = sel ? '#338ced' : '#0aac23'; ctx.stroke();
      ctx.beginPath(); ctx.moveTo(p[0] - r * 0.5, p[1]); ctx.lineTo(p[0] + r * 0.5, p[1]); ctx.moveTo(p[0], p[1] - r * 0.5); ctx.lineTo(p[0], p[1] + r * 0.5);
      ctx.strokeStyle = '#fff'; ctx.lineWidth = 1; ctx.stroke();
      ctx.fillStyle = '#fff'; ctx.strokeStyle = '#000'; ctx.lineWidth = 3;
      ctx.strokeText(SHORT[id], p[0] + r * 1.5, p[1] - r * 0.8); ctx.fillText(SHORT[id], p[0] + r * 1.5, p[1] - r * 0.8);
    }
    st.pl.forEach((p, i) => {
      if (!p.point || Math.abs(p.t - st.t) > 0.05) return;
      const [x, y] = p.point;
      ctx.strokeStyle = PCOL[i]; ctx.lineWidth = lw * 1.5;
      ctx.beginPath(); ctx.arc(x, y, r * 2.4, 0, Math.PI * 2); ctx.stroke();
      ctx.fillStyle = PCOL[i]; ctx.beginPath(); ctx.arc(x, y, r * 0.6, 0, Math.PI * 2); ctx.fill();
      ctx.fillStyle = '#fff'; ctx.strokeStyle = '#000'; ctx.lineWidth = 3;
      const nm = p.name.trim() || (i ? 'Игрок 2' : 'Игрок 1');
      ctx.strokeText(nm, x + r * 2.8, y); ctx.fillText(nm, x + r * 2.8, y);
    });
  }

  // ---- мышь: постановка/перетаскивание точек, лупа ----
  function toImg(e) {
    const rc = canvas.getBoundingClientRect();
    return { x: ((e.clientX - rc.left) / rc.width) * W, y: ((e.clientY - rc.top) / rc.height) * H, s: rc.width / W };
  }
  function hitPoint(x, y, s) {
    const tol = 14 / s;
    let best = null, bd = Infinity;
    for (const id of Object.keys(st.points)) {
      const p = st.points[id];
      const d = Math.hypot(p[0] - x, p[1] - y);
      if (d < tol && d < bd) { bd = d; best = id; }
    }
    return best;
  }
  canvas.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    const { x, y, s } = toImg(e);
    if (st.step === 'calib') {
      const near = hitPoint(x, y, s);
      if (near) {
        st.sel = near; st.drag = near; canvas.setPointerCapture(e.pointerId);
        refreshCalib(); draw(); return;
      }
      if (!st.sel) return;
      st.points[st.sel] = [Math.round(x * 10) / 10, Math.round(y * 10) / 10];
      st.drag = st.sel; canvas.setPointerCapture(e.pointerId);
      const next = ORDER.find((id) => !st.points[id]);
      const placed = st.sel;
      pointsChanged();
      st._advanceTo = next || placed;
    } else {
      const p = st.pl[st.pick];
      p.point = [Math.round(x), Math.round(y)]; p.t = st.t;
      p.quadrantManual = false;
      p.quadrant = deriveQuadrant(p.point) || p.quadrant;
      if (st.pick === 0 && !isSel(st.pl[1])) st.pick = 1; // дальше — партнёр
      refreshPlayer(); draw();
    }
  });
  canvas.addEventListener('pointermove', (e) => {
    const { x, y, s } = toImg(e);
    if (st.drag) {
      st.points[st.drag] = [clamp(Math.round(x * 10) / 10, 0, W), clamp(Math.round(y * 10) / 10, 0, H)];
      draw();
    }
    // лупа
    loupe.hidden = false;
    const wr = wrap.getBoundingClientRect();
    const lx = e.clientX - wr.left, ly = e.clientY - wr.top;
    let left = lx + 24, top = ly - 174;
    if (left + 150 > wr.width) left = lx - 174;
    if (top < 0) top = ly + 24;
    loupe.style.left = `${left}px`; loupe.style.top = `${top}px`;
    const zoom = 4 * s; // увеличение относительно экрана
    const srcSize = 150 / zoom;
    const lctx = loupeCanvas.getContext('2d');
    lctx.imageSmoothingEnabled = false;
    lctx.fillStyle = '#000'; lctx.fillRect(0, 0, 150, 150);
    lctx.drawImage(canvas, x - srcSize / 2, y - srcSize / 2, srcSize, srcSize, 0, 0, 150, 150);
    lctx.strokeStyle = 'rgba(51,140,237,0.95)'; lctx.lineWidth = 1;
    lctx.beginPath(); lctx.moveTo(75, 0); lctx.lineTo(75, 68); lctx.moveTo(75, 82); lctx.lineTo(75, 150);
    lctx.moveTo(0, 75); lctx.lineTo(68, 75); lctx.moveTo(82, 75); lctx.lineTo(150, 75); lctx.stroke();
  });
  const endDrag = () => {
    if (st.drag) {
      st.drag = null;
      if (st._advanceTo) { st.sel = st._advanceTo; st._advanceTo = null; }
      pointsChanged();
    }
  };
  canvas.addEventListener('pointerup', endDrag);
  canvas.addEventListener('pointercancel', endDrag);
  canvas.addEventListener('pointerleave', () => { loupe.hidden = true; });
  function onKey(e) {
    if (e.target.closest('input, select, textarea')) return;
    if ((e.key === 'Delete' || e.key === 'Backspace') && st.step === 'calib' && st.points[st.sel]) {
      delete st.points[st.sel]; pointsChanged(); e.preventDefault();
    }
  }
  document.addEventListener('keydown', onKey);

  // ---- запуск ----
  async function run() {
    const why = canRun();
    if (why) return;
    errBox.hidden = true;
    runBtn.disabled = true; runBtn.textContent = 'Запускаю…';
    const points = Object.fromEntries(placedIds().map((id) => [id, st.points[id]]));
    const body = {
      calibration: { points },
      players: st.pl.filter((p, i) => i === 0 || isSel(p)).map((p, i) => ({
        name: p.name.trim() || (i ? 'Партнёр' : 'Игрок'), hand: p.hand,
        t: p.point ? p.t : st.t, point: p.point, quadrant: p.quadrant || null,
      })),
    };
    storage.set(calibKey, { points, saved: Date.now() });
    storage.set('padel.players', st.pl.map((p) => ({ name: p.name.trim(), hand: p.hand })));
    try {
      await api.analyze(video.id, body);
      location.hash = `#/progress/${encodeURIComponent(video.id)}`;
    } catch (e) {
      errBox.textContent = `Не удалось запустить анализ: ${e.message}`;
      errBox.hidden = false;
      runBtn.textContent = 'Запустить анализ';
      refreshRun();
    }
  }

  refreshCalib(); refreshPlayer(); draw();
  return () => { alive = false; document.removeEventListener('keydown', onKey); };
}
