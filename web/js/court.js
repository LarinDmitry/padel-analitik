// Геометрия корта (метры): x поперёк 0..10, y вдоль 0..20, y=0 — задняя стена у камеры, сетка y=10.
import { svg } from './util.js';

export const COURT_W = 10, COURT_L = 20, NET_Y = 10, SERVICE = 3.05;

export const KEYPOINTS = [
  { id: 'near_left_corner', xy: [0, 0], label: 'Ближний левый угол' },
  { id: 'near_right_corner', xy: [10, 0], label: 'Ближний правый угол' },
  { id: 'near_service_left', xy: [0, 3.05], label: 'Ближняя линия подачи — слева' },
  { id: 'near_service_center', xy: [5, 3.05], label: 'Ближняя линия подачи — центр' },
  { id: 'near_service_right', xy: [10, 3.05], label: 'Ближняя линия подачи — справа' },
  { id: 'net_left', xy: [0, 10], label: 'Сетка — слева (у стены, на полу)' },
  { id: 'net_right', xy: [10, 10], label: 'Сетка — справа (у стены, на полу)' },
  { id: 'far_service_left', xy: [0, 16.95], label: 'Дальняя линия подачи — слева' },
  { id: 'far_service_center', xy: [5, 16.95], label: 'Дальняя линия подачи — центр' },
  { id: 'far_service_right', xy: [10, 16.95], label: 'Дальняя линия подачи — справа' },
  { id: 'far_left_corner', xy: [0, 20], label: 'Дальний левый угол' },
  { id: 'far_right_corner', xy: [10, 20], label: 'Дальний правый угол' },
];
export const KP_BY_ID = Object.fromEntries(KEYPOINTS.map((k) => [k.id, k]));

/** линии корта как отрезки в метрах */
export const COURT_LINES = [
  [[0, 0], [10, 0]], [[10, 0], [10, 20]], [[10, 20], [0, 20]], [[0, 20], [0, 0]],
  [[0, SERVICE], [10, SERVICE]], [[0, 20 - SERVICE], [10, 20 - SERVICE]],
  [[5, SERVICE], [5, 20 - SERVICE]],
];
export const NET_LINE = [[0, NET_Y], [10, NET_Y]];

export const QUADRANTS = [
  { id: 'far_left', label: 'Дальний левый' },
  { id: 'far_right', label: 'Дальний правый' },
  { id: 'near_left', label: 'Ближний левый' },
  { id: 'near_right', label: 'Ближний правый' },
];
export const QUAD_LABEL = Object.fromEntries(QUADRANTS.map((q) => [q.id, q.label]));

export function quadrantOf([x, y]) {
  return `${y < NET_Y ? 'near' : 'far'}_${x < 5 ? 'left' : 'right'}`;
}

/** расстояние до сетки и зона */
export const netDist = (y) => Math.abs(y - NET_Y);
export function zoneOf(y) {
  const d = netDist(y);
  return d < 4 ? 'net' : d <= 7 ? 'mid' : 'back';
}

/**
 * Вид сверху: ближняя сторона (y=0) внизу. Возвращает {el, g, sx, sy, scale}.
 * opts.half: 'near' | 'far' | null — показать только половину.
 */
export function courtSvg({ scale = 18, pad = 10, half = null, cls = '' } = {}) {
  const y0 = half === 'far' ? NET_Y : 0;
  const y1 = half === 'near' ? NET_Y : COURT_L;
  const W = COURT_W * scale + pad * 2;
  const H = (y1 - y0) * scale + pad * 2;
  const sx = (x) => pad + x * scale;
  const sy = (y) => pad + (y1 - y) * scale;
  const el = svg('svg', { viewBox: `0 0 ${W} ${H}`, class: `court-svg ${cls}`, role: 'img' });
  el.appendChild(svg('rect', { class: 'fill', x: sx(0), y: sy(y1), width: COURT_W * scale, height: (y1 - y0) * scale, rx: 2 }));
  const under = svg('g'); // слой под линиями (тепловая карта)
  el.appendChild(under);
  const lines = svg('g');
  for (const [[ax, ay], [bx, by]] of COURT_LINES) {
    const ca = Math.max(y0, Math.min(y1, ay)), cb = Math.max(y0, Math.min(y1, by));
    if (ca === cb && (ay < y0 || ay > y1)) continue;
    lines.appendChild(svg('line', { class: 'line', x1: sx(ax), y1: sy(ca), x2: sx(bx), y2: sy(cb) }));
  }
  if (half !== null) lines.appendChild(svg('line', { class: 'line', x1: sx(0), y1: sy(half === 'near' ? y1 : y0), x2: sx(10), y2: sy(half === 'near' ? y1 : y0) }));
  lines.appendChild(svg('line', { class: 'net', x1: sx(-0.15), y1: sy(NET_Y), x2: sx(10.15), y2: sy(NET_Y) }));
  el.appendChild(lines);
  const g = svg('g');
  el.appendChild(g);
  return { el, g, under, sx, sy, scale, y0, y1, W, H };
}

/** рисование корта на canvas (мини-карта) */
export function drawCourtCanvas(ctx, map) {
  const { sx, sy, scale } = map;
  ctx.fillStyle = '#14365e';
  ctx.fillRect(sx(0), sy(20), 10 * scale, 20 * scale);
  ctx.strokeStyle = 'rgba(255,255,255,0.8)';
  ctx.lineWidth = 1.2;
  ctx.beginPath();
  for (const [[ax, ay], [bx, by]] of COURT_LINES) { ctx.moveTo(sx(ax), sy(ay)); ctx.lineTo(sx(bx), sy(by)); }
  ctx.stroke();
  ctx.strokeStyle = '#fff'; ctx.lineWidth = 2.5;
  ctx.beginPath(); ctx.moveTo(sx(-0.2), sy(10)); ctx.lineTo(sx(10.2), sy(10)); ctx.stroke();
}
