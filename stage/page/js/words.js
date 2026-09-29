import { icon } from './icons.js';

export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
export const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

export const OS = {};
export function learnSystems(names) {
  if (!names || typeof names !== 'object' || learnSystems.last === names) return;
  learnSystems.last = names;
  for (const k of Object.keys(OS)) if (!(k in names)) delete OS[k];
  for (const [k, v] of Object.entries(names)) OS[k] = { short: String(v.short ?? k), long: String(v.long ?? k), name: String(v.name ?? v.long ?? k), cmd: String(v.cmd ?? k), icon: String(v.icon ?? 'monitor'), kind: v.kind === 'game' ? 'game' : 'desktop', family: String(v.family ?? ''), version: String(v.version ?? '') };
}
if (typeof window === 'undefined') {
  const { listSystems } = await import('../../../config/systems.js');
  learnSystems(Object.fromEntries(listSystems().map((x) => [x.id, { short: x.short, long: x.label, name: x.name, cmd: x.word, icon: x.icon, kind: x.kind, family: x.family, version: x.version }])));
}
export const osCmd = (os) => OS[os]?.cmd ?? String(os ?? '');
export const systemsOf = (S) => S?.systems ?? Object.keys(OS);
export const pressableNow = (S) => Object.values(S?.slots ?? {}).some((os) => os && S?.pressable?.includes(os));
export const lanNow = (S) => Object.values(S?.slots ?? {}).some((os) => os && S?.lan?.includes(os));
export const otherOs = (S) => systemsOf(S).find((os) => os !== S?.slots?.[1]) ?? null;
export const osShort = (os) => OS[os]?.short ?? String(os ?? '');
export const osLong = (os) => OS[os]?.long ?? String(os ?? '');
export const VMS = [1, 2, 3, 4];
export const layoutFor = (n) => (n <= 1 ? 1 : n === 2 ? 2 : 4);
export const machineMode = (S) => S?.bookmarksBy === 'machine' || Object.keys(S?.bookmarks ?? {}).some((k) => k.includes('@'));
const unitOf = (S, vm) => Number(S?.units?.[vm] ?? vm);
export const machineKey = (S, vm, os) => (os && unitOf(S, vm) > 1 && machineMode(S) ? `${os}@vm${unitOf(S, vm)}` : os);
const mineKey = (S, vm, k) => !machineMode(S) || Number(/@vm(\d)$/.exec(String(k))?.[1] ?? 1) === unitOf(S, vm);
const osOfKey = (k) => String(k).split('@')[0];

export function shownOs(S, vm, last = null) {
  const os = S?.slots?.[vm];
  if (os) return os;
  const label = S?.busy?.[vm]?.label;
  if (!label || /^Starting /.test(label) || label === 'Closing') return null;
  const to = /^Switching to (.+)$/.exec(label)?.[1];
  if (to) return Object.keys(OS).find((k) => k === to || OS[k].long === to || OS[k].short === to) ?? last;
  const name = /^Loading (.+)$/.exec(label)?.[1];
  const has = (k) => (S?.bookmarks?.[k] ?? []).some((b) => b.name === name);
  if (name && !(last && has(machineKey(S, vm, last)))) {
    const k = Object.keys(S?.bookmarks ?? {}).filter((key) => mineKey(S, vm, key)).find(has);
    return k ? osOfKey(k) : last;
  }
  return last;
}

export function shownState(S, last = {}) {
  const slots = Object.fromEntries(VMS.map((vm) => [vm, shownOs(S, vm, last[vm])]));
  const switching = Object.fromEntries(VMS.map((vm) => [vm, !S?.slots?.[vm] && !!slots[vm]]));
  const auto = S?.layoutMode === 'auto';
  const open = VMS.filter((vm) => slots[vm]).length;
  const moving = S?.moving?.from;
  const layout = !auto ? S.layout : moving ? layoutFor(VMS.filter((vm) => vm !== moving && slots[vm]).length) : VMS.some((vm) => switching[vm]) ? layoutFor(open) : S.layout;
  return { ...S, slots, switching, layout };
}
const OS_LABELS = { has: (label) => Object.values(OS).some((o) => o.name === label) };
export function osOfLine(text) {
  const label = /^VM\d → (.+)$/.exec(String(text ?? ''))?.[1];
  if (!label || !OS_LABELS.has(label)) return null;
  return Object.keys(OS).find((k) => OS[k].name === label || OS[k].long === label || OS[k].short === label) ?? null;
}

export const PALETTE = ['#ff7ab6', '#5ec8ff', '#7be07b', '#c7a4ff', '#ffb25e', '#8f9bff', '#ff6b6b', '#5ee6c8', '#f2dc5d',
  '#7fb7ff', '#9be15d', '#ff9a8a', '#d59bff', '#58d0e0', '#b8e986', '#ffc6e0', '#ff9f5e', '#a0e7ff'];
export const hashOf = (s) => {
  let x = 2166136261;
  for (const ch of String(s)) { x ^= ch.codePointAt(0); x = Math.imul(x, 16777619) >>> 0; }
  return x;
};
export const colourOf = (name, overrides = {}) => overrides[name] ?? PALETTE[hashOf(name) % PALETTE.length];
const lum = (hex) => {
  const n = parseInt(hex.slice(1), 16);
  return (0.2126 * ((n >> 16) & 255) + 0.7152 * ((n >> 8) & 255) + 0.0722 * (n & 255)) / 255;
};
export const fgOf = (hex) => (lum(hex) > 0.45 ? '#15171b' : '#fff');
export const shade = (hex, k = 0.45) => '#' + [16, 8, 0].map((s) => Math.round(((parseInt(hex.slice(1), 16) >> s) & 255) * k).toString(16).padStart(2, '0')).join('');
const tint = (hex, k) => '#' + [16, 8, 0].map((s) => { const v = (parseInt(hex.slice(1), 16) >> s) & 255; return Math.round(v + (255 - v) * k).toString(16).padStart(2, '0'); }).join('');
export const rimOf = (hex) => (lum(hex) >= 0.4 ? shade(hex, 0.2) : tint(hex, 0.75));

const PLATFORM = {
  youtube: ['YouTube', 'M23.498 6.186a3.016 3.016 0 0 0-2.122-2.136C19.505 3.545 12 3.545 12 3.545s-7.505 0-9.377.505A3.017 3.017 0 0 0 .502 6.186C0 8.07 0 12 0 12s0 3.93.502 5.814a3.016 3.016 0 0 0 2.122 2.136c1.871.505 9.376.505 9.376.505s7.505 0 9.377-.505a3.015 3.015 0 0 0 2.122-2.136C24 15.93 24 12 24 12s0-3.93-.502-5.814zM9.545 15.568V8.432L15.818 12l-6.273 3.568z'],
  twitch: ['Twitch', 'M11.571 4.714h1.715v5.143H11.57zm4.715 0H18v5.143h-1.714zM6 0L1.714 4.286v15.428h5.143V24l4.286-4.286h3.428L22.286 12V0zm14.571 11.143l-3.428 3.428h-3.429l-3 3v-3H6.857V1.714h13.714Z'],
};
export const platformMark = (pf) => (PLATFORM[pf] ? `<svg class="pf" viewBox="0 0 24 24" role="img" aria-label="${PLATFORM[pf][0]}"><path d="${PLATFORM[pf][1]}"/></svg>` : '');
const VIA_STREAM = '<svg class="ic via" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" role="img" aria-label="on the video"><path d="M14 4.1 12 6"/><path d="m5.1 8-2.9-.8"/><path d="m6 12-1.9 2"/><path d="M7.2 2.2 8 5.1"/><path d="M9.037 9.69a.498.498 0 0 1 .653-.653l11 4.5a.5.5 0 0 1-.074.949l-4.349 1.041a1 1 0 0 0-.74.739l-1.04 4.35a.5.5 0 0 1-.95.074z"/></svg>';
export const viaMark = (via) => (via === 'stream' ? VIA_STREAM : '');

const KEYLABEL = {
  l_ctrl: 'Ctrl', r_ctrl: 'Right Ctrl', l_alt: 'Alt', r_alt: 'Right Alt', l_shift: 'Shift', r_shift: 'Right Shift',
  bksp: 'Backspace', enter: 'Enter', space: 'Space', esc: 'Esc', win: 'Win', caps: 'Caps Lock', tab: 'Tab', del: 'Delete',
  pgup: 'Page Up', pgdn: 'Page Down', numlock: 'Num Lock', numenter: 'Num Enter', menu: 'Menu', home: 'Home',
  printscreen: 'Print Screen', scrolllock: 'Scroll Lock', insert: 'Insert', pause: 'Pause',
  up: '↑', down: '↓', left: '←', right: '→',
};
export const keyLabel = (k) => KEYLABEL[k] ?? (k.startsWith('num') && k.length > 3 ? `Num ${k.slice(3)}` : k.toUpperCase());
const kc = (k) => `<kbd class="kc">${esc(keyLabel(k))}</kbd>`;
const kcBad = (raw) => `<kbd class="kc bad">${esc(raw)}</kbd>`;
const PLUS = '<span class="plus">+</span>';
const KEYSHORT = {
  l_ctrl: 'Ctrl', r_ctrl: 'Ctrl', l_alt: 'Alt', r_alt: 'Alt', l_shift: 'Shift', r_shift: 'Shift', bksp: 'Bksp', enter: 'Enter',
  space: 'Space', esc: 'Esc', win: 'Win', caps: 'Caps', tab: 'Tab', del: 'Del', ins: 'Ins', home: 'Home', end: 'End',
  pgup: 'PgUp', pgdn: 'PgDn', numlock: 'Num', numenter: 'Enter', printscreen: 'PrtSc', menu: 'Menu', insert: 'Ins', scrolllock: 'ScrLk',
  up: '↑', down: '↓', left: '←', right: '→',
};
export const keyShort = (k) => KEYSHORT[k] ?? (/^num\d$/.test(k) ? k.slice(3) : keyLabel(k).slice(0, 5));
const W = (long, short = '') => `<span class="w">${long}</span>${short ? `<span class="ws">${short}</span>` : ''}`;
const KEYISH = new Set(['key', 'combo', 'repeat', 'hold']);

export const COLUMNS = 'ABCDEFGHIJKLMNOPQRSTUVWX';
export const squareName = (t) => `${COLUMNS[t.col]}${t.row + 1}${t.sub ? `.${t.sub}` : ''}`;

const AIMS = new Set(['click', 'rclick', 'dclick', 'hover', 'aim', 'drag', 'scroll', 'move', 'mousehold', 'grid']);
export const GRID_MS = 60_000;
export function lastAimAt(feed, vm) {
  let at = -Infinity;
  for (const it of Object.values(feed ?? {})) {
    const c = it?.command;
    if (!c || it.vm !== vm || !(it.at > at)) continue;
    if (AIMS.has(c.verb) || c.steps?.some((s) => AIMS.has(s.verb))) at = it.at;
  }
  return at;
}

export function gridUntil(feed, vm, before = Infinity) {
  const lines = Object.values(feed ?? {}).filter((it) => it?.command && it.vm === vm && it.at < before).sort((a, b) => a.at - b.at);
  let until = -Infinity;
  for (const it of lines) {
    const c = it.command;
    if (c.verb === 'grid') until = it.at < until ? it.at : it.at + GRID_MS;
  }
  return until;
}

export function frac(target, [w, h] = [1024, 768]) {
  if (!target) return null;
  if (target.kind === 'square') {
    const third = (n) => (n + 0.5) / 3;
    return {
      x: (target.col + (target.sub ? third((target.sub - 1) % 3) : 0.5)) / 24,
      y: (target.row + (target.sub ? third(Math.floor((target.sub - 1) / 3)) : 0.5)) / 18,
    };
  }
  return { x: clamp(target.x / Math.max(1, w - 1), 0, 1), y: clamp(target.y / Math.max(1, h - 1), 0, 1) };
}

export function pvBox(colour, layers) {
  if (!layers?.length) return '';
  const X = (f) => (clamp(f, 0, 1) * 1440).toFixed(0);
  const Y = (f) => (clamp(f, 0, 1) * 1080).toFixed(0);
  const pic = layers.find((l) => 'img' in l);
  if (pic) {
    return `<div class="pv pic">${pic.icon ? `<span class="pi">${icon(pic.icon)}</span>` : ''}${pic.img ? `<img src="${esc(pic.img)}" alt="" decoding="async">` : ''}</div>`;
  }
  const alone = layers.length === 1 ? layers[0] : null;
  if (alone?.icon) return `<div class="pv${alone.bad ? ' bad' : ''}"><span class="po"><span class="pi">${icon(alone.icon)}</span></span></div>`;
  if (alone?.vms != null) return `<div class="pv">${vmsSvg(colour, alone.vms, alone.bad)}</div>`;
  const marks = layers.flatMap((l) => l.map ?? []);
  const over = layers.filter((l) => !l.map && !l.grid);
  const dots = marks.map((m) => {
    if (m.bad) {
      const [x, y] = [Number(X(m.x)), Number(Y(m.y))];
      const inner = m.bad === '?'
        ? `<text x="${x}" y="${y + 125}" text-anchor="middle">?</text>`
        : `<path d="M${x - 100} ${y - 100}L${x + 100} ${y + 100}M${x + 100} ${y - 100}L${x - 100} ${y + 100}"/>`;
      return `<g class="bx"><rect x="${x - 252}" y="${y - 252}" width="504" height="504" rx="36"/>${inner}</g>`;
    }
    return m.x2 != null
      ? `<line x1="${X(m.x)}" y1="${Y(m.y)}" x2="${X(m.x2)}" y2="${Y(m.y2)}" stroke="${colour}" stroke-width="44" stroke-linecap="round" opacity=".9"/><circle cx="${X(m.x2)}" cy="${Y(m.y2)}" r="70" fill="${colour}"/>`
      : `<circle cx="${X(m.x)}" cy="${Y(m.y)}" r="140" fill="${colour}" opacity=".3"/><circle cx="${X(m.x)}" cy="${Y(m.y)}" r="70" fill="${colour}"/>`;
  }).join('');
  const grid = layers.some((l) => l.grid)
    ? `<path class="gl" d="${[...Array(11)].map((_, i) => `M${(i + 1) * 120} 0V1030`).join('')}${[...Array(8)].map((_, i) => `M0 ${(i + 1) * 120}H1440`).join('')}"/>`
    : '';
  const cap = (k) => (typeof k === 'object' ? `<kbd${k.bad ? ' class="bad"' : ''}>${esc(k.k)}</kbd>` : `<kbd>${esc(k)}</kbd>`);
  const rows = over.map((l) => {
    if (l.keys) return `<span class="pk">${l.keys.map(cap).join('')}${l.note ? `<small${l.noteBad ? ' class="bad"' : ''}>${esc(l.note)}</small>` : ''}</span>`;
    if (l.text != null) return `<span class="pk"><span class="pt${l.bad ? ' bad' : ''}">${esc(l.text)}</span>${l.enter ? '<kbd>↵</kbd>' : ''}</span>`;
    if (l.btn != null) return `<span class="pk"><span class="pb${l.bad ? ' bad' : ''}">${esc(l.btn)}</span></span>`;
    return `<span class="pi${l.bad ? ' bad' : ''}">${icon(l.icon)}</span>`;
  });
  const shown = rows.length > 2 ? [rows[0], `<span class="pk"><small>+${rows.length - 1}</small></span>`] : rows;
  return `<div class="pv${marks.length ? ' map' : ''}"><svg viewBox="0 0 1440 1080" preserveAspectRatio="none" aria-hidden="true"><rect width="1440" height="1080" fill="#1d2128"/><rect y="1030" width="1440" height="50" fill="#2c313b"/>${grid}${dots}</svg>${shown.length ? `<div class="po">${shown.join('')}</div>` : ''}</div>`;
}

function vmsSvg(colour, vm, bad) {
  const tile = (n, x, y) => {
    const on = n === vm || (bad && !vm);
    const r = `<rect x="${x}" y="${y}" width="520" height="390" rx="36"`;
    if (on && bad) return `<g class="bx">${r}/><path d="M${x + 188} ${y + 123}L${x + 332} ${y + 267}M${x + 332} ${y + 123}L${x + 188} ${y + 267}"/></g>`;
    return on ? `${r} fill="${colour}"/>` : `${r} class="vt"/>`;
  };
  const tiles = vm > 2 ? tile(1, 170, 105) + tile(2, 750, 105) + tile(3, 170, 585) + tile(4, 750, 585) : tile(1, 170, 345) + tile(2, 750, 345);
  return `<svg viewBox="0 0 1440 1080" preserveAspectRatio="none" aria-hidden="true">${tiles}</svg>`;
}

function looseSquare(token) {
  let letter;
  let num;
  let sub;
  let m = /^([a-z])(\d{1,3})(?:\.(\d*))?$/i.exec(token);
  if (m) [, letter, num, sub] = m;
  else if ((m = /^(\d{1,3})([a-z])(?:\.(\d*))?$/i.exec(token))) [, num, letter, sub] = m;
  else return null;
  const col = letter.toLowerCase().charCodeAt(0) - 97;
  const row = Number(num) - 1;
  const s = Number(sub || 0);
  const t = { kind: 'square', col, row, sub: s >= 1 && s <= 9 ? s : 0 };
  return { ...frac(t), off: col > 23 || row < 0 || row > 17 };
}

const cut = (s, n) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

function badPv(c) {
  const e = String(c.error);
  const args = String(c.raw ?? '').trim().split(/\s+/).slice(1);
  const X = (l) => [{ ...l, bad: true }];
  if (/^not a command|^no !install|^How to play lists|^the grid is always|^now !join/.test(e)) return X({ text: `!${c.verb}` });
  const named = /'([^']*)' isn't a key/.exec(e);
  if (named) return [{ keys: [{ k: cut(named[1], 8), bad: true }] }];
  if (/needs a key name|needs keys/.test(e)) return [{ keys: [{ k: '', bad: true }] }];
  if (/needs a count/.test(e)) return [{ keys: [cut(String(args[0] ?? ''), 8)], note: '×?', noteBad: true }];
  if (/needs milliseconds/.test(e)) return [{ keys: [cut(String(args[0] ?? ''), 8)], note: '?s', noteBad: true }];
  if (/can't hold another combo/.test(e)) return X({ text: '!combo' });
  if (/columns go|rows go|rows stop|sub-squares go/.test(e)) {
    const at = args.map((a) => a.replace(/,$/, '')).map(looseSquare).find((s) => s && (s.off || /sub-squares/.test(e)));
    return [{ map: [{ x: at?.x ?? 0.5, y: at?.y ?? 0.5, bad: at ? true : '?' }] }];
  }
  if (/needs x y|needs two places/.test(e)) return [{ map: [{ x: 0.5, y: 0.5, bad: '?' }] }];
  switch (c.verb) {
    case 'type': case 'send': return X({ text: /there was no text/.test(e) ? '' : '····' });
    case 'press': return X({ btn: '' });
    case 'save': case 'load': return X({ text: /needs a name/.test(e) ? '' : cut(args.join(''), 14) });
    case 'move': return X({ icon: 'move' });
    case 'scroll': return X({ icon: 'chevrons-down' });
    case 'revert': return X({ icon: 'history' });
    case 'os': case 'spawn': return X({ icon: 'monitor' });
    case 'close': return X({ icon: 'panel-right-close' });
    case 'yes': case 'no': case 'pass': case 'veto': return X({ icon: 'vote' });
    case 'report': return X({ icon: 'flag' });
    case 'join': return X({ vms: 0 });
    case 'brb': return X({ icon: 'coffee' });
    case 'cinema': return X({ icon: 'film' });
    default: return X({ icon: 'terminal' });
  }
}

export function previewOf(it, pv) {
  if (it?.state !== 'failed' || it.command?.error) return pv;
  const t = String(it.detail ?? '');
  const X = (l) => [{ ...l, bad: true }];
  if (/^host has VM|^mods only/.test(t)) return X({ icon: 'lock' });
  if (/^slow down/.test(t)) return X({ icon: 'timer' });
  if (/^new here/.test(t)) return X({ icon: 'clock' });
  if (/^blocked word/.test(t)) return X({ text: '····' });
  if (/^point first/.test(t)) return [{ map: [{ x: 0.5, y: 0.5, bad: '?' }] }];
  if (/ on screen( ·|$)|^can't press/.test(t)) return X({ btn: it.command?.label ?? '' });
  const closed = /^VM(\d) isn't open/.exec(t);
  if (closed) return X({ vms: Number(closed[1]) });
  if (/^no snapshot that old/.test(t)) return X({ icon: 'history' });
  if (/^nothing to undo/.test(t)) return X({ icon: 'undo-2' });
  if (/^no bookmark /.test(t)) return X({ icon: 'bookmark' });
  if (/^no one called|matches several|^can't report/.test(t)) return X({ icon: 'flag' });
  if (/^no vote #|votes are running|^just passed/.test(t)) return X({ icon: 'vote' });
  if (/ is on VM\d|^already [A-Z]|isn't here yet|^both VMs in use|VMs? at most|^one VM on|opens first/.test(t)) return X({ icon: 'monitor' });
  return pv;
}

export function picsOf(S, vm, at, fresh = true, lineOs = null) {
  const now = S?.slots?.[vm] ?? null;
  const gone = lineOs != null && lineOs !== now;
  const list = gone ? [] : S?.snapshots?.[vm] ?? [];
  const minutes = list.filter((x) => !x.base);
  const os = lineOs ?? now;
  const lists = Object.entries(S?.bookmarks ?? {});
  const all = [...lists.filter(([k]) => mineKey(S, vm, k)), ...lists.filter(([k]) => !mineKey(S, vm, k))].flatMap(([, l]) => l);
  const mark = (name) => (os && S?.bookmarks?.[machineKey(S, vm, os)]?.find((b) => b.name === name)) || all.find((b) => b.name === name) || null;
  return {
    revert: (back) => {
      const t = pickRevert(minutes.map((x) => x.at), at, back);
      return t === null ? null : minutes.find((x) => x.at === t)?.img ?? null;
    },
    base: () => list.find((x) => x.base)?.img ?? null,
    undo: () => (fresh && !gone ? S?.undo?.[vm]?.img ?? null : null),
    bookmark: (name) => mark(name)?.img ?? null,
    saved: (name) => { const b = mark(name); return b && b.at >= at - 1000 ? b.img ?? null : null; },
    latest: () => (minutes.find((x) => x.at <= at) ?? minutes[0])?.img ?? null,
    system: (sys) => S?.shots?.[sys] ?? null,
  };
}
const NO_PICS = { revert: () => null, base: () => null, undo: () => null, bookmark: () => null, saved: () => null, latest: () => null, system: () => null };

const LOOK_ICON = { left: 'rotate-ccw', right: 'rotate-cw', up: 'arrow-up', down: 'arrow-down' };

function gameLine(c) {
  const secs = ((c.ms ?? 0) / 1000).toFixed(1);
  const long = `${W(`for ${secs} s`, `${secs} s`)}${c.jump ? W(', jumping', ' + jump') : ''}`;
  const move = (keys) => [{ keys: c.jump ? [...keys, 'Space'] : keys, note: `${secs}s` }];
  switch (c.game) {
    case 'walk':
      if (c.to) return { html: `${W('walked to the nearest', 'walk to')} <b class="q">${esc(c.to)}</b>`, pv: [{ icon: 'footprints' }] };
      return { html: `${W('walked', 'walk')} forward ${long}`, pv: move(['W']) };
    case 'sprint': return { html: `${W('sprinted', 'sprint')} forward ${long}`, pv: move(['Ctrl', 'W']) };
    case 'back': return { html: `${W('walked', 'walk')} back ${long}`, pv: move(['S']) };
    case 'left': return { html: `${W('stepped', 'step')} left ${long}`, pv: move(['A']) };
    case 'right': return { html: `${W('stepped', 'step')} right ${long}`, pv: move(['D']) };
    case 'sneak': return { html: W('crouched or stood up', 'sneak'), pv: [{ icon: 'arrow-down' }] };
    case 'mine':
      if (c.face) return { html: `${W('mined the nearest', 'mine')} <b class="q">${esc(c.face)}</b>`, pv: [{ icon: 'pickaxe' }] };
      return { html: c.auto ? W('mined a block', 'mine') : `${W('mined', 'mine')} ${long}`, pv: [{ icon: 'pickaxe' }] };
    case 'hit': return { html: c.count > 1 ? `${W('hit', 'hit')} <b class="q">${c.count}</b> times` : W('hit', 'hit'), pv: [{ icon: 'sword' }] };
    case 'use': return c.ms ? { html: `${W('used the item', 'use')} ${long}`, pv: [{ icon: 'hand' }] } : { html: W('used the item', 'use'), pv: [{ icon: 'hand' }] };
    case 'eat': return { html: W('ate or drank', 'eat'), pv: [{ icon: 'utensils' }] };
    case 'craft': return { html: `${W('crafted', 'craft')}${c.count > 1 ? ` <b class="q">${c.count}</b>` : ''} <b class="q">${esc(c.what ?? '')}</b>`, pv: [{ icon: 'hammer' }] };
    case 'jump': return c.ms ? { html: `${W('jumped', 'jump')} ${long}`, pv: move(['Space']) } : { html: W('jumped', 'jump'), pv: [{ icon: 'arrow-big-up' }] };
    case 'swim': return { html: `${W('swam up', 'swim')} ${long}`, pv: move(['Space']) };
    case 'fly':
      if (c.way === 'up') return { html: `${W('flew up', 'fly up')} ${long}`, pv: move(['Space']) };
      if (c.way === 'down') return { html: `${W('flew down', 'fly down')} ${long}`, pv: [{ keys: ['Shift'], note: `${secs}s` }] };
      return { html: W('started or stopped flying', 'fly'), pv: [{ keys: ['Space', 'Space'] }] };
    case 'inv': return { html: W('opened the inventory', 'inventory'), pv: [{ icon: 'backpack' }] };
    case 'slot': return { html: `${W('picked slot', 'slot')} <b class="q">${c.slot ?? '?'}</b>`, pv: [{ keys: [String(c.slot ?? '?')] }] };
    case 'look': return { html: `${W('looked', 'look')} ${esc(c.way ?? '')} ${c.degrees ?? ''}°`, pv: [{ icon: LOOK_ICON[c.way] ?? 'move' }] };
    default: return null;
  }
}

export function describe(c, ctx = {}) {
  const vm = ctx.vm ?? 1;
  const at = (t) => frac(t, ctx.size);
  const pics = ctx.pics ?? NO_PICS;
  const ran = !!ctx.ran;
  const pic = (img, ic) => [{ img: img ?? null, icon: ic }];
  if (!c) return { html: 'sent a command', pv: [{ icon: 'terminal' }] };
  if (c.error && c.game) return { html: 'sent a bad command', pv: badPv(c) };
  if (c.game === 'look' && c.target && !c.error) return { html: `${W('looked at', 'look')} <b class="q">${squareName(c.target)}</b>`, pv: [{ map: [at(c.target)] }] };
  if (c.game === 'look' && c.face && !c.error) return { html: `${W('turned to', 'look')} <b class="q">${esc(c.face)}</b>`, pv: [{ icon: 'crosshair' }] };
  const slotAt = (n) => {
    const s = ctx.slots?.find((e) => e[0] === n);
    return s ? at({ x: s[1] + s[3] / 2, y: s[2] + s[3] / 2 }) : null;
  };
  if (c.game === 'mv' && !c.error) {
    const [a, b] = [slotAt(c.from), c.to == null ? null : slotAt(c.to)];
    if (c.to == null) return { html: `${W('shift-clicked slot', 'shift')} <b class="q">${c.from}</b>`, pv: [{ map: a ? [a] : [] }] };
    const what = c.count ? `<b class="q">${c.count}</b> ${W('from slot', 'from')}` : W('slot', '');
    return {
      html: `${W('moved', 'move')} ${what} <b class="q">${c.from}</b> → <b class="q">${c.to}</b>`,
      pv: a && b ? [{ map: [{ x: a.x, y: a.y, x2: b.x, y2: b.y }] }] : [{ icon: 'arrow-right-left' }],
    };
  }
  if (c.game && !c.error) {
    const g = gameLine(c);
    if (g) return g;
  }
  if (c.error) {
    if (KEYISH.has(c.verb) && !(c.verb === 'combo' && String(c.raw ?? '').includes(','))) {
      const args = String(c.raw ?? '').trim().split(/\s+/).slice(1).filter((a) => !/^\d+$/.test(a)).slice(0, 3);
      return { html: `${W('pressed')} ${args.length ? args.map(kcBad).join(PLUS) : kcBad('?')}`, pv: badPv(c) };
    }
    return { html: 'sent a bad command', pv: badPv(c) };
  }
  let cw = { click: ['clicked', ''], rclick: ['right-clicked', 'right'], dclick: ['double-clicked', 'double'] }[c.verb];
  if (cw && c.mods?.length) {
    const m = c.mods.map((k) => k.replace(/^[lr]_/, '')).join('-');
    cw = [`${m}-${cw[0]}`, m];
  }
  const map = (...marks) => [{ map: marks.every(Boolean) ? marks : [] }];
  const cursorAt = c.cursor ? at(c.cursor) : null;
  const key1 = () => (c.keys?.[0] ? kc(c.keys[0]) : kcBad('····'));
  const short1 = () => [c.keys?.[0] ? keyShort(c.keys[0]) : '?'];
  switch (c.verb) {
    case 'aim':
      return c.target?.kind === 'square'
        ? { html: `${W('aimed at', 'aim')} <b class="q">${squareName(c.target)}</b>`, pv: map(at(c.target)) }
        : { html: W('aimed', 'aim'), pv: map(at(c.target)) };
    case 'click': case 'rclick': case 'dclick':
      if (!c.target) return { html: W(`${cw[0]} at their pointer`, cw[1] || 'click'), pv: map(cursorAt ?? ctx.pointer) };
      if (c.target.kind === 'square') return { html: `${W(`${cw[0]} square`, cw[1])} <b class="q">${squareName(c.target)}</b>`, pv: map(at(c.target)) };
      if (c.target.kind === 'slot') return { html: `${W(`${cw[0]} slot`, cw[1] || 'click')} <b class="q">${c.target.n}</b>`, pv: map(slotAt(c.target.n)) };
      return { html: W(cw[0], cw[1] || 'click'), pv: map(at(c.target)) };
    case 'hover':
      if (c.target?.kind === 'slot') return { html: `${W('pointed at slot', 'point')} <b class="q">${c.target.n}</b>`, pv: map(slotAt(c.target.n)) };
      return c.target?.kind === 'square'
        ? { html: `${W('moved to', 'move')} <b class="q">${squareName(c.target)}</b>`, pv: map(at(c.target)) }
        : { html: W('moved the pointer', 'move'), pv: map(at(c.target)) };
    case 'drag': {
      if (c.target?.kind === 'slot') {
        const [a, b] = [slotAt(c.target.n), slotAt(c.target2?.n)];
        return { html: `${W('dragged over slots', 'drag')} <b class="q">${c.target.n}</b> → <b class="q">${c.target2?.n}</b>`, pv: [{ map: a && b ? [{ x: a.x, y: a.y, x2: b.x, y2: b.y }] : [] }] };
      }
      const a = at(c.target);
      const b = at(c.target2);
      return { html: W('dragged', 'drag'), pv: [{ map: a && b ? [{ x: a.x, y: a.y, x2: b.x, y2: b.y }] : [] }] };
    }
    case 'move': return { html: W('nudged the mouse', 'nudge'), pv: [{ icon: 'move' }] };
    case 'scroll': {
      const dir = c.count < 0 ? 'up' : 'down';
      const mark = { icon: c.count < 0 ? 'chevrons-up' : 'chevrons-down' };
      if (c.target) {
        const where = c.target.kind === 'square' ? ` ${W('on square', 'on')} <b class="q">${squareName(c.target)}</b>` : '';
        return { html: `${W('scrolled')} ${dir}${where}`, pv: [...map(at(c.target)), mark] };
      }
      return { html: `${W('scrolled')} ${dir}`, pv: [mark] };
    }
    case 'key': return { html: `${W('pressed')} ${key1()}`, pv: [{ keys: short1() }] };
    case 'combo': {
      if (c.steps) {
        const parts = c.steps.map((s) => describe(s, { ...ctx, pointer: cursorAt }));
        return { html: parts.map((p) => p.html).join(`<span class="then">${icon('chevron-right')}</span>`), pv: parts.flatMap((p) => p.pv) };
      }
      return { html: `${W('pressed')} ${(c.keys ?? []).map(kc).join(PLUS) || kcBad('····')}`, pv: [{ keys: (c.keys ?? []).map(keyShort) }] };
    }
    case 'repeat': return { html: `${W('pressed')} ${key1()} ${W(`${c.count} times`, `×${c.count}`)}`, pv: [{ keys: short1(), note: `×${c.count}` }] };
    case 'hold': {
      const secs = ((c.ms ?? 0) / 1000).toFixed(1);
      return { html: `${W('held')} ${key1()} ${W(`for ${secs} s`, `${secs} s`)}`, pv: [{ keys: short1(), note: `${secs}s` }] };
    }
    case 'type': return { html: `${W('typed')} <span class="q">“${esc(c.text ?? '····')}”</span>`, pv: [{ text: c.text ?? '····' }] };
    case 'send': return { html: `${W('typed')} <span class="q">“${esc(c.text ?? '····')}”</span> ${W('+ Enter', '+ ↵')}`, pv: [{ text: c.text ?? '····', enter: true }] };
    case 'clear': return { html: W('cleared the line', 'clear'), pv: [{ icon: 'eraser' }] };
    case 'press': return { html: `${W('pressed')} <span class="ubtn">${esc(c.label)}</span>`, pv: [{ btn: c.label ?? '' }] };
    case 'revert': return { html: `${ran ? 'went' : 'wants'} ${c.back} min back`, pv: pic(pics.revert(c.back), 'history') };
    case 'unrevert': return { html: ran ? 'undid the last change' : 'wants an undo', pv: pic(pics.undo(), 'undo-2') };
    case 'reset': return { html: `${ran ? 'reset' : 'wants to reset'} VM${vm}`, pv: pic(pics.base(), 'rotate-ccw') };
    case 'reboot': return { html: `${ran ? 'restarted' : 'wants to restart'} VM${vm}`, pv: [{ icon: 'power' }] };
    case 'os': return { html: `${ran ? 'put' : 'wants'} <b class="q">${esc(osShort(c.os))}</b> on VM${vm}`, pv: pic(pics.system(c.os), 'monitor') };
    case 'spawn': return { html: `opened <b class="q">${esc(osShort(c.os))}</b> on VM2`, pv: pic(pics.system(c.os), 'monitor') };
    case 'close': {
      const n = c.number ?? c.vm ?? 2;
      return { html: `${ran ? 'closed' : 'wants to close'} VM${n}`, pv: [{ icon: 'panel-right-close' }] };
    }
    case 'save': return { html: `${ran ? 'bookmarked' : 'wants to bookmark'} <b class="q">${esc(c.name)}</b>`, pv: pic(ctx.live?.() ?? pics.saved(c.name) ?? pics.latest(), 'bookmark') };
    case 'load': return { html: `${ran ? 'loaded' : 'wants to load'} <b class="q">${esc(c.name)}</b>`, pv: pic(pics.bookmark(c.name), 'bookmark') };
    case 'report': return { html: `reported <b class="q">${esc(c.query)}</b>`, pv: [{ icon: 'flag' }] };
    case 'join': return ctx.opened
      ? { html: `opened <b class="q">${esc(osShort(ctx.opened))}</b> on VM${c.number}`, pv: pic(pics.system(ctx.opened), 'monitor') }
      : { html: `joins VM${c.number}`, pv: [{ vms: c.number }] };
    case 'keys': return { html: 'asked for the keys', pv: [{ icon: 'keyboard' }] };
    case 'grid': return { html: ctx.gridWasOn ? W('hid the grid', 'grid') : W('showed the grid', 'grid'), pv: [{ grid: true }] };
    case 'pass': return { html: `passed vote #${c.number}`, pv: [{ icon: 'vote' }] };
    case 'veto': return { html: `vetoed vote #${c.number}`, pv: [{ icon: 'ban' }] };
    case 'brb': return { html: 'wants a break', pv: [{ icon: 'coffee' }] };
    case 'cinema': return { html: 'wants cinema', pv: [{ icon: 'film' }] };
    default: return { html: 'sent a command', pv: [{ icon: 'terminal' }] };
  }
}

export function systemPv(it, kind, pics = NO_PICS, live = null) {
  const t = String(it?.text ?? '');
  const pic = (img, ic) => [{ img: img ?? null, icon: ic }];
  const failed = /^VM\d · (\w+) failed$/.exec(t);
  if (failed) return [{ icon: FAILED_ICON[failed[1]] ?? 'x', bad: true }];
  switch (kind) {
    case 'bad': return [{ icon: 'timer' }];
    case 'host': return pic(live?.(), 'lock');
    case 'back': return pic(live?.(), 'lock-open');
    case 'held': case 'free': return [{ icon: 'gamepad-2' }];
    case 'rewind': {
      const n = /^VM\d back (\d+) min/.exec(t);
      return pic(n ? pics.revert(Number(n[1])) : / base$/.test(t) ? pics.base() : null, 'history');
    }
    case 'unrevert': return pic(pics.undo(), 'undo-2');
    case 'switch': {
      const os = osOfLine(t);
      return pic(os ? pics.system(os) : null, 'monitor');
    }
    case 'save': case 'load': {
      const name = /^VM\d (?:bookmarked · |→ )([^ ·]+)/.exec(t)?.[1];
      return pic(name ? pics.bookmark(name) : null, 'bookmark');
    }
    case 'restart': return / reset( ·|$)/.test(t) ? pic(pics.base(), 'rotate-ccw') : [{ icon: 'power' }];
    case 'close': return [{ vms: 1 }];
    default: return [{ icon: 'info' }];
  }
}
const FAILED_ICON = { start: 'monitor', switch: 'monitor', close: 'panel-right-close', reset: 'rotate-ccw', restart: 'power', revert: 'history', undo: 'undo-2', bookmark: 'bookmark', load: 'bookmark' };

const T = { keyMs: 50, charMs: 40, clickMs: 500, dragMs: 1500, pressMs: 1300, moveMs: 450, scrollMs: 400 };
export function estimateMs(c) {
  if (!c) return 1000;
  switch (c.verb) {
    case 'key': return T.keyMs;
    case 'repeat': return (c.count ?? 1) * T.keyMs;
    case 'hold': return c.ms ?? 500;
    case 'combo': return c.steps ? c.steps.reduce((a, s) => a + estimateMs(s), 0) : T.keyMs;
    case 'type': return [...(c.text ?? '')].length * T.charMs;
    case 'send': return [...(c.text ?? '')].length * T.charMs + T.keyMs;
    case 'clear': return T.keyMs * 3;
    case 'click': case 'rclick': case 'dclick': return T.clickMs;
    case 'drag': return T.dragMs;
    case 'move': case 'hover': return c.face ? T.moveMs * 2 : T.moveMs;
    case 'mv': return T.clickMs * 3 + (c.count ?? 0) * 120;
    case 'scroll': return T.scrollMs;
    case 'press': return T.pressMs;
    default: return 1000;
  }
}

export function statusOf(it) {
  const d = it.detail ?? '';
  switch (it.state) {
    case 'ok': return { cls: 'ok', icon: 'check', text: d };
    case 'adjusted': return { cls: 'adj', icon: 'check', text: d };
    case 'failed': return { cls: 'bad', icon: 'x', text: d };
    case 'waiting': return { cls: 'wait', icon: 'clock', text: d };
    case 'paused': return { cls: 'wait', icon: 'pause', text: d };
    case 'running': return { cls: 'run', icon: 'loader-circle', text: d || 'running' };
    case 'vote': return { cls: 'vote', icon: 'vote', text: d };
    default: return { cls: '', icon: '', text: d };
  }
}

export const FINAL = new Set(['ok', 'adjusted', 'failed', 'vote']);

export function groupKey(it) {
  if (it.kind !== 'line' || it.born !== it.state) return null;
  if (it.state === 'failed') return `bad:${String(it.detail).replace(/\d+/g, '#')}`;
  if (it.state === 'ok' && !it.detail && ['aim', 'move'].includes(it.command?.verb)) return `ok:${it.command.verb}`;
  return null;
}
const GROUP_MS = 8000;
export function joinsRow(row, it) {
  if (!row || row.head.kind !== 'line' || it.kind !== 'line') return false;
  const k = groupKey(it);
  return !!k && k === groupKey(row.head) && it.who === row.head.who && it.vm === row.head.vm
    && it.at - row.items[row.items.length - 1].at < GROUP_MS;
}
export function foldsInto(sys, line) {
  const c = line?.command;
  if (sys?.kind !== 'system' || line?.kind !== 'line' || line.state !== 'ok' || !c || c.error) return false;
  if (Math.abs(sys.seq - line.seq) > 2 || Math.abs(sys.at - line.at) > 3000) return false;
  const vm = c.verb === 'spawn' ? 2 : c.verb === 'join' ? c.number : line.vm;
  const t = String(sys.text);
  const name = String(c.name ?? '');
  switch (c.verb) {
    case 'revert': return t.startsWith(`VM${vm} back `);
    case 'unrevert': return t === `VM${vm} undone`;
    case 'reset': return t === `VM${vm} reset` || t === `VM${vm} back to base`;
    case 'reboot': return t.startsWith(`VM${vm} restart`);
    case 'os': case 'spawn': case 'join': return t.startsWith(`VM${vm} → `);
    case 'close': return t.startsWith(`VM${c.number ?? c.vm ?? 2} clos`);
    case 'save': return t === `VM${vm} bookmarked · ${name}` || t.startsWith(`VM${vm} bookmarked · ${name} `);
    case 'load': return t === `VM${vm} → ${name}`;
    default: return false;
  }
}
export function foldMap(items) {
  const out = new Map();
  items.forEach((it, i) => {
    if (it.kind !== 'system') return;
    const line = [items[i - 1], items[i + 1]].find((l) => foldsInto(it, l));
    if (line && !out.has(line.key)) out.set(line.key, it);
  });
  return out;
}

export function foldedKeys(items) {
  const out = new Set();
  items.forEach((it, i) => {
    if (it.kind === 'system' && [items[i - 1], items[i + 1]].some((l) => foldsInto(it, l))) out.add(it.key);
  });
  return out;
}

export function groupRows(items) {
  const rows = [];
  const folded = foldedKeys(items);
  for (const it of items) {
    if (folded.has(it.key)) continue;
    const last = rows[rows.length - 1];
    if (joinsRow(last, it)) last.items.push(it);
    else rows.push({ head: it, items: [it] });
  }
  return rows;
}

export function ageLabel(at, now) {
  const minutes = Math.max(1, Math.round((now - at) / 60_000));
  return minutes < 60 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
}

const MIN = 60_000;
export function pickRevert(times, now, minutes) {
  const past = times.filter((t) => t <= now);
  if (!past.length) return null;
  const oldest = Math.min(...past);
  if (minutes * MIN > now - oldest + MIN / 2) return null;
  const target = now - minutes * MIN;
  let best = past[0];
  for (const t of past) if (Math.abs(t - target) < Math.abs(best - target) || (Math.abs(t - target) === Math.abs(best - target) && t < best)) best = t;
  return best;
}

export function awayLabel(since, now) {
  const m = Number.isFinite(since) ? Math.floor((now - since) / MIN) : 0;
  if (m < 1) return '';
  return m < 60 ? `away ${m} min` : `away ${Math.floor(m / 60)} h${m % 60 ? ` ${m % 60} min` : ''}`;
}

export function revertLabels(times, now) {
  const past = times.filter((t) => t <= now);
  const out = new Map();
  if (!past.length) return out;
  const maxN = Math.min(1500, Math.floor((now - Math.min(...past) + MIN / 2) / MIN));
  const by = new Map();
  for (let n = 1; n <= maxN; n++) {
    const t = pickRevert(past, now, n);
    if (t !== null) by.set(t, [...(by.get(t) ?? []), n]);
  }
  const picked = new Map();
  for (const [t, ns] of by) {
    const age = (now - t) / MIN;
    picked.set(t, ns.reduce((a, b) => (Math.abs(b - age) < Math.abs(a - age) ? b : a)));
  }
  const hours = [...picked.values()].every((n) => n < 60 || n % 60 === 0);
  for (const [t, n] of picked) out.set(t, hours && n >= 60 ? `${n / 60}h` : `${n}m`);
  return out;
}

export const SYS_ICON = {
  bad: 'ban', rewind: 'undo-2', unrevert: 'redo-2', switch: 'arrow-left-right', save: 'bookmark', load: 'bookmark',
  host: 'lock', back: 'lock-open', held: 'pause', free: 'play', restart: 'rotate-ccw', close: 'panel-right-close', info: 'info',
};
export function systemKind(text) {
  const t = String(text);
  if (/timed out/.test(t) || /^VM\d · \w+ failed$/.test(t)) return 'bad';
  if (/^Host has VM\d/.test(t)) return 'host';
  if (/back to chat$/.test(t)) return 'back';
  if (/^Chat paused/.test(t)) return 'held';
  if (/^Chat back/.test(t)) return 'free';
  if (/^VM\d back /.test(t)) return 'rewind';
  if (/ undone$/.test(t)) return 'unrevert';
  if (/bookmarked/.test(t)) return 'save';
  if (/ (reset|restarting|restarted)( ·|$)/.test(t)) return 'restart';
  if (/^VM\d (closed|closing)( ·|$)/.test(t)) return 'close';
  const to = /^VM\d → (.+)$/.exec(t);
  if (to) return OS_LABELS.has(to[1]) ? 'switch' : 'load';
  return 'info';
}
