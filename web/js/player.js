// Плеер отчёта: часы (видео или виртуальные), оверлей, мини-карта, таймлайн.
import { h, svg, fmtTime, clamp } from './util.js';
import { COURT_LINES, NET_LINE, drawCourtCanvas } from './court.js';
import { inv3, applyH } from './homography.js';
import { COLORS, SHOT_LABEL, TEAM_LABEL } from './labels.js';

/** Часы воспроизведения: если есть <video> — его время, иначе виртуальное (для режима без видео) */
export class Clock {
  constructor(duration) {
    this.duration = duration;
    this.video = null;
    this._t = 0; this._playing = false; this._rate = 1; this._wall = 0;
    this.listeners = new Set();
    this._raf = 0;
    this._loop = this._loop.bind(this);
    this._raf = requestAnimationFrame(this._loop);
  }
  attachVideo(video) {
    const t = this.time;
    this.video = video;
    video.playbackRate = this._rate;
    video.addEventListener('loadedmetadata', () => { try { video.currentTime = t; } catch { /* */ } }, { once: true });
    this._playing = false;
  }
  detachVideo() {
    if (!this.video) return;
    this._t = this.video.currentTime || 0;
    this.video = null; this._playing = false;
  }
  get time() {
    if (this.video) return this.video.currentTime || 0;
    if (!this._playing) return this._t;
    const t = this._t + ((performance.now() - this._wall) / 1000) * this._rate;
    if (t >= this.duration) { this._t = this.duration; this._playing = false; return this.duration; }
    return t;
  }
  get paused() { return this.video ? this.video.paused : !this._playing; }
  get rate() { return this._rate; }
  play() {
    if (this.video) { this.video.play().catch(() => {}); return; }
    if (this._t >= this.duration) this._t = 0;
    this._wall = performance.now(); this._playing = true;
  }
  pause() {
    if (this.video) { this.video.pause(); return; }
    this._t = this.time; this._playing = false;
  }
  toggle() { if (this.paused) this.play(); else this.pause(); }
  seek(t) {
    t = clamp(t, 0, this.duration);
    if (this.video) { this.video.currentTime = t; return; }
    this._t = t; this._wall = performance.now();
  }
  setRate(r) {
    if (!this.video) { this._t = this.time; this._wall = performance.now(); }
    this._rate = r;
    if (this.video) this.video.playbackRate = r;
  }
  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
  _loop() {
    const t = this.time;
    for (const fn of this.listeners) fn(t);
    this._raf = requestAnimationFrame(this._loop);
  }
  destroy() { cancelAnimationFrame(this._raf); this.listeners.clear(); if (this.video) this.video.pause(); }
}

/**
 * Видео + оверлей. Если видео нет — схематичная сцена (линии корта в перспективе + рамка игрока + мяч).
 */
export function createPlayer(result, clock, { videoSrc, onAttachVideo, overlays }) {
  const V = result.video;
  const fps = V.fps || 30;
  const plist = result.settings.players.map((p) => ({ ...p, box: result.tracks?.[p.key]?.box || [], color: COLORS[p.key] }));
  const names = Object.fromEntries(plist.map((p) => [p.key, p.name]));
  const ball = result.ball?.px || [];
  const Hinv = result.court?.H ? inv3(result.court.H) : null; // метры -> пиксели (без учёта дисторсии)
  const root = h('div.player');
  const canvas = h('canvas.overlay');
  const flash = h('div.hit-flash', { hidden: true });
  let video = null;
  if (videoSrc) {
    video = h('video', { src: videoSrc, preload: 'auto', playsInline: true });
    video.muted = false;
    root.appendChild(video);
    clock.attachVideo(video);
    video.addEventListener('click', () => clock.toggle());
  } else {
    const ph = h('div.placeholder', { style: { background: 'transparent', justifyContent: 'flex-end', paddingBottom: '18px' } },
      h('div.note', { style: { background: 'rgba(14,16,19,.85)' } }, 'Видео не подключено — показана схема по данным анализа. ',
        h('button.btn.small.primary', { onclick: onAttachVideo }, 'Открыть видео-файл')));
    root.appendChild(h('div.placeholder', { style: { zIndex: 0 } }));
    root.appendChild(canvas);
    root.appendChild(ph);
  }
  if (video) root.appendChild(canvas);
  root.appendChild(flash);

  const hitsSorted = (result.hits || []).slice().sort((a, b) => a.t - b.t);
  let lastFlashId = null;

  function contentRect() {
    const cw = root.clientWidth, ch = root.clientHeight;
    const s = Math.min(cw / V.width, ch / V.height);
    return { s, ox: (cw - V.width * s) / 2, oy: (ch - V.height * s) / 2, cw, ch };
  }

  function draw(t) {
    const dpr = window.devicePixelRatio || 1;
    const { s, ox, oy, cw, ch } = contentRect();
    if (canvas.width !== Math.round(cw * dpr) || canvas.height !== Math.round(ch * dpr)) {
      canvas.width = Math.round(cw * dpr); canvas.height = Math.round(ch * dpr);
    }
    const ctx = canvas.getContext('2d');
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cw, ch);
    const f = Math.round(t * fps);
    const P = (x, y) => [ox + x * s, oy + y * s];
    if (!video && Hinv) {
      ctx.strokeStyle = 'rgba(255,255,255,0.35)'; ctx.lineWidth = 1.2;
      ctx.beginPath();
      for (const [[ax, ay], [bx, by]] of [...COURT_LINES, NET_LINE]) {
        const a = P(...applyH(Hinv, ax, ay)), b = P(...applyH(Hinv, bx, by));
        ctx.moveTo(a[0], a[1]); ctx.lineTo(b[0], b[1]);
      }
      ctx.stroke();
    }
    if (overlays.player) {
      ctx.font = '600 12px system-ui, sans-serif';
      for (const pl of plist) {
        const b = pl.box[f];
        if (!b) continue;
        const [x1, y1] = P(b[0], b[1]), [x2, y2] = P(b[2], b[3]);
        ctx.strokeStyle = pl.color; ctx.lineWidth = 2.5;
        ctx.setLineDash(pl.selected ? [] : [6, 4]);
        ctx.strokeRect(x1, y1, x2 - x1, y2 - y1);
        ctx.setLineDash([]);
        const tw = ctx.measureText(pl.name).width;
        ctx.fillStyle = pl.color;
        ctx.fillRect(x1 - 1.25, y1 - 18, tw + 10, 17);
        ctx.fillStyle = pl.key === 'p2' ? '#0e1013' : '#fff'; ctx.fillText(pl.name, x1 + 4, y1 - 5);
      }
    }
    if (overlays.ball) {
      const N = 8;
      let prev = null;
      for (let k = N; k >= 0; k--) {
        const p = ball[f - k];
        if (!p) { prev = null; continue; }
        const [x, y] = P(p[0], p[1]);
        const a = 1 - k / (N + 1);
        if (prev) {
          ctx.strokeStyle = `rgba(244,224,77,${(a * 0.7).toFixed(2)})`; ctx.lineWidth = 2;
          ctx.beginPath(); ctx.moveTo(prev[0], prev[1]); ctx.lineTo(x, y); ctx.stroke();
        }
        if (k === 0) {
          ctx.fillStyle = COLORS.ball; ctx.strokeStyle = '#000'; ctx.lineWidth = 1.5;
          ctx.beginPath(); ctx.arc(x, y, 5, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
        }
        prev = [x, y];
      }
    }
    // подпись удара в течение 1 с после удара
    let cur = null;
    const hl = overlays.hits || hitsSorted; // действующие удары с правками (из отчёта)
    for (let i = hl.length - 1; i >= 0; i--) { const hh = hl[i]; if (hh.t <= t) { if (t - hh.t < 1) cur = hh; break; } }
    if (overlays.labels && cur) {
      if ((cur.key ?? cur.id) !== lastFlashId) {
        const who = names[cur.player] || 'Соперник';
        const typ = overlays.typeOf ? overlays.typeOf(cur) : cur.type;
        flash.textContent = `${who}: ${SHOT_LABEL[typ] || typ}${cur.quality != null ? ` · ${cur.qualityApprox ? '≈' : ''}${cur.quality}` : ''}`;
        flash.style.borderLeft = `3px solid ${COLORS[cur.player] || COLORS.them}`;
        lastFlashId = cur.key ?? cur.id;
      }
      flash.hidden = false;
    } else { flash.hidden = true; lastFlashId = null; }
  }
  return { el: root, video, draw };
}

/** мини-карта: игроки сверху, след выбранного игрока, последние отскоки */
export function createMinimap(result) {
  const scale = 11, pad = 12;
  const W = 10 * scale + pad * 2, H = 20 * scale + pad * 2;
  const canvas = h('canvas', { width: W * 2, height: H * 2, 'aria-label': 'Мини-карта корта' });
  const map = { scale, sx: (x) => pad + x * scale, sy: (y) => pad + (20 - y) * scale };
  const pl = result.players || { step: 1, frames: [] };
  const step = pl.step || 1;
  const fps = result.video.fps || 30;
  const plist = result.settings.players.map((p) => ({ ...p, pos: result.tracks?.[p.key]?.pos || [], color: COLORS[p.key] }));
  const bounces = (result.bounces || []).slice().sort((a, b) => a.frame - b.frame);
  function draw(t) {
    const ctx = canvas.getContext('2d');
    ctx.setTransform(2, 0, 0, 2, 0, 0);
    ctx.clearRect(0, 0, W, H);
    drawCourtCanvas(ctx, map);
    const f = Math.round(t * fps);
    // след игроков пары (2 с)
    for (const pl of plist) {
      ctx.strokeStyle = pl.color; ctx.globalAlpha = 0.55; ctx.lineWidth = 1.5; ctx.beginPath();
      let started = false;
      for (let k = Math.max(0, f - 2 * fps); k <= f && k < pl.pos.length; k += 2) {
        const p = pl.pos[k];
        if (!p) { started = false; continue; }
        if (!started) { ctx.moveTo(map.sx(p[0]), map.sy(p[1])); started = true; } else ctx.lineTo(map.sx(p[0]), map.sy(p[1]));
      }
      ctx.stroke(); ctx.globalAlpha = 1;
    }
    // отскоки за последнюю секунду
    for (const b of bounces) {
      if (b.frame > f) break;
      if (f - b.frame > fps) continue;
      const x = map.sx(b.pos[0]), y = map.sy(b.pos[1]);
      ctx.strokeStyle = b.in_court ? COLORS.ball : COLORS.err; ctx.lineWidth = 2;
      ctx.beginPath(); ctx.moveTo(x - 4, y - 4); ctx.lineTo(x + 4, y + 4); ctx.moveTo(x - 4, y + 4); ctx.lineTo(x + 4, y - 4); ctx.stroke();
    }
    // игроки
    const i = Math.min(pl.frames.length - 1, Math.round(f / step));
    const row = i >= 0 ? pl.frames[i] || [] : [];
    for (const p of row) {
      if (!p.pos) continue;
      const x = map.sx(p.pos[0]), y = map.sy(p.pos[1]);
      const ours = p.role === 'p1' || p.role === 'p2';
      const r = ours ? 6 : 4.5;
      ctx.fillStyle = COLORS[p.role] || COLORS.them;
      ctx.strokeStyle = ours ? '#fff' : '#0e1013'; ctx.lineWidth = ours ? 2 : 1.5;
      ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fill(); ctx.stroke();
    }
  }
  const legend = h('div.legend', { style: { marginTop: '6px' } },
    ...plist.map((p) => h('span', h('i.swatch', { style: { background: p.color, borderRadius: '50%' } }), p.name)),
    h('span', h('i.swatch', { style: { background: COLORS.them, borderRadius: '50%' } }), 'Соперники'),
    h('span', h('i.swatch', { style: { background: COLORS.ball } }), 'Отскок'));
  return { el: h('div', canvas, legend), draw };
}

/**
 * Таймлайн: розыгрыши (цвет — победитель, штриховка — сомнительные) + удары.
 */
export function createTimeline({ duration, onSeek }) {
  const root = h('div.timeline');
  const playhead = h('div.playhead');
  let stats = null, width = 0, svgEl = null, focus = 'both', names = {};
  const ROW_R = 4, RH = 18, ROW_H = 28, HH = 16, AX = 50, TOTAL = 64;
  function render() {
    width = root.clientWidth || 800;
    if (svgEl) svgEl.remove();
    const x = (t) => (t / duration) * width;
    svgEl = svg('svg', { viewBox: `0 0 ${width} ${TOTAL}`, height: TOTAL, role: 'img', 'aria-label': 'Таймлайн розыгрышей и ударов' });
    const defs = svg('defs');
    for (const [id, col] of [['hatch-us', COLORS.us], ['hatch-them', COLORS.them], ['hatch-none', '#7b8088']]) {
      const p = svg('pattern', { id, width: 6, height: 6, patternUnits: 'userSpaceOnUse', patternTransform: 'rotate(45)' });
      p.appendChild(svg('rect', { width: 6, height: 6, fill: col, opacity: 0.35 }));
      p.appendChild(svg('line', { x1: 0, y1: 0, x2: 0, y2: 6, stroke: col, 'stroke-width': 3 }));
      defs.appendChild(p);
    }
    svgEl.appendChild(defs);
    svgEl.appendChild(svg('rect', { x: 0, y: ROW_R, width, height: RH, rx: 3, fill: 'rgba(255,255,255,0.04)' }));
    svgEl.appendChild(svg('rect', { x: 0, y: ROW_H, width, height: HH, rx: 3, fill: 'rgba(255,255,255,0.03)' }));
    if (stats) {
      for (const r of stats.view.rallies) {
        const w = r.winnerEff;
        const col = w === 'us' ? COLORS.us : w === 'them' ? COLORS.them : '#7b8088';
        const fill = r.deleted ? 'rgba(255,255,255,0.08)' : r.uncertain ? `url(#hatch-${w || 'none'})` : col;
        const tip = `Розыгрыш №${r.id} · ${fmtTime(r.start)}–${fmtTime(r.end)}\n${r.shots} ударов · победитель: ${w ? TEAM_LABEL[w] : 'не определён'}${r.winnerEdited ? ' (правка)' : ` (уверенность ${Math.round((r.winner_conf ?? 0) * 100)}%)`}${r.deleted ? '\nудалён' : ''}${r.reason ? `\n${r.reason}` : ''}`;
        svgEl.appendChild(svg('rect', { x: x(r.start), y: ROW_R, width: Math.max(2, x(r.end) - x(r.start)), height: RH, rx: 2, fill, 'data-tip': tip, 'data-t': r.start }));
      }
      for (const hh of stats.view.hits) {
        if (!hh.active) continue;
        const ours = hh.player === 'p1' || hh.player === 'p2';
        const hx = x(hh.t);
        if (ours) {
          const dim = focus !== 'both' && focus !== hh.player;
          svgEl.appendChild(svg('rect', { x: hx - 1.5, y: ROW_H + 1, width: 3, height: HH - 2, rx: 1, fill: COLORS[hh.player], opacity: dim ? 0.25 : 1, 'data-tip': `${fmtTime(hh.t, true)} · ${names[hh.player] || ''}: ${SHOT_LABEL[hh.typeEff]}${hh.quality != null ? ` · качество ${hh.quality}` : ''}`, 'data-t': Math.max(0, hh.t - 1.5) }));
        } else {
          svgEl.appendChild(svg('rect', { x: hx - 0.5, y: ROW_H + HH / 2 - 2, width: 1, height: 5, fill: COLORS.them, opacity: 0.7 }));
        }
      }
    }
    // ось времени
    const stepS = duration > 1200 ? 300 : duration > 300 ? 60 : duration > 60 ? 15 : 5;
    for (let t = 0; t <= duration; t += stepS) {
      svgEl.appendChild(svg('line', { x1: x(t), x2: x(t), y1: AX - 3, y2: AX + 1, stroke: '#474747' }));
      const lbl = svg('text', { x: x(t), y: AX + 12, 'text-anchor': t === 0 ? 'start' : duration - t < stepS * 0.3 ? 'end' : 'middle', fill: '#9ea4ad', 'font-size': 10, class: 'num' }, fmtTime(t));
      svgEl.appendChild(lbl);
    }
    root.insertBefore(svgEl, playhead);
  }
  root.appendChild(playhead);
  root.addEventListener('click', (e) => {
    const r = root.getBoundingClientRect();
    const dt = e.target.getAttribute && e.target.getAttribute('data-t');
    if (dt != null) { onSeek(Number(dt)); return; }
    onSeek(((e.clientX - r.left) / r.width) * duration);
  });
  const ro = new ResizeObserver(() => { if (Math.abs((root.clientWidth || 0) - width) > 2) render(); });
  ro.observe(root);
  return {
    el: root,
    update(s, opts = {}) { stats = s; if (opts.focus) focus = opts.focus; if (opts.names) names = opts.names; render(); },
    tick(t) { playhead.style.left = `${(t / duration) * 100}%`; },
    destroy() { ro.disconnect(); },
  };
}

