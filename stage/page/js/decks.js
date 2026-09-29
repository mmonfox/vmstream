import { h, anim } from './util.js';
import { esc, revertLabels, machineKey, VMS } from './words.js';

export const DECK = { 1: { w: 150, step: 88, base: 14 }, 2: { w: 96, step: 50, stepUndo: 46, base: 20 }, 4: { w: 84, step: 42, stepUndo: 38, base: 18 } };
export const BM_DECK = { 1: { w: 150, step: 148 }, 2: { w: 104, step: 120, shrink: 0, lineup: true }, 4: { w: 84, step: 98, shrink: 0, lineup: true } };
const decksOf = (S) => (S.layout === 2 ? [1, 2] : S.layout === 4 ? VMS.filter((vm) => vm === 1 || S.slots?.[vm]) : [1]);
const BM_MAX = 5;
const LABEL_H = 38;
const LABEL_GAP = 18;
const SHOWN = 5;

const SHRINK = 0.03;
const place = (el, i, x, shrink = SHRINK) => {
  el.style.transform = `translate(${x}px, 0) scale(${1 - i * shrink})`;
  el.style.zIndex = String(20 - i);
  el.style.filter = `brightness(${1 - i * 0.07})`;
};

let meter = null;
const labelW = (text) => {
  meter ??= document.createElement('canvas').getContext('2d');
  meter.font = '700 20px Inter, sans-serif';
  return meter.measureText(text).width;
};

function positions(labels, cfg, fixedLabels) {
  const xs = [];
  let x = 0;
  let prevRight = 0;
  labels.forEach((label, i) => {
    const s = 1 - i * (cfg.shrink ?? SHRINK);
    const w = cfg.w * s;
    if (i > 0) {
      x += cfg.step;
      if (!fixedLabels) x = Math.max(x, prevRight + labelW(label) * s + LABEL_GAP - w);
    }
    xs.push(x + (label === 'base' ? cfg.base ?? 0 : 0));
    prevRight = xs[i] + w;
  });
  return { xs, right: prevRight };
}

function card(cls, img, label) {
  const pic = img ? `<img src="${esc(img)}" alt="" decoding="async">` : '<i class="noimg"></i>';
  return h('div', `shot${cls ? ` ${cls}` : ''}`, `${pic}<span class="sl">${esc(label)}</span>`);
}

function stack(box, want, cfg, motion, labels = null, tuck = false) {
  const have = new Map([...box.children].filter((e) => !e.dropping).map((e) => [e.dataset.key, e]));
  const { xs } = positions(want.map((w) => w.label), cfg, !!labels);
  const shrink = cfg.shrink ?? SHRINK;
  want.forEach((w, i) => {
    let el = have.get(w.key);
    if (el && el.dataset.img !== String(w.img)) { el.remove(); el = null; }
    if (!el) {
      el = card(w.cls, w.img, w.label);
      el.dataset.key = w.key;
      el.dataset.img = String(w.img);
      place(el, i, xs[i], shrink);
      box.appendChild(el);
      if (motion) anim(el, [{ opacity: 0 }, { opacity: 1 }], { duration: 400, easing: 'ease-out', fill: 'none' });
    }
    have.delete(w.key);
    el.style.width = `${cfg.w}px`;
    const sl = el.querySelector('.sl');
    if (sl.textContent !== w.label) sl.textContent = w.label;
    if (labels) sl.style.maxWidth = `${labels.width(i)}px`;
    el.classList.toggle('pick', !!w.pick);
    el.classList.toggle('front', i === 0);
    place(el, i, xs[i], shrink);
  });
  for (const el of have.values()) {
    if (!motion) { el.remove(); continue; }
    el.dropping = true;
    el.style.zIndex = '1';
    if (tuck && want.length) {
      el.querySelector('.sl').style.visibility = 'hidden';
      el.classList.remove('undo', 'pick', 'front');
      place(el, want.length - 1, xs[want.length - 1], shrink);
      el.style.zIndex = '1';
      setTimeout(() => el.remove(), 450);
      continue;
    }
    anim(el, [{ opacity: 1 }, { opacity: 0 }], { duration: 400, easing: 'ease-out' }).onfinish = () => el.remove();
  }
}

export class Decks {
  constructor(decksEl, savedEl) {
    this.decksEl = decksEl;
    this.savedEl = savedEl;
    this.rows = new Map();
  }

  reset(S, now) {
    this.decksEl.textContent = '';
    this.rows.clear();
    this.savedEl.textContent = '';
    delete this.savedEl.dataset.vms;
    const cfg = DECK[S.layout] ?? DECK[1];
    const vms = decksOf(S);
    this.decksEl.classList.toggle('grid', S.layout === 4);
    for (const vm of vms) {
      const el = h('div', 'dk', `<div class="deck" style="height:${Math.round(cfg.w * 0.75) + LABEL_H}px"></div>`);
      this.decksEl.appendChild(el);
      this.rows.set(vm, { el, deck: el.querySelector('.deck') });
      this.vm(S, vm, now, false);
    }
    this.bookmarks(S, now, false);
  }

  vm(S, vm, now, motion = true) {
    const row = this.rows.get(vm);
    if (!row) return;
    const u = S.undo?.[vm];
    const cfg0 = DECK[S.layout] ?? DECK[1];
    const cfgOf = (cards) => (cfg0.stepUndo && cards.some((c) => c.cls === 'undo') ? { ...cfg0, step: cfg0.stepUndo } : cfg0);
    const pick = this.#pick(S, vm);
    const list = S.snapshots?.[vm] ?? [];
    const want = [];
    const base = list.find((x) => x.base);
    const labels = revertLabels(list.filter((x) => !x.base).map((x) => x.at), now);
    const mins = list.filter((x) => !x.base && labels.has(x.at));
    const build = (n) => {
      const cards = mins.slice(0, n).map((s) => ({ key: `s${s.at}`, img: s.img, label: labels.get(s.at), pick: pick && pick.at === s.at, at: s.at }));
      if (u && (!cards.length || u.at >= cards[cards.length - 1].at)) {
        const i = cards.findIndex((c) => c.at < u.at);
        cards.splice(i < 0 ? cards.length : i, 0, { key: `u${u.at}`, img: u.img, label: 'undo', cls: 'undo' });
      }
      return cards;
    };
    const room = row.deck.clientWidth || Infinity;
    let n = Math.min(SHOWN, mins.length);
    while (n > 1 && positions([...build(n), ...(base ? [{ label: 'base' }] : [])].map((w) => w.label), cfgOf(build(n)), false).right > room) n -= 1;
    want.push(...build(n));
    if (base) want.push({ key: 'base', img: base.img, label: 'base', cls: 'base', pick: pick && pick.at === null });
    stack(row.deck, want, cfgOf(want), motion, null, true);
  }

  bookmarks(S, now, motion = true) {
    const cfg = BM_DECK[S.layout] ?? BM_DECK[1];
    const vms = decksOf(S);
    const box = this.savedEl;
    box.classList.toggle('two', vms.length > 1);
    if (box.dataset.vms !== vms.join()) { box.textContent = ''; box.dataset.vms = vms.join(); }
    const picks = Object.values(S.votes ?? {}).filter((v) => v.state === 'open' && v.pick?.bookmark).map((v) => v.pick);
    for (const vm of vms) {
      const os = S.slots?.[vm] ?? '';
      let deck = box.querySelector(`[data-vm="${vm}"]`);
      if (!deck) {
        deck = h('div', 'bmdeck');
        deck.dataset.vm = vm;
        box.appendChild(deck);
      }
      let fade = motion;
      if (deck.dataset.os !== os) { deck.textContent = ''; deck.dataset.os = os; fade = false; }
      deck.style.height = `${Math.round(cfg.w * 0.75) + LABEL_H}px`;
      const fit = cfg.lineup ? Math.max(1, Math.floor((deck.clientWidth - cfg.step + 10) / cfg.step) + 1) : BM_MAX;
      const list = (S.bookmarks?.[machineKey(S, vm, os)] ?? []).slice(0, Math.min(BM_MAX, fit));
      const n = list.length;
      const lastW = cfg.w * (1 - (n - 1) * (cfg.shrink ?? SHRINK));
      const step = cfg.lineup || n < 2 || !deck.clientWidth ? cfg.step : Math.min(cfg.step, Math.floor((deck.clientWidth - lastW) / (n - 1)));
      const at = step === cfg.step ? cfg : { ...cfg, step };
      const want = list.map((x) => ({
        key: `${x.name}@${x.at}`, img: x.img, label: x.name, cls: 'bmk',
        pick: picks.some((p) => p.bookmark === x.name && (!p.os || p.os === os)),
      }));
      const labels = { width: (i) => (at.lineup ? at.step - LABEL_GAP : i ? at.step - LABEL_GAP - 4 : at.step - 8) };
      stack(deck, want, at, fade, labels);
      deck.classList.toggle('none', !list.length);
    }
  }

  picks(S, now) {
    for (const vm of this.rows.keys()) this.vm(S, vm, now, false);
    this.bookmarks(S, now, false);
  }

  #pick(S, vm) {
    for (const v of Object.values(S.votes ?? {})) {
      if (v.state === 'open' && v.pick && v.pick.vm === vm && 'at' in v.pick) return v.pick;
    }
    return null;
  }

  tickSlow(S, now) {
    for (const vm of this.rows.keys()) this.vm(S, vm, now, true);
  }
}
