import { h } from './util.js';

const HOLD_MS = 400;

const placeOfEl = (el) => new DOMMatrix(getComputedStyle(el).transform);

function rebase(c, s, dx, dy) {
  const f = (x, y) => [x * s + dx, y * s + dy];
  [c.x, c.y] = f(c.x, c.y);
  if (c.g) {
    [c.g.fx, c.g.fy] = f(c.g.fx, c.g.fy);
    [c.g.tx, c.g.ty] = f(c.g.tx, c.g.ty);
    if (c.g.vx != null) { c.g.vx *= s; c.g.vy *= s; }
  }
  c.lastTf = null;
  c.lastCtf = null;
}

export class Crossings {
  constructor(stage, tiles) {
    this.layer = stage.appendChild(h('div', 'xcur'));
    this.tiles = tiles;
    this.pending = new Map();
    this.moving = new Map();
  }

  #both() {
    return !!(this.tiles[1].onStage && this.tiles[2].onStage);
  }

  cursor(vm, who, entry) {
    const m = this.moving.get(who);
    if (m && entry && vm === m.to) {
      this.#aim(m, entry);
      return true;
    }
    if (m) this.#land(who);
    const p = this.pending.get(who);
    if (!entry) {
      if (!this.#both() || !this.tiles[vm].showing(who)) return false;
      if (p) clearTimeout(p.timer);
      this.pending.set(who, { vm, timer: setTimeout(() => { this.pending.delete(who); this.tiles[vm].cursor(who, null); }, HOLD_MS) });
      return true;
    }
    if (!p) return false;
    clearTimeout(p.timer);
    this.pending.delete(who);
    if (p.vm === vm) return false;
    const c = entry.follow || !this.#both() ? null : this.tiles[p.vm].release(who);
    if (!c) {
      this.tiles[p.vm].cursor(who, null);
      return false;
    }
    const from = placeOfEl(this.tiles[p.vm].el);
    const k = placeOfEl(this.tiles[vm].el).a || 1;
    rebase(c, from.a / k, from.e / k, from.f / k);
    const box = this.layer.appendChild(h('div', 'xcur-box'));
    box.style.transform = `scale(${k})`;
    box.append(c.el);
    if (c.chip) box.append(c.chip);
    c.tick(0);
    const next = { c, to: vm, box, k };
    this.moving.set(who, next);
    this.#aim(next, entry);
    return true;
  }

  #aim(m, entry) {
    const xy = this.tiles[m.to].targetXY(entry.target);
    if (!xy) return;
    const to = placeOfEl(this.tiles[m.to].el);
    m.c.glide((to.a * xy[0] + to.e) / m.k, (to.d * xy[1] + to.f) / m.k, 520);
  }

  #land(who) {
    const m = this.moving.get(who);
    if (!m) return;
    this.moving.delete(who);
    const to = placeOfEl(this.tiles[m.to].el);
    rebase(m.c, m.k / (to.a || 1), -to.e / (to.a || 1), -to.f / (to.a || 1));
    this.tiles[m.to].adopt(who, m.c);
    m.c.tick(0);
    m.box.remove();
  }

  tick(dt) {
    for (const [who, m] of this.moving) {
      m.c.tick(dt);
      if (!m.c.gliding) this.#land(who);
    }
  }

  clear() {
    for (const p of this.pending.values()) clearTimeout(p.timer);
    this.pending.clear();
    for (const m of this.moving.values()) { m.c.destroy(); m.box.remove(); }
    this.moving.clear();
  }
}
