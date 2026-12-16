// Вся статистика отчёта считается здесь из result.json + edits (чистые функции).
import { zoneOf, netDist } from './court.js';
import { SHOT_LABEL } from './labels.js';
import { fmt } from './util.js';

const OVERHEADS = ['bandeja', 'vibora', 'smash', 'bajada'];
const ATTACKING = ['smash', 'vibora', 'bajada', 'bandeja', 'volley_fh', 'volley_bh'];
export const UNCERTAIN_CONF = 0.6;

const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
const clamp100 = (v) => Math.max(0, Math.min(100, v));

export function emptyEdits() { return { rallies: {}, hits: {} }; }

export function normalizeEdits(e) {
  const out = emptyEdits();
  if (e && typeof e === 'object') {
    if (e.rallies && typeof e.rallies === 'object') Object.assign(out.rallies, e.rallies);
    if (e.hits && typeof e.hits === 'object') Object.assign(out.hits, e.hits);
  }
  return out;
}

/** Действующие значения розыгрышей/ударов с учётом правок */
export function buildView(result, edits) {
  const hitById = new Map();
  const hits = (result.hits || []).map((h) => {
    const e = edits.hits[String(h.id)] || {};
    const v = { ...h, deleted: !!e.deleted, typeEff: e.type || h.type, typeEdited: !!e.type && e.type !== h.type };
    hitById.set(h.id, v);
    return v;
  });
  const rallies = (result.rallies || []).map((r) => {
    const e = edits.rallies[String(r.id)] || {};
    const winnerEff = e.winner || r.winner || null;
    const winnerEdited = !!e.winner;
    const rHits = (r.hits || []).map((id) => hitById.get(id)).filter((h) => h && !h.deleted);
    let ender = r.ender_hit != null ? hitById.get(r.ender_hit) : null;
    if (!ender || ender.deleted) ender = rHits.length ? rHits[rHits.length - 1] : null;
    return {
      ...r, deleted: !!e.deleted, winnerEff, winnerEdited,
      uncertain: !winnerEdited && (r.winner == null || (r.winner_conf ?? 0) < UNCERTAIN_CONF),
      activeHits: rHits, ender, shots: rHits.length, dur: Math.max(0, (r.end ?? 0) - (r.start ?? 0)),
    };
  });
  const rallyById = new Map(rallies.map((r) => [r.id, r]));
  // удар активен, если не удалён и его розыгрыш не удалён
  for (const h of hits) {
    const r = rallyById.get(h.rally);
    h.active = !h.deleted && !(r && r.deleted);
    h.outcomeEff = 'in_play';
  }
  for (const r of rallies) {
    if (r.deleted || !r.ender || !r.winnerEff) continue;
    r.ender.outcomeEff = r.ender.team === r.winnerEff ? 'winner' : 'error';
  }
  return { hits, rallies, hitById, rallyById };
}

/** Основной расчёт */
export function computeStats(result, edits) {
  const view = buildView(result, edits);
  const fps = result.video?.fps || 30;
  const frames = result.video?.frames || (result.target_track?.pos?.length ?? 0);
  const active = view.rallies.filter((r) => !r.deleted);
  const decided = active.filter((r) => r.winnerEff);
  const won = decided.filter((r) => r.winnerEff === 'us').length;
  const lost = decided.length - won;
  const onServe = decided.filter((r) => r.server_team === 'us');
  const onReturn = decided.filter((r) => r.server_team === 'them');
  const longest = active.reduce((m, r) => (!m || r.shots > m.shots || (r.shots === m.shots && r.dur > m.dur) ? r : m), null);
  let cum = 0;
  const momentum = decided.map((r) => { cum += r.winnerEff === 'us' ? 1 : -1; return { id: r.id, t: r.start, v: cum, w: r.winnerEff }; });

  const points = {
    total: active.length, decided: decided.length, won, lost, unknown: active.length - decided.length,
    pct: decided.length ? won / decided.length : null,
    serve: { n: onServe.length, won: onServe.filter((r) => r.winnerEff === 'us').length },
    ret: { n: onReturn.length, won: onReturn.filter((r) => r.winnerEff === 'us').length },
    longest, avgShots: avg(active.map((r) => r.shots)), avgDur: avg(active.map((r) => r.dur)),
    momentum,
  };

  // ---- удары выбранного игрока ----
  const tHits = view.hits.filter((h) => h.active && h.player === 'target');
  const byType = {};
  const typeRow = (t) => (byType[t] ||= { type: t, n: 0, q: [], winners: 0, errors: 0, ue: 0 });
  for (const h of tHits) {
    const row = typeRow(h.typeEff);
    row.n++;
    if (h.quality != null) row.q.push(h.quality);
  }
  let winners = 0, errors = 0, ue = 0;
  const errorHits = [];
  for (const r of decided) {
    const e = r.ender;
    if (!e || e.player !== 'target' || !e.active) continue;
    const row = typeRow(e.typeEff);
    if (r.winnerEff === 'us') { row.winners++; winners++; } else {
      row.errors++; errors++;
      // невынужденная: предыдущий удар соперника не атакующий и не быстрый (< 70 км/ч), сам удар не после стекла
      const idx = r.activeHits.indexOf(e);
      const prev = idx > 0 ? r.activeHits[idx - 1] : null;
      const forced = (prev && prev.team === 'them' && (ATTACKING.includes(prev.typeEff) || (prev.speed_kmh ?? 0) >= 70)) || e.after_wall;
      if (!forced) { row.ue++; ue++; }
      errorHits.push({ hit: e, forced: !!forced });
    }
  }
  const types = Object.values(byType).map((r) => ({ ...r, avgQ: avg(r.q) })).sort((a, b) => b.n - a.n);
  const qAll = tHits.filter((h) => h.quality != null).map((h) => h.quality);
  const target = {
    n: tHits.length, types, winners, errors, ue,
    ueRate: decided.length ? ue / decided.length : null,
    avgQ: avg(qAll), hits: tHits, errorHits,
  };

  // ---- позиционирование ----
  const pos = result.target_track?.pos || [];
  const mask = new Uint8Array(pos.length);
  if (active.length) {
    for (const r of active) for (let f = Math.max(0, r.start_frame); f <= Math.min(pos.length - 1, r.end_frame); f++) mask[f] = 1;
  } else mask.fill(1);
  const smooth = smoothTrack(pos, 2);
  const zoneCnt = { net: 0, mid: 0, back: 0 };
  const GX = 20, GY = 40; // ячейки 0,5 м
  const heat = new Float32Array(GX * GY);
  let ys = [];
  for (let f = 0; f < pos.length; f++) {
    const p = smooth[f];
    if (!p || !mask[f]) continue;
    zoneCnt[zoneOf(p[1])]++;
    const cx = Math.floor(p[0] / 0.5), cy = Math.floor(p[1] / 0.5);
    if (cx >= 0 && cx < GX && cy >= 0 && cy < GY) heat[cy * GX + cx]++;
    if ((f & 7) === 0) ys.push(p[1]);
  }
  ys.sort((a, b) => a - b);
  const side = ys.length ? (ys[ys.length >> 1] < 10 ? 'near' : 'far') : 'near';
  ys = null;
  const zTot = zoneCnt.net + zoneCnt.mid + zoneCnt.back;
  const zones = zTot ? { net: zoneCnt.net / zTot, mid: zoneCnt.mid / zTot, back: zoneCnt.back / zTot } : null;
  // дистанция: шаги по сглаженной траектории, без скачков > 1 м за кадр
  let dist = 0, distRally = 0;
  for (let f = 1; f < smooth.length; f++) {
    const a = smooth[f - 1], b = smooth[f];
    if (!a || !b) continue;
    const s = Math.hypot(b[0] - a[0], b[1] - a[1]);
    if (s > 1) continue;
    dist += s;
    if (mask[f]) distRally += s;
  }
  const approaches = countNetApproaches(smooth, active, fps);
  const trackedFrames = pos.reduce((n, p) => n + (p ? 1 : 0), 0);
  const positioning = {
    zones, zoneFrames: zTot, side, dist, distRally, approaches,
    heat, GX, GY, heatMax: heat.reduce((m, v) => Math.max(m, v), 0),
    coverage: frames ? trackedFrames / frames : null, fps,
  };

  // ---- размещение ударов ----
  const placement = tHits.filter((h) => h.bounce && h.bounce.pos).map((h) => ({
    id: h.id, x: h.bounce.pos[0], y: h.bounce.pos[1], type: h.typeEff, outcome: h.outcomeEff, inCourt: h.bounce.in_court, t: h.t,
  }));
  const dirCnt = { parallel: 0, center: 0, cross: 0 };
  for (const h of tHits) if (h.typeEff !== 'serve' && dirCnt[h.direction] != null) dirCnt[h.direction]++;
  const dirTot = dirCnt.parallel + dirCnt.center + dirCnt.cross;

  // ---- свечи ----
  const lobs = tHits.filter((h) => h.typeEff === 'lob');
  const lobDepths = lobs.map((h) => h.depth_m).filter((d) => d != null);
  const deepLobs = lobs.filter((h) => h.depth_m != null && h.depth_m >= 7 && (!h.bounce || h.bounce.in_court));
  let deepLobNet = 0;
  for (const h of deepLobs) {
    const f1 = Math.min(smooth.length - 1, h.frame + Math.round(3 * fps));
    for (let f = h.frame; f <= f1; f++) { const p = smooth[f]; if (p && netDist(p[1]) < 4) { deepLobNet++; break; } }
  }

  // ---- синхронность с партнёром ----
  const sync = partnerSync(result, mask);

  // ---- подача ----
  const serves = tHits.filter((h) => h.typeEff === 'serve');
  const servesKnown = serves.filter((h) => h.bounce);
  const servesIn = servesKnown.filter((h) => h.bounce.in_court).length;
  const serveErrors = serves.filter((h) => h.outcomeEff === 'error').length;

  const extra = {
    lobs: { n: lobs.length, avgDepth: avg(lobDepths), nDepth: lobDepths.length, deep: deepLobs.length, deepNet: deepLobNet },
    serves: {
      n: serves.length, known: servesKnown.length,
      inPct: servesKnown.length ? servesIn / servesKnown.length : (serves.length ? 1 - serveErrors / serves.length : null),
      avgQ: avg(serves.filter((h) => h.quality != null).map((h) => h.quality)),
    },
  };

  const stats = { view, points, target, positioning, placement, directions: { cnt: dirCnt, total: dirTot }, sync, extra };
  stats.profile = computeProfile(stats);
  stats.tips = computeTips(stats);
  return stats;
}

/** скользящее среднее по окну ±w по валидным кадрам; разрывы (null) не соединяются */
function smoothTrack(pos, w) {
  const out = new Array(pos.length).fill(null);
  for (let f = 0; f < pos.length; f++) {
    const c = pos[f];
    if (!c) continue;
    let sx = 0, sy = 0, n = 0;
    for (let k = Math.max(0, f - w); k <= Math.min(pos.length - 1, f + w); k++) {
      const p = pos[k];
      if (!p || Math.abs(p[0] - c[0]) > 1.5 || Math.abs(p[1] - c[1]) > 1.5) continue; // выбросы
      sx += p[0]; sy += p[1]; n++;
    }
    out[f] = [sx / n, sy / n];
  }
  return out;
}

/** выходы к сетке: смена устойчивой зоны (≥ 0,5 с) с mid/back на net внутри розыгрышей */
function countNetApproaches(smooth, rallies, fps) {
  const hold = Math.round(0.5 * fps);
  let count = 0;
  for (const r of rallies) {
    let stable = null, cand = null, candLen = 0;
    for (let f = Math.max(0, r.start_frame); f <= Math.min(smooth.length - 1, r.end_frame); f++) {
      const p = smooth[f];
      if (!p) continue;
      const z = zoneOf(p[1]);
      if (stable == null) { stable = z; continue; }
      if (z === stable) { cand = null; candLen = 0; continue; }
      if (z === cand) candLen++; else { cand = z; candLen = 1; }
      if (candLen >= hold) {
        if (cand === 'net' && stable !== 'net') count++;
        stable = cand; cand = null; candLen = 0;
      }
    }
  }
  return count;
}

function partnerSync(result, mask) {
  const pl = result.players;
  if (!pl || !pl.frames || !pl.frames.length) return null;
  const step = pl.step || 1;
  let n = 0, dsum = 0, same = 0;
  for (let i = 0; i < pl.frames.length; i++) {
    const f = i * step;
    if (mask.length && !mask[Math.min(f, mask.length - 1)]) continue;
    const row = pl.frames[i] || [];
    const t = row.find((p) => p.role === 'target'), pa = row.find((p) => p.role === 'partner');
    if (!t || !pa || !t.pos || !pa.pos) continue;
    n++;
    dsum += Math.hypot(t.pos[0] - pa.pos[0], t.pos[1] - pa.pos[1]);
    if (zoneOf(t.pos[1]) === zoneOf(pa.pos[1])) same++;
  }
  return n ? { n, avgDist: dsum / n, samePct: same / n } : null;
}

// ---------- профиль игрока 0..100 ----------
export const PROFILE_HELP = {
  serve: 'Подача = 60% × доля подач в корт + 40% × среднее качество подач (0–100).\nНужно ≥ 2 подачи.',
  net: 'Игра у сетки = 60% × среднее качество ударов из зоны у сетки + 40% × min(100, доля времени у сетки / 45% × 100).\nНужно ≥ 3 удара у сетки.',
  overhead: 'Верхние удары (бандеха, вибора, смэш, бахада) = 70% × среднее качество + 30% × (100 − % ошибок).\nНужно ≥ 2 удара.',
  defense: 'Защита (удары с задней линии) = 60% × среднее качество + 40% × (100 − 5 × % ошибок).\nНужно ≥ 3 удара.',
  position: 'Позиционирование = 70% × 100 × (доля у сетки × 1 + доля сзади × 0,7 + доля в ничейной зоне × 0,15) + 30% × % времени в одной зоне с партнёром.',
  stability: 'Стабильность = 100 − 5 × (ошибки / все удары × 100).\n2% ошибок → 90, 10% → 50.\nНужно ≥ 5 ударов.',
};
export const PROFILE_LABEL = {
  serve: 'Подача', net: 'Игра у сетки', overhead: 'Верхние удары', defense: 'Защита', position: 'Позиционирование', stability: 'Стабильность',
};

function computeProfile(s) {
  const hits = s.target.hits;
  const qOf = (arr) => avg(arr.filter((h) => h.quality != null).map((h) => h.quality));
  const errRate = (arr) => (arr.length ? arr.filter((h) => h.outcomeEff === 'error').length / arr.length : 0);
  const out = {};
  const sv = s.extra.serves;
  out.serve = sv.n >= 2 && sv.inPct != null ? clamp100(sv.avgQ != null ? 0.6 * sv.inPct * 100 + 0.4 * sv.avgQ : sv.inPct * 100) : null;
  const netHits = hits.filter((h) => h.zone === 'net');
  const netShare = s.positioning.zones ? s.positioning.zones.net : 0;
  const qNet = qOf(netHits);
  out.net = netHits.length >= 3 && qNet != null ? clamp100(0.6 * qNet + 0.4 * Math.min(100, netShare / 0.45 * 100)) : null;
  const oh = hits.filter((h) => OVERHEADS.includes(h.typeEff));
  const qOh = qOf(oh);
  out.overhead = oh.length >= 2 && qOh != null ? clamp100(0.7 * qOh + 0.3 * (1 - errRate(oh)) * 100) : null;
  const back = hits.filter((h) => h.zone === 'back');
  const qBack = qOf(back);
  out.defense = back.length >= 3 && qBack != null ? clamp100(0.6 * qBack + 0.4 * clamp100(100 - 5 * errRate(back) * 100)) : null;
  const z = s.positioning.zones;
  if (z) {
    const base = 100 * (z.net * 1 + z.back * 0.7 + z.mid * 0.15);
    out.position = clamp100(s.sync ? 0.7 * base + 0.3 * s.sync.samePct * 100 : base);
  } else out.position = null;
  out.stability = hits.length >= 5 ? clamp100(100 - 5 * (s.target.errors / hits.length) * 100) : null;
  return out;
}

// ---------- рекомендации ----------
const fmtP = (v) => `${Math.round(v * 100)}%`;

function computeTips(s) {
  const tips = [];
  const add = (kind, score, text) => tips.push({ kind, score, text });
  const z = s.positioning.zones;
  const T = s.target;
  if (z && z.mid > 0.18) add('bad', z.mid * 100, `${fmtP(z.mid)} времени в розыгрыше вы стоите в «ничейной зоне» (4–7 м от сетки). Проходите её быстрее: после свечи — к сетке, после глубокого мяча соперника — назад.`);
  if (z && z.net < 0.25 && s.positioning.zoneFrames > 300) add('bad', (0.25 - z.net) * 150, `У сетки вы проводите только ${fmtP(z.net)} времени. Очки в паделе выигрываются у сетки — выходите вперёд после хорошей свечи или чикиты.`);
  const errBh = T.types.filter((r) => ['backhand', 'volley_bh'].includes(r.type)).reduce((a, r) => a + r.errors, 0);
  if (T.errors >= 3 && errBh / T.errors >= 0.4) add('bad', 40 + errBh * 5, `${errBh} из ${T.errors} ошибок — слева (бэкхенд и воллей слева). Играйте слева надёжнее: выше над сеткой, в центр или свечой.`);
  const weak = T.types.filter((r) => r.n >= 4 && r.avgQ != null && r.avgQ < 45).sort((a, b) => a.avgQ - b.avgQ)[0];
  if (weak) add('bad', 60 - weak.avgQ, `Самый слабый удар — ${SHOT_LABEL[weak.type].toLowerCase()}: среднее качество ${Math.round(weak.avgQ)} из 100 (${weak.n} ударов).`);
  const L = s.extra.lobs;
  if (L.nDepth >= 3 && L.avgDepth < 7.5) add('bad', (7.5 - L.avgDepth) * 15 + 20, `Свечи короткие: в среднем ${fmt(L.avgDepth)} м от сетки. Цель — последние 2 метра у стекла (8+ м), чтобы соперник не мог атаковать смэшем.`);
  if (L.deep >= 3 && L.deepNet / L.deep < 0.5) add('bad', 35, `После глубокой свечи вы вышли к сетке лишь в ${L.deepNet} из ${L.deep} случаев. Глубокая свеча — лучший момент забрать сетку.`);
  const sv = s.extra.serves;
  if (sv.n >= 4 && sv.inPct != null && sv.inPct < 0.85) add('bad', (0.85 - sv.inPct) * 150, `Подача в корт лишь в ${fmtP(sv.inPct)} случаев. Снизьте скорость и целитесь глубже в квадрат — двойная ошибка дарит очко.`);
  const d = s.directions;
  if (d.total >= 10 && d.cnt.cross / d.total > 0.65) add('bad', 25, `${fmtP(d.cnt.cross / d.total)} ударов по диагонали — вы предсказуемы. Чаще играйте по линии и в центр между соперниками.`);
  if (d.total >= 10 && d.cnt.center / d.total < 0.1) add('bad', 15, `В центр между соперниками только ${fmtP(d.cnt.center / d.total)} ударов. Мяч в центр вызывает путаницу и оставляет сопернику меньше углов.`);
  const oh = T.types.filter((r) => ['smash', 'bajada'].includes(r.type));
  const ohN = oh.reduce((a, r) => a + r.n, 0), ohE = oh.reduce((a, r) => a + r.errors, 0);
  if (ohN >= 3 && ohE / ohN > 0.3) add('bad', 30 + ohE * 5, `Смэш/бахада: ${ohE} ошибок из ${ohN}. Если мяч неудобный, играйте бандеху или вибору — сохраняйте сетку, а не рискуйте.`);
  if (T.ueRate != null && T.ue >= 3 && T.ueRate > 0.15) add('bad', T.ueRate * 120, `Невынужденные ошибки: ${T.ue} — это ${fmtP(T.ueRate)} всех розыгрышей. Держите мяч в игре: в паделе соперник ошибётся раньше.`);
  if (s.sync && s.sync.samePct < 0.6) add('bad', (0.6 - s.sync.samePct) * 100, `С партнёром вы в одной зоне только ${fmtP(s.sync.samePct)} времени. Двигайтесь «как на верёвке»: вместе к сетке и вместе назад.`);
  if (s.sync && s.sync.avgDist > 5.5) add('bad', 20, `Среднее расстояние до партнёра ${fmt(s.sync.avgDist)} м — между вами остаётся дыра. Держите дистанцию 3–4,5 м.`);
  const strong = T.types.filter((r) => r.n >= 4 && r.avgQ != null && r.avgQ >= 65).sort((a, b) => b.avgQ - a.avgQ)[0];
  if (strong) add('good', 10, `Сильная сторона — ${SHOT_LABEL[strong.type].toLowerCase()}: качество ${Math.round(strong.avgQ)} из 100 на ${strong.n} ударах. Опирайтесь на этот удар.`);
  const P = s.points;
  if (P.pct != null && P.decided >= 8 && P.pct >= 0.55) add('good', 8, `Вы выиграли ${fmtP(P.pct)} розыгрышей — продолжайте в том же темпе.`);
  if (T.winners >= 3 && T.winners > T.errors) add('good', 9, `Виннеров (${T.winners}) больше, чем ошибок (${T.errors}) — отличный баланс риска.`);

  const bad = tips.filter((t) => t.kind === 'bad').sort((a, b) => b.score - a.score).slice(0, 5);
  const good = tips.filter((t) => t.kind === 'good').sort((a, b) => b.score - a.score).slice(0, Math.max(1, 6 - bad.length));
  const out = [...bad, ...good].slice(0, 6);
  if (!out.length) out.push({ kind: 'good', score: 0, text: 'Явных слабых мест в этом фрагменте не найдено. Загрузите больше геймов для точной статистики.' });
  return out;
}
