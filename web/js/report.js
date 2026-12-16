// Экран отчёта
import { h, clear, fmtTime, fmtDur, fmt, fmtPct, plural, debounce, download, pickFile, storage, toast } from './util.js';
import { api } from './api.js';
import { computeStats, normalizeEdits, PROFILE_HELP, PROFILE_LABEL } from './stats.js';
import { Clock, createPlayer, createMinimap, createTimeline } from './player.js';
import { hbarChart, divergingChart, stackBar, heatmapCourt, placementCourt, momentumChart } from './charts.js';
import { SHOT_TYPES, SHOT_LABEL, ZONE_LABEL, ZONE_HINT, DIR_LABEL, OUTCOME_LABEL, TEAM_LABEL, COLORS, shotColor } from './labels.js';

/**
 * opts: { result, mode: 'local'|'viewer', videoId?, videoSrc?, editsKey?, title? }
 * возвращает функцию очистки
 */
export function renderReport(root, opts) {
  const { result, mode } = opts;
  const V = result.video;
  const duration = V.duration || (V.frames / V.fps) || 1;
  const editsKey = opts.editsKey || `padel.edits.${V.name || V.id}`;
  let edits = normalizeEdits(mode === 'viewer' ? (storage.get(editsKey) || result.edits) : result.edits);
  let stats = computeStats(result, edits);
  const overlays = { player: true, ball: true, labels: true, typeOf: (hit) => stats.view.hitById.get(hit.id)?.typeEff || hit.type };
  const ui = { onlyDoubt: false, heatHalf: 'own' };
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
  const playerName = result.settings?.player_name || 'Игрок';
  const head = h('div.report-head',
    h('div.grow', h('h1', `Отчёт: ${playerName}`),
      h('div.muted.small', `${V.name || 'видео'} · ${fmtDur(duration)} · ${V.width}×${V.height}, ${V.fps} к/с${mode === 'viewer' ? ' · режим просмотра' : ''}`)),
    h('div.row.no-print',
      mode === 'local' && opts.videoId ? h('a.btn', { href: `#/setup/${encodeURIComponent(opts.videoId)}` }, 'Перезапустить анализ') : null,
      h('button.btn', { onclick: exportJson, 'data-tip': 'result.json с вашими правками' }, 'Скачать JSON'),
      h('button.btn', { onclick: exportCsv, 'data-tip': 'Таблица ударов игрока для Excel' }, 'CSV ударов'),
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
  const controls = h('div.controls',
    playBtn,
    h('button.btn.small', { onclick: () => jumpHit(-1), 'data-tip': 'Предыдущий удар игрока (P)' }, '⏮ удар'),
    h('button.btn.small', { onclick: () => jumpHit(1), 'data-tip': 'Следующий удар игрока (N)' }, 'удар ⏭'),
    timeLbl, rateSel, h('span.grow'),
    toggle('player', 'Игрок'), toggle('ball', 'Мяч'), toggle('labels', 'Подписи ударов'));

  const minimap = createMinimap(result);
  const sideCard = h('div.side-panel',
    h('div.card.minimap-card', h('h4', 'Мини-карта'), minimap.el),
    h('div.card.small.muted.no-print', h('h4', 'Клавиши'),
      h('div', h('span.kbd', 'Пробел'), ' пауза · ', h('span.kbd', '←'), h('span.kbd', '→'), ' ±2 с'),
      h('div', { style: { marginTop: '4px' } }, h('span.kbd', ','), h('span.kbd', '.'), ' ±1 кадр · ', h('span.kbd', 'N'), h('span.kbd', 'P'), ' удары игрока')));

  const top = h('div.report-top', h('div', playerHolder, controls, timeline.el,
    h('div.legend.no-print', { style: { marginTop: '4px' } },
      h('span', h('i.swatch', { style: { background: COLORS.us } }), 'выиграли'),
      h('span', h('i.swatch', { style: { background: COLORS.them } }), 'проиграли'),
      h('span', h('i.swatch', { style: { background: 'repeating-linear-gradient(45deg,#7b8088 0 3px,transparent 3px 6px)' } }), 'сомнительно — проверьте'),
      h('span', h('i.swatch', { style: { background: '#fff', width: '3px' } }), `удары: ${playerName}`))), sideCard);

  const statsEl = h('div');
  const rallyWrap = h('div.table-wrap');
  const shotWrap = h('div.table-wrap');
  const doubtChk = h('input', { type: 'checkbox', onchange: (e) => { ui.onlyDoubt = e.target.checked; renderRallyTable(); } });
  root.append(head, ...(partialBanner ? [partialBanner] : []), top, statsEl,
    h('div', { style: { marginTop: '16px' } },
      h('div.card', h('div.filters', h('h3', { style: { margin: 0 } }, 'Розыгрыши'), h('span.grow'), h('label.chk', doubtChk, 'только сомнительные')),
        h('div.muted.small', { style: { marginBottom: '6px' } }, 'Исправьте победителя кнопками «Мы»/«Они» — статистика пересчитается сразу. Повторный клик снимает правку.'),
        rallyWrap),
      h('div.card', h('div.filters', h('h3', { style: { margin: 0 } }, `Удары: ${playerName}`)),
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
  function targetHits() { return stats.target.hits; }
  function jumpHit(dir) {
    const t = clock.time;
    const hs = targetHits();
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
    // подсветка текущих строк
    const r = stats.view.rallies.find((x) => t >= x.start && t <= x.end + 0.5);
    const rid = r ? r.id : null;
    if (rid !== curRally) {
      rallyRows.get(curRally)?.classList.remove('current');
      rallyRows.get(rid)?.classList.add('current');
      curRally = rid;
    }
    let hid = null;
    const hs = targetHits();
    for (let i = hs.length - 1; i >= 0; i--) if (hs[i].t <= t + 0.05) { if (t - hs[i].t < 1.5) hid = hs[i].id; break; }
    if (hid !== curHit) {
      hitRows.get(curHit)?.classList.remove('current');
      hitRows.get(hid)?.classList.add('current');
      curHit = hid;
    }
  });

  // ---------- статистика ----------
  function kpi(v, l, s, tip) { return h('div.kpi', { 'data-tip': tip || null }, h('div.v.num', v), h('div.l', l), s ? h('div.s', s) : null); }
  function section(title, ...extra) { return h('div.section-title', h('h2', title), ...extra); }

  function renderStats() {
    const S = stats, P = S.points, T = S.target, Z = S.positioning;
    clear(statsEl);
    // Очки
    const ptsPct = P.pct;
    statsEl.append(section('Очки'),
      h('div.grid2',
        h('div.card', h('div.kpis',
          kpi(`${P.won}:${P.lost}`, 'Выиграно : проиграно', P.unknown ? `не определено: ${P.unknown}` : `${P.decided} ${plural(P.decided, ['розыгрыш', 'розыгрыша', 'розыгрышей'])}`),
          kpi(fmtPct(ptsPct), 'Выиграно розыгрышей'),
          kpi(P.serve.n ? `${P.serve.won}/${P.serve.n}` : '—', 'На своей подаче', P.serve.n ? fmtPct(P.serve.won / P.serve.n) : null),
          kpi(P.ret.n ? `${P.ret.won}/${P.ret.n}` : '—', 'На приёме', P.ret.n ? fmtPct(P.ret.won / P.ret.n) : null),
          kpi(P.longest ? `${P.longest.shots}` : '—', 'Самый длинный розыгрыш', P.longest ? `${plural(P.longest.shots, ['удар', 'удара', 'ударов'])} · ${fmt(P.longest.dur, 0)} с · №${P.longest.id}` : null),
          kpi(fmt(P.avgShots), 'Ударов в розыгрыше', P.avgDur != null ? `в среднем ${fmt(P.avgDur, 1)} с` : null))),
        h('div.card', h('h4', 'Ход матча (накопленная разница розыгрышей)'), momentumChart(P.momentum, { onClick: (s) => { const r = S.view.rallyById.get(s.id); if (r) clock.seek(r.start); } }))));

    // Рекомендации + профиль
    const prof = h('div');
    for (const key of Object.keys(PROFILE_LABEL)) {
      const v = S.profile[key];
      prof.appendChild(h('div.profile-row', { 'data-tip': PROFILE_HELP[key], tabindex: 0 },
        h('span', PROFILE_LABEL[key]),
        h('div.bar', h('div', { style: { width: `${v ?? 0}%`, background: v == null ? 'transparent' : COLORS.us } })),
        h('span.val', v == null ? h('span.muted', '—') : Math.round(v))));
    }
    statsEl.append(section('Разбор'),
      h('div.grid2',
        h('div.card', h('h3', 'Рекомендации'), h('ul.tips', ...S.tips.map((t) => h(`li.${t.kind}`, t.text)))),
        h('div.card', h('h3', 'Профиль игрока ', h('span.muted.small', '(0–100, наведите для формулы)')), prof,
          h('div.muted.small', { style: { marginTop: '6px' } }, '«—» — мало данных в этом фрагменте.'))));

    // Удары
    const typeRows = T.types.map((r) => ({ label: SHOT_LABEL[r.type] || r.type, value: r.n, color: shotColor(r.type), tip: `${SHOT_LABEL[r.type]}: ${r.n} ${plural(r.n, ['удар', 'удара', 'ударов'])}${r.avgQ != null ? `\nсреднее качество ${Math.round(r.avgQ)}` : ''}` }));
    const weRows = T.types.filter((r) => r.winners || r.errors).map((r) => ({ label: SHOT_LABEL[r.type], left: r.errors, right: r.winners, ue: r.ue }));
    const qRows = T.types.filter((r) => r.avgQ != null).map((r) => ({ label: SHOT_LABEL[r.type], value: Math.round(r.avgQ), color: COLORS.us, tip: `${SHOT_LABEL[r.type]}: качество ${Math.round(r.avgQ)} из 100 (${r.q.length} оценок)` }));
    statsEl.append(section(`Удары: ${playerName}`),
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

    // Позиционирование
    const halfSeg = h('div.seg.no-print',
      h('button', { class: ui.heatHalf === 'own' ? 'on' : '', onclick: () => { ui.heatHalf = 'own'; renderStats(); } }, 'Своя половина'),
      h('button', { class: ui.heatHalf === 'both' ? 'on' : '', onclick: () => { ui.heatHalf = 'both'; renderStats(); } }, 'Весь корт'));
    const zoneParts = Z.zones ? ['net', 'mid', 'back'].map((k) => ({ key: k, label: ZONE_LABEL[k], hint: ZONE_HINT[k], value: Z.zones[k], color: COLORS.zones[k] })) : null;
    statsEl.append(section('Позиционирование'),
      h('div.grid2',
        h('div.card',
          h('h4', 'Время в зонах (во время розыгрышей)'), zoneParts ? stackBar(zoneParts) : h('div.muted', 'Нет данных о позиции'),
          h('div.kpis', { style: { marginTop: '14px' } },
            kpi(Z.dist ? `${fmt(Z.dist / 1000, 2)} км` : '—', 'Пройдено за видео', Z.distRally ? `в розыгрышах: ${Math.round(Z.distRally)} м` : null, 'Сумма шагов по сглаженной траектории; скачки > 1 м за кадр и кадры без игрока не учитываются'),
            kpi(String(Z.approaches), 'Выходов к сетке', null, 'Переходы из задней или ничейной зоны в зону у сетки (< 4 м), длящиеся ≥ 0,5 с'),
            kpi(S.sync ? `${fmt(S.sync.avgDist)} м` : '—', 'До партнёра (среднее)'),
            kpi(S.sync ? fmtPct(S.sync.samePct) : '—', 'В одной зоне с партнёром'),
            kpi(Z.coverage != null ? fmtPct(Z.coverage) : '—', 'Игрок найден в кадре', null, 'Доля кадров, где трекер нашёл выбранного игрока'))),
        h('div.card', h('div.filters', h('h4', { style: { margin: 0 } }, 'Тепловая карта'), h('span.grow'), halfSeg),
          h('div', { style: { maxWidth: ui.heatHalf === 'own' ? '300px' : '220px', margin: '0 auto' } },
            heatmapCourt(Z, { half: ui.heatHalf === 'own' ? Z.side : null }))) ));

    // Размещение
    const D = S.directions;
    const dirParts = D.total ? ['parallel', 'center', 'cross'].map((k) => ({ key: k, label: DIR_LABEL[k], value: D.cnt[k] / D.total, color: COLORS.dirs[k] })) : null;
    statsEl.append(section('Куда летят удары'),
      h('div.grid2',
        h('div.card', h('h4', `Точки отскока (${S.placement.length})`),
          h('div', { style: { maxWidth: '300px', margin: '0 auto' } }, placementCourt(S.placement, { half: Z.side === 'far' ? 'near' : 'far', onClick: (p) => clock.seek(Math.max(0, p.t - 1.5)) }))),
        h('div.card', h('h4', 'Направление (без подач)'), dirParts ? stackBar(dirParts) : h('div.muted', 'Нет данных о направлении'),
          h('div.kpis', { style: { marginTop: '14px' } },
            kpi(S.extra.lobs.avgDepth != null ? `${fmt(S.extra.lobs.avgDepth)} м` : '—', 'Средняя глубина свечи', `${S.extra.lobs.n} ${plural(S.extra.lobs.n, ['свеча', 'свечи', 'свечей'])}`, 'Расстояние от сетки до отскока на стороне соперника; хорошая свеча — 8+ м'),
            kpi(S.extra.serves.inPct != null ? fmtPct(S.extra.serves.inPct) : '—', 'Подач в корт', `${S.extra.serves.n} ${plural(S.extra.serves.n, ['подача', 'подачи', 'подач'])}`),
            kpi(S.extra.lobs.deep ? `${S.extra.lobs.deepNet}/${S.extra.lobs.deep}` : '—', 'Выход к сетке после глубокой свечи', null, 'Глубокая свеча (≥ 7 м) → в течение 3 с игрок оказался ближе 4 м к сетке')))));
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
      const tr = h(`tr${r.deleted ? '.deleted' : ''}`, { onclick: () => clock.seek(r.start) },
        h('td.num', String(r.id)),
        h('td.num', fmtTime(r.start)),
        h('td.num', String(r.shots)),
        h('td', r.server_team ? h(`span.pill.${r.server_team}`, TEAM_LABEL[r.server_team]) : '—'),
        h('td.keep', h('div.row', { style: { gap: '4px', flexWrap: 'nowrap' } }, wBtn('us'), wBtn('them'),
          r.winnerEdited ? h('span.pill', { 'data-tip': `Авто: ${r.winner ? TEAM_LABEL[r.winner] : 'не определено'}` }, 'правка')
            : r.uncertain ? h('span.pill.warn', { 'data-tip': `Авто-оценка не уверена (${Math.round((r.winner_conf ?? 0) * 100)}%) — проверьте по видео` }, '?') : null)),
        h('td.small.muted', r.reason || ''),
        h('td.keep', h('button.btn.small.ghost', { onclick: (e) => { e.stopPropagation(); toggleRallyDeleted(r.id); }, 'data-tip': r.deleted ? 'Вернуть розыгрыш' : 'Удалить (не розыгрыш / ложное срабатывание)' }, r.deleted ? '↺' : '✕')));
      rallyRows.set(r.id, tr);
      tbody.appendChild(tr);
    }
    if (!tbody.children.length) tbody.appendChild(h('tr', h('td', { colspan: 7 }, h('span.muted', ui.onlyDoubt ? 'Сомнительных розыгрышей нет' :'Розыгрыши не найдены'))));
    const st = rallyWrap.scrollTop;
    clear(rallyWrap).appendChild(h('table.tbl', h('thead', h('tr', h('th.num', '#'), h('th.num', 'Время'), h('th.num', 'Удары'), h('th', 'Подача'), h('th', 'Победитель'), h('th', 'Причина'), h('th', ''))), tbody));
    rallyWrap.scrollTop = st;
    curRally = undefined;
  }

  function renderShotTable() {
    hitRows.clear();
    const tbody = h('tbody');
    const all = stats.view.hits.filter((x) => x.player === 'target' && !(stats.view.rallyById.get(x.rally)?.deleted));
    for (const x of all) {
      const sel = h('select', { 'aria-label': 'Тип удара', onclick: (e) => e.stopPropagation(), onchange: (e) => setHitType(x.id, e.target.value, x.type) },
        ...SHOT_TYPES.map((t) => h('option', { value: t, selected: t === x.typeEff }, SHOT_LABEL[t])));
      if (x.typeEdited) sel.style.borderColor = COLORS.us;
      const flags = [x.after_wall ? h('span.pill', 'после стекла') : null, x.is_return ? h('span.pill', 'приём') : null];
      const oc = x.outcomeEff;
      const tr = h(`tr${x.deleted ? '.deleted' : ''}`, { onclick: () => clock.seek(Math.max(0, x.t - 1.5)) },
        h('td.num.nowrap', fmtTime(x.t, true)),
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
    if (!all.length) tbody.appendChild(h('tr', h('td', { colspan: 10 }, h('span.muted', 'Удары игрока не найдены'))));
    const st = shotWrap.scrollTop;
    clear(shotWrap).appendChild(h('table.tbl', h('thead', h('tr',
      h('th.num', 'Время'), h('th', 'Тип'), h('th', 'Флаги'), h('th', 'Зона'), h('th', 'Направление'), h('th.num', 'Глубина'), h('th.num', 'км/ч'), h('th', 'Итог'), h('th.num', 'Качество'), h('th', ''))), tbody));
    shotWrap.scrollTop = st;
    curHit = undefined;
  }

  function renderAll() {
    renderStats();
    renderRallyTable();
    renderShotTable();
    timeline.update(stats);
  }
  renderAll();

  // ---------- экспорт ----------
  function baseName() { return (V.name || 'match').replace(/\.[^.]+$/, ''); }
  function exportJson() {
    download(`${baseName()}-analysis.json`, JSON.stringify({ ...result, edits }));
  }
  function exportCsv() {
    const cols = ['id', 'время_с', 'время', 'тип', 'зона', 'после_стекла', 'приём', 'направление', 'глубина_м', 'скорость_кмч', 'итог', 'качество', 'заметки', 'розыгрыш', 'отскок_x', 'отскок_y'];
    const esc = (v) => { const s = v == null ? '' : String(v); return /[;"\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
    const lines = [cols.join(';')];
    for (const x of stats.target.hits) {
      lines.push([x.id, String(x.t).replace('.', ','), fmtTime(x.t, true), SHOT_LABEL[x.typeEff], ZONE_LABEL[x.zone] || '', x.after_wall ? 'да' : '', x.is_return ? 'да' : '',
        DIR_LABEL[x.direction] || '', x.depth_m != null ? String(x.depth_m).replace('.', ',') : '', x.speed_kmh ?? '', OUTCOME_LABEL[x.outcomeEff], x.quality ?? '',
        (x.quality_notes || []).join(', '), x.rally, x.bounce ? String(x.bounce.pos[0]).replace('.', ',') : '', x.bounce ? String(x.bounce.pos[1]).replace('.', ',') : ''].map(esc).join(';'));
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
