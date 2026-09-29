import { h } from './util.js';
import { esc } from './words.js';
import { icon } from './icons.js';

const KB = [];
function row(y, keys, x0 = 0, hgt = 1) {
  let x = x0;
  for (const k of keys) {
    const [name, w = 1, gap = 0] = Array.isArray(k) ? k : [k];
    x += gap;
    KB.push({ name, x, y, w, h: hgt });
    x += w;
  }
}
const R = [1.1, 2.15, 3.2, 4.25, 5.3];
const KB_H = 6.3;
row(0, ['esc', ['f1', 1, 0.5], 'f2', 'f3', 'f4', ['f5', 1, 0.5], 'f6', 'f7', 'f8', ['f9', 1, 0.5], 'f10', 'f11', 'f12'], 0, 0.7);
row(R[0], ['`', '1', '2', '3', '4', '5', '6', '7', '8', '9', '0', '-', '=', ['bksp', 1.5], ['del', 1.5]]);
row(R[1], [['tab', 1.5], 'q', 'w', 'e', 'r', 't', 'y', 'u', 'i', 'o', 'p', '[', ']', '\\', ['home', 1.5]]);
row(R[2], [['caps', 1.75], 'a', 's', 'd', 'f', 'g', 'h', 'j', 'k', 'l', ';', "'", ['enter', 1.75], ['pgup', 1.5]]);
row(R[3], [['l_shift', 2.25], 'z', 'x', 'c', 'v', 'b', 'n', 'm', ',', '.', '/', ['r_shift', 1.25], 'up', ['pgdn', 1.5]]);
row(R[4], [['l_ctrl', 1.25], ['win', 1.25], ['l_alt', 1.25], ['space', 5.25], 'r_alt', ['menu', 1.5], 'r_ctrl', 'left', 'down', ['right', 1.5]]);
const NX = 16.4;
row(R[0], ['numlock', 'num/', 'num*', 'num-'], NX);
row(R[1], ['num7', 'num8', 'num9'], NX);
KB.push({ name: 'num+', x: NX + 3, y: R[1], w: 1, h: 2.05 });
row(R[2], ['num4', 'num5', 'num6'], NX);
row(R[3], ['num1', 'num2', 'num3'], NX);
KB.push({ name: 'numenter', x: NX + 3, y: R[3], w: 1, h: 2.05 });
row(R[4], [['num0', 2], 'num.'], NX);
export const KEY_NAMES = KB.map((k) => k.name);

const CAP = { l_shift: 'shift', r_shift: 'shift', l_ctrl: 'ctrl', r_ctrl: 'ctrl', l_alt: 'alt', r_alt: 'alt' };
const CAP_ICON = { up: 'arrow-up', down: 'arrow-down', left: 'arrow-left', right: 'arrow-right', numenter: 'corner-down-left', numlock: 'lock' };
function capOf(k, minPx = 16) {
  if (CAP_ICON[k.name]) return icon(CAP_ICON[k.name]);
  const text = CAP[k.name] ?? (k.name.startsWith('num') && k.name.length > 3 ? k.name.slice(3) : k.name);
  const cq = Math.min(k.h < 1 ? 2.2 : 3.1, ((k.w - 0.1) * 4.9 - 0.6) / (text.length * 0.68));
  return `<span style="font-size:max(${minPx}px,${cq.toFixed(2)}cqw)">${esc(text)}</span>`;
}

const SHOW_MS = 15_000;
const MIN_LIT_MS = 90;

export class Keyboard {
  constructor(box, { minPx = 16 } = {}) {
    this.box = box;
    this.card = box.closest('.kcard');
    this.els = new Map();
    this.down = new Map();
    this.hinted = null;
    this.up = false;
    this.timer = null;
    for (const k of KB) {
      const el = h('div', 'k');
      el.style.left = `${(k.x / 20.4) * 100}%`;
      el.style.top = `${(k.y / KB_H) * 100}%`;
      el.style.width = `${((k.w - 0.1) / 20.4) * 100}%`;
      el.style.height = `${((k.h - 0.1) / KB_H) * 100}%`;
      el.innerHTML = capOf(k, minPx);
      box.appendChild(el);
      this.els.set(k.name, el);
    }
    this.locksEl = h('div', 'locks');
    box.appendChild(this.locksEl);
  }

  press(vm, key, down, now = performance.now()) {
    const id = `${vm}:${key}`;
    const el = this.els.get(key);
    if (down) {
      this.down.set(id, { key, since: now });
      el?.classList.add('dn');
      return;
    }
    const d = this.down.get(id);
    this.down.delete(id);
    const off = () => {
      if (![...this.down.values()].some((x) => x.key === key)) el?.classList.remove('dn');
    };
    const left = d ? MIN_LIT_MS - (now - d.since) : 0;
    if (left > 0) setTimeout(off, left);
    else off();
  }

  clear() {
    this.down.clear();
    for (const el of this.els.values()) el.classList.remove('dn');
  }

  hint(hint, agoMs, motion) {
    if (!hint || agoMs >= SHOW_MS) return this.up;
    this.hinted?.classList.remove('hint');
    this.hinted = (hint.key && this.els.get(hint.key)) || null;
    this.hinted?.classList.add('hint');
    clearTimeout(this.timer);
    this.timer = setTimeout(() => this.sink(true), SHOW_MS - agoMs);
    if (!this.up) this.#show(true, motion);
    return true;
  }

  sink(motion) {
    clearTimeout(this.timer);
    this.timer = null;
    this.hinted?.classList.remove('hint');
    this.hinted = null;
    if (this.up) this.#show(false, motion);
  }

  #show(on, motion) {
    this.up = on;
    const el = this.card;
    if (!el) return;
    if (!motion) el.style.transition = 'none';
    el.classList.toggle('up', on);
    if (!motion) { void el.offsetWidth; el.style.transition = ''; }
  }

  locks(tiles, ledsOf) {
    this.locksEl.className = `locks n${tiles.length}`;
    this.locksEl.innerHTML = tiles.map((vm) => {
      const L = ledsOf(vm) ?? {};
      const lights = ['caps', 'num', 'scroll'].map((k) => `<span class="lk lk-${k}${L[k] ? ' on' : ''}"><i></i>${k}</span>`).join('');
      return `<div class="lk-row">${tiles.length > 1 ? `<b>VM${vm}</b>` : ''}${lights}</div>`;
    }).join('');
  }
}
