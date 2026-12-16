// Экран отчёта: общий блок пары + секции по каждому игроку (p1, p2) + сравнение
import { h, clear, fmtTime, fmtDur, fmt, fmtPct, plural, debounce, download, pickFile, storage, toast } from './util.js';
import { api } from './api.js';
import { computeStats, normalizeEdits, PROFILE_HELP, PROFILE_LABEL } from './stats.js';
import { normalizeResult, playerList } from './normalize.js';
import { Clock, createPlayer, createMinimap, createTimeline } from './player.js';
import { hbarChart, divergingChart, stackBar, heatmapCourt, placementCourt, momentumChart } from './charts.js';
import { SHOT_TYPES, SHOT_LABEL, ZONE_LABEL, ZONE_HINT, DIR_LABEL, OUTCOME_LABEL, TEAM_LABEL, COLORS, shotColor } from './labels.js';

const HAND_LABEL = { right: 'правша', left: 'левша' };

/**
 * opts: { result, mode: 'local'|'viewer', videoId?, videoSrc?, editsKey? }
 * возвращает функцию очистки
 */
export function renderReport(root, opts) {
  const { mode } = opts;
  const result = normalizeResult(opts.result);
  const V = result.video;
  const duration = V.duration || (V.frames / V.fps) || 1;
  const editsKey = opts.editsKey || `padel.edits.${V.name || V.id}`;
  const players = playerList(result);
  const P = Object.fromEntries(players.map((p) => [p.key, p]));
  const nameOf = (key) => P[key]?.name || (key === 'opp' ? 'Соперник' : '—');
  const p2Sel = !!P.p2?.selected;
  let edits = normalizeEdits(mode === 'viewer' ? (storage.get(editsKey) || result.edits) : result.edits);
  let stats = computeStats(result, edits);
  const overlays = { player: true, ball: true, labels: true, typeOf: (hit) => stats.view.hitById.get(hit.id)?.typeEff || hit.type };
  const ui = { onlyDoubt: false, heatHalf: 'own', tab: 'p1', shotFilter: 'all' };
  let objectUrl = null;

  // ---------- сохранение правок ----------
  const saveRemote = debounce(() => {
    api.putEdits(opts.videoId, edits).catch((e) => toast(`Не удалось сохранить правки: ${e.message}`, 4000));
  }, 800);
  function persist() {
    if (mode === 'local' && opts.videoId) saveRemote();
    else storage.set(editsKey, edits);
  }
  function changed() {
    stats = computeStats(result, edits);
    persist();
    renderAll();
  }
  const prune = (obj, id) => { if (obj[id] && !Object.values(obj[id]).some((v) => v !== undefined && v !== false)) delete obj[id]; };
  function setRallyWinner(id, w) {
    const k = String(id); const e = (edits.rallies[k] ||= {});
    if (e.winner === w) delete e.winner; else e.winner = w;
    prune(edits.rallies, k); changed();
  }
  function toggleRallyDeleted(id) {
    const k = String(id); const e = (edits.rallies[k] ||= {});
    e.deleted = !e.deleted; prune(edits.rallies, k); changed();
  }
  function setHitType(id, type, orig) {
    const k = String(id); const e = (edits.hits[k] ||= {});
    if (type === orig) delete e.type; else e.type = type;
    prune(edits.hits, k); changed();
  }
  function toggleHitDeleted(id) {
    const k = String(id); const e = (edits.hits[k] ||= {});
    e.deleted = !e.deleted; prune(edits.hits, k); changed();
  }

  // ---------- каркас ----------
  clear(root);
  const clock = new Clock(duration);
  const title = p2Sel ? `${P.p1.name} и ${P.p2.name}` : P.p1.name;
  const head = h('div.report-head',
    h('div.grow', h('h1', `Отчёт: ${title}`),
      h('div.muted.small', `${V.name || 'видео'} · ${fmtDur(duration)} · ${V.width}×${V.height}, ${V.fps} к/с${mode === 'viewer' ? ' · режим просмотра' : ''}`)),
    h('div.row.no-print',
      mode === 'local' && opts.videoId ? h('a.btn', { href: `#/setup/${encodeURIComponent(opts.videoId)}` }, 'Перезапустить анализ') : null,
      h('button.btn', { onclick: exportJson, 'data-tip': 'result.json с вашими правками' }, 'Скачать JSON'),
      h('button.btn', { onclick: exportCsv, 'data-tip': 'Таблица ударов пары для Excel' }, 'CSV ударов'),
      h('button.btn', { onclick: () => window.print() }, 'Печать / PDF'),
      h('button.btn.ghost', { onclick: resetEdits, 'data-tip': 'Удалить все ручные правки' }, 'Сбросить правки')));

  // частичный отчёт: анализ остановили раньше конца видео
  let partialBanner = null;
  if (result.partial) {
    const ps = result.partial.analyzed_sec || 0;
    partialBanner = h('div.card.no-print', { style: { margin: '0 0 14px', borderColor: '#d9a227' } },
      h('div', { style: { fontWeight: '600' } }, `Разобрана только часть видео: ${fmtDur(ps)} из ${fmtDur(duration)}`),
      h('div.muted.small', { style: { margin: '4px 0 10px' } }, 'Статистика ниже — только по этому отрезку. Продолжение начнётся с места остановки, уже разобранное не пересчитывается.'),
      mode === 'local' && opts.videoId ? h('button.btn.primary', {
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
    h('button.btn.small', { onclick: () => jumpHit(-1), 'data-tip': 'Предыдущий удар (P)' }, '⏮ удар'),
    h('button.btn.small', { onclick: () => jumpHit(1), 'data-tip': 'Следующий удар (N)' }, 'удар ⏭'),
    hitNavLbl, timeLbl, rateSel, h('span.grow'),
    toggle('player', 'Игроки'), toggle('ball', 'Мяч'), toggle('labels', 'Подписи ударов'));

  const minimap = createMinimap(result);
  const sideCard = h('div.side-panel',
    h('div.card.minimap-card', h('h4', 'Мини-карта'), minimap.el),
    h('div.card.small.muted.no-print', h('h4', 'Клавиши'),
      h('div', h('span.kbd', 'Пробел'), ' пауза · ', h('span.kbd', '←'), h('span.kbd', '→'), ' ±2 с'),
      h('div', { style: { marginTop: '4px' } }, h('span.kbd', ','), h('span.kbd', '.'), ' ±1 кадр · ', h('span.kbd', 'N'), h('span.kbd', 'P'), ' удары игрока выбранной вкладки')));

  const top = h('div.report-top', h('div', playerHolder, controls, timeline.el,
    h('div.legend.no-print', { style: { marginTop: '4px' } },
      h('span', h('i.swatch', { style: { background: COLORS.us } }), 'выиграли'),
      h('span', h('i.swatch', { style: { background: COLORS.them } }), 'проиграли'),
      h('span', h('i.swatch', { style: { background: 'repeating-linear-gradient(45deg,#7b8088 0 3px,transparent 3px 6px)' } }), 'сомнительно — проверьте'),
      ...players.map((p) => h('span', h('i.swatch', { style: { background: p.color, width: '3px' } }), `удары: ${p.name}`)))), sideCard);

  const pairEl = h('div');
  const tabsBar = h('div.seg.player-tabs.no-print', { role: 'tablist' });
  const panelsEl = h('div');
  const rallyWrap = h('div.table-wrap');
  const shotWrap = h('div.table-wrap');
  const shotFilterSeg = h('div.seg', { role: 'radiogroup', 'aria-label': 'Чьи удары' });
  const doubtChk = h('input', { type: 'checkbox', onchange: (e) => { ui.onlyDoubt = e.target.checked; renderRallyTable(); } });
  root.append(head, ...(partialBanner ? [partialBanner] : []), top, pairEl,
    h('div.section-title', h('h2', 'Игроки'), tabsBar), panelsEl,
    h('div', { style: { marginTop: '16px' } },
      h('div.card', h('div.filters', h('h3', { style: { margin: 0 } }, 'Розыгрыши'), h('span.grow'), h('label.chk', doubtChk, 'только сомнительные')),
        h('div.muted.small', { style: { marginBottom: '6px' } }, 'Исправьте победителя кнопками «Мы»/«Они» — статистика пересчитается сразу. Повторный клик снимает правку.'),
        rallyWrap),
      h('div.card', h('div.filters', h('h3', { style: { margin: 0 } }, 'Удары нашей пары'), h('span.grow'), shotFilterSeg),
        h('div.muted.small', { style: { marginBottom: '6px' } }, 'Тип удара можно исправить. «✕» — ложное срабатывание (удар не учитывается).'),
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

  // ---------- навигация по ударам ----------
  const focusKey = () => (ui.tab === 'p1' || ui.tab === 'p2' ? ui.tab : 'both');
  function navHits() {
    const f = focusKey();
    if (f !== 'both') return stats.players[f].shots.hits;
    return [...stats.players.p1.shots.hits, ...stats.players.p2.shots.hits].sort((a, b) => a.t - b.t);
  }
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
    const fps = V.fps || 30;
    switch (e.key) {
      case ' ': clock.toggle(); break;
      case 'ArrowLeft': clock.seek(clock.time - 2); break;
      case 'ArrowRight': clock.seek(clock.time + 2); break;
      case ',': case 'б': case 'Б': clock.pause(); clock.seek(clock.time - 1 / fps); break;
      case '.': case 'ю': case 'Ю': clock.pause(); clock.seek(clock.time + 1 / fps); break;
      case 'n': case 'N': case 'т': case 'Т': jumpHit(1); break;
      case 'p': case 'P': case 'з': case 'З': jumpHit(-1); break;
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
    const hs = stats.view.hits;
    for (let i = hs.length - 1; i >= 0; i--) {
      const x = hs[i];
      if (x.player !== 'p1' && x.player !== 'p2') continue;
      if (x.t <= t + 0.05) { if (t - x.t < 1.5) hid = x.id; break; }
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
              h('td', sw(k === 'opp' ? COLORS.them : P[k].color, true), k === 'opp' ? 'Соперники' : P[k].name),
              h('td.num', String(E[k].won)), h('td.num', String(E[k].lost)))))),
          h('div.muted.small', { style: { marginTop: '6px' } }, 'Удар нашего игрока + выиграли = его виннер, проиграли = его ошибка. Удар соперника + выиграли = ошибка соперника.')),
        h('div.card',
          h('h3', 'Синхронность пары'),
          h('div.kpis',
            kpi(S.sync ? `${fmt(S.sync.avgDist)} м` : '—', 'Среднее расстояние между вами', null, 'По кадрам розыгрышей, где видны оба игрока'),
            kpi(S.sync ? fmtPct(S.sync.samePct) : '—', 'Времени в одной зоне', null, 'Зоны: у сетки (< 4 м), ничейная (4–7 м), задняя (> 7 м)')),
          h('h4', { style: { marginTop: '14px' } }, 'Советы паре'),
          S.pairTips.length ? h('ul.tips', ...S.pairTips.map((t) => h(`li.${t.kind}`, t.text))) : h('div.muted', 'Нет замечаний'))));
  }

  // ---------- вкладки игроков ----------
  function renderTabs() {
    clear(tabsBar);
    const tabs = [...players.map((p) => ({ id: p.key, label: p.name, color: p.color })), { id: 'cmp', label: 'Сравнение' }];
    for (const t of tabs) {
      tabsBar.appendChild(h(`button${ui.tab === t.id ? '.on' : ''}`, {
        role: 'tab', 'aria-selected': String(ui.tab === t.id),
        onclick: () => { ui.tab = t.id; if (t.id !== 'cmp') ui.shotFilter = t.id; renderPanelsVisibility(); renderTabs(); renderShotFilter(); renderShotTable(); updateTimeline(); },
      }, t.color ? sw(t.color, true) : null, t.label));
    }
    const f = focusKey();
    hitNavLbl.textContent = f === 'both' ? 'оба игрока' : nameOf(f);
  }
  function updateTimeline() { timeline.update(stats, { focus: focusKey(), names: Object.fromEntries(players.map((p) => [p.key, p.name])) }); }

  let panelEls = {};
  function renderPanels() {
    clear(panelsEl);
    panelEls = {};
    for (const p of players) panelEls[p.key] = playerPanel(p, stats.players[p.key]);
    panelEls.cmp = comparePanel();
    for (const el of Object.values(panelEls)) panelsEl.appendChild(el);
    renderPanelsVisibility();
  }
  function renderPanelsVisibility() {
    for (const [k, el] of Object.entries(panelEls)) el.classList.toggle('inactive', k !== ui.tab);
  }

  function playerPanel(pl, S) {
    const T = S.shots, Z = S.positioning;
    const panel = h('div.tab-panel.player-panel', { style: { borderTopColor: pl.color } });
    const unsel = pl.key === 'p2' && !pl.selected;
    panel.append(h('div.player-head', sw(pl.color, true), h('h2', unsel ? 'Партнёр (не выбран — определён по стороне корта)' : pl.name),
      unsel ? null : h('span.muted', HAND_LABEL[pl.hand] || '')));
    if (unsel) {
      panel.append(h('div.note', { style: { marginBottom: '12px' } }, 'Партнёр не был отмечен при настройке: его удары и позиция определены по стороне корта, поэтому точность ниже. В следующий раз отметьте на кадре и второго игрока.'));
    }
    if (Z.derived) panel.append(h('div.note', { style: { marginBottom: '12px' } }, 'Покадровой дорожки этого игрока в файле нет — позиция восстановлена по мини-карте (раз в несколько кадров).'));

    const prof = h('div');
    for (const key of Object.keys(PROFILE_LABEL)) {
      const v = S.profile[key];
      prof.appendChild(h('div.profile-row', { 'data-tip': PROFILE_HELP[key], tabindex: 0 },
        h('span', PROFILE_LABEL[key]),
        h('div.bar', h('div', { style: { width: `${v ?? 0}%`, background: v == null ? 'transparent' : pl.color } })),
        h('span.val', v == null ? h('span.muted', '—') : Math.round(v))));
    }
    panel.append(h('div.grid2',
      h('div.card', h('h3', 'Рекомендации'), h('ul.tips', ...S.tips.map((t) => h(`li.${t.kind}`, t.text)))),
      h('div.card', h('h3', 'Профиль ', h('span.muted.small', '(0–100, наведите для формулы)')), prof,
        h('div.muted.small', { style: { marginTop: '6px' } }, '«—» — мало данных в этом фрагменте.'))));

    const typeRows = T.types.map((r) => ({ label: SHOT_LABEL[r.type] || r.type, value: r.n, color: shotColor(r.type), tip: `${SHOT_LABEL[r.type]}: ${r.n} ${shotsWord(r.n)}${r.avgQ != null ? `\nсреднее качество ${Math.round(r.avgQ)}` : ''}` }));
    const weRows = T.types.filter((r) => r.winners || r.errors).map((r) => ({ label: SHOT_LABEL[r.type], left: r.errors, right: r.winners, ue: r.ue }));
    const qRows = T.types.filter((r) => r.avgQ != null).map((r) => ({ label: SHOT_LABEL[r.type], value: Math.round(r.avgQ), color: pl.color, tip: `${SHOT_LABEL[r.type]}: качество ${Math.round(r.avgQ)} из 100 (${r.q.length} оценок)` }));
    panel.append(h('h3.sub', 'Удары'),
      h('div.card', h('div.kpis',
        kpi(String(T.n), 'Ударов всего'),
        kpi(String(T.winners), 'Виннеров', null, 'Розыгрыш закончился ударом игрока и выигран нами'),
        kpi(String(T.errors), 'Ошибок', null, 'Розыгрыш закончился ударом игрока и проигран'),
        kpi(String(T.ue), 'Невынужденных ошибок', T.ueRate != null ? `${fmtPct(T.ueRate)} розыгрышей` : null,
          'Ошибка считается невынужденной, если предыдущий удар соперника не был атакующим (смэш, вибора, бахада, бандеха, воллей) и медленнее 70 км/ч, а сам удар — не после стекла.'),
        kpi(T.avgQ != null ? String(Math.round(T.avgQ)) : '—', 'Среднее качество', 'из 100'))),
      h('div.grid3', { style: { marginTop: '16px' } },
        h('div.card', h('h4', 'Удары по типам'), typeRows.length ? hbarChart(typeRows) : h('div.muted', 'Нет ударов')),
        h('div.card', h('h4', 'Виннеры и ошибки по типам'), weRows.length ? divergingChart(weRows) : h('div.muted', 'Нет завершающих ударов')),
        h('div.card', h('h4', 'Среднее качество по типам'), qRows.length ? hbarChart(qRows, { max: 100 }) : h('div.muted', 'Нет оценок'))));

    const halfSeg = h('div.seg.no-print',
      h('button', { class: ui.heatHalf === 'own' ? 'on' : '', onclick: () => { ui.heatHalf = 'own'; renderPanels(); } }, 'Своя половина'),
      h('button', { class: ui.heatHalf === 'both' ? 'on' : '', onclick: () => { ui.heatHalf = 'both'; renderPanels(); } }, 'Весь корт'));
    const zoneParts = Z.zones ? ['net', 'mid', 'back'].map((k) => ({ key: k, label: ZONE_LABEL[k], hint: ZONE_HINT[k], value: Z.zones[k], color: COLORS.zones[k] })) : null;
    panel.append(h('h3.sub', 'Позиционирование'),
      h('div.grid2',
        h('div.card',
          h('h4', 'Время в зонах (во время розыгрышей)'), zoneParts ? stackBar(zoneParts) : h('div.muted', 'Нет данных о позиции'),
          h('div.kpis', { style: { marginTop: '14px' } },
            kpi(Z.dist ? `${fmt(Z.dist / 1000, 2)} км` : '—', 'Пройдено за видео', Z.distRally ? `в розыгрышах: ${Math.round(Z.distRally)} м` : null, 'Сумма шагов по сглаженной траектории; скачки > 1 м за кадр и кадры без игрока не учитываются'),
            kpi(String(Z.approaches), 'Выходов к сетке', null, 'Переходы из задней или ничейной зоны в зону у сетки (< 4 м), длящиеся ≥ 0,5 с'),
            kpi(Z.coverage != null ? fmtPct(Z.coverage) : '—', 'Игрок найден в кадре', null, 'Доля кадров, где трекер нашёл игрока'))),
        h('div.card', h('div.filters', h('h4', { style: { margin: 0 } }, 'Тепловая карта'), h('span.grow'), halfSeg),
          h('div', { style: { maxWidth: ui.heatHalf === 'own' ? '300px' : '220px', margin: '0 auto' } },
            heatmapCourt(Z, { half: ui.heatHalf === 'own' ? Z.side : null })))));

    const D = S.directions;
    const dirParts = D.total ? ['parallel', 'center', 'cross'].map((k) => ({ key: k, label: DIR_LABEL[k], value: D.cnt[k] / D.total, color: COLORS.dirs[k] })) : null;
    panel.append(h('h3.sub', 'Куда летят удары'),
      h('div.grid2',
        h('div.card', h('h4', `Точки отскока (${S.placement.length})`),
          h('div', { style: { maxWidth: '300px', margin: '0 auto' } }, placementCourt(S.placement, { half: Z.side === 'far' ? 'near' : 'far', onClick: (p) => clock.seek(Math.max(0, p.t - 1.5)) }))),
        h('div.card', h('h4', 'Направление (без подач)'), dirParts ? stackBar(dirParts) : h('div.muted', 'Нет данных о направлении'),
          h('div.kpis', { style: { marginTop: '14px' } },
            kpi(S.extra.lobs.avgDepth != null ? `${fmt(S.extra.lobs.avgDepth)} м` : '—', 'Средняя глубина свечи', `${S.extra.lobs.n} ${plural(S.extra.lobs.n, ['свеча', 'свечи', 'свечей'])}`, 'Расстояние от сетки до отскока на стороне соперника; хорошая свеча — 8+ м'),
            kpi(S.extra.serves.inPct != null ? fmtPct(S.extra.serves.inPct) : '—', 'Подач в корт', `${S.extra.serves.n} ${plural(S.extra.serves.n, ['подача', 'подачи', 'подач'])}`),
            kpi(S.extra.lobs.deep ? `${S.extra.lobs.deepNet}/${S.extra.lobs.deep}` : '—', 'Выход к сетке после глубокой свечи', null, 'Глубокая свеча (≥ 7 м) → в течение 3 с игрок оказался ближе 4 м к сетке')))));
    return panel;
  }

  function comparePanel() {
    const A = stats.players.p1, B = stats.players.p2;
    const panel = h('div.tab-panel.player-panel', { style: { borderTopColor: '#9ea4ad' } });
    panel.append(h('div.player-head', h('h2', 'Сравнение игроков')));
    const row = (label, fa, fb) => h('tr', { style: { cursor: 'default' } }, h('td', label), h('td.num', fa), h('td.num', fb));
    const pctOr = (z, k) => (z ? fmtPct(z[k]) : '—');
    const qOr = (v) => (v != null ? String(Math.round(v)) : '—');
    const tbl = h('table.tbl.cmp',
      h('thead', h('tr', h('th', ''), h('th.num', sw(P.p1.color, true), P.p1.name), h('th.num', sw(P.p2.color, true), P.p2.name))),
      h('tbody',
        row('Ударов', String(A.shots.n), String(B.shots.n)),
        row('Виннеров', String(A.shots.winners), String(B.shots.winners)),
        row('Ошибок', String(A.shots.errors), String(B.shots.errors)),
        row('Невынужденных ошибок', String(A.shots.ue), String(B.shots.ue)),
        row('Среднее качество удара', qOr(A.shots.avgQ), qOr(B.shots.avgQ)),
        row('Время у сетки', pctOr(A.positioning.zones, 'net'), pctOr(B.positioning.zones, 'net')),
        row('Время в ничейной зоне', pctOr(A.positioning.zones, 'mid'), pctOr(B.positioning.zones, 'mid')),
        row('Пройдено', A.positioning.dist ? `${Math.round(A.positioning.dist)} м` : '—', B.positioning.dist ? `${Math.round(B.positioning.dist)} м` : '—'),
        row('Выходов к сетке', String(A.positioning.approaches), String(B.positioning.approaches)),
        row('Подач в корт', A.extra.serves.inPct != null ? fmtPct(A.extra.serves.inPct) : '—', B.extra.serves.inPct != null ? fmtPct(B.extra.serves.inPct) : '—'),
        row('Средняя глубина свечи', A.extra.lobs.avgDepth != null ? `${fmt(A.extra.lobs.avgDepth)} м` : '—', B.extra.lobs.avgDepth != null ? `${fmt(B.extra.lobs.avgDepth)} м` : '—')));
    const prof = h('div');
    const bar = (v, color) => h('div.cmp-bar', h('div.bar', h('div', { style: { width: `${v ?? 0}%`, background: v == null ? 'transparent' : color } })), h('span.val', v == null ? '—' : String(Math.round(v))));
    for (const key of Object.keys(PROFILE_LABEL)) {
      prof.appendChild(h('div.profile-cmp', { 'data-tip': PROFILE_HELP[key], tabindex: 0 },
        h('span', PROFILE_LABEL[key]), bar(A.profile[key], P.p1.color), bar(B.profile[key], P.p2.color)));
    }
    panel.append(h('div.grid2',
      h('div.card', h('h3', 'Показатели'), tbl),
      h('div.card', h('h3', 'Профиль 0–100'),
        h('div.legend', { style: { marginBottom: '8px' } }, h('span', sw(P.p1.color, true), P.p1.name), h('span', sw(P.p2.color, true), P.p2.name)),
        prof)));
    return panel;
  }

  // ---------- таблицы ----------
  function renderRallyTable() {
    rallyRows.clear();
    const tbody = h('tbody');
    for (const r of stats.view.rallies) {
      if (ui.onlyDoubt && !r.uncertain) continue;
      const w = r.winnerEff;
      const wBtn = (team) => h(`button.btn.small${w === team ? (team === 'us' ? '.on' : '.on-them') : ''}`, {
        onclick: (e) => { e.stopPropagation(); setRallyWinner(r.id, team); },
        'aria-pressed': String(w === team),
        'data-tip': r.winnerEdited && w === team ? 'Ваша правка — кликните, чтобы вернуть авто-оценку' : `Отметить: выиграли ${team === 'us' ? 'мы' : 'они'}`,
      }, TEAM_LABEL[team]);
      const en = r.ender;
      const enderCell = en ? h('span', sw(COLORS[en.player] || COLORS.them, true), nameOf(en.player),
        h('span.muted.small', ` · ${SHOT_LABEL[en.typeEff] || ''}`)) : h('span.muted', '—');
      const tr = h(`tr${r.deleted ? '.deleted' : ''}`, { onclick: () => clock.seek(r.start) },
        h('td.num', String(r.id)),
        h('td.num', fmtTime(r.start)),
        h('td.num', String(r.shots)),
        h('td', r.server_team ? h(`span.pill.${r.server_team}`, TEAM_LABEL[r.server_team]) : '—'),
        h('td.keep', h('div.row', { style: { gap: '4px', flexWrap: 'nowrap' } }, wBtn('us'), wBtn('them'),
          r.winnerEdited ? h('span.pill', { 'data-tip': `Авто: ${r.winner ? TEAM_LABEL[r.winner] : 'не определено'}` }, 'правка')
            : r.uncertain ? h('span.pill.warn', { 'data-tip': `Авто-оценка не уверена (${Math.round((r.winner_conf ?? 0) * 100)}%) — проверьте по видео` }, '?') : null)),
        h('td.nowrap', enderCell),
        h('td.small.muted', r.reason || ''),
        h('td.keep', h('button.btn.small.ghost', { onclick: (e) => { e.stopPropagation(); toggleRallyDeleted(r.id); }, 'data-tip': r.deleted ? 'Вернуть розыгрыш' : 'Удалить (не розыгрыш / ложное срабатывание)' }, r.deleted ? '↺' : '✕')));
      rallyRows.set(r.id, tr);
      tbody.appendChild(tr);
    }
    if (!tbody.children.length) tbody.appendChild(h('tr', h('td', { colspan: 8 }, h('span.muted', ui.onlyDoubt ? 'Сомнительных розыгрышей нет' : 'Розыгрыши не найдены'))));
    const st = rallyWrap.scrollTop;
    clear(rallyWrap).appendChild(h('table.tbl', h('thead', h('tr', h('th.num', '#'), h('th.num', 'Время'), h('th.num', 'Удары'), h('th', 'Подача'), h('th', 'Победитель'), h('th', 'Кто закончил очко'), h('th', 'Причина'), h('th', ''))), tbody));
    rallyWrap.scrollTop = st;
    curRally = undefined;
  }

  function renderShotFilter() {
    clear(shotFilterSeg);
    const opts2 = [{ id: 'all', label: 'Все' }, ...players.map((p) => ({ id: p.key, label: p.name, color: p.color }))];
    for (const o of opts2) {
      shotFilterSeg.appendChild(h(`button${ui.shotFilter === o.id ? '.on' : ''}`, {
        role: 'radio', 'aria-checked': String(ui.shotFilter === o.id),
        onclick: () => { ui.shotFilter = o.id; renderShotFilter(); renderShotTable(); },
      }, o.color ? sw(o.color, true) : null, o.label));
    }
  }

  function renderShotTable() {
    hitRows.clear();
    const tbody = h('tbody');
    const want = ui.shotFilter === 'all' ? ['p1', 'p2'] : [ui.shotFilter];
    const all = stats.view.hits.filter((x) => want.includes(x.player) && !(stats.view.rallyById.get(x.rally)?.deleted));
    for (const x of all) {
      const sel = h('select', { 'aria-label': 'Тип удара', onclick: (e) => e.stopPropagation(), onchange: (e) => setHitType(x.id, e.target.value, x.type) },
        ...SHOT_TYPES.map((t) => h('option', { value: t, selected: t === x.typeEff }, SHOT_LABEL[t])));
      if (x.typeEdited) sel.style.borderColor = COLORS.us;
      const flags = [x.after_wall ? h('span.pill', 'после стекла') : null, x.is_return ? h('span.pill', 'приём') : null];
      const oc = x.outcomeEff;
      const tr = h(`tr${x.deleted ? '.deleted' : ''}`, { onclick: () => clock.seek(Math.max(0, x.t - 1.5)) },
        h('td.num.nowrap', fmtTime(x.t, true)),
        h('td.nowrap', sw(COLORS[x.player], true), nameOf(x.player)),
        h('td.keep.nowrap', h('span.swatch', { style: { background: shotColor(x.typeEff) } }), sel),
        h('td', ...flags),
        h('td', ZONE_LABEL[x.zone] || '—'),
        h('td', DIR_LABEL[x.direction] || '—'),
        h('td.num', x.depth_m != null ? `${fmt(x.depth_m)} м` : '—'),
        h('td.num', x.speed_kmh != null ? `${Math.round(x.speed_kmh)}` : '—'),
        h('td', oc === 'in_play' ? h('span.muted', OUTCOME_LABEL[oc]) : h(`span.pill.${oc === 'winner' ? 'win' : 'err'}`, OUTCOME_LABEL[oc])),
        h('td.num', { 'data-tip': (x.quality_notes || []).join(', ') || null }, x.quality != null ? String(x.quality) : '—'),
        h('td.keep', h('button.btn.small.ghost', { onclick: (e) => { e.stopPropagation(); toggleHitDeleted(x.id); }, 'data-tip': x.deleted ? 'Вернуть удар' : 'Ложное срабатывание — не учитывать' }, x.deleted ? '↺' : '✕')));
      hitRows.set(x.id, tr);
      tbody.appendChild(tr);
    }
    if (!all.length) tbody.appendChild(h('tr', h('td', { colspan: 11 }, h('span.muted', 'Удары не найдены'))));
    const st = shotWrap.scrollTop;
    clear(shotWrap).appendChild(h('table.tbl', h('thead', h('tr',
      h('th.num', 'Время'), h('th', 'Игрок'), h('th', 'Тип'), h('th', 'Флаги'), h('th', 'Зона'), h('th', 'Направление'), h('th.num', 'Глубина'), h('th.num', 'км/ч'), h('th', 'Итог'), h('th.num', 'Качество'), h('th', ''))), tbody));
    shotWrap.scrollTop = st;
    curHit = undefined;
  }

  function renderAll() {
    renderPair();
    renderTabs();
    renderPanels();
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
    const cols = ['id', 'игрок', 'время_с', 'время', 'тип', 'зона', 'после_стекла', 'приём', 'направление', 'глубина_м', 'скорость_кмч', 'итог', 'качество', 'заметки', 'розыгрыш', 'отскок_x', 'отскок_y'];
    const esc = (v) => { const s = v == null ? '' : String(v); return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const num = (v) => (v == null ? '' : String(v).replace('.', ','));
    const lines = [cols.join(';')];
    const hits = [...stats.players.p1.shots.hits, ...stats.players.p2.shots.hits].sort((a, b) => a.t - b.t);
    for (const x of hits) {
      lines.push([x.id, nameOf(x.player), num(x.t), fmtTime(x.t, true), SHOT_LABEL[x.typeEff], ZONE_LABEL[x.zone] || '', x.after_wall ? 'да' : '', x.is_return ? 'да' : '',
        DIR_LABEL[x.direction] || '', num(x.depth_m), x.speed_kmh ?? '', OUTCOME_LABEL[x.outcomeEff], x.quality ?? '',
        (x.quality_notes || []).join(', '), x.rally, x.bounce ? num(x.bounce.pos[0]) : '', x.bounce ? num(x.bounce.pos[1]) : ''].map(esc).join(';'));
    }
    download(`${baseName()}-shots.csv`, `﻿${lines.join('\r\n')}`, 'text/csv;charset=utf-8');
  }
  function resetEdits() {
    if (!confirm('Удалить все ручные правки этого отчёта?')) return;
    edits = normalizeEdits(null);
    changed();
    toast('Правки сброшены');
  }

  return () => {
    document.removeEventListener('keydown', onKey);
    if (mode === 'local' && opts.videoId) saveRemote.flush();
    clock.destroy();
    timeline.destroy();
    if (player?.video) { player.video.pause(); player.video.removeAttribute('src'); player.video.load(); }
    if (objectUrl) URL.revokeObjectURL(objectUrl);
  };
}
