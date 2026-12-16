// Вся статистика отчёта считается здесь из result.json + edits (чистые функции).
// result должен быть предварительно приведён normalizeResult() (пара p1/p2, tracks).
import { zoneOf, netDist } from './court.js';
import { SHOT_LABEL } from './labels.js';
import { fmt, plural } from './util.js';
import { PLAYER_KEYS } from './normalize.js';

const OVERHEADS = ['bandeja', 'vibora', 'smash', 'bajada'];
const ATTACKING = ['smash', 'vibora', 'bajada', 'bandeja', 'volley_fh', 'volley_bh'];
export const UNCERTAIN_CONF = 0.6;

const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
const clamp100 = (v) => Math.max(0, Math.min(100, v));
const fmtP = (v) => `${Math.round(v * 100)}%`;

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

/** Основной расчёт: общий блок пары + статистика каждого игрока */
export function computeStats(result, edits) {
  const view = buildView(result, edits);
  const fps = result.video?.fps || 30;
  const frames = result.video?.frames || (result.tracks?.p1?.pos?.length ?? 0);
  const active = view.rallies.filter((r) => !r.deleted);
  const decided = active.filter((r) => r.winnerEff);
  const won = decided.filter((r) => r.winnerEff === 'us').length;
  const onServe = decided.filter((r) => r.server_team === 'us');
  const onReturn = decided.filter((r) => r.server_team === 'them');
  const longest = active.reduce((m, r) => (!m || r.shots > m.shots || (r.shots === m.shots && r.dur > m.dur) ? r : m), null);
  let cum = 0;
  const momentum = decided.map((r) => { cum += r.winnerEff === 'us' ? 1 : -1; return { id: r.id, t: r.start, v: cum, w: r.winnerEff }; });
  // кто закончил очко
  const enders = { p1: { won: 0, lost: 0 }, p2: { won: 0, lost: 0 }, opp: { won: 0, lost: 0 } };
  for (const r of decided) {
    const p = r.ender?.player;
    if (!enders[p]) continue;
    if (r.winnerEff === 'us') enders[p].won++; else enders[p].lost++;
  }
  const points = {
    total: active.length, decided: decided.length, won, lost: decided.length - won, unknown: active.length - decided.length,
    pct: decided.length ? won / decided.length : null,
    serve: { n: onServe.length, won: onServe.filter((r) => r.winnerEff === 'us').length },
    ret: { n: onReturn.length, won: onReturn.filter((r) => r.winnerEff === 'us').length },
    longest, avgShots: avg(active.map((r) => r.shots)), avgDur: avg(active.map((r) => r.dur)),
    momentum, enders,
  };

  // кадры внутри (неудалённых) розыгрышей
  const mask = new Uint8Array(frames);
  if (active.length) {
    for (const r of active) for (let f = Math.max(0, r.start_frame); f <= Math.min(frames - 1, r.end_frame); f++) mask[f] = 1;
  } else mask.fill(1);

  const smooth = {};
  for (const k of PLAYER_KEYS) smooth[k] = smoothTrack(result.tracks?.[k]?.pos || [], 2);
  const sync = pairSync(smooth.p1, smooth.p2, mask);

  const players = {};
  for (const k of PLAYER_KEYS) players[k] = computePlayer({ result, view, key: k, decided, active, mask, fps, frames, smooth: smooth[k], sync });

  const stats = { view, points, players, sync, fps };
  stats.pairTips = computePairTips(stats, result);
  return stats;
}

function computePlayer({ result, view, key, decided, active, mask, fps, frames, smooth, sync }) {
  const tHits = view.hits.filter((h) => h.active && h.player === key);
  const byType = {};
  const typeRow = (t) => (byType[t] ||= { type: t, n: 0, q: [], winners: 0, errors: 0, ue: 0 });
  for (const h of tHits) {
    const row = typeRow(h.typeEff);
    row.n++;
    if (h.quality != null) row.q.push(h.quality);
  }
  let winners = 0, errors = 0, ue = 0;
  for (const r of decided) {
    const e = r.ender;
    if (!e || e.player !== key || !e.active) continue;
    const row = typeRow(e.typeEff);
    if (r.winnerEff === 'us') { row.winners++; winners++; } else {
      row.errors++; errors++;
      // невынужденная: предыдущий удар соперника не атакующий и не быстрый (< 70 км/ч), сам удар не после стекла
      const idx = r.activeHits.indexOf(e);
      const prev = idx > 0 ? r.activeHits[idx - 1] : null;
      const forced = (prev && prev.team === 'them' && (ATTACKING.includes(prev.typeEff) || (prev.speed_kmh ?? 0) >= 70)) || e.after_wall;
      if (!forced) { row.ue++; ue++; }
    }
  }
  const types = Object.values(byType).map((r) => ({ ...r, avgQ: avg(r.q) })).sort((a, b) => b.n - a.n);
  const qAll = tHits.filter((h) => h.quality != null).map((h) => h.quality);
  const shots = {
    n: tHits.length, types, winners, errors, ue,
    ueRate: decided.length ? ue / decided.length : null,
    avgQ: avg(qAll), hits: tHits,
  };

  // ---- позиционирование ----
  const pos = result.tracks?.[key]?.pos || [];
  const zoneCnt = { net: 0, mid: 0, back: 0 };
  const GX = 20, GY = 40; // ячейки 0,5 м
  const heat = new Float32Array(GX * GY);
  const ys = [];
  for (let f = 0; f < smooth.length; f++) {
    const p = smooth[f];
    if (!p || !mask[f]) continue;
    zoneCnt[zoneOf(p[1])]++;
    const cx = Math.floor(p[0] / 0.5), cy = Math.floor(p[1] / 0.5);
    if (cx >= 0 && cx < GX && cy >= 0 && cy < GY) heat[cy * GX + cx]++;
    if ((f & 7) === 0) ys.push(p[1]);
  }
  ys.sort((a, b) => a - b);
  const side = ys.length ? (ys[ys.length >> 1] < 10 ? 'near' : 'far') : 'near';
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
  const trackedFrames = pos.reduce((n, p) => n + (p ? 1 : 0), 0);
  const positioning = {
    zones, zoneFrames: zTot, side, dist, distRally, approaches: countNetApproaches(smooth, active, fps),
    heat, GX, GY, heatMax: heat.reduce((m, v) => Math.max(m, v), 0),
    coverage: frames ? trackedFrames / frames : null, derived: !!result.tracks?.[key]?.derived,
  };

  // ---- размещение ----
  const placement = tHits.filter((h) => h.bounce && h.bounce.pos).map((h) => ({
    id: h.id, x: h.bounce.pos[0], y: h.bounce.pos[1], type: h.typeEff, outcome: h.outcomeEff, inCourt: h.bounce.in_court, t: h.t,
  }));
  const dirCnt = { parallel: 0, center: 0, cross: 0 };
  for (const h of tHits) if (h.typeEff !== 'serve' && dirCnt[h.direction] != null) dirCnt[h.direction]++;
  const directions = { cnt: dirCnt, total: dirCnt.parallel + dirCnt.center + dirCnt.cross };

  // ---- свечи и подачи ----
  const lobs = tHits.filter((h) => h.typeEff === 'lob');
  const lobDepths = lobs.map((h) => h.depth_m).filter((d) => d != null);
  const deepLobs = lobs.filter((h) => h.depth_m != null && h.depth_m >= 7 && (!h.bounce || h.bounce.in_court));
  let deepLobNet = 0;
  for (const h of deepLobs) {
    const f1 = Math.min(smooth.length - 1, h.frame + Math.round(3 * fps));
    for (let f = h.frame; f <= f1; f++) { const p = smooth[f]; if (p && netDist(p[1]) < 4) { deepLobNet++; break; } }
  }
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

  const ps = { key, shots, positioning, placement, directions, extra, sync };
  ps.profile = computeProfile(ps);
  ps.tips = computeTips(ps);
  return ps;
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

/** синхронность пары: среднее расстояние и доля кадров в одной зоне (кадры розыгрышей, где видны оба) */
function pairSync(a, b, mask) {
  let n = 0, dsum = 0, same = 0;
  const len = Math.min(a.length, b.length);
  for (let f = 0; f < len; f += 3) {
    if (!mask[f]) continue;
    const p = a[f], q = b[f];
    if (!p || !q) continue;
    n++;
    dsum += Math.hypot(p[0] - q[0], p[1] - q[1]);
    if (zoneOf(p[1]) === zoneOf(q[1])) same++;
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
  const hits = s.shots.hits;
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
  out.stability = hits.length >= 5 ? clamp100(100 - 5 * (s.shots.errors / hits.length) * 100) : null;
  return out;
}

// ---------- рекомендации игроку ----------
function pickTips(tips, maxBad = 5, total = 6) {
  const bad = tips.filter((t) => t.kind === 'bad').sort((a, b) => b.score - a.score).slice(0, maxBad);
  const good = tips.filter((t) => t.kind === 'good').sort((a, b) => b.score - a.score).slice(0, Math.max(1, total - bad.length));
  return [...bad, ...good].slice(0, total);
}

function computeTips(s) {
  const tips = [];
  const add = (kind, score, text) => tips.push({ kind, score, text });
  const z = s.positioning.zones;
  const T = s.shots;
  if (z && z.mid > 0.18) add('bad', z.mid * 100, `${fmtP(z.mid)} времени в розыгрыше — в «ничейной зоне» (4–7 м от сетки). Проходите её быстрее: после свечи — к сетке, после глубокого мяча соперника — назад.`);
  if (z && z.net < 0.25 && s.positioning.zoneFrames > 300) add('bad', (0.25 - z.net) * 150, `У сетки — только ${fmtP(z.net)} времени. Очки в паделе выигрываются у сетки: выходите вперёд после хорошей свечи или чикиты.`);
  const errBh = T.types.filter((r) => ['backhand', 'volley_bh'].includes(r.type)).reduce((a, r) => a + r.errors, 0);
  if (T.errors >= 3 && errBh / T.errors >= 0.4) add('bad', 40 + errBh * 5, `${errBh} из ${T.errors} ошибок — бэкхендом и воллеем слева. Играйте этой стороной надёжнее: выше над сеткой, в центр или свечой.`);
  const weak = T.types.filter((r) => r.n >= 4 && r.avgQ != null && r.avgQ < 45).sort((a, b) => a.avgQ - b.avgQ)[0];
  if (weak) add('bad', 60 - weak.avgQ, `Самый слабый удар — ${SHOT_LABEL[weak.type].toLowerCase()}: среднее качество ${Math.round(weak.avgQ)} из 100 (${weak.n} ${plural(weak.n, ['удар', 'удара', 'ударов'])}).`);
  const L = s.extra.lobs;
  if (L.nDepth >= 3 && L.avgDepth < 7.5) add('bad', (7.5 - L.avgDepth) * 15 + 20, `Свечи короткие: в среднем ${fmt(L.avgDepth)} м от сетки. Цель — последние 2 метра у стекла (8+ м), чтобы соперник не мог атаковать смэшем.`);
  if (L.deep >= 3 && L.deepNet / L.deep < 0.5) add('bad', 35, `После глубокой свечи выход к сетке лишь в ${L.deepNet} из ${L.deep} случаев. Глубокая свеча — лучший момент забрать сетку.`);
  const sv = s.extra.serves;
  if (sv.n >= 4 && sv.inPct != null && sv.inPct < 0.85) add('bad', (0.85 - sv.inPct) * 150, `Подача в корт лишь в ${fmtP(sv.inPct)} случаев. Снизьте скорость и целитесь глубже в квадрат — двойная ошибка дарит очко.`);
  const d = s.directions;
  if (d.total >= 10 && d.cnt.cross / d.total > 0.65) add('bad', 25, `${fmtP(d.cnt.cross / d.total)} ударов по диагонали — это предсказуемо. Чаще играйте по линии и в центр между соперниками.`);
  if (d.total >= 10 && d.cnt.center / d.total < 0.1) add('bad', 15, `В центр между соперниками только ${fmtP(d.cnt.center / d.total)} ударов. Мяч в центр вызывает путаницу и оставляет сопернику меньше углов.`);
  const oh = T.types.filter((r) => ['smash', 'bajada'].includes(r.type));
  const ohN = oh.reduce((a, r) => a + r.n, 0), ohE = oh.reduce((a, r) => a + r.errors, 0);
  if (ohN >= 3 && ohE / ohN > 0.3) add('bad', 30 + ohE * 5, `Смэш/бахада: ${ohE} ошибок из ${ohN}. Если мяч неудобный, играйте бандеху или вибору — сохраняйте сетку, а не рискуйте.`);
  if (T.ueRate != null && T.ue >= 3 && T.ueRate > 0.15) add('bad', T.ueRate * 120, `Невынужденные ошибки: ${T.ue} — это ${fmtP(T.ueRate)} всех розыгрышей. Держите мяч в игре: в паделе соперник ошибётся раньше.`);
  const strong = T.types.filter((r) => r.n >= 4 && r.avgQ != null && r.avgQ >= 65).sort((a, b) => b.avgQ - a.avgQ)[0];
  if (strong) add('good', 10, `Сильная сторона — ${SHOT_LABEL[strong.type].toLowerCase()}: качество ${Math.round(strong.avgQ)} из 100 на ${strong.n} ${plural(strong.n, ['ударе', 'ударах', 'ударах'])}. Опирайтесь на этот удар.`);
  if (T.winners >= 3 && T.winners > T.errors) add('good', 9, `Виннеров (${T.winners}) больше, чем ошибок (${T.errors}) — отличный баланс риска.`);
  const out = pickTips(tips);
  if (!out.length) out.push({ kind: 'good', score: 0, text: 'Явных слабых мест в этом фрагменте не найдено. Загрузите больше геймов для точной статистики.' });
  return out;
}

// ---------- рекомендации паре ----------
function computePairTips(s, result) {
  const tips = [];
  const add = (kind, score, text) => tips.push({ kind, score, text });
  const names = Object.fromEntries(result.settings.players.map((p) => [p.key, p.name]));
  if (s.sync && s.sync.samePct < 0.6) add('bad', (0.6 - s.sync.samePct) * 100, `В одной зоне вы находитесь только ${fmtP(s.sync.samePct)} времени. Двигайтесь «как на верёвке»: вместе к сетке и вместе назад.`);
  if (s.sync && s.sync.avgDist > 5.5) add('bad', 20, `Среднее расстояние между вами ${fmt(s.sync.avgDist)} м — посередине остаётся дыра. Держите дистанцию 3–4,5 м.`);
  const E = s.points.enders;
  const lost = E.p1.lost + E.p2.lost;
  if (lost >= 4) {
    const k = E.p1.lost >= E.p2.lost ? 'p1' : 'p2';
    const share = E[k].lost / lost;
    if (share >= 0.65) add('bad', 30 * share, `${share === 1 ? 'Все' : `${Math.round(share * 100)}%`} проигранных на нашей ошибке очков закончились ударом игрока ${names[k]} (${E[k].lost} из ${lost}). Соперники, вероятно, играют на него — договоритесь, кто берёт мячи по центру.`);
  }
  const P = s.points;
  if (P.serve.n >= 4 && P.serve.won / P.serve.n < 0.5) add('bad', 20, `На своей подаче выиграно только ${P.serve.won} из ${P.serve.n} розыгрышей. После подачи подающий должен выходить к сетке вслед за партнёром.`);
  if (P.pct != null && P.decided >= 8 && P.pct >= 0.55) add('good', 8, `Пара выиграла ${fmtP(P.pct)} розыгрышей — продолжайте в том же темпе.`);
  if (s.sync && s.sync.samePct >= 0.75) add('good', 7, `Хорошая синхронность: ${fmtP(s.sync.samePct)} времени вы в одной зоне.`);
  return pickTips(tips, 3, 4);
}
