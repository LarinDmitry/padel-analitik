// Экран отчёта: общий блок пары + блоки по игрокам (у каждого свой переключатель) + таблицы с правками
import { h, svg, clear, fmtTime, fmtDur, fmt, fmtPct, plural, debounce, download, pickFile, toast } from './util.js';
import { api } from './api.js';
import { computeStats, normalizeEdits, positionAt, PROFILE_HELP, PROFILE_LABEL } from './stats.js';
import { normalizeResult, playerList } from './normalize.js';
import { Clock, createPlayer, createMinimap, createTimeline } from './player.js';
import { hbarChart, divergingChart, stackBar, heatmapCourt, placementCourt, momentumChart, pairedBarChart } from './charts.js';
import { courtSvg, zoneOf } from './court.js';
import {
  SHOT_TYPES, SHOT_LABEL, SHOT_GROUPS, ZONE_LABEL, ZONE_SHORT, ZONE_HINT, DIR_LABEL, OUTCOME_LABEL, TEAM_LABEL, COLORS, shotColor,
  QUALITY_LEVELS, QUALITY_SCALE, QUALITY_RULE, qualityLevel,
} from './labels.js';

const HAND_LABEL = { right: 'правша', left: 'левша' };
const otherTeam = (t) => (t === 'us' ? 'them' : 'us');
const teamOf = (p) => (p === 'opp' ? 'them' : 'us');

/**
 * opts: { result, videoId, videoSrc }
 * возвращает функцию очистки
 */
export function renderReport(root, opts) {
  const result = normalizeResult(opts.result);
  const V = result.video;
  const fps = V.fps || 30;
  const duration = V.duration || (V.frames / fps) || 1;
  const players = playerList(result);
  const P = Object.fromEntries(players.map((p) => [p.key, p]));
  const nameOf = (key) => P[key]?.name || (key === 'opp' ? 'Соперник' : '—');
  const colorOf = (key) => (key === 'opp' ? COLORS.them : P[key]?.color || COLORS.us);
  const p2Sel = !!P.p2?.selected;
  let edits = normalizeEdits(result.edits);
  let stats = computeStats(result, edits);
  const overlays = { player: true, ball: true, labels: true, hits: null };
  const ui = { onlyDoubt: false, heatHalf: 'own', shotFilter: 'pair', editing: null, blocks: {} };
  let objectUrl = null;
  let savedOnce = false;

  // ---------- сохранение правок ----------
  const saveLbls = [];
  const setSaveStatus = (text, cls = '') => { for (const el of saveLbls) { el.textContent = text; el.className = `small save-status ${cls}`; } };
  const saveRemote = debounce(async () => {
    setSaveStatus('Сохранение…');
    try {
      await api.putEdits(opts.videoId, edits);
      setSaveStatus('Правки сохранены — они пойдут в обучение', 'ok');
      if (!savedOnce) { toast('Правки сохранены — они пойдут в обучение'); savedOnce = true; }
    } catch (e) {
      setSaveStatus(`Не удалось сохранить правки: ${e.message}`, 'bad');
      toast(`Не удалось сохранить правки: ${e.message}`, 4000);
    }
  }, 800);
  function changed() {
    stats = computeStats(result, edits);
    overlays.hits = stats.view.hits.filter((x) => x.active);
    if (opts.videoId) saveRemote();
    renderAll();
  }
  overlays.hits = stats.view.hits.filter((x) => x.active);

  // --- розыгрыши ---
  const pruneRally = (k) => { const e = edits.rallies[k]; if (e && !Object.values(e).some((v) => v !== undefined && v !== false && v !== null)) delete edits.rallies[k]; };
  function setRallyWinner(id, w) {
    const k = String(id); const e = (edits.rallies[k] ||= {});
    if (e.winner === w) delete e.winner; else e.winner = w;
    pruneRally(k); changed();
  }
  function setRallyEnd(id, value) {
    const k = String(id); const e = (edits.rallies[k] ||= {});
    if (!value) { delete e.winner; delete e.ender; } else {
      const [outcome, who] = value.split(':');
      e.ender = who;
      e.winner = outcome === 'winner' ? teamOf(who) : otherTeam(teamOf(who));
    }
    pruneRally(k); changed();
  }
  function toggleRallyDeleted(id) {
    const k = String(id); const e = (edits.rallies[k] ||= {});
    e.deleted = !e.deleted; if (!e.deleted) delete e.deleted; pruneRally(k); changed();
  }

  // --- удары ---
  const derivedZone = (player, t) => { const p = positionAt(result, player, Math.round(t * fps)); return p ? zoneOf(p[1]) : null; };
  const hasAutoLanding = (o) => !!((o.landing && o.landing.pos) || (o.bounce && o.bounce.pos));
  /** изменить поле удара; value === undefined — вернуть авто-значение */
  function editHit(x, field, value, { silent = false } = {}) {
    if (x.added) {
      const i = edits.added_hits.findIndex((a) => a.uid === x.uid);
      if (i < 0) return;
      const a = edits.added_hits[i];
      if (field === 'deleted') { if (value) { edits.added_hits.splice(i, 1); if (ui.editing === x.key) ui.editing = null; } }
      else if (field === 'ok') { /* добавленный вручную удар и так считается проверенным */ }
      else if (field === 'player' || field === 't') {
        const before = derivedZone(a.player, a.t);
        a[field] = value;
        if (!a.zone || a.zone === before) a.zone = derivedZone(a.player, a.t) || a.zone || null;
      } else if (value === undefined) delete a[field];
      else a[field] = value;
    } else {
      const k = x.key, o = x.auto;
      const e = (edits.hits[k] ||= {});
      if (field === 'deleted' || field === 'ok') { if (value) e[field] = true; else delete e[field]; }
      else {
        let same = value === undefined;
        if (!same && field === 't') same = Math.abs(value - o.t) < 0.005;
        else if (!same && field === 'to') same = value === null && !hasAutoLanding(o);
        else if (!same) same = value === o[field];
        if (same) delete e[field]; else e[field] = value;
      }
      if (!Object.keys(e).length) delete edits.hits[k];
    }
    if (!silent) changed();
  }
  function addHit() {
    clock.pause();
    const t = Math.round(clock.time * 100) / 100;
    const player = ['p1', 'p2', 'opp'].includes(ui.shotFilter) ? ui.shotFilter : 'p1';
    const uid = `u${Date.now().toString(36)}${Math.floor(Math.random() * 1296).toString(36)}`;
    const zone = derivedZone(player, t);
    edits.added_hits.push({ uid, t, player, type: 'forehand', zone, to: null });
    ui.editing = `u:${uid}`;
    if (ui.shotFilter !== 'all' && ui.shotFilter !== player && !(ui.shotFilter === 'pair' && player !== 'opp')) ui.shotFilter = 'all';
    changed();
    toast(`Удар добавлен на ${fmtTime(t, true)} — проверьте игрока и тип`);
    requestAnimationFrame(() => hitRows.get(ui.editing)?.scrollIntoView({ block: 'nearest', behavior: 'smooth' }));
  }
  function markAllOk() {
    const list = stats.view.hits.filter((x) => !x.added && !x.deleted && !x.ok);
    if (!list.length) { toast('Все удары уже отмечены как проверенные'); return; }
    if (!confirm(`Отметить ${list.length} ${plural(list.length, ['удар', 'удара', 'ударов'])} как проверенные («✓ верно»)? Они пойдут в обучение как правильные.`)) return;
    for (const x of list) editHit(x, 'ok', true, { silent: true });
    changed();
  }

  // ---------- каркас ----------
  clear(root);
  const clock = new Clock(duration);
  const title = p2Sel ? `${P.p1.name} и ${P.p2.name}` : P.p1.name;
  const head = h('div.report-head',
    h('div.grow', h('h1', `Отчёт: ${title}`),
      h('div.muted.small', `${V.name || 'видео'} · ${fmtDur(duration)} · ${V.width}×${V.height}, ${V.fps} к/с`)),
    h('div.row.no-print',
      opts.videoId ? h('a.btn', { href: `#/setup/${encodeURIComponent(opts.videoId)}` }, 'Перезапустить анализ') : null,
      h('button.btn', { onclick: exportJson, 'data-tip': 'result.json с вашими правками' }, 'Скачать JSON'),
      h('button.btn', { onclick: exportCsv, 'data-tip': 'Таблица ударов для Excel (с правками)' }, 'CSV ударов'),
      h('button.btn', { onclick: () => window.print() }, 'Печать / PDF'),
      h('button.btn.ghost', { onclick: resetEdits, 'data-tip': 'Удалить все ручные правки' }, 'Сбросить правки')));

  // частичный отчёт: анализ остановили раньше конца видео
  let partialBanner = null;
  if (result.partial) {
    const ps = result.partial.analyzed_sec || 0;
    partialBanner = h('div.card.no-print', { style: { margin: '0 0 14px', borderColor: '#d9a227' } },
      h('div', { style: { fontWeight: '600' } }, `Разобрана только часть видео: ${fmtDur(ps)} из ${fmtDur(duration)}`),
      h('div.muted.small', { style: { margin: '4px 0 10px' } }, 'Статистика ниже — только по этому отрезку. Продолжение начнётся с места остановки, уже разобранное не пересчитывается.'),
      opts.videoId ? h('button.btn.primary', {
        onclick: async (e) => {
          e.target.disabled = true;
          try { await api.resume(opts.videoId); location.hash = `#/progress/${encodeURIComponent(opts.videoId)}`; }
          catch (err) { e.target.disabled = false; toast(`Не удалось продолжить: ${err.message}`); }
        },
      }, 'Продолжить анализ') : null);
  }
  const playerHolder = h('div');
  const timeline = createTimeline({ duration, onSeek: (t) => clock.seek(t) });
  const timeLbl = h('span.time');
  const playBtn = h('button.btn', { onclick: () => clock.toggle(), 'aria-label': 'Воспроизведение/пауза' }, '▶');
  const rateSel = h('select', { 'aria-label': 'Скорость', onchange: (e) => clock.setRate(Number(e.target.value)) },
    ...[0.25, 0.5, 0.75, 1, 1.5, 2].map((r) => h('option', { value: r, selected: r === 1 }, `${String(r).replace('.', ',')}×`)));
  const toggle = (key, label) => h('label.chk', h('input', { type: 'checkbox', checked: true, onchange: (e) => { overlays[key] = e.target.checked; } }), label);
  const hitNavLbl = h('span.small.muted');
  const controls = h('div.controls',
    playBtn,
    h('button.btn.small', { onclick: () => jumpHit(-1), 'data-tip': 'Предыдущий удар (P)\nигроки — как в фильтре таблицы ударов' }, '⏮ удар'),
    h('button.btn.small', { onclick: () => jumpHit(1), 'data-tip': 'Следующий удар (N)\nигроки — как в фильтре таблицы ударов' }, 'удар ⏭'),
    h('button.btn.small.no-print', { onclick: addHit, 'data-tip': 'Добавить удар в текущий момент видео', 'aria-label': 'Добавить удар' }, '+ удар'),
    hitNavLbl, timeLbl, rateSel, h('span.grow'),
    toggle('player', 'Игроки'), toggle('ball', 'Мяч'), toggle('labels', 'Подписи ударов'));

  const minimap = createMinimap(result);
  const sideCard = h('div.side-panel',
    h('div.card.minimap-card', h('h4', 'Мини-карта'), minimap.el),
    h('div.card.small.muted.no-print', h('h4', 'Клавиши'),
      h('div', h('span.kbd', 'Пробел'), ' пауза · ', h('span.kbd', '←'), h('span.kbd', '→'), ' ±2 с'),
      h('div', { style: { marginTop: '4px' } }, h('span.kbd', ','), h('span.kbd', '.'), ' ±1 кадр · ', h('span.kbd', 'N'), h('span.kbd', 'P'), ' удары из фильтра таблицы')));

  const top = h('div.report-top', h('div', playerHolder, controls, timeline.el,
    h('div.legend.no-print', { style: { marginTop: '4px' } },
      h('span', h('i.swatch', { style: { background: COLORS.us } }), 'выиграли'),
      h('span', h('i.swatch', { style: { background: COLORS.them } }), 'проиграли'),
      h('span', h('i.swatch', { style: { background: 'repeating-linear-gradient(45deg,#7b8088 0 3px,transparent 3px 6px)' } }), 'сомнительно — проверьте'),
      ...players.map((p) => h('span', h('i.swatch', { style: { background: p.color, width: '3px' } }), `удары: ${p.name}`)))), sideCard);

  const pairEl = h('div');
  const blocksEl = h('div');
  const rallyWrap = h('div.table-wrap');
  const shotWrap = h('div.table-wrap.shots-wrap');
  const shotFilterSeg = h('div.seg', { role: 'radiogroup', 'aria-label': 'Чьи удары' });
  const doubtChk = h('input', { type: 'checkbox', onchange: (e) => { ui.onlyDoubt = e.target.checked; renderRallyTable(); } });
  const mkSave = () => { const el = h('span.small.save-status'); saveLbls.push(el); return el; };
  root.append(head, ...(partialBanner ? [partialBanner] : []), top, pairEl,
    h('div.section-title', h('h2', 'Игроки'), h('span.muted.small', 'у каждого блока свой переключатель игрока')), blocksEl,
    h('div', { style: { marginTop: '16px' } },
      h('div.card', h('div.filters', h('h3', { style: { margin: 0 } }, 'Розыгрыши'), mkSave(), h('span.grow'), h('label.chk', doubtChk, 'только сомнительные')),
        h('div.muted.small', { style: { marginBottom: '6px' } }, 'Исправьте победителя кнопками «Мы»/«Они» или выберите, как закончилось очко (виннер или ошибка конкретного игрока) — вся статистика пересчитается сразу. Повторный клик по кнопке снимает правку.'),
        rallyWrap),
      h('div.card', h('div.filters', h('h3', { style: { margin: 0 } }, 'Удары'), mkSave(), h('span.grow'), shotFilterSeg),
        h('div.row.no-print', { style: { margin: '0 0 8px', gap: '8px' } },
          h('button.btn.small.primary', { onclick: addHit, 'data-tip': 'Добавить удар в текущий момент видео' }, '+ Добавить удар'),
          h('button.btn.small', { onclick: markAllOk, 'data-tip': 'Отметить все неудалённые удары как проверенные — они станут примерами для обучения' }, 'Все удары проверены'),
          h('span.muted.small', 'Игрока, тип и зону можно менять прямо в таблице; «✎» — время и «куда» полетел мяч; «✓» — удар проверен; «✕» — ложное срабатывание.')),
        shotWrap)));

  // ---------- плеер ----------
  let player = null;
  function mountPlayer(src) {
    if (player?.video) { player.video.pause(); player.video.removeAttribute('src'); player.video.load(); }
    if (!src) clock.detachVideo();
    player = createPlayer(result, clock, { videoSrc: src, overlays, onAttachVideo: attachLocalVideo });
    clear(playerHolder).appendChild(player.el);
    const v = player.video;
    if (v) {
      v.addEventListener('error', () => {
        if (player.video !== v || !v.getAttribute('src')) return; // старое видео, которое мы сами выгрузили
        toast('Видео не удалось открыть в браузере (нужен MP4/H.264) — показана схема.', 5000);
        mountPlayer(null);
      }, { once: true });
    }
  }
  async function attachLocalVideo() {
    const f = await pickFile('video/*');
    if (!f) return;
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    objectUrl = URL.createObjectURL(f);
    mountPlayer(objectUrl);
    toast(`Видео подключено: ${f.name}`);
  }
  mountPlayer(opts.videoSrc || null);

  // ---------- навигация по ударам (по фильтру таблицы ударов) ----------
  const filterKeys = () => ({ pair: ['p1', 'p2'], p1: ['p1'], p2: ['p2'], opp: ['opp'], all: ['p1', 'p2', 'opp'] }[ui.shotFilter] || ['p1', 'p2']);
  const FILTER_LABEL = () => ({ pair: 'пара', p1: nameOf('p1'), p2: nameOf('p2'), opp: 'соперники', all: 'все удары' }[ui.shotFilter]);
  function navHits() { const ks = filterKeys(); return stats.view.hits.filter((x) => x.active && ks.includes(x.player)); }
  function jumpHit(dir) {
    const t = clock.time;
    const hs = navHits();
    let hit = null;
    if (dir > 0) hit = hs.find((x) => x.t - 1.5 > t + 0.05);
    else for (let i = hs.length - 1; i >= 0; i--) if (hs[i].t - 1.5 < t - 0.3) { hit = hs[i]; break; }
    if (hit) clock.seek(Math.max(0, hit.t - 1.5));
  }
  function onKey(e) {
    if (e.target.closest('input, select, textarea, [contenteditable]')) return;
    if (e.ctrlKey || e.metaKey || e.altKey) return;
    switch (e.key) {
      case ' ': clock.toggle(); break;
      case 'ArrowLeft': clock.seek(clock.time - 2); break;
      case 'ArrowRight': clock.seek(clock.time + 2); break;
      case ',': case 'б': case 'Б': clock.pause(); clock.seek(clock.time - 1 / fps); break;
      case '.': case 'ю': case 'Ю': clock.pause(); clock.seek(clock.time + 1 / fps); break;
      case 'n': case 'N': case 'т': case 'Т': jumpHit(1); break;
      case 'p': case 'P': case 'з': case 'З': jumpHit(-1); break;
      case 'Escape': hidePop(); return;
      default: return;
    }
    e.preventDefault();
  }
  document.addEventListener('keydown', onKey);

  // ---------- кадр ----------
  let lastPaused = null, curRally = null, curHit = null;
  const rallyRows = new Map(), hitRows = new Map();
  clock.on((t) => {
    player.draw(t);
    minimap.draw(t);
    timeline.tick(t);
    timeLbl.textContent = `${fmtTime(t, true)} / ${fmtTime(duration)}`;
    const p = clock.paused;
    if (p !== lastPaused) { playBtn.textContent = p ? '▶' : '⏸'; lastPaused = p; }
    const r = stats.view.rallies.find((x) => t >= x.start && t <= x.end + 0.5);
    const rid = r ? r.id : null;
    if (rid !== curRally) {
      rallyRows.get(curRally)?.classList.remove('current');
      rallyRows.get(rid)?.classList.add('current');
      curRally = rid;
    }
    let hid = null;
    const hs = stats.view.hits, ks = filterKeys();
    for (let i = hs.length - 1; i >= 0; i--) {
      const x = hs[i];
      if (!ks.includes(x.player)) continue;
      if (x.t <= t + 0.05) { if (t - x.t < 1.5) hid = x.key; break; }
    }
    if (hid !== curHit) {
      hitRows.get(curHit)?.classList.remove('current');
      hitRows.get(hid)?.classList.add('current');
      curHit = hid;
    }
  });

  // ---------- общие элементы ----------
  function kpi(v, l, s, tip) { return h('div.kpi', { 'data-tip': tip || null }, h('div.v.num', v), h('div.l', l), s ? h('div.s', s) : null); }
  function section(title, ...extra) { return h('div.section-title', h('h2', title), ...extra); }
  const sw = (color, round = false) => h('i.swatch', { style: { background: color, borderRadius: round ? '50%' : '3px' } });
  const shotsWord = (n) => plural(n, ['удар', 'удара', 'ударов']);
  const qColor = (q) => qualityLevel(q)?.color || null;
  const qText = (q, approx) => (q == null ? '—' : `${approx ? '≈' : ''}${Math.round(q)}`);

  // всплывающая подсказка «?» про качество
  const pop = h('div.popover', { hidden: true, role: 'dialog' });
  document.body.appendChild(pop);
  let popAnchor = null;
  function hidePop() { pop.hidden = true; popAnchor = null; }
  function showPop(anchor, content) {
    if (popAnchor === anchor && !pop.hidden) { hidePop(); return; }
    clear(pop).append(...content);
    pop.hidden = false;
    popAnchor = anchor;
    const r = anchor.getBoundingClientRect();
    const w = pop.offsetWidth, hh = pop.offsetHeight;
    let x = r.left + window.scrollX, y = r.bottom + window.scrollY + 6;
    x = Math.max(8, Math.min(x, window.scrollX + document.documentElement.clientWidth - w - 8));
    if (r.bottom + hh + 12 > window.innerHeight && r.top > hh + 12) y = r.top + window.scrollY - hh - 6;
    pop.style.left = `${x}px`; pop.style.top = `${y}px`;
  }
  const onDocClick = (e) => { if (!pop.hidden && !pop.contains(e.target) && e.target !== popAnchor && !popAnchor?.contains(e.target)) hidePop(); };
  document.addEventListener('click', onDocClick, true);
  function qualityInfo(hit) {
    const out = [h('div.pop-title', 'Качество удара 0–100')];
    if (hit) {
      out.push(h('div', { style: { margin: '2px 0 6px' } },
        `${nameOf(hit.player)} · ${SHOT_LABEL[hit.type] || hit.type} · ${fmtTime(hit.t, true)}: `,
        h('b', { style: { color: qColor(hit.quality) } }, qText(hit.quality, hit.qualityApprox)),
        hit.quality != null ? ` — ${qualityLevel(hit.quality).label}` : ''));
      const notes = hit.quality_notes || [];
      if (notes.length) out.push(h('ul.pop-notes', ...notes.map((n) => h('li', n))));
      else if (hit.quality != null) out.push(h('div.muted.small', 'Пояснений к этой оценке нет.'));
      if (hit.added) out.push(h('div.muted.small', 'Удар добавлен вручную — оценки качества нет.'));
      if (hit.qualityApprox) out.push(h('div.muted.small', '≈ — тип, игрок или «куда» исправлены вручную; показана авто-оценка, рассчитанная для исходных данных.'));
    }
    out.push(h('div.q-scale', ...QUALITY_LEVELS.slice().reverse().map((l) => h('span', h('i.swatch', { style: { background: l.color } }), `${l.min}–${l.min === 80 ? 100 : QUALITY_LEVELS[QUALITY_LEVELS.indexOf(l) - 1].min - 1} ${l.label}`))));
    out.push(h('div.small', QUALITY_RULE));
    return out;
  }
  const qInfoBtn = (hit = null) => {
    const b = h('button.info-btn.no-print', { type: 'button', 'aria-label': 'Как считается качество', title: QUALITY_SCALE });
    b.textContent = '?';
    b.addEventListener('click', (e) => { e.stopPropagation(); showPop(b, qualityInfo(hit)); });
    return b;
  };

  // ---------- блок пары ----------
  function renderPair() {
    const S = stats, Pt = S.points, E = Pt.enders;
    clear(pairEl);
    pairEl.append(section('Пара: очки'),
      h('div.grid2',
        h('div.card', h('div.kpis',
          kpi(`${Pt.won}:${Pt.lost}`, 'Выиграно : проиграно', Pt.unknown ? `не определено: ${Pt.unknown}` : `${Pt.decided} ${plural(Pt.decided, ['розыгрыш', 'розыгрыша', 'розыгрышей'])}`),
          kpi(fmtPct(Pt.pct), 'Выиграно розыгрышей'),
          kpi(Pt.serve.n ? `${Pt.serve.won}/${Pt.serve.n}` : '—', 'На своей подаче', Pt.serve.n ? fmtPct(Pt.serve.won / Pt.serve.n) : null),
          kpi(Pt.ret.n ? `${Pt.ret.won}/${Pt.ret.n}` : '—', 'На приёме', Pt.ret.n ? fmtPct(Pt.ret.won / Pt.ret.n) : null),
          kpi(Pt.longest ? `${Pt.longest.shots}` : '—', 'Самый длинный розыгрыш', Pt.longest ? `${shotsWord(Pt.longest.shots)} · ${fmt(Pt.longest.dur, 0)} с · №${Pt.longest.id}` : null),
          kpi(fmt(Pt.avgShots), 'Ударов в розыгрыше', Pt.avgDur != null ? `в среднем ${fmt(Pt.avgDur, 1)} с` : null))),
        h('div.card', h('h4', 'Ход матча (накопленная разница розыгрышей)'), momentumChart(Pt.momentum, { onClick: (s) => { const r = S.view.rallyById.get(s.id); if (r) clock.seek(r.start); } }))),
      h('div.grid2', { style: { marginTop: '16px' } },
        h('div.card',
          h('h3', 'Кто закончил очко'),
          h('table.tbl', h('thead', h('tr', h('th', 'Последний удар'), h('th.num', 'Мы выиграли'), h('th.num', 'Мы проиграли'))),
            h('tbody', ...['p1', 'p2', 'opp'].map((k) => h('tr', { style: { cursor: 'default' } },
              h('td', sw(colorOf(k), true), k === 'opp' ? 'Соперники' : nameOf(k)),
              h('td.num', String(E[k].won)), h('td.num', String(E[k].lost)))))),
          h('div.muted.small', { style: { marginTop: '6px' } }, 'Удар нашего игрока + выиграли = его виннер, проиграли = его ошибка. Удар соперника + выиграли = ошибка соперника. Учитываются ваши правки в таблицах ниже.')),
        h('div.card',
          h('h3', 'Синхронность пары'),
          h('div.kpis',
            kpi(S.sync ? `${fmt(S.sync.avgDist)} м` : '—', 'Среднее расстояние между вами', null, 'По кадрам розыгрышей, где видны оба игрока'),
            kpi(S.sync ? fmtPct(S.sync.samePct) : '—', 'Времени в одной зоне', null, 'Зоны: у сетки (< 4 м), ничейная (4–7 м), задняя (> 7 м)')),
          h('h4', { style: { marginTop: '14px' } }, 'Советы паре'),
          S.pairTips.length ? h('ul.tips', ...S.pairTips.map((t) => h(`li.${t.kind}`, t.text))) : h('div.muted', 'Нет замечаний'))));
  }

  // ---------- блоки игроков с собственным переключателем ----------
  const SEL_OPTS = () => [...players.map((p) => ({ id: p.key, label: p.key === 'p2' && !p.selected ? 'Партнёр' : p.name, color: p.color })), { id: 'both', label: 'Оба' }];
  function pblock(id, titleParts, renderBody, { extra = null, wide = false } = {}) {
    const body = h('div');
    const seg = h('div.seg.seg-sm.no-print', { role: 'radiogroup', 'aria-label': 'Игрок' });
    const card = h(`div.card.pblock${wide ? '.wide' : ''}`, h('div.filters', h('h3', { style: { margin: 0 } }, ...titleParts), h('span.grow'), extra ? extra() : null, seg), body);
    function draw() {
      const sel = ui.blocks[id] || 'p1';
      clear(seg);
      for (const o of SEL_OPTS()) {
        seg.appendChild(h(`button${sel === o.id ? '.on' : ''}`, {
          role: 'radio', 'aria-checked': String(sel === o.id),
          onclick: () => { ui.blocks[id] = o.id; draw(); },
        }, o.color ? sw(o.color, true) : null, o.label));
      }
      card.style.borderTopColor = sel === 'both' ? '#9ea4ad' : colorOf(sel);
      clear(body);
      const content = renderBody(sel);
      body.append(...(Array.isArray(content) ? content : [content]).filter((c) => c != null && c !== false));
    }
    draw();
    return card;
  }
  const both2 = (fn) => h('div.both-cols', ...['p1', 'p2'].map((k) => h('div', h('div.both-name', sw(colorOf(k), true), nameOf(k)), fn(k))));

  function renderBlocks() {
    clear(blocksEl);
    const notes = [];
    for (const p of players) {
      const Z = stats.players[p.key].positioning;
      if (p.key === 'p2' && !p.selected) notes.push(h('div.note', 'Партнёр не был отмечен при настройке: его удары и позиция определены по стороне корта, поэтому точность ниже. В следующий раз отметьте на кадре и второго игрока.'));
      if (Z.derived) notes.push(h('div.note', `Покадровой дорожки игрока ${p.name} в файле нет — позиция восстановлена по мини-карте (раз в несколько кадров).`));
    }
    if (notes.length) blocksEl.append(h('div', { style: { display: 'grid', gap: '8px', marginBottom: '12px' } }, ...notes));
    const handLine = players.filter((p) => p.selected !== false).map((p) => `${p.name} — ${HAND_LABEL[p.hand] || '?'}`).join(' · ');
    if (handLine) blocksEl.append(h('div.muted.small', { style: { margin: '-4px 0 10px' } }, handLine));

    blocksEl.append(
      h('div.grid2', pblock('shots', ['Удары по типам'], shotsBlock), pblock('quality', ['Качество ударов ', qInfoBtn()], qualityBlock)),
      h('div.grid2', { style: { marginTop: '16px' } }, pblock('zones', ['Время в зонах'], zonesBlock),
        pblock('heat', ['Тепловая карта перемещений'], heatBlock, {
          extra: () => h('div.seg.seg-sm.no-print', { style: { marginRight: '6px' } },
            h('button', { class: ui.heatHalf === 'own' ? 'on' : '', onclick: () => { ui.heatHalf = 'own'; renderBlocks(); } }, 'Своя половина'),
            h('button', { class: ui.heatHalf === 'both' ? 'on' : '', onclick: () => { ui.heatHalf = 'both'; renderBlocks(); } }, 'Весь корт')),
        })),
      h('div.grid2', { style: { marginTop: '16px' } }, pblock('placement', ['Куда летят удары'], placementBlock), pblock('dirs', ['Направление'], directionBlock)),
      h('div.grid2', { style: { marginTop: '16px' } }, pblock('profile', ['Профиль ', h('span.muted.small', '(0–100, наведите для формулы)')], profileBlock), pblock('tips', ['Рекомендации'], tipsBlock)),
      h('div', { style: { marginTop: '16px' } }, compareBlock()));
  }

  const statsOf = (sel) => (sel === 'both' ? stats.both : stats.players[sel]);

  function shotsBlock(sel) {
    const T = statsOf(sel).shots;
    const typeRows = T.types.filter((r) => r.n).map((r) => ({ label: SHOT_LABEL[r.type] || r.type, value: r.n, color: shotColor(r.type), tip: `${SHOT_LABEL[r.type] || r.type}: ${r.n} ${shotsWord(r.n)}${r.avgQ != null ? `\nсреднее качество ${Math.round(r.avgQ)}` : ''}` }));
    const weRows = T.types.filter((r) => r.winners || r.errors).map((r) => ({ label: SHOT_LABEL[r.type] || r.type, left: r.errors, right: r.winners, ue: r.ue }));
    return [
      h('div.kpis',
        kpi(String(T.n), 'Ударов всего'),
        kpi(String(T.winners), 'Виннеров', null, 'Розыгрыш закончился ударом игрока и выигран нами'),
        kpi(String(T.errors), 'Ошибок', null, 'Розыгрыш закончился ударом игрока и проигран'),
        kpi(String(T.ue), 'Невынужденных', T.ueRate != null ? `${fmtPct(T.ueRate)} розыгрышей` : null,
          'Ошибка считается невынужденной, если предыдущий удар соперника не был атакующим (смэш, вибора, бахада, бандеха, воллей) и медленнее 70 км/ч, а сам удар — не после стекла.')),
      h('h4', { style: { marginTop: '14px' } }, 'По типам'), typeRows.length ? hbarChart(typeRows) : h('div.muted', 'Нет ударов'),
      h('h4', { style: { marginTop: '14px' } }, 'Виннеры и ошибки по типам'), weRows.length ? divergingChart(weRows) : h('div.muted', 'Нет завершающих ударов'),
      sel === 'both' ? h('div.muted.small', { style: { marginTop: '6px' } }, `Сумма ударов ${nameOf('p1')} и ${nameOf('p2')}.`) : null,
    ];
  }

  function qualityBlock(sel) {
    if (sel === 'both') {
      const A = stats.players.p1.shots, B = stats.players.p2.shots;
      const types = [...new Set([...A.types, ...B.types].filter((r) => r.avgQ != null).map((r) => r.type))];
      const qOf = (S, t) => { const r = S.types.find((x) => x.type === t); return r && r.avgQ != null ? Math.round(r.avgQ) : null; };
      const rows = types.map((t) => ({ label: SHOT_LABEL[t] || t, a: qOf(A, t), b: qOf(B, t) }));
      rows.sort((x, y) => (y.a ?? 0) + (y.b ?? 0) - (x.a ?? 0) - (x.b ?? 0));
      return [
        h('div.kpis',
          kpi(qText(A.avgQ), `Среднее: ${nameOf('p1')}`, A.avgQ != null ? qualityLevel(A.avgQ).label : null),
          kpi(qText(B.avgQ), `Среднее: ${nameOf('p2')}`, B.avgQ != null ? qualityLevel(B.avgQ).label : null)),
        h('h4', { style: { marginTop: '14px' } }, 'Среднее качество по типам'),
        rows.length ? pairedBarChart(rows, { colors: [colorOf('p1'), colorOf('p2')], names: [nameOf('p1'), nameOf('p2')], valueColor: qColor }) : h('div.muted', 'Нет оценок'),
        qLegend(),
      ];
    }
    const T = statsOf(sel).shots;
    const rows = T.types.filter((r) => r.avgQ != null).map((r) => ({
      label: SHOT_LABEL[r.type] || r.type, value: Math.round(r.avgQ), color: qColor(r.avgQ), valueColor: qColor(r.avgQ),
      tip: `${SHOT_LABEL[r.type] || r.type}: качество ${Math.round(r.avgQ)} из 100 — ${qualityLevel(r.avgQ).label} (${r.q.length} ${plural(r.q.length, ['оценка', 'оценки', 'оценок'])})`,
    }));
    const kv = h('div.kpi', h('div.v.num', { style: { color: qColor(T.avgQ) } }, qText(T.avgQ)), h('div.l', 'Среднее качество'), h('div.s', T.avgQ != null ? `${qualityLevel(T.avgQ).label} · из 100` : 'из 100'));
    return [h('div.kpis', kv), h('h4', { style: { marginTop: '14px' } }, 'Среднее качество по типам'),
      rows.length ? hbarChart(rows, { max: 100 }) : h('div.muted', 'Нет оценок'), qLegend()];
  }
  const qLegend = () => h('div.legend', { style: { marginTop: '6px' } }, ...QUALITY_LEVELS.slice().reverse().map((l) => h('span', sw(l.color), l.label)));

  function zonesView(k) {
    const Z = stats.players[k].positioning;
    const parts = Z.zones ? ['net', 'mid', 'back'].map((z) => ({ key: z, label: ZONE_LABEL[z], hint: ZONE_HINT[z], value: Z.zones[z], color: COLORS.zones[z] })) : null;
    return [parts ? stackBar(parts) : h('div.muted', 'Нет данных о позиции'),
      h('div.kpis', { style: { marginTop: '14px' } },
        kpi(Z.dist ? `${fmt(Z.dist / 1000, 2)} км` : '—', 'Пройдено за видео', Z.distRally ? `в розыгрышах: ${Math.round(Z.distRally)} м` : null, 'Сумма шагов по сглаженной траектории; скачки > 1 м за кадр и кадры без игрока не учитываются'),
        kpi(String(Z.approaches), 'Выходов к сетке', null, 'Переходы из задней или ничейной зоны в зону у сетки (< 4 м), длящиеся ≥ 0,5 с'),
        kpi(Z.coverage != null ? fmtPct(Z.coverage) : '—', 'Игрок найден в кадре', null, 'Доля кадров, где трекер нашёл игрока'))];
  }
  function zonesBlock(sel) {
    const intro = h('div.muted.small', { style: { marginBottom: '8px' } }, 'Во время розыгрышей');
    if (sel !== 'both') return [intro, ...zonesView(sel)];
    return [intro, ...['p1', 'p2'].map((k) => h('div', { style: { marginBottom: '14px' } }, h('div.both-name', sw(colorOf(k), true), nameOf(k)), ...zonesView(k)))];
  }

  function heatView(k, maxW) {
    const Z = stats.players[k].positioning;
    return h('div', { style: { maxWidth: maxW, margin: '0 auto' } }, heatmapCourt(Z, { half: ui.heatHalf === 'own' ? Z.side : null }));
  }
  function heatBlock(sel) {
    const own = ui.heatHalf === 'own';
    if (sel !== 'both') return heatView(sel, own ? '300px' : '220px');
    return both2((k) => heatView(k, own ? '260px' : '180px'));
  }

  function placementBlock(sel) {
    const pts = statsOf(sel).placement.map((p) => ({ ...p, who: sel === 'both' ? nameOf(p.player) : null }));
    if (!pts.length) {
      return h('div.empty-hint', 'Пока нет данных о том, куда летят удары — отметьте «куда» в таблице ударов (кнопка «✎» в строке удара).');
    }
    const allFar = pts.every((p) => p.y >= 10), allNear = pts.every((p) => p.y <= 10);
    const half = allFar ? 'far' : allNear ? 'near' : null;
    const nRecv = pts.filter((p) => p.source === 'receiver').length;
    return [
      h('div.muted.small', { style: { marginBottom: '6px' } }, `${pts.length} ${shotsWord(pts.length)}${nRecv ? `, из них ${nRecv} — ≈ оценка по месту приёма` : ''}. Клик по точке — к удару на видео.`),
      h('div', { style: { maxWidth: half ? '300px' : '220px', margin: '0 auto' } },
        placementCourt(pts, { half, onClick: (p) => clock.seek(Math.max(0, p.t - 1.5)) })),
    ];
  }

  function directionBlock(sel) {
    const S = statsOf(sel), D = S.directions, X = S.extra;
    const parts = D.total ? ['parallel', 'center', 'cross'].map((k) => ({ key: k, label: DIR_LABEL[k], value: D.cnt[k] / D.total, color: COLORS.dirs[k] })) : null;
    return [
      h('div.muted.small', { style: { marginBottom: '8px' } }, `Без подач${D.total ? ` · ${D.total} ${shotsWord(D.total)}` : ''}`),
      parts ? stackBar(parts) : h('div.empty-hint', 'Нет данных о направлении — отметьте «куда» в таблице ударов.'),
      h('div.kpis', { style: { marginTop: '14px' } },
        kpi(X.lobs.avgDepth != null ? `${fmt(X.lobs.avgDepth)} м` : '—', 'Средняя глубина свечи', `${X.lobs.n} ${plural(X.lobs.n, ['свеча', 'свечи', 'свечей'])}`, 'Расстояние от сетки до места, куда упала свеча; хорошая свеча — 8+ м'),
        kpi(X.serves.inPct != null ? fmtPct(X.serves.inPct) : '—', 'Подач в корт', `${X.serves.n} ${plural(X.serves.n, ['подача', 'подачи', 'подач'])}`),
        kpi(X.lobs.deep ? `${X.lobs.deepNet}/${X.lobs.deep}` : '—', 'Выход к сетке после глубокой свечи', null, 'Глубокая свеча (≥ 7 м) → в течение 3 с игрок оказался ближе 4 м к сетке')),
      sel === 'both' ? h('div.muted.small', { style: { marginTop: '6px' } }, 'Сумма по обоим игрокам.') : null,
    ];
  }

  function profileBlock(sel) {
    if (sel === 'both') {
      const A = stats.players.p1, B = stats.players.p2;
      const bar = (v, color) => h('div.cmp-bar', h('div.bar', h('div', { style: { width: `${v ?? 0}%`, background: v == null ? 'transparent' : color } })), h('span.val', v == null ? '—' : String(Math.round(v))));
      const prof = h('div');
      for (const key of Object.keys(PROFILE_LABEL)) {
        prof.appendChild(h('div.profile-cmp', { 'data-tip': PROFILE_HELP[key], tabindex: 0 },
          h('span', PROFILE_LABEL[key]), bar(A.profile[key], colorOf('p1')), bar(B.profile[key], colorOf('p2'))));
      }
      return [h('div.legend', { style: { marginBottom: '8px' } }, h('span', sw(colorOf('p1'), true), nameOf('p1')), h('span', sw(colorOf('p2'), true), nameOf('p2'))),
        prof, h('div.muted.small', { style: { marginTop: '6px' } }, '«—» — мало данных в этом фрагменте.')];
    }
    const S = stats.players[sel];
    const prof = h('div');
    for (const key of Object.keys(PROFILE_LABEL)) {
      const v = S.profile[key];
      prof.appendChild(h('div.profile-row', { 'data-tip': PROFILE_HELP[key], tabindex: 0 },
        h('span', PROFILE_LABEL[key]),
        h('div.bar', h('div', { style: { width: `${v ?? 0}%`, background: v == null ? 'transparent' : colorOf(sel) } })),
        h('span.val', v == null ? h('span.muted', '—') : Math.round(v))));
    }
    return [prof, h('div.muted.small', { style: { marginTop: '6px' } }, '«—» — мало данных в этом фрагменте.')];
  }

  function tipsBlock(sel) {
    const list = (k) => h('ul.tips', ...stats.players[k].tips.map((t) => h(`li.${t.kind}`, t.text)));
    if (sel !== 'both') return list(sel);
    return ['p1', 'p2'].map((k) => h('div', { style: { marginBottom: '10px' } }, h('div.both-name', sw(colorOf(k), true), nameOf(k)), list(k)));
  }

  function compareBlock() {
    const A = stats.players.p1, B = stats.players.p2;
    const row = (label, fa, fb) => h('tr', { style: { cursor: 'default' } }, h('td', label), h('td.num', fa), h('td.num', fb));
    const pctOr = (z, k) => (z ? fmtPct(z[k]) : '—');
    const qCellV = (v) => h('span', { style: { color: qColor(v), fontWeight: '600' } }, qText(v));
    const tbl = h('table.tbl.cmp',
      h('thead', h('tr', h('th', ''), h('th.num', sw(colorOf('p1'), true), nameOf('p1')), h('th.num', sw(colorOf('p2'), true), nameOf('p2')))),
      h('tbody',
        row('Ударов', String(A.shots.n), String(B.shots.n)),
        row('Виннеров', String(A.shots.winners), String(B.shots.winners)),
        row('Ошибок', String(A.shots.errors), String(B.shots.errors)),
        row('Невынужденных ошибок', String(A.shots.ue), String(B.shots.ue)),
        h('tr', { style: { cursor: 'default' } }, h('td', 'Среднее качество удара ', qInfoBtn()), h('td.num', qCellV(A.shots.avgQ)), h('td.num', qCellV(B.shots.avgQ))),
        row('Время у сетки', pctOr(A.positioning.zones, 'net'), pctOr(B.positioning.zones, 'net')),
        row('Время в ничейной зоне', pctOr(A.positioning.zones, 'mid'), pctOr(B.positioning.zones, 'mid')),
        row('Пройдено', A.positioning.dist ? `${Math.round(A.positioning.dist)} м` : '—', B.positioning.dist ? `${Math.round(B.positioning.dist)} м` : '—'),
        row('Выходов к сетке', String(A.positioning.approaches), String(B.positioning.approaches)),
        row('Подач в корт', A.extra.serves.inPct != null ? fmtPct(A.extra.serves.inPct) : '—', B.extra.serves.inPct != null ? fmtPct(B.extra.serves.inPct) : '—'),
        row('Средняя глубина свечи', A.extra.lobs.avgDepth != null ? `${fmt(A.extra.lobs.avgDepth)} м` : '—', B.extra.lobs.avgDepth != null ? `${fmt(B.extra.lobs.avgDepth)} м` : '—')));
    return h('div.card', h('h3', 'Сравнение игроков'), tbl);
  }

  // ---------- таблица розыгрышей ----------
  function endOptions() {
    return [
      { v: 'winner:p1', l: `Виннер ${nameOf('p1')}` }, { v: 'error:p1', l: `Ошибка ${nameOf('p1')}` },
      { v: 'winner:p2', l: `Виннер ${nameOf('p2')}` }, { v: 'error:p2', l: `Ошибка ${nameOf('p2')}` },
      { v: 'winner:opp', l: 'Виннер соперников' }, { v: 'error:opp', l: 'Ошибка соперников' },
      { v: '', l: '—' },
    ];
  }
  function renderRallyTable() {
    rallyRows.clear();
    const tbody = h('tbody');
    for (const r of stats.view.rallies) {
      if (ui.onlyDoubt && !r.uncertain) continue;
      const w = r.winnerEff;
      const wBtn = (team) => h(`button.btn.small${w === team ? (team === 'us' ? '.on' : '.on-them') : ''}`, {
        onclick: (e) => { e.stopPropagation(); setRallyWinner(r.id, team); },
        'aria-pressed': String(w === team),
        'data-tip': edits.rallies[String(r.id)]?.winner === team ? 'Ваша правка — кликните, чтобы вернуть авто-оценку' : `Отметить: выиграли ${team === 'us' ? 'мы' : 'они'}`,
      }, TEAM_LABEL[team]);
      const cur = r.endOutcome && r.enderPlayer ? `${r.endOutcome}:${r.enderPlayer}` : '';
      const endSel = h('select.end-sel', {
        'aria-label': 'Как закончилось очко', onclick: (e) => e.stopPropagation(), onchange: (e) => setRallyEnd(r.id, e.target.value),
        'data-tip': 'Виннер — очко выиграла команда этого игрока; ошибка — проиграла.\n«—» — вернуть авто-оценку.',
      }, ...endOptions().map((o) => h('option', { value: o.v, selected: o.v === cur }, o.l)));
      if (r.enderEdit) endSel.classList.add('edited');
      const en = r.enderPlayer;
      const enderCell = en ? h('span', sw(colorOf(en), true), en === 'opp' ? 'Соперники' : nameOf(en),
        r.endOutcome ? h(`span.pill.${r.endOutcome === 'winner' ? 'win' : 'err'}`, { style: { marginLeft: '6px' } }, OUTCOME_LABEL[r.endOutcome]) : null,
        r.enderHit ? h('span.muted.small', ` · ${SHOT_LABEL[r.enderHit.type] || ''}`) : h('span.muted.small', ' · удар не найден')) : h('span.muted', '—');
      const edited = !!edits.rallies[String(r.id)]?.winner || !!r.enderEdit;
      const tr = h(`tr${r.deleted ? '.deleted' : ''}`, { onclick: () => clock.seek(r.start) },
        h('td.num', String(r.id)),
        h('td.num', fmtTime(r.start)),
        h('td.num', String(r.shots)),
        h('td', r.server_team ? h(`span.pill.${r.server_team}`, TEAM_LABEL[r.server_team]) : '—'),
        h('td.keep', h('div.row', { style: { gap: '4px', flexWrap: 'nowrap' } }, wBtn('us'), wBtn('them'),
          edited ? h('span.pill', { 'data-tip': `Авто: ${r.winner ? TEAM_LABEL[r.winner] : 'не определено'}` }, 'правка')
            : r.uncertain ? h('span.pill.warn', { 'data-tip': `Авто-оценка не уверена (${Math.round((r.winner_conf ?? 0) * 100)}%) — проверьте по видео` }, '?') : null)),
        h('td.keep', endSel),
        h('td.nowrap', enderCell),
        h('td.small.muted', r.reason || ''),
        h('td.keep', h('button.btn.small.ghost', { onclick: (e) => { e.stopPropagation(); toggleRallyDeleted(r.id); }, 'data-tip': r.deleted ? 'Вернуть розыгрыш' : 'Удалить (не розыгрыш / ложное срабатывание)' }, r.deleted ? '↺' : '✕')));
      rallyRows.set(r.id, tr);
      tbody.appendChild(tr);
    }
    if (!tbody.children.length) tbody.appendChild(h('tr', h('td', { colspan: 9 }, h('span.muted', ui.onlyDoubt ? 'Сомнительных розыгрышей нет' : 'Розыгрыши не найдены'))));
    const st = rallyWrap.scrollTop;
    clear(rallyWrap).appendChild(h('table.tbl', h('thead', h('tr', h('th.num', '#'), h('th.num', 'Время'), h('th.num', 'Удары'), h('th', 'Подача'), h('th', 'Победитель'), h('th', 'Как закончилось'), h('th', 'Кто закончил очко'), h('th', 'Причина'), h('th', ''))), tbody));
    rallyWrap.scrollTop = st;
    curRally = undefined;
  }

  // ---------- таблица ударов ----------
  function renderShotFilter() {
    clear(shotFilterSeg);
    const o2 = [{ id: 'pair', label: 'Пара' }, ...players.map((p) => ({ id: p.key, label: p.name, color: p.color })), { id: 'opp', label: 'Соперники', color: COLORS.them }, { id: 'all', label: 'Все' }];
    for (const o of o2) {
      shotFilterSeg.appendChild(h(`button${ui.shotFilter === o.id ? '.on' : ''}`, {
        role: 'radio', 'aria-checked': String(ui.shotFilter === o.id),
        onclick: () => { ui.shotFilter = o.id; renderShotFilter(); renderShotTable(); updateTimeline(); },
      }, o.color ? sw(o.color, true) : null, o.label));
    }
    hitNavLbl.textContent = FILTER_LABEL();
  }
  function updateTimeline() {
    const f = ui.shotFilter === 'p1' || ui.shotFilter === 'p2' ? ui.shotFilter : 'both';
    timeline.update(stats, { focus: f, names: Object.fromEntries(players.map((p) => [p.key, p.name])) });
  }

  function typeSelect(x) {
    const sel = h('select', { 'aria-label': 'Тип удара', onclick: (e) => e.stopPropagation(), onchange: (e) => editHit(x, 'type', e.target.value) });
    for (const g of SHOT_GROUPS) {
      const og = h('optgroup', { label: g.label });
      for (const t of SHOT_TYPES.filter((tt) => g.types.includes(tt))) og.appendChild(h('option', { value: t, selected: t === x.type }, SHOT_LABEL[t]));
      sel.appendChild(og);
    }
    if (x.editedFields.has('type')) sel.classList.add('edited');
    return sel;
  }
  function playerSelect(x) {
    const sel = h('select', { 'aria-label': 'Игрок', onclick: (e) => e.stopPropagation(), onchange: (e) => editHit(x, 'player', e.target.value) },
      ...['p1', 'p2', 'opp'].map((k) => h('option', { value: k, selected: k === x.player }, k === 'opp' ? 'Соперник' : nameOf(k))));
    if (x.editedFields.has('player')) sel.classList.add('edited');
    return sel;
  }
  function zoneSelect(x) {
    const sel = h('select', { 'aria-label': 'Зона игрока при ударе', onclick: (e) => e.stopPropagation(), onchange: (e) => editHit(x, 'zone', e.target.value || undefined) },
      ...(x.zone ? [] : [h('option', { value: '', selected: true }, '—')]),
      ...['net', 'mid', 'back'].map((z) => h('option', { value: z, selected: z === x.zone }, ZONE_SHORT[z])));
    if (x.editedFields.has('zone')) sel.classList.add('edited');
    return sel;
  }
  function landingText(x) {
    if (!x.landing) return h('span.muted', '—');
    const L = x.landing;
    const txt = `${DIR_LABEL[x.direction] || '—'}${x.depth_m != null ? ` · ${fmt(x.depth_m)} м` : ''}${L.in_court === false ? ' · аут' : ''}`;
    return h('span', { 'data-tip': `x ${fmt(L.pos[0])} м, y ${fmt(L.pos[1])} м${L.source === 'receiver' ? '\n≈ оценка по месту приёма' : L.source === 'manual' ? '\nотмечено вручную' : '\nпо отскоку мяча'}` },
      L.source === 'receiver' ? '≈ ' : '', txt);
  }
  function qualityCell(x) {
    if (x.quality == null) return h('span.muted', '—');
    const b = h('button.q-btn', { type: 'button', style: { color: qColor(x.quality) }, 'aria-label': 'Почему такая оценка' }, qText(x.quality, x.qualityApprox));
    b.addEventListener('click', (e) => { e.stopPropagation(); showPop(b, qualityInfo(x)); });
    return b;
  }

  function editorRow(x, ncol) {
    const tInp = h('input', { type: 'number', step: '0.01', min: 0, max: duration.toFixed(2), value: x.t.toFixed(2), style: { width: '90px' }, 'aria-label': 'Время удара, с' });
    const applyT = (t) => { if (!Number.isFinite(t)) return; editHit(x, 't', Math.round(Math.max(0, Math.min(duration, t)) * 100) / 100); };
    tInp.addEventListener('change', () => applyT(Number(String(tInp.value).replace(',', '.'))));
    // мини-корт «куда»
    const auto = x.auto ? (x.auto.landing?.pos ? x.auto.landing : x.auto.bounce?.pos ? { ...x.auto.bounce, source: 'bounce' } : null) : null;
    const PAD = 14, SC = 9;
    const c = courtSvg({ scale: SC, pad: PAD, cls: 'court-pick' });
    if (auto) {
      const ax = c.sx(auto.pos[0]), ay = c.sy(auto.pos[1]);
      c.g.appendChild(svg('circle', { cx: ax, cy: ay, r: 5, fill: 'none', stroke: '#c9cdd3', 'stroke-width': 1.5, 'stroke-dasharray': auto.source === 'receiver' ? '2 2' : null, 'data-tip': `авто: ${auto.source === 'receiver' ? '≈ место приёма' : 'отскок мяча'}` }));
    }
    if (x.pos) c.g.appendChild(svg('rect', { x: c.sx(x.pos[0]) - 3.5, y: c.sy(x.pos[1]) - 3.5, width: 7, height: 7, rx: 1.5, fill: colorOf(x.player), 'data-tip': 'игрок в момент удара' }));
    if (x.landing) {
      const lx = c.sx(x.landing.pos[0]), ly = c.sy(x.landing.pos[1]);
      if (x.pos) c.g.appendChild(svg('line', { x1: c.sx(x.pos[0]), y1: c.sy(x.pos[1]), x2: lx, y2: ly, stroke: COLORS.ball, 'stroke-width': 1, 'stroke-dasharray': '3 3', opacity: 0.7 }));
      c.g.appendChild(svg('circle', { cx: lx, cy: ly, r: 4.5, fill: COLORS.ball, stroke: '#181a1e', 'stroke-width': 1.5 }));
    }
    c.el.addEventListener('click', (e) => {
      const m = c.el.getScreenCTM();
      if (!m) return;
      const pt = c.el.createSVGPoint(); pt.x = e.clientX; pt.y = e.clientY;
      const q = pt.matrixTransform(m.inverse());
      const mx = (q.x - PAD) / SC, my = c.y1 - (q.y - PAD) / SC;
      const to = [Math.round(Math.max(-1, Math.min(11, mx)) * 100) / 100, Math.round(Math.max(-1, Math.min(21, my)) * 100) / 100];
      editHit(x, 'to', to);
    });
    const toEdited = x.added ? !!x.landing : x.editedFields.has('to');
    const notes = x.quality_notes || [];
    const box = h('div.hit-editor',
      h('div.ed-col',
        h('div.ed-label', 'Время удара'),
        h('div.row', { style: { gap: '6px' } }, tInp, h('span.muted.small', 'с'),
          h('button.btn.small', { onclick: () => applyT(clock.time), 'data-tip': 'Поставить время, на котором сейчас стоит видео' }, 'взять текущее время видео'),
          h('button.btn.small.ghost', { onclick: () => clock.seek(Math.max(0, x.t - 1.5)) }, '▶ к удару')),
        x.editedFields.has('t') ? h('div.small.muted', `Авто: ${fmtTime(x.auto.t, true)} · `, h('a', { href: '#', onclick: (e) => { e.preventDefault(); editHit(x, 't', undefined); } }, 'вернуть')) : null,
        h('div.ed-label', { style: { marginTop: '12px' } }, 'Отметки'),
        h('div.row', { style: { gap: '6px' } },
          x.added ? h('span.pill', 'добавлен вручную') : h(`button.btn.small${x.ok ? '.on' : ''}`, { onclick: () => editHit(x, 'ok', !x.ok), 'aria-pressed': String(x.ok) }, x.ok ? '✓ верно' : 'отметить «✓ верно»'),
          h('button.btn.small.ghost', { onclick: () => editHit(x, 'deleted', !x.deleted) }, x.deleted ? '↺ вернуть удар' : x.added ? '✕ удалить добавленный удар' : '✕ ложное срабатывание')),
        x.quality != null ? h('div', { style: { marginTop: '12px' } },
          h('div.ed-label', 'Качество ', h('b', { style: { color: qColor(x.quality) } }, qText(x.quality, x.qualityApprox)), ` — ${qualityLevel(x.quality).label}`),
          notes.length ? h('ul.pop-notes', ...notes.map((n) => h('li', n))) : h('div.muted.small', 'Пояснений к оценке нет.')) : null),
      h('div.ed-col',
        h('div.ed-label', 'Куда полетел мяч — кликните по корту'),
        h('div.row', { style: { gap: '12px', alignItems: 'flex-start', flexWrap: 'nowrap' } },
          h('div', { style: { width: '120px', flex: 'none' } }, c.el),
          h('div.small',
            h('div', x.landing ? `${x.landing.source === 'manual' ? 'Отмечено вручную' : x.landing.source === 'receiver' ? '≈ оценка по месту приёма' : 'По отскоку мяча'}: x ${fmt(x.landing.pos[0])} м, y ${fmt(x.landing.pos[1])} м` : 'Не отмечено'),
            x.landing ? h('div.muted', `${DIR_LABEL[x.direction] || ''}${x.depth_m != null ? ` · ${fmt(x.depth_m)} м от сетки` : ''}${x.landing.in_court === false ? ' · аут' : ''}`) : null,
            h('div.legend', { style: { margin: '8px 0' } },
              h('span', sw(COLORS.ball, true), 'куда'), auto ? h('span', h('i.swatch', { style: { background: 'transparent', border: '1.5px solid #c9cdd3', borderRadius: '50%' } }), 'авто') : null,
              x.pos ? h('span', sw(colorOf(x.player)), 'игрок') : null),
            h('div.row', { style: { gap: '6px' } },
              x.landing ? h('button.btn.small', { onclick: () => editHit(x, 'to', null) }, 'очистить') : null,
              toEdited && auto ? h('button.btn.small.ghost', { onclick: () => editHit(x, 'to', undefined) }, 'вернуть авто') : null)))));
    return h('tr.editor-row', h('td', { colspan: ncol }, box));
  }

  function renderShotTable() {
    hitRows.clear();
    const tbody = h('tbody');
    const ks = filterKeys();
    const all = stats.view.hits.filter((x) => ks.includes(x.player) || x.key === ui.editing);
    const NCOL = 12;
    for (const x of all) {
      const marks = [
        x.added ? h('span.pill.us', 'добавлен вручную') : x.edited ? h('span.pill', { 'data-tip': editTip(x) }, 'правка') : null,
        x.after_wall ? h('span.pill', 'после стекла') : null, x.is_return ? h('span.pill', 'приём') : null,
        x.rally == null && !x.deleted ? h('span.pill.warn', { 'data-tip': 'Вне розыгрышей: учитывается в статистике ударов, но не в очках' }, 'вне розыгрыша') : null,
      ];
      const oc = x.outcomeEff;
      const isEd = ui.editing === x.key;
      const tr = h(`tr${x.deleted || !x.active ? '.deleted' : ''}${isEd ? '.editing' : ''}`, { onclick: () => clock.seek(Math.max(0, x.t - 1.5)) },
        h('td.num.nowrap', fmtTime(x.t, true), x.editedFields.has('t') ? h('span.edit-dot', { 'data-tip': `Время исправлено (авто ${fmtTime(x.auto.t, true)})` }) : null),
        h('td.keep.nowrap', sw(colorOf(x.player), true), playerSelect(x)),
        h('td.keep.nowrap', h('span.swatch', { style: { background: shotColor(x.type) } }), typeSelect(x)),
        h('td.keep', zoneSelect(x)),
        h('td.nowrap', landingText(x)),
        h('td.num', x.speed_kmh != null ? `${Math.round(x.speed_kmh)}` : '—'),
        h('td', oc === 'in_play' ? h('span.muted', OUTCOME_LABEL[oc]) : h(`span.pill.${oc === 'winner' ? 'win' : 'err'}`, OUTCOME_LABEL[oc])),
        h('td.num.keep', qualityCell(x)),
        h('td', ...marks),
        h('td.keep', x.added ? h('span.ok-btn.on', { 'data-tip': 'Добавленный вручную удар считается проверенным' }, '✓')
          : h(`button.ok-btn${x.ok ? '.on' : ''}`, { type: 'button', onclick: (e) => { e.stopPropagation(); editHit(x, 'ok', !x.ok); }, 'aria-pressed': String(x.ok), 'data-tip': x.ok ? 'Проверено — снять отметку' : 'Отметить «✓ верно»: тип и игрок правильные' }, '✓')),
        h('td.keep.nowrap',
          h(`button.btn.small.ghost${isEd ? '.on' : ''}`, { onclick: (e) => { e.stopPropagation(); ui.editing = isEd ? null : x.key; renderShotTable(); }, 'data-tip': 'Время, «куда», пояснение к качеству', 'aria-expanded': String(isEd) }, '✎'),
          h('button.btn.small.ghost', { onclick: (e) => { e.stopPropagation(); editHit(x, 'deleted', !x.deleted); }, 'data-tip': x.deleted ? 'Вернуть удар' : x.added ? 'Удалить добавленный удар' : 'Ложное срабатывание — не учитывать' }, x.deleted ? '↺' : '✕')),
        h('td.num.muted.small', x.rally != null ? `№${x.rally}` : ''));
      hitRows.set(x.key, tr);
      tbody.appendChild(tr);
      if (isEd) tbody.appendChild(editorRow(x, NCOL));
    }
    if (!all.length) tbody.appendChild(h('tr', h('td', { colspan: NCOL }, h('span.muted', 'Удары не найдены'))));
    const st = shotWrap.scrollTop;
    clear(shotWrap).appendChild(h('table.tbl.shots', h('thead', h('tr',
      h('th.num', 'Время'), h('th', 'Игрок'), h('th', 'Тип'), h('th', 'Зона'), h('th', 'Куда'), h('th.num', 'км/ч'), h('th', 'Итог'),
      h('th.num', 'Качество ', qInfoBtn()), h('th', 'Отметки'), h('th', { 'data-tip': 'Проверено вами («✓ верно»)' }, '✓'), h('th', ''), h('th.num', 'Розыгрыш'))), tbody));
    shotWrap.scrollTop = st;
    curHit = undefined;
  }
  function editTip(x) {
    const o = x.auto, f = x.editedFields, parts = [];
    if (f.has('player')) parts.push(`игрок: ${nameOf(o.player)} → ${nameOf(x.player)}`);
    if (f.has('type')) parts.push(`тип: ${SHOT_LABEL[o.type] || o.type} → ${SHOT_LABEL[x.type] || x.type}`);
    if (f.has('t')) parts.push(`время: ${fmtTime(o.t, true)} → ${fmtTime(x.t, true)}`);
    if (f.has('zone')) parts.push(`зона: ${ZONE_SHORT[o.zone] || '—'} → ${ZONE_SHORT[x.zone] || '—'}`);
    if (f.has('to')) parts.push(x.landing ? '«куда» отмечено вручную' : '«куда» очищено');
    return `Исправлено вручную:\n${parts.join('\n')}`;
  }

  function renderAll() {
    hidePop();
    renderPair();
    renderBlocks();
    renderRallyTable();
    renderShotFilter();
    renderShotTable();
    updateTimeline();
  }
  renderAll();

  // ---------- экспорт ----------
  function baseName() { return (V.name || 'match').replace(/\.[^.]+$/, ''); }
  function exportJson() {
    download(`${baseName()}-analysis.json`, JSON.stringify({ ...result, edits }));
  }
  function exportCsv() {
    const cols = ['id', 'игрок', 'время_с', 'время', 'тип', 'зона', 'после_стекла', 'приём', 'направление', 'глубина_м', 'скорость_кмч', 'итог', 'качество', 'заметки', 'розыгрыш', 'куда_x', 'куда_y', 'куда_источник', 'правка', 'проверен'];
    const esc = (v) => { const s = v == null ? '' : String(v); return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const num = (v) => (v == null ? '' : String(v).replace('.', ','));
    const SRC = { bounce: 'отскок', receiver: 'место приёма', manual: 'вручную' };
    const lines = [cols.join(';')];
    for (const x of stats.view.hits.filter((y) => y.active)) {
      lines.push([x.id, nameOf(x.player), num(x.t), fmtTime(x.t, true), SHOT_LABEL[x.type] || x.type, ZONE_LABEL[x.zone] || '', x.after_wall ? 'да' : '', x.is_return ? 'да' : '',
        DIR_LABEL[x.direction] || '', num(x.depth_m), x.speed_kmh ?? '', OUTCOME_LABEL[x.outcomeEff], x.quality != null ? `${x.qualityApprox ? '≈' : ''}${x.quality}` : '',
        (x.quality_notes || []).join(', '), x.rally ?? '', x.landing ? num(x.landing.pos[0]) : '', x.landing ? num(x.landing.pos[1]) : '', x.landing ? SRC[x.landing.source] || '' : '',
        x.added ? 'добавлен' : x.edited ? 'да' : '', x.ok || x.added ? 'да' : ''].map(esc).join(';'));
    }
    download(`${baseName()}-shots.csv`, `﻿${lines.join('\r\n')}`, 'text/csv;charset=utf-8');
  }
  function resetEdits() {
    if (!confirm('Удалить все ручные правки этого отчёта (победители, удары, добавленные удары, отметки «✓ верно»)?')) return;
    edits = normalizeEdits(null);
    ui.editing = null;
    changed();
    toast('Правки сброшены');
  }

  return () => {
    document.removeEventListener('keydown', onKey);
    document.removeEventListener('click', onDocClick, true);
    pop.remove();
    if (opts.videoId) saveRemote.flush();
    clock.destroy();
    timeline.destroy();
    if (player?.video) { player.video.pause(); player.video.removeAttribute('src'); player.video.load(); }
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  };
}
