import { h, clock, Tween, Easing } from './util.js';
import { esc } from './words.js';

const PTR = 'M7 6 L7 35 L15 28 L29 27 Z';
const PTR_SVG = (fill, line) => `<svg viewBox="-2 -2 42 48" width="42" height="48" aria-hidden="true">
  <path d="${PTR}" fill="${line}" stroke="${line}" stroke-width="10" stroke-linejoin="round"/>
  <path d="${PTR}" fill="${fill}" stroke="${fill}" stroke-width="7" stroke-linejoin="round"/>
  <path class="pglow" d="${PTR}" fill="#fff" stroke="#fff" stroke-width="7" stroke-linejoin="round" opacity="0"/>
</svg>`;
const HOT_X = 9 - 5 * 0.3934;
const HOT_Y = 8 - 5 * 0.9194;
export const FOLLOW_DX = 0;
export const FOLLOW_DY = 0;
const clamp01 = (v) => Math.max(0, Math.min(1, v));
const RETARGET_MS = 360;

function glideAt(g, t) {
  const p = clamp01((t - g.t0) / g.dur);
  if (g.ease) {
    const k = g.ease(p);
    return [g.fx + (g.tx - g.fx) * k, g.fy + (g.ty - g.fy) * k];
  }
  const p2 = p * p;
  const p3 = p2 * p;
  const a = 2 * p3 - 3 * p2 + 1;
  const b = p3 - 2 * p2 + p;
  const c = 3 * p2 - 2 * p3;
  return [a * g.fx + b * g.vx + c * g.tx, a * g.fy + b * g.vy + c * g.ty];
}
const SIZE = 0.8;
const CHIP_TEXT = 19;
const MIN_TEXT = 16;
let TOP = 0;
const IDLE_MS = 2500;

export class Cursor {
  constructor(layer, { fill = '#fff', line = '#1b1d22', name = '', fg = '#fff' } = {}) {
    Object.assign(this, { size: SIZE, decays: true, forget: 75_000, minAlpha: 0.3, x: 0, y: 0, g: null, visible: false, drag: 0, decay: 0, lastActive: clock.t });
    this.pDown = { x: 0, y: 0 };
    this.scale = new Tween(1);
    this.rot = new Tween(0);
    this.alpha = new Tween(0);
    this.glow = new Tween(0);
    this.el = h('div', 'cz', PTR_SVG(fill, line));
    this.el.style.transformOrigin = `${HOT_X}px ${HOT_Y}px`;
    this.glowEl = this.el.querySelector('.pglow');
    this.chip = null;
    this.chipMin = 1;
    this.chipDy = 0;
    this.chipDyTo = 0;
    this.z = 0;
    if (name) {
      this.chip = h('div', 'cz-name', esc(name));
      this.chip.style.background = fill;
      this.chip.style.color = fg;
      this.chip.style.setProperty('--e', line);
    }
    layer.append(this.el);
    if (this.chip) layer.append(this.chip);
  }

  place(x, y) { this.x = x; this.y = y; this.g = null; }
  setTileScale(k, min = MIN_TEXT) { this.chipMin = Math.max(1, min / (CHIP_TEXT * (k || 1))); this.lastCtf = null; }
  touch() { this.lastActive = clock.t; if (!this.z || this.z !== TOP) this.raise(); if (!this.visible) this.popIn(); }
  raise() { this.z = ++TOP; this.el.style.zIndex = this.z; if (this.chip) this.chip.style.zIndex = this.z; }
  get idle() { return this.visible && !this.drag && !this.g && clock.t - this.lastActive > IDLE_MS; }
  chipBox() {
    const s = this.scale.at(clock.t) * this.size * (1 - 0.45 * this.decay);
    if (!this.chipW) { this.chipW = this.chip.offsetWidth; this.chipH = this.chip.offsetHeight; }
    return { x: this.x + 20 * s, y: this.y + 30 * s, w: this.chipW * this.chipMin, h: this.chipH * this.chipMin };
  }

  onMouseMove(x, y) {
    this.x = x; this.y = y;
    this.touch();
    if (!this.drag) return;
    const dx = x - this.pDown.x;
    const dy = y - this.pDown.y;
    const d = Math.hypot(dx, dy);
    if (this.drag === 1 && d > 80) this.drag = 2;
    if (this.drag === 2 && d > 0) {
      const deg = (Math.atan2(-dx, dy) * 180) / Math.PI + 23.3;
      const cur = this.rot.at();
      let diff = (deg - cur) % 360;
      if (diff < -180) diff += 360;
      if (diff > 180) diff -= 360;
      this.rot.go(cur + diff, 140, Easing.OutQuint);
    }
  }

  onMouseDown() {
    this.touch();
    this.scale.go(0.78, 110, Easing.OutQuint);
    this.glow.set(0.75);
    this.glow.go(0, 700, Easing.OutQuint);
    this.drag = 1;
    this.pDown = this.g ? { x: this.g.tx, y: this.g.ty } : { x: this.x, y: this.y };
  }

  onMouseUp() {
    this.touch();
    this.scale.go(1, 650, Easing.OutElastic);
    if (this.drag) {
      const r = this.rot.at();
      this.rot.go(0, 450 * (0.5 + Math.abs(r / 960)), Easing.OutElasticQuarter);
      this.drag = 0;
    }
  }

  popIn() { this.visible = true; this.alpha.go(1, 250, Easing.OutQuint); this.scale.set(0.55); this.scale.go(1, 700, Easing.OutElastic); }
  popOut() { this.visible = false; this.alpha.go(0, 400, Easing.OutQuint); }
  showNow() { this.visible = true; this.alpha.set(1); this.scale.set(1); this.lastActive = clock.t; }

  glide(x, y, dur = 450, ease = Easing.OutQuint) {
    const g0 = this.g;
    const t = clock.t;
    if (g0 && ease === Easing.OutQuint && t - g0.t0 < g0.dur) {
      const [ax, ay] = glideAt(g0, t - 16);
      const [bx, by] = glideAt(g0, t);
      const T = Math.max(1, Math.min(dur, RETARGET_MS));
      let vx = ((bx - ax) / 16) * T;
      let vy = ((by - ay) / 16) * T;
      const k = Math.min(1, (2.5 * Math.hypot(x - bx, y - by)) / (Math.hypot(vx, vy) || 1));
      vx *= k;
      vy *= k;
      this.g = { fx: bx, fy: by, tx: x, ty: y, t0: t, dur: T, vx, vy, ease: null };
    } else this.g = { fx: this.x, fy: this.y, tx: x, ty: y, t0: t, dur: Math.max(1, dur), ease };
    this.touch();
  }

  get gliding() { return !!this.g; }

  tick(dt) {
    if (this.g) {
      const g = this.g;
      const [x, y] = glideAt(g, clock.t);
      this.onMouseMove(x, y);
      if (clock.t - g.t0 >= g.dur) this.g = null;
    }
    const idle = clock.t - this.lastActive;
    if (this.drag || this.g) this.lastActive = clock.t;
    const target = this.decays ? 1 - (1 - clamp01((idle - IDLE_MS) / 45_000)) ** 2 : 0;
    this.decay = target > this.decay ? target : this.decay + (target - this.decay) * Math.min(1, dt / 90);
    if (this.forget && this.visible && idle > this.forget) this.popOut();
    const t = clock.t;
    const s = this.scale.at(t) * this.size * (1 - 0.45 * this.decay);
    const a = this.alpha.at(t) * (1 - (1 - this.minAlpha) * this.decay);
    if (a < 0.002 && this.lastA < 0.002) return;
    const tf = `translate3d(${(this.x - HOT_X).toFixed(2)}px,${(this.y - HOT_Y).toFixed(2)}px,0) rotate(${this.rot.at(t).toFixed(2)}deg) scale(${s.toFixed(4)})`;
    if (tf !== this.lastTf) { this.el.style.transform = tf; this.lastTf = tf; }
    if (this.chip) {
      const d = this.chipDyTo - this.chipDy;
      this.chipDy = Math.abs(d) < 0.05 ? this.chipDyTo : this.chipDy + d * Math.min(1, dt / 140);
      const ctf = `translate3d(${(this.x + 20 * s).toFixed(1)}px,${(this.y + 30 * s + this.chipDy).toFixed(1)}px,0) scale(${Math.max(this.chipMin, this.scale.at(t)).toFixed(4)})`;
      if (ctf !== this.lastCtf) { this.chip.style.transform = ctf; this.lastCtf = ctf; }
    }
    const as = a.toFixed(3);
    if (as !== this.lastA2) {
      this.el.style.opacity = as;
      if (this.chip) this.chip.style.opacity = as;
      this.lastA2 = as;
    }
    this.lastA = a;
    const sat = (1 - 0.75 * this.decay).toFixed(2);
    if (sat !== this.lastSat) {
      const fl = `opacity(.8) saturate(${sat})`;
      this.el.style.filter = fl;
      if (this.chip) this.chip.style.filter = fl;
      this.lastSat = sat;
    }
    const gl = this.glow.at(t).toFixed(2);
    if (gl !== this.lastGlow) { this.glowEl.setAttribute('opacity', gl); this.lastGlow = gl; }
  }

  destroy() { this.el.remove(); this.chip?.remove(); }
}
