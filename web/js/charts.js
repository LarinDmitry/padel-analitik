// SVG-графики без библиотек. Тултипы — через атрибут data-tip (см. util.initTooltips).
import { h, svg, fmt } from './util.js';
import { courtSvg } from './court.js';
import { COLORS, SHOT_GROUPS, SHOT_LABEL, shotColor, OUTCOME_LABEL } from './labels.js';

/**
 * Горизонтальные столбцы: rows = [{label, value, tip, color?}]
 */
export function hbarChart(rows, { width = 420, barH = 16, gap = 8, labelW = 120, valueFmt = (v) => v, color = COLORS.us, max = null } = {}) {
  const valW = 44;
  const plotW = width - labelW - valW;
  const H = rows.length * (barH + gap) + 4;
  const mx = max ?? Math.max(1, ...rows.map((r) => r.value));
  const el = svg('svg', { viewBox: `0 0 ${width} ${H}`, role: 'img' });
  rows.forEach((r, i) => {
    const y = 2 + i * (barH + gap);
    const w = Math.max(r.value > 0 ? 3 : 0, (r.value / mx) * plotW);
    const g = svg('g', { 'data-tip': r.tip || `${r.label}: ${valueFmt(r.value)}` });
    g.appendChild(svg('rect', { x: 0, y: y - gap / 2, width, height: barH + gap, fill: 'transparent' }));
    g.appendChild(svg('text', { x: labelW - 8, y: y + barH / 2 + 4, 'text-anchor': 'end', class: 'ink' }, r.label));
    g.appendChild(svg('rect', { x: labelW, y, width: plotW, height: barH, rx: 4, fill: 'rgba(255,255,255,0.04)' }));
    if (w > 0) g.appendChild(svg('rect', { x: labelW, y, width: w, height: barH, rx: 4, fill: r.color || color }));
    g.appendChild(svg('text', { x: labelW + plotW + 6, y: y + barH / 2 + 4, class: 'ink num', style: r.valueColor ? `fill:${r.valueColor}` : null }, valueFmt(r.value)));
    el.appendChild(g);
  });
  return h('div.chart', el);
}

/**
 * Расходящиеся столбцы: ошибки влево, виннеры вправо. rows = [{label, left, right}]
 */
export function divergingChart(rows, { width = 420, barH = 14, gap = 8, labelW = 120, leftLabel = 'Ошибки', rightLabel = 'Виннеры' } = {}) {
  const plotW = width - labelW;
  const half = plotW / 2;
  const cx = labelW + half;
  const head = 18;
  const H = head + rows.length * (barH + gap) + 2;
  const mx = Math.max(1, ...rows.map((r) => Math.max(r.left, r.right)));
  const el = svg('svg', { viewBox: `0 0 ${width} ${H}`, role: 'img' });
  el.appendChild(svg('text', { x: cx - 6, y: 11, 'text-anchor': 'end' }, `◀ ${leftLabel}`));
  el.appendChild(svg('text', { x: cx + 6, y: 11 }, `${rightLabel} ▶`));
  rows.forEach((r, i) => {
    const y = head + i * (barH + gap);
    const g = svg('g', { 'data-tip': `${r.label}\nВиннеры: ${r.right}\nОшибки: ${r.left}${r.ue != null ? ` (невынужденные: ${r.ue})` : ''}` });
    g.appendChild(svg('rect', { x: 0, y: y - gap / 2, width, height: barH + gap, fill: 'transparent' }));
    g.appendChild(svg('text', { x: labelW - 8, y: y + barH / 2 + 4, 'text-anchor': 'end', class: 'ink' }, r.label));
    const lw = (r.left / mx) * (half - 22), rw = (r.right / mx) * (half - 22);
    if (r.left) {
      g.appendChild(svg('rect', { x: cx - 1 - lw, y, width: lw, height: barH, rx: 3, fill: COLORS.err }));
      g.appendChild(svg('text', { x: cx - 5 - lw, y: y + barH / 2 + 4, 'text-anchor': 'end', class: 'ink num' }, r.left));
    }
    if (r.right) {
      g.appendChild(svg('rect', { x: cx + 1, y, width: rw, height: barH, rx: 3, fill: COLORS.win }));
      g.appendChild(svg('text', { x: cx + 5 + rw, y: y + barH / 2 + 4, class: 'ink num' }, r.right));
    }
    el.appendChild(g);
  });
  el.appendChild(svg('line', { x1: cx, y1: head - 4, x2: cx, y2: H, stroke: '#474747', 'stroke-width': 1 }));
  return h('div.chart', el);
}

/**
 * Полоса 100%: parts = [{key, label, value(0..1), color, hint}]
 */
export function stackBar(parts, { height = 26 } = {}) {
  const wrap = h('div.chart');
  const W = 600;
  const el = svg('svg', { viewBox: `0 0 ${W} ${height}`, preserveAspectRatio: 'none', style: `height:${height}px`, role: 'img' });
  let x = 0;
  const visible = parts.filter((p) => p.value > 0);
  visible.forEach((p, i) => {
    const w = p.value * W;
    const gapW = i < visible.length - 1 ? 2 : 0;
    el.appendChild(svg('rect', { x, y: 0, width: Math.max(0, w - gapW), height, fill: p.color, 'data-tip': `${p.label}${p.hint ? ` (${p.hint})` : ''}: ${Math.round(p.value * 100)}%` }));
    x += w;
  });
  wrap.appendChild(el);
  const legend = h('div.legend', { style: { marginTop: '6px' } });
  for (const p of parts) {
    legend.appendChild(h('span', h('i.swatch', { style: { background: p.color } }), `${p.label} — `, h('b.num', `${Math.round(p.value * 100)}%`), p.hint ? h('span.muted', ` (${p.hint})`) : null));
  }
  wrap.appendChild(legend);
  return wrap;
}

/** тепловая карта на виде сверху */
export function heatmapCourt(pos, { half = null, scale = 22 } = {}) {
  const c = courtSvg({ scale, half, cls: 'heat' });
  const { heat, GX, GY, heatMax } = pos;
  const tot = heat.reduce((a, b) => a + b, 0) || 1;
  const seq = COLORS.seq;
  if (heatMax > 0) {
    for (let cy = 0; cy < GY; cy++) {
      for (let cx = 0; cx < GX; cx++) {
        const v = heat[cy * GX + cx];
        if (!v) continue;
        const y0 = cy * 0.5, y1 = y0 + 0.5;
        if (y1 <= c.y0 || y0 >= c.y1) continue;
        const k = Math.sqrt(v / heatMax); // корень — чтобы были видны редкие клетки
        const col = seq[Math.min(seq.length - 1, Math.floor(k * (seq.length - 1) + 0.5))];
        c.under.appendChild(svg('rect', {
          x: c.sx(cx * 0.5), y: c.sy(y1), width: c.scale * 0.5, height: c.scale * 0.5, fill: col, opacity: 0.35 + 0.65 * k,
          'data-tip': `x ${fmt(cx * 0.5)}–${fmt(cx * 0.5 + 0.5)} м, y ${fmt(y0)}–${fmt(y1)} м\n${(v / tot * 100).toFixed(1).replace('.', ',')}% времени`,
        }));
      }
    }
  }
  // подписи зон на половине игрока
  const side = pos.side;
  const zoneLines = side === 'far' ? [14, 17] : [6, 3];
  for (const y of zoneLines) {
    if (y < c.y0 || y > c.y1) continue;
    c.g.appendChild(svg('line', { x1: c.sx(0), y1: c.sy(y), x2: c.sx(10), y2: c.sy(y), stroke: '#fbb315', 'stroke-width': 1, 'stroke-dasharray': '4 4', opacity: 0.7 }));
  }
  const wrap = h('div.chart', c.el);
  const legend = h('div.legend', { style: { marginTop: '6px' } },
    h('span', 'меньше'),
    ...seq.filter((_, i) => i % 2 === 0).map((col) => h('i.swatch', { style: { background: col, marginRight: '1px' } })),
    h('span', 'больше'),
    h('span', h('i.swatch', { style: { background: '#fbb315', height: '2px' } }), 'границы зон: 4 и 7 м от сетки'));
  wrap.appendChild(legend);
  return wrap;
}

/**
 * Карта «куда летят удары»: цвет — тип, форма — исход; полые метки — оценка по месту приёма.
 * points = [{x, y, type, outcome, inCourt, source, t, who?}]
 */
export function placementCourt(points, { scale = 22, half = null, onClick } = {}) {
  const c = courtSvg({ scale, half, pad: 24 });
  for (const p of points) {
    const x = c.sx(Math.max(-0.8, Math.min(10.8, p.x))), y = c.sy(Math.max(c.y0 - 0.9, Math.min(c.y1 + 0.9, p.y)));
    const col = shotColor(p.type);
    const hollow = p.source === 'receiver';
    const src = hollow ? '\n≈ оценка по месту приёма' : p.source === 'manual' ? '\nотмечено вручную' : '';
    const tip = `${p.who ? `${p.who}: ` : ''}${SHOT_LABEL[p.type] || p.type} · ${OUTCOME_LABEL[p.outcome]}${p.inCourt === false ? ' · аут' : ''}\n${fmtT(p.t)}${src}`;
    const g = svg('g', { 'data-tip': tip, style: 'cursor:pointer', onclick: onClick ? () => onClick(p) : null });
    g.appendChild(svg('circle', { cx: x, cy: y, r: 9, fill: 'transparent' }));
    if (p.outcome === 'winner') {
      g.appendChild(svg('path', hollow ? { d: star(x, y, 7, 3), fill: '#181a1e', stroke: col, 'stroke-width': 1.6 } : { d: star(x, y, 7, 3), fill: col, stroke: '#181a1e', 'stroke-width': 1.5 }));
    } else if (p.outcome === 'error') {
      g.appendChild(svg('path', { d: `M${x - 5},${y - 5}L${x + 5},${y + 5}M${x - 5},${y + 5}L${x + 5},${y - 5}`, stroke: '#181a1e', 'stroke-width': 5, 'stroke-linecap': 'round' }));
      g.appendChild(svg('path', { d: `M${x - 5},${y - 5}L${x + 5},${y + 5}M${x - 5},${y + 5}L${x + 5},${y - 5}`, stroke: col, 'stroke-width': 2.5, 'stroke-linecap': 'round', opacity: hollow ? 0.7 : 1 }));
    } else if (hollow) {
      g.appendChild(svg('circle', { cx: x, cy: y, r: 4.5, fill: '#181a1e', stroke: col, 'stroke-width': 2 }));
    } else {
      g.appendChild(svg('circle', { cx: x, cy: y, r: 4.5, fill: col, stroke: '#181a1e', 'stroke-width': 1.5 }));
    }
    c.g.appendChild(g);
  }
  const used = new Set(points.map((p) => shotColor(p.type)));
  const legend = h('div.legend', { style: { marginTop: '6px' } },
    ...SHOT_GROUPS.filter((g) => used.has(g.color)).map((g) => h('span', h('i.swatch', { style: { background: g.color, borderRadius: '50%' } }), g.label)));
  const shapes = h('div.legend', { style: { marginTop: '4px' } },
    h('span', '● в игре'), h('span', '★ виннер'), h('span', '✕ ошибка'),
    points.some((p) => p.source === 'receiver') ? h('span', '○ ≈ оценка по месту приёма') : null);
  return h('div.chart', c.el, legend, shapes);
}

/**
 * Парные столбцы (два игрока): rows = [{label, a, b, tipA?, tipB?}], значения 0..max
 */
export function pairedBarChart(rows, { colors, names = ['', ''], width = 420, barH = 9, gap = 10, labelW = 120, max = 100, valueColor = null } = {}) {
  const valW = 40;
  const plotW = width - labelW - valW;
  const rowH = barH * 2 + 3;
  const H = rows.length * (rowH + gap) + 2;
  const el = svg('svg', { viewBox: `0 0 ${width} ${H}`, role: 'img' });
  rows.forEach((r, i) => {
    const y = 1 + i * (rowH + gap);
    el.appendChild(svg('text', { x: labelW - 8, y: y + rowH / 2 + 4, 'text-anchor': 'end', class: 'ink' }, r.label));
    [[r.a, 0, r.tipA], [r.b, 1, r.tipB]].forEach(([v, k, tip]) => {
      const yy = y + k * (barH + 3);
      const g = svg('g', { 'data-tip': tip || `${r.label} · ${names[k]}: ${v == null ? 'нет данных' : v}` });
      g.appendChild(svg('rect', { x: labelW, y: yy, width: plotW, height: barH, rx: 3, fill: 'rgba(255,255,255,0.04)' }));
      if (v != null && v > 0) g.appendChild(svg('rect', { x: labelW, y: yy, width: Math.max(3, (v / max) * plotW), height: barH, rx: 3, fill: colors[k] }));
      g.appendChild(svg('text', { x: labelW + plotW + 6, y: yy + barH - 1, class: 'ink num', style: v != null && valueColor ? `fill:${valueColor(v)}` : null, 'font-size': 11 }, v == null ? '—' : String(v)));
      el.appendChild(g);
    });
  });
  const legend = h('div.legend', { style: { marginTop: '4px' } },
    ...names.map((n, k) => h('span', h('i.swatch', { style: { background: colors[k], borderRadius: '50%' } }), n)));
  return h('div.chart', el, legend);
}

function star(cx, cy, R, r) {
  let d = '';
  for (let i = 0; i < 10; i++) {
    const a = -Math.PI / 2 + (i * Math.PI) / 5;
    const rr = i % 2 ? r : R;
    d += `${i ? 'L' : 'M'}${(cx + rr * Math.cos(a)).toFixed(1)},${(cy + rr * Math.sin(a)).toFixed(1)}`;
  }
  return `${d}Z`;
}

const fmtT = (s) => `${Math.floor(s / 60)}:${String(Math.floor(s % 60)).padStart(2, '0')}`;

/** ход счёта: накопленная разница выигранных и проигранных розыгрышей */
export function momentumChart(series, { width = 520, height = 150, onClick } = {}) {
  const padL = 30, padR = 8, padT = 10, padB = 22;
  const n = series.length;
  const el = svg('svg', { viewBox: `0 0 ${width} ${height}`, role: 'img' });
  if (!n) return h('div.chart.muted', 'Нет розыгрышей с известным победителем');
  const vals = series.map((s) => s.v);
  const mx = Math.max(1, ...vals.map(Math.abs));
  const px = (i) => padL + (n === 1 ? 0.5 : i / (n - 1)) * (width - padL - padR);
  const py = (v) => padT + (1 - (v + mx) / (2 * mx)) * (height - padT - padB);
  for (const v of [mx, 0, -mx]) {
    el.appendChild(svg('line', { x1: padL, x2: width - padR, y1: py(v), y2: py(v), stroke: v === 0 ? '#474747' : '#303030', 'stroke-width': 1 }));
    el.appendChild(svg('text', { x: padL - 6, y: py(v) + 4, 'text-anchor': 'end', class: 'num' }, v > 0 ? `+${v}` : v));
  }
  let d = `M${px(0)},${py(0)}`;
  series.forEach((s, i) => { d += `L${px(i)},${py(s.v)}`; });
  el.appendChild(svg('path', { d, fill: 'none', stroke: '#9ea4ad', 'stroke-width': 2, 'stroke-linejoin': 'round' }));
  series.forEach((s, i) => {
    const g = svg('g', { 'data-tip': `Розыгрыш №${s.id} (${fmtT(s.t)}): ${s.w === 'us' ? 'выиграли' : 'проиграли'}\nСчёт по розыгрышам: ${s.v > 0 ? '+' : ''}${s.v}`, style: 'cursor:pointer', onclick: onClick ? () => onClick(s) : null });
    g.appendChild(svg('circle', { cx: px(i), cy: py(s.v), r: 9, fill: 'transparent' }));
    g.appendChild(svg('circle', { cx: px(i), cy: py(s.v), r: 4, fill: s.w === 'us' ? COLORS.us : COLORS.them, stroke: '#181a1e', 'stroke-width': 1.5 }));
    el.appendChild(g);
  });
  el.appendChild(svg('text', { x: padL, y: height - 5 }, 'розыгрыши →'));
  const legend = h('div.legend', h('span', h('i.swatch', { style: { background: COLORS.us, borderRadius: '50%' } }), 'выиграли'), h('span', h('i.swatch', { style: { background: COLORS.them, borderRadius: '50%' } }), 'проиграли'));
  return h('div.chart', el, legend);
}
