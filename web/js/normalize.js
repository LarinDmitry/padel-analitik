// Приведение result.json к текущему формату (пара p1/p2) + совместимость со старыми файлами
// (target_track / target / partner / settings.player_name).
import { COLORS } from './labels.js';

export const PLAYER_KEYS = ['p1', 'p2'];
const ROLE_MAP = { target: 'p1', partner: 'p2' };

export function normalizeResult(result) {
  if (result.__normalized) return result;
  const V = result.video || {};
  const frames = V.frames || result.target_track?.pos?.length || 0;
  const st = (result.settings ||= {});

  // игроки
  if (!Array.isArray(st.players) || !st.players.length) {
    st.players = [
      { key: 'p1', name: st.player_name || 'Игрок', hand: st.hand || 'right', selected: true },
      { key: 'p2', name: 'Партнёр', hand: 'right', selected: false },
    ];
  }
  const byKey = Object.fromEntries(st.players.map((p) => [p.key, p]));
  if (!byKey.p1) st.players.unshift(byKey.p1 = { key: 'p1', name: 'Игрок', hand: 'right', selected: true });
  if (!byKey.p2) st.players.push(byKey.p2 = { key: 'p2', name: 'Партнёр', hand: 'right', selected: false });
  for (const p of st.players) {
    if (!p.name || !String(p.name).trim()) p.name = p.key === 'p1' ? 'Игрок' : 'Партнёр';
    if (p.selected == null) p.selected = p.key === 'p1';
  }
  st.players.sort((a, b) => a.key.localeCompare(b.key));

  // роли в ударах и в кадрах мини-карты
  for (const h of result.hits || []) if (ROLE_MAP[h.player]) h.player = ROLE_MAP[h.player];
  const pf = result.players?.frames || [];
  for (const row of pf) for (const p of row || []) if (ROLE_MAP[p.role]) p.role = ROLE_MAP[p.role];

  // дорожки по кадрам
  const tracks = (result.tracks ||= {});
  if (!tracks.p1 && result.target_track) tracks.p1 = result.target_track;
  for (const key of PLAYER_KEYS) {
    const t = (tracks[key] ||= {});
    if (!Array.isArray(t.box)) t.box = [];
    if (!Array.isArray(t.pos) || !t.pos.some(Boolean)) {
      // нет покадровой позиции — восстановим из мини-карты (раз в step кадров, линейная интерполяция)
      t.pos = posFromPlayerFrames(result, key, frames);
      t.derived = true;
    }
  }
  Object.defineProperty(result, '__normalized', { value: true, enumerable: false });
  return result;
}

function posFromPlayerFrames(result, key, frames) {
  const pl = result.players;
  const out = new Array(frames).fill(null);
  if (!pl || !pl.frames || !pl.frames.length) return out;
  const step = pl.step || 1;
  let prevF = null, prevP = null;
  for (let i = 0; i < pl.frames.length; i++) {
    const e = (pl.frames[i] || []).find((p) => p.role === key && p.pos);
    if (!e) { prevF = null; continue; }
    const f = i * step;
    if (f < frames) out[f] = e.pos;
    if (prevF != null && f - prevF <= step * 3) {
      for (let k = prevF + 1; k < f && k < frames; k++) {
        const u = (k - prevF) / (f - prevF);
        out[k] = [prevP[0] + (e.pos[0] - prevP[0]) * u, prevP[1] + (e.pos[1] - prevP[1]) * u];
      }
    }
    prevF = f; prevP = e.pos;
  }
  return out;
}

/** игроки для UI: [{key, name, hand, selected, color}] */
export function playerList(result) {
  return result.settings.players.map((p) => ({ ...p, color: COLORS[p.key] }));
}
