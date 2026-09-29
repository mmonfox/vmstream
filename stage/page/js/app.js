import { $, $$, h, clock, server } from './util.js';
import { loadIcons, icon } from './icons.js';
import { frac, shownOs, shownState, picsOf, esc, colourOf, awayLabel, gridUntil, learnSystems, VMS } from './words.js';
import { Feed } from './feed.js';
import { Votes } from './votes.js';
import { Outages } from './outages.js';
import { Keyboard } from './keyboard.js';
import { Decks } from './decks.js';
import { renderGuide, guideFocus } from './guide.js';
import { Tile, placeOf } from './tiles.js';
import { Blur } from './nsfw.js';
import { Crossings } from './cross.js';
import { vncAgain } from './screen.js';

const params = new URLSearchParams(location.search);
const VERSION = document.documentElement.dataset.v;
const IN_SHELL = params.get('shell') === '1' && window.parent !== window;

let S = null;
let rev = 0;
let layout = 0;
let cinema = false;
let ready = false;
let snapAt = 0;
let guideDue = false;
let layoutDue = false;
let slotsKey = '';
const lastOs = Object.fromEntries(VMS.map((vm) => [vm, null]));
let move = null;
const V = () => shownState(S, lastOs);
const D = () => ({ ...V(), layout });
function noteSlots() {
  for (const vm of VMS) lastOs[vm] = S.slots?.[vm] ?? (S.busy?.[vm] ? lastOs[vm] : null);
}

const stage = $('#stage');
const rail = $('#rail');
const ctx = {
  colours: () => S?.colours ?? {},
  step: () => (layout === 2 ? 80 : 88),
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
  placeOf: (vm, n, c) => (vm > (S?.vmsMax ?? VMS.length) && !V().slots?.[vm] ? null : placeOf(vm, n, c)),
};

await loadIcons();
for (const el of $$('.p-head[data-ic]')) el.insertAdjacentHTML('afterbegin', icon(el.dataset.ic));
const tiles = Object.fromEntries(VMS.map((vm) => [vm, new Tile(vm, $('#tiles'), ctx)]));
const blur = new Blur(() => Object.values(tiles));
const keyboard = new Keyboard($('#kbd'));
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
  const s = Math.min(innerWidth / 2560, innerHeight / 1440);
  stage.style.transform = `scale(${s})`;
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
  header();
  view(false);
}

let morph = null;
const LAYOUTS = new Set([1, 2, 4]);
function setLayout(n, motion) {
  const from = layout;
  const to = LAYOUTS.has(n) ? n : 1;
  const changed = from !== to;
  layout = to;
  const one = placeOf(1, 1, cinema);
  const attach = changed && from && (from === 1 || to === 1) ? `translate(${one[0] + 1440 * one[2]}px,${one[1]}px) scale(${one[2]})` : null;
  const mv = S?.moving;
  const over = mv && tiles[mv.from]?.os && !tiles[mv.from].covering ? mv : null;
  if (over) move = { from: over.from, to: over.to };
  for (const t of Object.values(tiles)) if (t.onStage && t.vm !== over?.from && !ctx.placeOf(t.vm, to, cinema)) t.leave();
  if (over) tiles[over.from].el.classList.add('cover');
  const apply = () => {
    stage.classList.toggle('l1', to === 1);
    stage.classList.toggle('l2', to === 2);
    stage.classList.toggle('l4', to === 4);
    for (const t of Object.values(tiles)) {
      if (over && t.vm === over.from) t.cover(placeOf(over.to, to, cinema));
      else t.place(to, cinema, motion, t.vm === 2 ? attach : null);
    }
    rail.className = `rail ${to === 2 ? 'h' : 'v'}`;
    const v = V();
    decks.reset(D(), server.now());
    renderGuide(v, $('#gbar'), $('#guide'));
    renderLocks();
    feed.fitAll();
    if (S) header();
  };
  if (!changed || !motion || cinema || !document.startViewTransition || document.hidden || matchMedia('(prefers-reduced-motion: reduce)').matches) return apply();
  morph?.skipTransition();
  stage.classList.remove('vt-new');
  const gs = Object.values(tiles).map((t) => t.el);
  gs.forEach((g, i) => { g.style.viewTransitionName = `vm-t${i + 1}`; });
  const g2 = tiles[2].el;
  if (attach && to !== 1 && g2.classList.contains('off')) {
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

const FEAT_MS = 10_000;
const FEAT_KEEP_MS = 10 * 60_000;
let featTimer = null;

function featAt(now) {
  const feats = Object.values(S.feed ?? {}).filter((it) => it.icon === 'feat' && now - it.at < FEAT_KEEP_MS).sort((a, b) => a.seq - b.seq);
  let end = -Infinity;
  for (const f of feats) {
    const start = Math.max(f.at, end);
    end = start + FEAT_MS;
    if (now < start) return { feat: null, next: start };
    if (now < end) return { feat: f, next: end };
  }
  return { feat: null, next: null };
}

function header() {
  const meta = $('#meta');
  const now = server.now();
  const { feat, next } = featAt(now);
  clearTimeout(featTimer);
  featTimer = next == null ? null : setTimeout(header, Math.max(50, next - now));
  const was = meta.dataset.feat ?? '';
  if (feat) {
    if (was === feat.key) return;
    meta.dataset.feat = feat.key;
    meta.innerHTML = `<span class="r-top in">${icon('trophy')}<span class="tp" style="--c:${colourOf(feat.sub, ctx.colours())}"><span class="nm">${esc(feat.sub)}</span></span><b class="ft">${esc(feat.text)}</b></span>`;
    meta.classList.remove('none');
    return;
  }
  delete meta.dataset.feat;
  const top = (S.top ?? []).map((t) =>
    `<span class="tp" style="--c:${colourOf(t.name, ctx.colours())}"><span class="nm">${esc(t.name)}</span><i>${t.minutes}m</i></span>`).join('');
  meta.innerHTML = `<span class="r-top${was ? ' in' : ''}">${top ? icon('trophy') + top : ''}</span>`;
  meta.classList.toggle('none', !top);
  fitTop(meta.firstElementChild);
}

function fitTop(top) {
  const items = [...top.querySelectorAll('.tp')];
  if (!items.length) return;
  top.classList.add('measure');
  while (items.length > 1 && top.scrollWidth > top.clientWidth) items.pop().remove();
  top.classList.remove('measure');
  for (const nm of top.querySelectorAll('.nm')) {
    const full = nm.textContent;
    for (let n = full.length - 1; n > 0 && nm.scrollWidth > nm.clientWidth; n--) nm.textContent = `${full.slice(0, n)}…`;
  }
  if (top.scrollWidth > top.clientWidth || items[0].firstElementChild.textContent.length < 5) top.replaceChildren();
}

function view(motion) {
  blur.set(!!S.view?.blur);
  const c = !!S.view?.cinema;
  if (c !== cinema) {
    cinema = c;
    stage.classList.toggle('cinema', c);
    for (const t of Object.values(tiles)) { t.place(layout, cinema, motion); t.angles(S); }
  }
  const brb = $('#brb');
  const asleep = !S.view?.brb && !!S.view?.asleep;
  const on = !!S.view?.brb || asleep;
  if (brb.classList.contains('asleep') !== asleep) {
    brb.classList.toggle('asleep', asleep);
    $('.brb-title', brb).innerHTML = asleep ? '<span><i>Asleep</i></span>' : '<span><i>Be</i></span> <span><i>right</i></span> <span><i>back</i></span>';
  }
  away();
  if (brb.hidden === !on) return;
  brb.classList.toggle('brb-host', params.get('host') === '1');
  brb.hidden = !on;
}

function away() {
  const el = $('#brbAway');
  const text = S?.view?.brb ? awayLabel(S.view.brbAt, server.now()) : S?.view?.asleep ? 'any command wakes it' : '';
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
      if (value?.icon === 'feat') header();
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
      tiles[vm]?.pad(S);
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
        const off = m.from === 2 ? `translate(2600px,0px) scale(${8 / 9})` : `translate(${((m.from - 1) % 2) * 960}px,1500px) scale(${2 / 3})`;
        tiles[m.from].uncover(movedIn(m), off, () => tiles[m.from].place(layout, cinema, true));
      }
      return undefined;
    case 'vmsMax':
      layoutDue = true;
      guideDue = true;
      return undefined;
    case 'busy':
      for (const vm of VMS) { tiles[vm].setBusy(S.busy?.[vm] ?? null); tiles[vm].angles(S); }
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
    case 'systems':
      guideDue = true;
      return undefined;
    case 'live': case 'pressable': case 'lan': case 'items':
      guideDue = true;
      return undefined;
    case 'play': case 'fov':
      for (const t of Object.values(tiles)) t.angles(S);
      return undefined;
    case 'layout': case 'layoutMode':
      layoutDue = true;
      return undefined;
    case 'active': case 'top':
      return header();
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
  for (const vm of VMS) { tiles[vm].setOs(v.slots[vm] ?? null, !!v.switching[vm]); tiles[vm].angles(S); }
  guideDue = true;
  layoutDue = true;
  decks.reset(D(), now);
}

let retry = 300;
let sock = null;
function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  const ws = (sock = new WebSocket(`${proto}//${location.host}/ws${params.get('shell') === '1' ? '?shell=1' : ''}`));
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
        try { applyOp(op); } catch (err) { console.error('stage: patch', op[0], err); }
      }
      learnSystems(S.names);
      const moveNow = S.moving && tiles[S.moving.from]?.os && !tiles[S.moving.from].covering;
      if (layoutDue) {
        layoutDue = false;
        if ((LAYOUTS.has(V().layout) ? V().layout : 1) !== layout || moveNow) { setLayout(V().layout, true); guideDue = false; } else placeTiles();
      }
      if (guideDue) { guideDue = false; renderGuide(V(), $('#gbar'), $('#guide')); }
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
  else {
    const q = new URLSearchParams(location.search);
    q.set('v', v);
    location.replace(`/app.html?${q}`);
  }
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
const PERF_MS = 10_000;
const perf = { n: 0, gaps: [], worst: 0, since: performance.now() };
const reportsPerf = !new URLSearchParams(location.search).has('host');
let longest = null;
try {
  new PerformanceObserver((list) => {
    for (const e of list.getEntries()) {
      if (longest && e.duration <= longest.ms) continue;
      const top = [...(e.scripts ?? [])].sort((a, b) => b.duration - a.duration)[0];
      const file = (top?.sourceURL ?? '').replace(/^.*\//, '').replace(/\?.*$/, '');
      longest = {
        ms: Math.round(e.duration),
        js: Math.round((e.scripts ?? []).reduce((a, s) => a + s.duration, 0)),
        layout: Math.round(e.styleAndLayoutStart ? e.startTime + e.duration - e.styleAndLayoutStart : 0),
        top: top ? `${top.invokerType ?? ''} ${top.invoker ?? ''} ${file}:${top.sourceFunctionName ?? ''} ${Math.round(top.duration)}ms` : '',
      };
    }
  }).observe({ type: 'long-animation-frame', buffered: false });
} catch { }
const flipsWas = new WeakMap();
function tileRates(secs) {
  const now = performance.now();
  return (window.vmScreens ?? []).filter((s) => now - (s.heard ?? 0) < 20_000).map((s) => {
    const d = (s.flips ?? 0) - (flipsWas.get(s) ?? s.flips ?? 0);
    flipsWas.set(s, s.flips ?? 0);
    return Math.round(d / secs);
  });
}
function notePerf(ts, gap) {
  perf.n += 1;
  perf.gaps.push(gap);
  perf.worst = Math.max(perf.worst, gap);
  if (ts - perf.since < PERF_MS) return;
  const usual = [...perf.gaps].sort((x, y) => x - y)[perf.gaps.length >> 1] ?? 0;
  const over = perf.gaps.filter((g) => g > usual * 1.5).length;
  if (reportsPerf && sock?.readyState === 1) {
    sock.send(JSON.stringify({ t: 'perf', page: 'main', fps: Math.round((perf.n * 1000) / (ts - perf.since)), over, worst: Math.round(perf.worst), long: longest, vnc: vncAgain, tiles: tileRates((ts - perf.since) / 1000) }));
  }
  longest = null;
  Object.assign(perf, { n: 0, gaps: [], worst: 0, since: ts });
}

const PACE_MS = bars || !reportsPerf ? 0 : 1000 / 30 - 3;
let paced = -Infinity;
let last = performance.now();
let slow = 0;
let slower = 0;
function frame(ts) {
  if (ts - paced < PACE_MS) { requestAnimationFrame(frame); return; }
  paced = ts;
  notePerf(ts, ts - last);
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

window.__stage = {
  guestRect(vm) {
    const t = tiles[vm];
    if (!t?.onStage) return null;
    const m = new DOMMatrix(getComputedStyle(t.el).transform);
    const r = t.fitRect();
    return { x: m.e + r.x * m.a, y: m.f + r.y * m.d, w: r.w * m.a, h: r.h * m.d };
  },
  guestSize: (vm) => tiles[vm]?.guestSize() ?? [1024, 768],
};
