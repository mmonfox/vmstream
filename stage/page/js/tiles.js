import { h, anim, EZ, clock, server, Easing } from './util.js';
import { Cursor, FOLLOW_DX, FOLLOW_DY } from './cursor.js';
import { Screen } from './screen.js';
import { icon } from './icons.js';
import { colourOf, fgOf, rimOf, COLUMNS, OS, esc } from './words.js';
import { padFor, PAD_HOVER_MS } from './pad.js';

const BUSY_FILL_MS = 600;
const BUSY_FULL_MS = 300;
const BUSY_WIPE_MS = 560;
const riderOfOs = (os) => OS[os]?.icon;
function osOfLabel(label) {
  const m = /^(?:Switching to|Starting) (.+)$/.exec(label ?? '');
  if (!m) return null;
  const name = m[1].toLowerCase();
  return Object.keys(OS).find((k) => [OS[k].long, OS[k].short].some((n) => n.toLowerCase() === name)) ?? '';
}
export function riderOf(label, osNow = null) {
  const os = osOfLabel(label);
  if (os !== null) return riderOfOs(os) ?? 'monitor';
  if (/^Loading \d+ min back$|^Undoing$/.test(label ?? '')) return 'history';
  if (/^Loading the base$/.test(label ?? '')) return 'rotate-ccw';
  if (/^Loading /.test(label ?? '')) return 'bookmark';
  return riderOfOs(osNow) ?? 'monitor';
}

export function busyPic(b, pics) {
  const l = b?.label ?? '';
  const os = osOfLabel(l);
  if (!pics || os === '') return null;
  if (os) return pics.system(os);
  let m;
  if ((m = /^Loading (\d+) min back$/.exec(l))) return pics.revert(Number(m[1]));
  if (l === 'Undoing') return pics.undo();
  if (l === 'Loading the base') return pics.base();
  if ((m = /^Loading (.+)$/.exec(l))) return pics.bookmark(m[1]);
  return null;
}

function sweep(win, img, edge, w, ps, opts) {
  const o = { fill: 'forwards', ...opts };
  const x = (f) => ps.map((p) => ({ transform: `translateX(${f(p).toFixed(1)}px)` }));
  return [win.animate(x((p) => (p - 1) * w), o), img.animate(x((p) => (1 - p) * w), o), edge.animate(x((p) => p * w), o)];
}

const MC_FOV_DEG = 70;
const TW = 1440;
const TH = 1080;
export function placeOf(vm, layout, cinema) {
  if (layout === 1) {
    if (vm !== 1) return null;
    return cinema ? [320, 0, 4 / 3] : [0, 0, 4 / 3];
  }
  if (layout === 2) {
    if (vm > 2) return null;
    return [vm === 1 ? 0 : 1280, cinema ? 240 : 0, 8 / 9];
  }
  if (vm < 1 || vm > 4) return null;
  return [(cinema ? 320 : 0) + ((vm - 1) % 2) * 960, Math.floor((vm - 1) / 2) * 720, 2 / 3];
}

const offPlace = (vm, p) => (vm > 2
  ? `translate(${p ? p[0] : ((vm - 1) % 2) * 960}px,1500px) scale(${p ? p[2] : 2 / 3})`
  : `translate(2600px,${p ? p[1] : 0}px) scale(${p ? p[2] : 8 / 9})`);

const SLOT_KIND = {
  grid: 'in', input: 'in', ingredient: 'in', bottle: 'in', lapis: 'in', payment: 'in', template: 'in', base: 'in', addition: 'in',
  fuel: 'fuel', result: 'out', button: 'pick', armor: 'worn', offhand: 'worn',
};
const SLOT_FILL = {
  plain: 'rgba(12,14,18,.78)', in: 'rgba(28,110,200,.92)', fuel: 'rgba(206,110,20,.92)', out: 'rgba(40,150,70,.94)',
  pick: 'rgba(120,70,200,.92)', worn: 'rgba(12,14,18,.5)',
};

export class Tile {
  constructor(vm, parent, ctx) {
    this.vm = vm;
    this.ctx = ctx;
    this.el = h('div', 'vm off', `<canvas class="screen"></canvas><div class="vnc-hold"></div>
      <div class="ov"><canvas class="dots"></canvas><canvas class="dotgrid"></canvas><canvas class="slotnums"></canvas><div class="ov-fx"></div><div class="ov-cur"></div>
        <div class="vbadges"><span class="vbad hostb" hidden>${icon('lock')}Host</span></div>
        <div class="angles" hidden></div>
        <div class="pad"></div>
        <div class="busy" hidden><div class="bs"><div class="bsi"><div class="bpic"><i class="bg"></i><div class="bw"><i class="bc"></i></div><i class="be"></i></div><div class="bp"><b class="br"></b><span class="bl"></span></div></div><i class="bx"></i></div></div>
        <div class="free" hidden><b>VM${vm} is free</b><span>${vm > 1 ? `<code>!join ${vm}</code>` : ''}</span></div>
      </div>`);
    if (vm > 1) parent.prepend(this.el);
    else parent.appendChild(this.el);
    const q = (s) => this.el.querySelector(s);
    this.fx = q('.ov-fx');
    this.curL = q('.ov-cur');
    this.dots = q('.dots');
    this.dotgrid = q('.dotgrid');
    this.slotnums = q('.slotnums');
    this.slotList = null;
    this.hostEl = q('.hostb');
    this.busyEl = q('.busy');
    this.freeEl = q('.free');
    this.anglesEl = q('.angles');
    this.anglesKey = '';
    this.padEl = q('.pad');
    this.padKey = '';
    this.padUntil = 0;
    this.padS = null;
    const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
    const lead = new URLSearchParams(location.search).get('shell') === '1' ? '?lead=1' : '';
    this.screen = new Screen(q('.screen'), q('.vnc-hold'), {
      url: `${proto}//${location.host}/vnc/${vm}${lead}`,
      onLeds: (l) => { this.leds = l; ctx.onLeds(); },
      onCursor: (c) => { this.cursorImg = c; this.#drawGuestCursor(); },
    });
    this.cursorImg = null;
    this.gcur = h('canvas', 'gcur');
    this.gcur.hidden = true;
    this.curL.append(this.gcur);
    this.leds = null;
    this.k = 0;
    this.fitKey = '';
    this.people = new Map();
    this.q = [];
    this.lastEvAt = 0;
    this.leadWho = null;
    this.idleSince = 0;
    this.sys = { x: TW / 2, y: TH / 2, gx: null, gy: null, down: false, follower: null };
  }

  place(layout, cinema, motion, attach = null) {
    const p = (this.ctx.placeOf ?? placeOf)(this.vm, layout, cinema);
    const el = this.el;
    if (this.covering) { this.covering = false; el.classList.remove('cover'); }
    const wasOff = el.classList.contains('off');
    if (p) {
      const to = `translate(${p[0]}px,${p[1]}px) scale(${p[2]})`;
      if (wasOff || !motion) {
        el.style.transition = 'none';
        el.style.transform = wasOff && motion && this.vm > 1 ? attach ?? offPlace(this.vm, p) : to;
        void el.offsetWidth;
        el.style.transition = '';
      }
      el.style.transform = to;
      if (wasOff && this.os !== undefined) this.freeEl.hidden = !!this.os;
      el.classList.remove('off');
      this.#scale(p[2]);
    } else if (!wasOff) {
      el.classList.add('off');
      el.style.transform = attach ?? offPlace(this.vm, null);
    }
    this.onStage = !!p;
  }

  cover(p) {
    this.covering = true;
    this.coverAt = performance.now();
    this.freeEl.hidden = true;
    this.el.classList.add('cover');
    this.el.classList.remove('off');
    this.el.style.transform = `translate(${p[0]}px,${p[1]}px) scale(${p[2]})`;
    this.onStage = false;
  }

  uncover(ready, attach, after = () => {}) {
    if (!this.covering) return;
    const t0 = clock.t;
    const go = () => {
      if (!this.covering) return;
      if (!ready() && clock.t - t0 < 4000) return void setTimeout(go, 100);
      this.covering = false;
      const el = this.el;
      el.style.transition = 'none';
      el.classList.remove('cover');
      el.classList.add('off');
      el.style.transform = attach;
      void el.offsetWidth;
      el.style.transition = '';
      after();
    };
    go();
  }

  #scale(k) {
    if (k === this.k) return;
    this.k = k;
    this.screen.inset = null;
    this.screen.dirty = true;
    this.screen.setBacking(TW * k, TH * k);
    for (const c of this.people.values()) c.setTileScale(k, this.ctx.minPx);
    this.#drawDots();
    this.#drawSlots();
    this.#drawGuestCursor();
    clearTimeout(this.reraster);
    this.reraster = setTimeout(() => {
      this.el.style.willChange = 'auto';
      requestAnimationFrame(() => requestAnimationFrame(() => { this.el.style.willChange = ''; }));
    }, 1000);
  }

  #drawGuestCursor() {
    const img = this.cursorImg;
    if (!img || !this.k) { this.gcur.hidden = true; return; }
    const r = this.fitRect();
    const u = r.w / this.guestSize()[0];
    const px = u * this.k;
    const n = Math.max(1, Math.ceil(px));
    const src = document.createElement('canvas');
    src.width = img.w;
    src.height = img.h;
    src.getContext('2d').putImageData(new ImageData(img.rgba, img.w, img.h), 0, 0);
    const big = document.createElement('canvas');
    big.width = img.w * n;
    big.height = img.h * n;
    const b = big.getContext('2d');
    b.imageSmoothingEnabled = false;
    b.drawImage(src, 0, 0, big.width, big.height);
    const cv = this.gcur;
    cv.width = Math.max(1, Math.round(img.w * px));
    cv.height = Math.max(1, Math.round(img.h * px));
    const c = cv.getContext('2d');
    c.clearRect(0, 0, cv.width, cv.height);
    c.imageSmoothingEnabled = true;
    c.drawImage(big, 0, 0, cv.width, cv.height);
    cv.style.width = `${img.w * u}px`;
    cv.style.height = `${img.h * u}px`;
    this.#placeGuestCursor();
  }

  #placeGuestCursor() {
    const img = this.cursorImg;
    if (!img || !this.k || this.sys.gx == null) { this.gcur.hidden = true; return; }
    const r = this.fitRect();
    const [gw, gh] = this.guestSize();
    const x = r.x + ((this.sys.gx - img.hotx) / gw) * r.w;
    const y = r.y + ((this.sys.gy - img.hoty) / gh) * r.h;
    this.gcur.style.transform = `translate(${x.toFixed(2)}px,${y.toFixed(2)}px)`;
    this.gcur.hidden = false;
  }

  fitRect() {
    const f = this.screen.fit();
    return { x: f.x * TW, y: f.y * TH, w: f.w * TW, h: f.h * TH };
  }

  guestSize() {
    return this.screen.size[0] ? this.screen.size : [1024, 768];
  }

  toTile(x, y) {
    const r = this.fitRect();
    const [gw, gh] = this.guestSize();
    return [r.x + ((x + 0.5) / gw) * r.w, r.y + ((y + 0.5) / gh) * r.h];
  }

  targetXY(t) {
    if (!t) return null;
    if (t.kind === 'square') {
      const r = this.fitRect();
      const third = (n) => (n + 0.5) / 3;
      const fx = (t.col + (t.sub ? third((t.sub - 1) % 3) : 0.5)) / 24;
      const fy = (t.row + (t.sub ? third(Math.floor((t.sub - 1) / 3)) : 0.5)) / 18;
      return [r.x + fx * r.w, r.y + fy * r.h];
    }
    return this.toTile(t.x, t.y);
  }

  #drawDots() {
    const cv = this.dots;
    const k = this.k || 1;
    cv.width = Math.round(TW * k);
    cv.height = Math.round(TH * k);
    const c = cv.getContext('2d');
    c.setTransform(k, 0, 0, k, 0, 0);
    c.clearRect(0, 0, TW, TH);
    const r = this.fitRect();
    c.fillStyle = '#1a1d23';
    c.fillRect(0, 0, TW, r.y);
    c.fillRect(0, r.y + r.h, TW, TH - r.y - r.h);
    c.fillRect(0, r.y, r.x, r.h);
    c.fillRect(r.x + r.w, r.y, TW - r.x - r.w, r.h);
    const g = this.dotgrid;
    g.width = cv.width;
    g.height = cv.height;
    const d = g.getContext('2d');
    d.setTransform(k, 0, 0, k, 0, 0);
    d.clearRect(0, 0, TW, TH);
    const sw = r.w / 24;
    const sh = r.h / 18;
    const u = 1 / k;
    for (let i = 1; i < 24; i++) {
      for (let j = 1; j < 18; j++) {
        d.fillStyle = 'rgba(0,0,0,.55)'; d.beginPath(); d.arc(r.x + i * sw, r.y + j * sh, 4.6 * u, 0, 7); d.fill();
        d.fillStyle = 'rgba(255,255,255,.92)'; d.beginPath(); d.arc(r.x + i * sw, r.y + j * sh, 2.8 * u, 0, 7); d.fill();
      }
    }
    const [rowPx, colPx] = [sh / u, sw / u];
    let [fs, ch, top, push] = [22, 26, 16, 44];
    if (Math.max(rowPx / 2, push) + ch / 2 > 1.5 * rowPx - ch / 2) [fs, ch, top, push] = [18, 20, 12, 35];
    const [rowEvery, colEvery] = [rowPx < 30 ? 2 : 1, colPx < 30 ? 2 : 1];
    d.font = `700 ${fs * u}px "Atkinson Hyperlegible", sans-serif`;
    d.textAlign = 'center';
    d.textBaseline = 'middle';
    const chip = (text, x, y) => {
      const w = d.measureText(text).width + (fs / 2 + 1) * u;
      const h = ch * u;
      d.fillStyle = 'rgba(0,0,0,.55)';
      d.beginPath();
      d.roundRect(x - w / 2, y - h / 2, w, h, 6 * u);
      d.fill();
      d.fillStyle = 'rgba(255,255,255,.95)';
      d.fillText(text, x, y + 1 * u);
    };
    for (let i = 0; i < 24; i += colEvery) chip(COLUMNS[i], r.x + (i + 0.5) * sw, r.y + top * u);
    for (let j = 0; j < 18; j += rowEvery) chip(String(j + 1), r.x + 17 * u, r.y + (j ? (j + 0.5) * sh : Math.max(0.5 * sh, push * u)));
  }

  #wantDots() {
    if (!this.os || this.os === 'minecraft') return false;
    return server.now() < (this.ctx.gridUntil?.(this.vm) ?? -Infinity);
  }

  #drawSlots() {
    const cv = this.slotnums;
    const list = this.slotList;
    cv.classList.toggle('on', !!list);
    if (!list) return;
    const k = this.k || 1;
    cv.width = Math.round(TW * k);
    cv.height = Math.round(TH * k);
    const d = cv.getContext('2d');
    d.setTransform(k, 0, 0, k, 0, 0);
    d.clearRect(0, 0, TW, TH);
    const r = this.fitRect();
    const g = r.w / this.guestSize()[0];
    const u = 1 / k;
    d.font = `700 ${22 * u}px "Atkinson Hyperlegible", sans-serif`;
    d.textBaseline = 'middle';
    d.textAlign = 'center';
    for (const [n, x, y, , role] of list) {
      const text = String(n);
      const w = d.measureText(text).width + 8 * u;
      const h = 22 * u;
      const X = r.x + x * g - 2 * u;
      const Y = r.y + y * g - 2 * u;
      d.fillStyle = SLOT_FILL[SLOT_KIND[role]] ?? SLOT_FILL.plain;
      d.beginPath();
      d.roundRect(X, Y, w, h, 4 * u);
      d.fill();
      d.fillStyle = '#fff';
      d.fillText(text, X + w / 2, Y + h / 2 + 1 * u);
    }
  }

  ripple(x, y, colour) {
    const r = h('div', 'ripple');
    r.style.cssText = `left:${x}px;top:${y}px;--c:${colour};--e:${rimOf(colour)}`;
    this.fx.appendChild(r);
    anim(r, [{ transform: 'translate(-50%,-50%) scale(.25)', opacity: 0.95 }, { transform: 'translate(-50%,-50%) scale(1)', opacity: 0 }], { duration: 700, easing: EZ.outQuint }).onfinish = () => r.remove();
  }

  #cursorFor(who) {
    let c = this.people.get(who);
    if (!c || c.dead) {
      const colour = colourOf(who, this.ctx.colours());
      c = new Cursor(this.curL, { fill: colour, line: rimOf(colour), name: who, fg: fgOf(colour) });
      c.setTileScale(this.k, this.ctx.minPx);
      this.people.set(who, c);
    }
    clearTimeout(c.bye);
    return c;
  }

  #showNear(c) {
    if (!c.visible) {
      c.place(this.sys.x + FOLLOW_DX, this.sys.y + FOLLOW_DY);
      c.popIn();
    }
    return c;
  }

  #showAt(c, x, y) {
    if (!c.visible) {
      c.place(x, y);
      c.popIn();
    }
    return c;
  }

  cursor(who, entry) {
    if (!entry) {
      const c = this.people.get(who);
      if (c) {
        c.popOut();
        c.bye = setTimeout(() => { c.destroy(); c.dead = true; if (this.people.get(who) === c) this.people.delete(who); }, 600);
      }
      return;
    }
    if (entry.follow) return;
    const xy = this.targetXY(entry.target);
    if (!xy) return;
    const c = entry.target.kind === 'square' ? this.#showNear(this.#cursorFor(who)) : this.#showAt(this.#cursorFor(who), xy[0], xy[1]);
    c.glide(xy[0], xy[1], 520);
  }

  showing(who) {
    const c = this.people.get(who);
    return !!c && !c.dead && c.visible;
  }

  release(who) {
    if (!this.showing(who)) return null;
    const c = this.people.get(who);
    clearTimeout(c.bye);
    this.people.delete(who);
    if (this.sys.follower === c) { this.sys.follower = null; this.leadWho = null; }
    return c;
  }

  adopt(who, c) {
    const old = this.people.get(who);
    if (old && old !== c) old.destroy();
    this.curL.append(c.el);
    if (c.chip) this.curL.append(c.chip);
    c.setTileScale(this.k, this.ctx.minPx);
    this.people.set(who, c);
    c.raise();
  }

  pointer(p) {
    if (!p) return;
    this.q.push({ ...p });
    if (this.q.length > 240) this.q.splice(0, this.q.length - 240);
  }

  #lead(who) {
    if (who === this.leadWho) return;
    this.leadWho = who;
    this.sys.follower = who ? this.#showNear(this.#cursorFor(who)) : null;
  }

  #play() {
    while (this.q.length) {
      const ev = this.q.shift();
      this.idleSince = clock.t;
      this.#lead(ev.who);
      const [x, y] = this.toTile(ev.x, ev.y);
      const gap = this.lastEvAt ? ev.at - this.lastEvAt : Infinity;
      this.lastEvAt = ev.at;
      if (Math.hypot(x - this.sys.x, y - this.sys.y) > 0.5 || this.sys.gx == null) {
        Object.assign(this.sys, { x, y, gx: ev.x, gy: ev.y });
        this.#placeGuestCursor();
        const f = this.sys.follower;
        if (gap < 120) f?.glide(x + FOLLOW_DX, y + FOLLOW_DY, Math.max(16, gap), Easing.None);
        else f?.glide(x + FOLLOW_DX, y + FOLLOW_DY, 260, Easing.OutQuint);
      }
      if (ev.down && !this.sys.down) {
        this.sys.follower?.onMouseDown();
        this.ripple(x, y, ev.who ? colourOf(ev.who, this.ctx.colours()) : '#ffffff');
      } else if (!ev.down && this.sys.down) {
        this.sys.follower?.onMouseUp();
      }
      this.sys.down = !!ev.down;
    }
    if (this.leadWho && clock.t - this.idleSince > 600) this.#lead(null);
  }

  setOs(os, switching = false) {
    this.osNow = os;
    this.os = os;
    this.screen.want(!!os && !switching);
    this.freeEl.hidden = !!os || !!this.covering;
  }

  leave() {
    this.freeEl.hidden = true;
  }

  setHost(held) {
    this.hostEl.hidden = !held;
  }

  setBusy(b) {
    const el = this.busyEl;
    const sheet = el.firstElementChild;
    const [win, img] = [sheet.querySelector('.bw'), sheet.querySelector('.bw .bc')];
    const edge = sheet.querySelector('.be');
    if (!b) {
      if (el.hidden || this.busyOut) return;
      const w = this.busyW || TW;
      const p = w ? 1 + new DOMMatrixReadOnly(getComputedStyle(win).transform).m41 / w : 1;
      const fill = p < 0.98 ? Math.round(BUSY_FILL_MS * (0.4 + 0.6 * (1 - p))) : 0;
      for (const a of this.busyAnims ?? []) a.cancel();
      const opts = { duration: fill, easing: 'cubic-bezier(.3, .6, .3, 1)' };
      this.busyAnims = sweep(win, img, edge, w, [p, 1], opts);
      [this.busyOut] = this.#wipe(0, -TW, 'r', BUSY_WIPE_MS, 'cubic-bezier(.45, 0, .25, 1)', fill + BUSY_FULL_MS);
      this.busyOut.onfinish = () => {
        el.hidden = true;
        this.busyOut = null;
        for (const a of [...(this.busyAnims ?? []), ...(this.busyWipe ?? [])]) a.cancel();
        this.busyAt = null;
      };
      return;
    }
    if (this.busyOut) {
      for (const a of this.busyWipe ?? []) a.cancel();
      this.busyOut = null;
    }
    const coming = el.hidden;
    el.hidden = false;
    sheet.querySelector('.bl').textContent = b.label;
    const rider = sheet.querySelector('.br');
    const kind = riderOf(b.label, this.osNow);
    if (rider.dataset.kind !== kind) { rider.dataset.kind = kind; rider.innerHTML = icon(kind); }
    if (this.busyAt === b.at) return;
    this.busyAt = b.at;
    this.busyBack = /^(Loading \d+ min back|Undoing|Loading the base)$/.test(b.label);
    const url = busyPic(b, this.ctx.pics?.(this.vm, b.at, true, null));
    const pic = sheet.querySelector('.bpic');
    pic.classList.toggle('none', !url);
    for (const i of pic.querySelectorAll('.bg, .bc')) {
      i.style.backgroundImage = url ? `url("${url}")` : '';
      i.innerHTML = url ? '' : icon(kind);
    }
    const place = (aspect) => {
      const w = Math.min(TW, TH * aspect);
      const h = w / aspect;
      pic.style.cssText = `left:${(TW - w) / 2}px;top:${(TH - h) / 2}px;width:${w}px;height:${h}px`;
      return w;
    };
    this.busyW = place(4 / 3);
    for (const a of this.busyAnims ?? []) a.cancel();
    if (coming) this.#wipe(this.busyBack ? -TW : TW, 0, this.busyBack ? 'r' : 'l', BUSY_WIPE_MS, 'cubic-bezier(.3, .6, .25, 1)');
    const total = b.ms || 6000;
    const at = (t) => (t < total ? (0.9 * t) / total : 0.9 + 0.08 * (1 - Math.exp(-(t - total) / total)));
    const span = 3 * total;
    const run = (w) => {
      for (const a of this.busyAnims ?? []) a.cancel();
      const t0 = Math.max(0, server.now() - b.at);
      const ps = Array.from({ length: 41 }, (_, i) => at(t0 + (span * i) / 40));
      this.busyAnims = sweep(win, img, edge, w, ps, { duration: span, easing: 'linear' });
    };
    run(this.busyW);
    if (url) {
      const probe = new Image();
      probe.onload = () => {
        if (this.busyAt !== b.at || !probe.naturalWidth || this.busyOut) return;
        const w = place(probe.naturalWidth / probe.naturalHeight);
        if (Math.abs(w - this.busyW) < 1) return;
        this.busyW = w;
        run(w);
      };
      probe.src = url;
    }
  }

  #wipe(from, to, side, ms, easing, delay = 0) {
    const sheet = this.busyEl.firstElementChild;
    const edge = sheet.querySelector('.bx');
    edge.dataset.side = side;
    const o = { duration: ms, easing, delay };
    for (const a of this.busyWipe ?? []) a.cancel();
    return (this.busyWipe = [
      anim(sheet, [{ transform: `translateX(${from}px)` }, { transform: `translateX(${to}px)` }], o),
      anim(sheet.querySelector('.bsi'), [{ transform: `translateX(${-from}px)` }, { transform: `translateX(${-to}px)` }], o),
      anim(edge, [{ visibility: 'visible' }, { visibility: 'visible' }], { ...o, fill: 'none' }),
    ]);
  }

  reset(S) {
    this.q = [];
    this.lastEvAt = 0;
    this.leadWho = null;
    this.fx.textContent = '';
    for (const c of this.people.values()) c.destroy();
    this.people.clear();
    const vm = String(this.vm);
    const p = S.pointer?.[vm];
    const [x, y] = p ? this.toTile(p.x, p.y) : [TW / 2, TH / 2];
    this.sys = { x, y, gx: p?.x ?? null, gy: p?.y ?? null, down: !!p?.down, follower: null };
    this.#placeGuestCursor();
    for (const e of Object.values(S.cursors ?? {})) {
      if (e.vm !== this.vm) continue;
      const age = server.now() - e.at;
      if (age > 75_000) continue;
      const xy = this.targetXY(e.target);
      if (!xy) continue;
      const c = this.#cursorFor(e.who);
      if (e.follow) c.place(xy[0] + FOLLOW_DX, xy[1] + FOLLOW_DY);
      else c.place(xy[0], xy[1]);
      c.showNow();
      c.lastActive = clock.t - age;
    }
    for (const c of [...this.people.values()].sort((a, b) => a.lastActive - b.lastActive)) c.raise();
    this.setOs(S.slots?.[vm] ?? null, !!S.switching?.[vm]);
    this.setHost(!!S.host?.[vm]);
    this.setBusy(S.busy?.[vm] ?? null);
    this.angles(S);
  }

  angles(S) {
    this.pad(S);
    const vm = this.vm;
    const on = S?.slots?.[vm] === 'minecraft' && S.play?.[vm] === true && !S.busy?.[vm];
    const fov = Number.isFinite(S?.fov?.[vm]) ? S.fov[vm] : MC_FOV_DEG;
    const el = this.anglesEl;
    const r = this.fitRect();
    const key = on ? `${r.x}|${r.y}|${r.w}|${r.h}|${fov}` : '';
    if (key === this.anglesKey) return;
    this.anglesKey = key;
    el.hidden = !on;
    if (!on) return;
    el.style.cssText = `left:${r.x}px;top:${r.y}px;width:${r.w}px`;
    const half = Math.tan((fov / 2) * (Math.PI / 180)) * (r.w / r.h);
    const at = (deg) => 50 + 50 * (Math.tan((deg * Math.PI) / 180) / half);
    const marks = [];
    const step = fov > 90 ? 10 : 5;
    for (let d = step; d < 90; d += step) {
      for (const side of [-1, 1]) {
        const x = at(side * d);
        if (x < 2 || x > 98) continue;
        marks.push(d % (step * 2) ? `<i class="t" style="left:${x.toFixed(2)}%"></i>` : `<i class="t big" style="left:${x.toFixed(2)}%"></i><b style="left:${x.toFixed(2)}%">${d}</b>`);
      }
    }
    el.innerHTML = `<i class="t mid" style="left:50%"></i>${marks.join('')}`;
  }

  pad(S) {
    this.padS = S;
    const vm = this.vm;
    const pad = S?.busy?.[vm] ? null : padFor(S?.slots?.[vm], S?.play?.[vm]);
    let last = 0;
    if (pad) for (const e of Object.values(S.cursors ?? {})) if (e.vm === vm && e.target?.hover) last = Math.max(last, e.at);
    const on = Boolean(pad) && server.now() - last < PAD_HOVER_MS;
    this.padUntil = on ? last + PAD_HOVER_MS : 0;
    const r = this.fitRect();
    const key = pad ? `${S.slots[vm]}|${S.play?.[vm]}|${r.x}|${r.y}|${r.w}|${r.h}` : '';
    if (key !== this.padKey) {
      this.padKey = key;
      const box = (b) => `left:${(b.x * 100).toFixed(3)}%;top:${(b.y * 100).toFixed(3)}%;width:${(b.w * 100).toFixed(3)}%;height:${(b.h * 100).toFixed(3)}%`;
      this.padEl.style.cssText = pad ? `left:${r.x}px;top:${r.y}px;width:${r.w}px;height:${r.h}px` : 'display:none';
      this.padEl.innerHTML = pad
        ? [...pad.buttons.map((b) => `<b class="pad-btn${b.label ? ' pad-key' : ''}" style="${box(b)}">${b.label ? esc(b.label) : icon(b.icon)}</b>`)].join('')
        : '';
    }
    this.padEl.classList.toggle('on', on);
  }

  #spreadChips() {
    const idle = [];
    for (const c of this.people.values()) {
      if (c.chip && c.idle) idle.push(c);
      else c.chipDyTo = 0;
    }
    idle.sort((a, b) => b.lastActive - a.lastActive);
    const placed = [];
    for (const c of idle) {
      const r = c.chipBox();
      const hit = (dy) => placed.find((p) => r.x < p.x + p.w && p.x < r.x + r.w && r.y + dy < p.y + p.h && p.y < r.y + dy + r.h);
      const first = hit(0);
      const step = first ? first.y + first.h + 4 - r.y : 0;
      const dy = step && !hit(step) ? step : 0;
      c.chipDyTo = dy;
      placed.push({ x: r.x, y: r.y + dy, w: r.w, h: r.h });
    }
  }

  tick(dt) {
    if (this.padUntil && server.now() > this.padUntil) this.pad(this.padS);
    const play = !!this.ctx.inPlay?.(this.vm);
    if (play !== this.inPlay) { this.inPlay = play; this.curL.classList.toggle('inplay', play); }
    const sm = this.ctx.slotmap?.(this.vm) ?? null;
    if (sm !== this.slotList) { this.slotList = sm; this.#drawSlots(); }
    const dots = this.#wantDots();
    if (dots !== this.dotsOn) { this.dotsOn = dots; this.dotgrid.classList.toggle('on', dots); }
    this.#play();
    this.#spreadChips();
    for (const c of this.people.values()) c.tick(dt);
    if (this.screen.draw()) {
      const key = this.screen.size.join('x');
      if (key !== this.fitKey) { this.fitKey = key; this.#drawDots(); this.#drawSlots(); this.#drawGuestCursor(); }
    }
  }
}
