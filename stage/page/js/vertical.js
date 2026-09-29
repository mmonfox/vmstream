import { $, $$, h, clock, server } from './util.js';
import { loadIcons, icon } from './icons.js';
import { frac, shownOs, shownState, picsOf, awayLabel, gridUntil, learnSystems, VMS } from './words.js';
import { Feed } from './feed.js';
import { Votes } from './votes.js';
import { Outages } from './outages.js';
import { Keyboard } from './keyboard.js';
import { Decks, DECK, BM_DECK } from './decks.js';
import { renderGuide, guideFocus } from './guide.js';
import { Tile } from './tiles.js';
import { Blur } from './nsfw.js';
import { Crossings } from './cross.js';

const W = 1080;
const H = 1920;
const MIN_PX = 28;
const LINE = 106;
const K2 = 7 / 10;
const X2 = (W - 1440 * K2) / 2;
const Y2 = 756;

const K4 = 3 / 8;

export function vplaceOf(vm, layout, cinema) {
  if (layout === 1) {
    if (vm !== 1) return null;
    return [0, cinema ? (H - 810) / 2 : 0, 3 / 4];
  }
  if (layout === 4) {
    if (vm < 1 || vm > 4) return null;
    return [((vm - 1) % 2) * 540, (cinema ? (H - 810) / 2 : 0) + Math.floor((vm - 1) / 2) * 405, K4];
  }
  if (vm > 2) return null;
  if (cinema) return [0, (H - 2 * 810) / 2 + (vm === 1 ? 0 : 810), 3 / 4];
  return [X2, vm === 1 ? 0 : Y2, K2];
}

DECK[1] = { w: 140, step: 82, base: 14, shrink: 0 };
DECK[2] = { w: 100, step: 60, stepUndo: 52, base: 14, shrink: 0 };
BM_DECK[1] = { w: 140, step: 160, shrink: 0, lineup: true };
BM_DECK[2] = { w: 100, step: 130, shrink: 0, lineup: true };
DECK[4] = DECK[2];
BM_DECK[4] = BM_DECK[2];

const params = new URLSearchParams(location.search);
const VERSION = /^\/v([0-9a-z]+)\//.exec(location.pathname)?.[1] ?? '';
const IN_SHELL = params.get('shell') === '1' && window.parent !== window;

let S = null;
let rev = 0;
let layout = 0;
let cinema = false;
let ready = false;
let snapAt = 0;
let layoutDue = false;
let guideDue = false;
let slotsKey = '';
const lastOs = Object.fromEntries(VMS.map((vm) => [vm, null]));
let move = null;
const V = () => shownState(S, lastOs);
const D = () => ({ ...V(), layout });
function noteSlots() {
  for (const vm of VMS) lastOs[vm] = S.slots?.[vm] ?? (S.busy?.[vm] ? lastOs[vm] : null);
}

const stage = $('#stage');
const ctx = {
  colours: () => S?.colours ?? {},
  step: () => LINE,
  sizeOf: (vm) => tiles[vm].guestSize(),
  inPlay: (vm) => S?.play?.[vm] === true || S?.slots?.[vm] === 'sm64',
  slotmap: (vm) => S?.slotmap?.[vm] ?? null,
  gridUntil: (vm, before) => gridUntil(S?.feed, vm, before),
  inMenu: (vm) => S?.play?.[vm] === false,
  pics: (vm, at, fresh, os) => picsOf({ ...S, slots: { ...S?.slots, [vm]: shownOs(S, vm, lastOs[vm]) } }, vm, at, fresh, os),
  capture: (vm) => capture(vm),
  pointerOf: (vm, who) => frac(S?.cursors?.[`${vm}:${who}`]?.target, tiles[vm].guestSize()),
  pointerBetween: (vm, who, from, to) => {
    const e = S?.cursors?.[`${vm}:${who}`];
    return e && e.at >= from && e.at <= to ? frac(e.target, tiles[vm].guestSize()) : null;
  },
  onLeds: () => renderLocks(),
  placeOf: (vm, n, c) => (n === 4 && !V().slots?.[vm] ? null : vplaceOf(vm, n, c)),
  minPx: MIN_PX,
};

await loadIcons();
for (const el of $$('.p-head[data-ic]')) el.insertAdjacentHTML('afterbegin', icon(el.dataset.ic));
const tiles = Object.fromEntries(VMS.map((vm) => [vm, new Tile(vm, $('#tiles'), ctx)]));
const blur = new Blur(() => Object.values(tiles));
const keyboard = new Keyboard($('#kbd'), { minPx: MIN_PX });
const feed = new Feed($('#feed'), ctx);
const votes = new Votes($('#votes'), ctx);
const outages = new Outages($('#votes'));
const decks = new Decks($('#decks'), $('#saved'));
const crossings = new Crossings(stage, tiles);

function capture(vm) {
  const t = tiles[vm];
  const src = t?.onStage ? t.screen.source : null;
  if (!src?.width || !src.height || !t.screen.frames) return null;
  try {
    const c = document.createElement('canvas');
    c.width = 160;
    c.height = 120;
    const g = c.getContext('2d');
    g.imageSmoothingQuality = 'high';
    const k = Math.min(src.width / 4, src.height / 3);
    g.drawImage(src, (src.width - 4 * k) / 2, (src.height - 3 * k) / 2, 4 * k, 3 * k, 0, 0, 160, 120);
    return c.toDataURL('image/jpeg', 0.85);
  } catch {
    return null;
  }
}

function fit() {
  stage.style.transform = `scale(${Math.min(innerWidth / W, innerHeight / H)})`;
}
addEventListener('resize', fit);
fit();

function renderAll() {
  noteSlots();
  const v = V();
  setLayout(v.layout, false);
  crossings.clear();
  for (const t of Object.values(tiles)) t.reset(v);
  slotsKey = JSON.stringify([v.slots, v.switching]);
  feed.reset(S.feed);
  votes.reset(S.votes);
  outages.render(S.outages, false);
  keyboard.clear();
  for (const vm of VMS) {
    for (const key of Object.keys(S.keys?.[vm] ?? {})) keyboard.press(vm, key, true, clock.t);
  }
  if (S.hint) keyboard.hint(S.hint, server.now() - S.hint.at, false);
  view(false);
}

let morph = null;
const LAYOUTS = new Set([1, 2, 4]);
function setLayout(n, motion) {
  const from = layout;
  const to = LAYOUTS.has(n) ? n : 1;
  const changed = from !== to;
  layout = to;
  const mv = S?.moving;
  const over = mv && tiles[mv.from]?.os && !tiles[mv.from].covering ? mv : null;
  if (over) move = { from: over.from, to: over.to };
  for (const t of Object.values(tiles)) if (t.onStage && t.vm !== over?.from && !ctx.placeOf(t.vm, to, cinema)) t.leave();
  const attach = changed && from && (to === 2 || from === 2) ? `translate(${W}px,${Y2}px) scale(${K2})` : null;
  if (over) tiles[over.from].el.classList.add('cover');
  const apply = () => {
    stage.classList.toggle('l1', to === 1);
    stage.classList.toggle('l2', to === 2);
    stage.classList.toggle('l4', to === 4);
    for (const t of Object.values(tiles)) {
      if (over && t.vm === over.from) t.cover(vplaceOf(over.to, to, cinema));
      else t.place(to, cinema, motion, t.vm === 2 ? attach : null);
    }
    decks.reset(D(), server.now());
    renderGuide(V(), null, $('#guide'), { phone: true });
    renderLocks();
    feed.fitAll();
  };
  if (!changed || !motion || cinema || !document.startViewTransition || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) return apply();
  morph?.skipTransition();
  stage.classList.remove('vt-new');
  const gs = Object.values(tiles).map((t) => t.el);
  gs.forEach((g, i) => { g.style.viewTransitionName = `vm-t${i + 1}`; });
  const g2 = tiles[2].el;
  if (attach && to === 2 && g2.classList.contains('off')) {
    g2.style.transition = 'none';
    g2.style.transform = attach;
    void g2.offsetWidth;
    g2.style.transition = '';
  }
  stage.classList.add('vt');
  const vt = morph = document.startViewTransition(() => {
    apply();
    if (morph === vt) stage.classList.add('vt-new');
  });
  vt.ready.catch(() => {});
  vt.finished.catch(() => {}).finally(() => {
    if (morph !== vt) return;
    morph = null;
    stage.classList.remove('vt', 'vt-new');
    for (const g of gs) g.style.viewTransitionName = '';
  });
}

function placeTiles() {
  const due = Object.values(tiles).filter((t) => !t.covering && !!ctx.placeOf(t.vm, layout, cinema) !== !!t.onStage);
  if (!due.length) return;
  for (const t of due) if (t.onStage) t.leave();
  for (const t of due) t.place(layout, cinema, true);
  decks.reset(D(), server.now());
  renderLocks();
}

const movedIn = (m) => () => { const s = tiles[m.to].screen; return !!s.rfb && s.frames >= 1 && s.since > (tiles[m.from].coverAt ?? 0) && !V().switching?.[m.to]; };

function renderLocks() {
  const vms = layout === 1 ? [1] : VMS.filter((vm) => vm === 1 || (tiles[vm].onStage && V().slots?.[vm]));
  keyboard.locks(vms, (vm) => tiles[vm].leds ?? S?.leds?.[vm] ?? null);
}

function view(motion) {
  blur.set(!!S.view?.blur);
  const c = !!S.view?.cinema;
  if (c !== cinema) {
    cinema = c;
    stage.classList.toggle('cinema', c);
    for (const t of Object.values(tiles)) t.place(layout, cinema, motion);
  }
  const brb = $('#brb');
  const on = !!S.view?.brb;
  away();
  if (brb.hidden !== !on) brb.hidden = !on;
}

function away() {
  const el = $('#brbAway');
  const text = S?.view?.brb ? awayLabel(S.view.brbAt, server.now()) : '';
  if (el && el.textContent !== text) el.textContent = text;
}

function setPath(path, value) {
  let node = S;
  for (const k of path.slice(0, -1)) {
    if (node[k] === null || typeof node[k] !== 'object') node[k] = {};
    node = node[k];
  }
  const last = path[path.length - 1];
  if (value === undefined) delete node[last];
  else node[last] = value;
}

function applyOp([path, value]) {
  setPath(path, value);
  const [top, a, b] = path;
  const now = server.now();
  switch (top) {
    case 'feed':
      if (path.length === 1) return feed.reset(S.feed);
      if (path.length === 2 && value?.kind === 'line' && value.born === 'failed' && value.command?.error) guideFocus(value.command.verb);
      return value === undefined ? feed.drop(a) : feed.put(a, value);
    case 'outages':
      return outages.render(S.outages);
    case 'votes':
      if (path.length === 1) votes.reset(S.votes);
      else if (value === undefined) votes.drop(a);
      else votes.put(a, value);
      return decks.picks(D(), now);
    case 'hint':
      if (value) keyboard.hint(value, now - value.at, true);
      return undefined;
    case 'cursors': {
      if (path.length === 1) { crossings.clear(); return Object.values(tiles).forEach((t) => t.reset(S)); }
      const i = a.indexOf(':');
      const vm = Number(a.slice(0, i));
      if (tiles[vm] && crossings.cursor(vm, a.slice(i + 1), value ?? null)) return undefined;
      return tiles[vm]?.cursor(a.slice(i + 1), value ?? null);
    }
    case 'pointer':
      if (path.length === 2) tiles[a]?.pointer(value);
      return undefined;
    case 'keys':
      if (path.length === 3) return keyboard.press(Number(a), b, value !== undefined, clock.t);
      keyboard.clear();
      for (const vm of VMS) for (const key of Object.keys(S.keys?.[vm] ?? {})) keyboard.press(vm, key, true, clock.t);
      return undefined;
    case 'host':
      for (const vm of VMS) tiles[vm].setHost(!!S.host?.[vm]);
      return undefined;
    case 'moving':
      layoutDue = true;
      if (!S.moving && move) {
        const m = move;
        move = null;
        const off = m.from === 2 ? `translate(${W + 20}px,${Y2}px) scale(${K2})` : `translate(${((m.from - 1) % 2) * 540}px,${H + 20}px) scale(${K4})`;
        tiles[m.from].uncover(movedIn(m), off, () => tiles[m.from].place(layout, cinema, true));
      }
      return undefined;
    case 'vmsMax':
      guideDue = true;
      return undefined;
    case 'busy':
      for (const vm of VMS) tiles[vm].setBusy(S.busy?.[vm] ?? null);
      noteSlots();
      return slotsChanged(now);
    case 'leds':
      return renderLocks();
    case 'snapshots': case 'undo':
      if (path.length === 2) return decks.vm(D(), Number(a), now, true);
      return decks.reset(D(), now);
    case 'bookmarks':
      return decks.bookmarks(D(), now, true);
    case 'slots':
      noteSlots();
      return slotsChanged(now);
    case 'systems': case 'live': case 'pressable': case 'lan': case 'items':
      guideDue = true;
      return undefined;
    case 'layout': case 'layoutMode':
      layoutDue = true;
      return undefined;
    case 'view':
      return view(true);
    default:
      return undefined;
  }
}

function slotsChanged(now) {
  const v = V();
  const key = JSON.stringify([v.slots, v.switching]);
  if (key === slotsKey) return;
  slotsKey = key;
  for (const vm of VMS) tiles[vm].setOs(v.slots[vm] ?? null, !!v.switching[vm]);
  guideDue = true;
  layoutDue = true;
  decks.reset(D(), now);
}

let retry = 300;
function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = new WebSocket(`${proto}//${location.host}/ws${new URLSearchParams(location.search).get('shell') === '1' ? '?shell=1' : ''}`);
  ws.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    if (m.now) server.note(m.now);
    if (m.t === 'hello' || m.t === 'swap') {
      if (m.v && m.v !== VERSION) swapTo(m.v);
    } else if (m.t === 'snap') {
      S = m.state;
      learnSystems(S.names);
      rev = m.rev;
      snapAt = clock.t;
      renderAll();
      retry = 300;
    } else if (m.t === 'patch' && S) {
      if (m.rev !== rev + 1) { ws.close(); return; }
      rev = m.rev;
      for (const op of m.ops) {
        try { applyOp(op); } catch (err) { console.error('vertical: patch', op[0], err); }
      }
      learnSystems(S.names);
      const moveNow = S.moving && tiles[S.moving.from]?.os && !tiles[S.moving.from].covering;
      if (layoutDue) {
        layoutDue = false;
        if ((LAYOUTS.has(V().layout) ? V().layout : 1) !== layout || moveNow) { setLayout(V().layout, true); guideDue = false; } else placeTiles();
      }
      if (guideDue) { guideDue = false; renderGuide(V(), null, $('#guide'), { phone: true }); }
    }
  };
  ws.onclose = () => {
    setTimeout(connect, retry);
    retry = Math.min(3000, retry * 2);
  };
}

let swapping = null;
function swapTo(v) {
  if (swapping === v) return;
  swapping = v;
  if (IN_SHELL) parent.postMessage({ t: 'swap', v }, location.origin);
  else location.replace(`/v${v}/vertical.html${location.search}`);
}

function checkReady() {
  if (ready || !S) return;
  const open = VMS.filter((vm) => tiles[vm].onStage && S.slots?.[vm]);
  const drawn = open.every((vm) => tiles[vm].screen.frames > 0);
  if (!drawn && clock.t - snapAt < 3000) return;
  ready = true;
  if (IN_SHELL) parent.postMessage({ t: 'ready', v: VERSION }, location.origin);
}

const bars = params.get('bars') === '1' ? $('#bars') : null;
const cells = [];
if (bars) {
  bars.hidden = false;
  for (let i = 0; i < 32; i++) cells.push(bars.appendChild(h('i')));
}
const s5 = window.__s5 = { frames: 0 };
window.__vertical = { get ready() { return ready; }, get layout() { return layout; } };

const PACE_MS = bars ? 0 : 1000 / 30 - 3;
let paced = -Infinity;
let last = performance.now();
let slow = 0;
let slower = 0;
function frame(ts) {
  if (ts - paced < PACE_MS) { requestAnimationFrame(frame); return; }
  paced = ts;
  const dt = Math.min(50, ts - last);
  last = ts;
  clock.t = ts;
  if (S) {
    for (const t of Object.values(tiles)) t.tick(dt);
    crossings.tick(dt);
    feed.tick();
    if (ts - slow > 500) {
      slow = ts;
      feed.tickSlow();
      votes.tickSlow();
      checkReady();
    }
    if (ts - slower > 1000) {
      slower = ts;
      decks.tickSlow(D(), server.now());
      away();
    }
  }
  s5.frames += 1;
  if (bars) {
    const f = s5.frames & 0xffff;
    const slot = Math.round(ts / (1000 / 60)) & 0xffff;
    for (let b = 0; b < 16; b++) {
      cells[b].className = (f >> (15 - b)) & 1 ? 'b1' : '';
      cells[16 + b].className = (slot >> (15 - b)) & 1 ? 'b1' : '';
    }
  }
  requestAnimationFrame(frame);
}

await Promise.race([
  Promise.all(['500 20px Inter', '700 20px Inter', '500 20px "JetBrains Mono"', '700 20px "JetBrains Mono"'].map((f) => document.fonts.load(f))),
  new Promise((r) => setTimeout(r, 1500)),
]);
connect();
requestAnimationFrame(frame);
