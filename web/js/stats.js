// Вся статистика отчёта считается здесь из result.json + edits (чистые функции).
// result должен быть предварительно приведён normalizeResult() (пара p1/p2, tracks).
// Все показатели строятся по «действующим» данным: авто-удары с правками + добавленные вручную.
import { zoneOf, netDist } from './court.js';
import { SHOT_LABEL, OVERHEAD_TYPES, SMASH_TYPES } from './labels.js';
import { fmt, plural } from './util.js';
import { applyH } from './homography.js';
import { PLAYER_KEYS } from './normalize.js';

const OVERHEADS = OVERHEAD_TYPES;
const ATTACKING = [...SMASH_TYPES, 'vibora', 'bandeja', 'volley_fh', 'volley_bh'];
export const UNCERTAIN_CONF = 0.6;
/** допуск по времени при отнесении удара к розыгрышу, с */
const RALLY_PAD = 0.5;

const avg = (arr) => (arr.length ? arr.reduce((a, b) => a + b, 0) / arr.length : null);
const clamp100 = (v) => Math.max(0, Math.min(100, v));
const fmtP = (v) => `${Math.round(v * 100)}%`;
const teamOf = (player) => (player === 'opp' ? 'them' : 'us');
const r2 = (v) => Math.round(v * 100) / 100;

export function emptyEdits() { return { rallies: {}, hits: {}, added_hits: [] }; }

export function normalizeEdits(e) {
  const out = emptyEdits();
  if (e && typeof e === 'object') {
    if (e.rallies && typeof e.rallies === 'object') for (const [k, v] of Object.entries(e.rallies)) if (v && typeof v === 'object') out.rallies[k] = { ...v };
    if (e.hits && typeof e.hits === 'object') for (const [k, v] of Object.entries(e.hits)) if (v && typeof v === 'object') out.hits[k] = { ...v };
    if (Array.isArray(e.added_hits)) {
      for (const a of e.added_hits) if (a && typeof a === 'object' && a.uid != null && Number.isFinite(a.t)) out.added_hits.push({ ...a, uid: String(a.uid) });
    }
  }
  return out;
}

/** корт: мяч в пределах 10×20 м */
export const inCourt = (p) => p[0] >= 0 && p[0] <= 10 && p[1] >= 0 && p[1] <= 20;

/** направление удара по точке «куда» (как в padel/events.py) */
export function directionOf(from, to) {
  if (!to) return null;
  if (Math.abs(to[0] - 5) < 1.3) return 'center';
  if (from && Math.abs(to[0] - from[0]) < 2.5) return 'parallel';
  return 'cross';
}

/**
 * Позиция игрока на кадре: p1/p2 — из покадровой дорожки (ближайший кадр с позицией ±0,5 с),
 * соперник — ближайший к мячу (по проекции на пол) соперник из players.frames.
 */
export function positionAt(result, player, frame) {
  const fps = result.video?.fps || 30;
  if (player === 'p1' || player === 'p2') {
    const pos = result.tracks?.[player]?.pos || [];
    const lim = Math.round(fps * 0.5);
    for (let d = 0; d <= lim; d++) {
      const a = pos[frame - d], b = pos[frame + d];
      if (a) return a;
      if (b) return b;
    }
    return null;
  }
  const PF = result.players;
  if (!PF?.frames?.length) return null;
  const step = PF.step || 1;
  const i0 = Math.max(0, Math.min(PF.frames.length - 1, Math.round(frame / step)));
  let list = null;
  for (let d = 0; d < 6 && !list; d++) {
    for (const i of [i0 - d, i0 + d]) {
      const opps = (PF.frames[i] || []).filter((p) => p.role === 'opp' && p.pos);
      if (opps.length) { list = opps; break; }
    }
  }
  if (!list) return null;
  // мяч около удара → ближайший к нему соперник
  const H = result.court?.H, ball = result.ball?.px || [];
  let bm = null;
  if (H) for (let d = 0; d <= 4 && !bm; d++) for (const f of [frame - d, frame + d]) { const b = ball[f]; if (b) { bm = applyH(H, b[0], b[1]); break; } }
  if (bm && Number.isFinite(bm[0])) {
    let best = null, bd = Infinity;
    for (const p of list) { const dd = Math.hypot(p.pos[0] - bm[0], p.pos[1] - bm[1]); if (dd < bd) { bd = dd; best = p; } }
    return best.pos;
  }
  return list.reduce((m, p) => (!m || netDist(p.pos[1]) < netDist(m[1]) ? p.pos : m), null);
}

function autoLanding(h) {
  if (h.landing && h.landing.pos) return { pos: h.landing.pos, in_court: h.landing.in_court !== false, source: h.landing.source || 'bounce' };
  if (h.bounce && h.bounce.pos) return { pos: h.bounce.pos, in_court: h.bounce.in_court !== false, source: 'bounce' };
  return null;
}

/**
 * Действующие удары и розыгрыши с учётом правок.
 * Удар: {key, id, added, player, team, t, frame, type, typeEff, zone, pos, landing, direction, depth_m, quality, qualityApprox,
 *        deleted, ok, edited, editedFields, rally, active, outcomeEff, auto (исходный удар или null)}
 */
export function buildView(result, edits) {
  const fps = result.video?.fps || 30;
  const hits = [];
  for (const h of result.hits || []) {
    const key = String(h.id);
    const e = edits.hits[key] || {};
    const f = new Set(Object.keys(e).filter((k) => !['ok', 'deleted'].includes(k) && e[k] !== undefined));
    const player = e.player || h.player;
    const t = Number.isFinite(e.t) ? e.t : h.t;
    const frame = Number.isFinite(e.t) ? Math.round(t * fps) : h.frame;
    const moved = player !== h.player || frame !== h.frame;
    const pos = moved ? (positionAt(result, player, frame) || h.pos) : h.pos;
    const zone = e.zone || (moved && pos ? zoneOf(pos[1]) : h.zone);
    let landing = autoLanding(h);
    let direction = h.direction ?? null, depth = h.depth_m ?? null;
    if ('to' in e) {
      landing = e.to ? { pos: e.to, in_court: inCourt(e.to), source: 'manual' } : null;
      direction = landing ? directionOf(pos, landing.pos) : null;
      depth = landing ? r2(netDist(landing.pos[1])) : null;
    } else if (landing && direction == null) {
      direction = directionOf(pos, landing.pos);
      depth = depth ?? r2(netDist(landing.pos[1]));
    }
    const type = e.type || h.type;
    hits.push({
      ...h, key, auto: h, added: false, player, team: teamOf(player), t, frame, type, typeEff: type, zone, pos, landing,
      direction, depth_m: depth, deleted: !!e.deleted, ok: !!e.ok,
      typeEdited: type !== h.type, edited: f.size > 0, editedFields: f,
      qualityApprox: h.quality != null && (type !== h.type || player !== h.player || 'to' in e),
    });
  }
  for (const a of edits.added_hits || []) {
    const player = a.player || 'p1';
    const frame = Math.round(a.t * fps);
    const pos = positionAt(result, player, frame);
    const landing = a.to ? { pos: a.to, in_court: inCourt(a.to), source: 'manual' } : null;
    const type = a.type || 'other';
    hits.push({
      key: `u:${a.uid}`, id: `u:${a.uid}`, uid: a.uid, auto: null, added: true, player, team: teamOf(player), t: a.t, frame, type, typeEff: type,
      zone: a.zone || (pos ? zoneOf(pos[1]) : null), pos, landing,
      direction: landing ? directionOf(pos, landing.pos) : null, depth_m: landing ? r2(netDist(landing.pos[1])) : null,
      speed_kmh: null, quality: null, quality_notes: [], qualityApprox: false, after_wall: false, is_return: false, side: null,
      deleted: false, ok: true, typeEdited: false, edited: true, editedFields: new Set(),
    });
  }
  hits.sort((a, b) => a.t - b.t);

  const rallies = (result.rallies || []).map((r) => {
    const e = edits.rallies[String(r.id)] || {};
    const winnerEff = e.winner || r.winner || null;
    const winnerEdited = !!e.winner && e.winner !== r.winner;
    return {
      ...r, deleted: !!e.deleted, winnerEff, winnerEdited, enderEdit: e.ender || null,
      uncertain: !e.winner && !e.ender && (r.winner == null || (r.winner_conf ?? 0) < UNCERTAIN_CONF),
      dur: Math.max(0, (r.end ?? 0) - (r.start ?? 0)), activeHits: [],
    };
  });
  const rallyById = new Map(rallies.map((r) => [r.id, r]));
  // принадлежность к розыгрышу — по времени удара
  for (const x of hits) {
    let best = null, bd = Infinity;
    for (const r of rallies) {
      const d = x.t < r.start ? r.start - x.t : x.t > r.end ? x.t - r.end : 0;
      if (d <= RALLY_PAD && d < bd) { bd = d; best = r; }
    }
    x.rally = best ? best.id : null;
    x.active = !x.deleted && !(best && best.deleted);
    x.outcomeEff = 'in_play';
    if (best && x.active) best.activeHits.push(x);
  }
  for (const r of rallies) {
    r.shots = r.activeHits.length;
    const last = r.activeHits[r.activeHits.length - 1] || null;
    if (r.enderEdit) {
      r.enderPlayer = r.enderEdit;
      r.enderHit = [...r.activeHits].reverse().find((x) => x.player === r.enderEdit) || null;
    } else {
      r.enderHit = last;
      r.enderPlayer = last ? last.player : null;
    }
    r.ender = r.enderHit; // совместимость
    r.endOutcome = !r.deleted && r.winnerEff && r.enderPlayer ? (teamOf(r.enderPlayer) === r.winnerEff ? 'winner' : 'error') : null;
    if (r.endOutcome && r.enderHit) r.enderHit.outcomeEff = r.endOutcome;
  }
  const hitByKey = new Map(hits.map((x) => [x.key, x]));
  return { hits, rallies, hitByKey, hitById: hitByKey, rallyById };
}

/** Основной расчёт: общий блок пары + статистика каждого игрока и обоих вместе */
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
    const p = r.enderPlayer;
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

  const ctx = { result, view, decided, active, mask, fps, frames, smooth, sync };
  const players = {};
  for (const k of PLAYER_KEYS) players[k] = computePlayer(ctx, k);
  const both = { key: 'both', ...computeShotsAndBall(ctx, PLAYER_KEYS) };

  const stats = { view, points, players, both, sync, fps };
  stats.pairTips = computePairTips(stats, result);
  return stats;
}

/** удары, виннеры/ошибки, размещение, направления, свечи/подачи — по набору игроков */
function computeShotsAndBall({ view, decided, fps, smooth }, keys) {
  const tHits = view.hits.filter((x) => x.active && keys.includes(x.player));
  const byType = {};
  const typeRow = (t) => (byType[t] ||= { type: t, n: 0, q: [], winners: 0, errors: 0, ue: 0 });
  for (const x of tHits) {
    const row = typeRow(x.type);
    row.n++;
    if (x.quality != null) row.q.push(x.quality);
  }
  let winners = 0, errors = 0, ue = 0;
  for (const r of decided) {
    if (!keys.includes(r.enderPlayer)) continue;
    const e = r.enderHit;
    const row = e ? typeRow(e.type) : null;
    if (r.endOutcome === 'winner') { winners++; if (row) row.winners++; } else {
      errors++; if (row) row.errors++;
      // невынужденная: предыдущий удар соперника не атакующий и не быстрый (< 70 км/ч), сам удар не после стекла
      const idx = e ? r.activeHits.indexOf(e) : r.activeHits.length;
      let prev = null;
      for (let i = idx - 1; i >= 0; i--) if (r.activeHits[i].team === 'them') { prev = r.activeHits[i]; break; }
      const forced = (prev && (ATTACKING.includes(prev.type) || (prev.speed_kmh ?? 0) >= 70)) || (e && e.after_wall);
      if (!forced) { ue++; if (row) row.ue++; }
    }
  }
  const types = Object.values(byType).filter((r) => r.n || r.winners || r.errors).map((r) => ({ ...r, avgQ: avg(r.q) })).sort((a, b) => b.n - a.n);
  const qAll = tHits.filter((x) => x.quality != null).map((x) => x.quality);
  const shots = {
    n: tHits.length, types, winners, errors, ue,
    ueRate: decided.length ? ue / decided.length : null,
    avgQ: avg(qAll), hits: tHits,
  };

  // ---- куда летят удары ----
  const placement = tHits.filter((x) => x.landing && x.landing.pos).map((x) => ({
    id: x.key, x: x.landing.pos[0], y: x.landing.pos[1], type: x.type, outcome: x.outcomeEff, inCourt: x.landing.in_court,
    source: x.landing.source, t: x.t, player: x.player,
  }));
  const dirCnt = { parallel: 0, center: 0, cross: 0 };
  for (const x of tHits) if (x.type !== 'serve' && dirCnt[x.direction] != null) dirCnt[x.direction]++;
  const directions = { cnt: dirCnt, total: dirCnt.parallel + dirCnt.center + dirCnt.cross };

  // ---- свечи и подачи ----
  const lobs = tHits.filter((x) => x.type === 'lob');
  const lobDepths = lobs.map((x) => x.depth_m).filter((d) => d != null);
  const deepLobs = lobs.filter((x) => x.depth_m != null && x.depth_m >= 7 && (!x.landing || x.landing.in_court));
  let deepLobNet = 0;
  for (const x of deepLobs) {
    const sm = smooth[x.player] || [];
    const f1 = Math.min(sm.length - 1, x.frame + Math.round(3 * fps));
    for (let f = x.frame; f <= f1; f++) { const p = sm[f]; if (p && netDist(p[1]) < 4) { deepLobNet++; break; } }
  }
  const serves = tHits.filter((x) => x.type === 'serve');
  const servesKnown = serves.filter((x) => x.landing && x.landing.source !== 'receiver');
  const servesIn = servesKnown.filter((x) => x.landing.in_court).length;
  const serveErrors = serves.filter((x) => x.outcomeEff === 'error').length;
  const extra = {
    lobs: { n: lobs.length, avgDepth: avg(lobDepths), nDepth: lobDepths.length, deep: deepLobs.length, deepNet: deepLobNet },
    serves: {
      n: serves.length, known: servesKnown.length,
      inPct: servesKnown.length ? servesIn / servesKnown.length : (serves.length ? 1 - serveErrors / serves.length : null),
      avgQ: avg(serves.filter((x) => x.quality != null).map((x) => x.quality)),
    },
  };
  return { shots, placement, directions, extra };
}

function computePlayer(ctx, key) {
  const { result, active, mask, fps, frames, sync } = ctx;
  const smooth = ctx.smooth[key];
  const base = computeShotsAndBall(ctx, [key]);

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

  const ps = { key, ...base, positioning, sync };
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
  overhead: 'Верхние удары (бандеха, вибора, ганча, смэши, руло, бахада) = 70% × среднее качество + 30% × (100 − % ошибок).\nНужно ≥ 2 удара.',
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
  const oh = hits.filter((h) => OVERHEADS.includes(h.type));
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
  const oh = T.types.filter((r) => SMASH_TYPES.includes(r.type));
  const ohN = oh.reduce((a, r) => a + r.n, 0), ohE = oh.reduce((a, r) => a + r.errors, 0);
  if (ohN >= 3 && ohE / ohN > 0.3) add('bad', 30 + ohE * 5, `Смэши, ганча, руло и бахада: ${ohE} ${plural(ohE, ['ошибка', 'ошибки', 'ошибок'])} из ${ohN}. Если мяч неудобный, играйте бандеху или вибору — сохраняйте сетку, а не рискуйте.`);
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
