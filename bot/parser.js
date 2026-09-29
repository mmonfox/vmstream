import { resolveKey, nearestKey, nearestWord, MODIFIERS, KEY_SET } from './keys.js';
import { parseSquare, squareHint, squareName } from './grid.js';
import { foldName } from './names.js';
import { OS_WORD, VMS } from './machines.js';
import { listSystems, versionNumber } from '../config/systems.js';

export const INPUT = new Set(['click', 'rclick', 'dclick', 'hover', 'drag', 'scroll', 'move', 'key', 'combo', 'repeat', 'hold', 'type', 'send', 'press', 'mv', 'clear', 'craft']);
export const BIG = new Set(['revert', 'unrevert', 'reset', 'reboot', 'os', 'save', 'load', 'close']);
export const OTHER = new Set(['aim', 'join', 'yes', 'no', 'pass', 'veto', 'report', 'keys', 'install', 'brb', 'cinema', 'grid']);
export const VERBS = new Set([...INPUT, ...BIG, ...OTHER]);
const VM_MAX = VMS.length;

const WALK = { walk: ['w', 'forward'], back: ['s', 'back'], left: ['a', 'left'], right: ['d', 'right'] };
const WAY = { forward: 'walk', forwards: 'walk', back: 'back', backward: 'back', backwards: 'back', left: 'left', right: 'right' };
export const COUNTS_PER_DEGREE = 100 / 45;
export function turnMs(dx, dy) {
  const deg = Math.hypot(dx, dy) / COUNTS_PER_DEGREE;
  return deg > 0 ? Math.round(Math.min(400, 90 + deg * 1.8)) : 0;
}
export const MC_FOV_DEG = 70;
const LOOK = { left: [-1, 0], right: [1, 0], up: [0, -1], down: [0, 1] };
const LOOK_MAX = { x: 180, y: 90 };
const SECS = /^\d{1,3}(\.\d{1,2})?s?$/i;
export const GAME = new Set(['walk', 'forward', 'back', 'left', 'right', 'up', 'down', 'jump', 'swim', 'look', 'mine', 'hit', 'punch', 'sprint', 'use', 'place', 'put', 'eat', 'slot', 'inv', 'sneak', 'mv', 'craft', 'fly']);
const SAME_AS = { forward: 'walk', place: 'use', put: 'use', punch: 'hit' };
const THING = /^[a-z][a-z'_ -]{0,29}$/i;
const FILLER = new Set(['the', 'a', 'an', 'some', 'nearest', 'closest', 'near', 'nearby', 'to', 'at', 'mine', 'walk', 'look', 'find']);
function thing(a) {
  const words = a.join(' ').toLowerCase().replace(/_/g, ' ').split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < words.length - 1 && FILLER.has(words[i])) i++;
  return words.slice(i).join(' ');
}
const SLOT_N = /^\d{1,3}$/;
const STACK_MAX = 64;
const CRAFT_WHAT = /^[a-z][a-z'_ -]{0,39}$/i;
const HIT_MAX = 10;
const WALK_TO_MS = 6000;
const EAT_MS = 1750;

function holdFor(game, a, raw, cfg, defaultMs = 1000) {
  const { holdMs: max, holdMinMs: min } = cfg.limits.ceilings;
  if (a.length > 1 || (a.length && !SECS.test(a[0]))) return { error: `it takes seconds, like !${game} 2` };
  const asked = a.length ? Math.round(parseFloat(a[0]) * 1000) : defaultMs;
  const ms = Math.max(min, Math.min(max, asked));
  return { ms, notes: asked > max ? [`capped at ${max / 1000} seconds`] : [] };
}

function gameMove(game, a, raw, cfg) {
  game = SAME_AS[game] ?? game;
  const jump = (WALK[game] || game === 'sprint') && a.length > 0 && a.at(-1).toLowerCase() === 'jump';
  if (jump) a = a.slice(0, -1);
  else if ((WALK[game] || game === 'sprint') && a.length > 1 && nearestWord(a.at(-1).toLowerCase(), ['jump'], 2)) {
    return bad('hold', raw, `try !${game} ${a.slice(0, -1).join(' ')} jump`, { game });
  }
  const then = jump ? { then: ['space'], jump: true } : {};
  if (LOOK[game]) return gameMove('look', [game, ...a], raw, cfg);
  if (game === 'walk' && a.length && WAY[a[0].toLowerCase()]) {
    game = WAY[a[0].toLowerCase()];
    a = a.slice(1);
  }
  if (WALK[game]) {
    if (game === 'walk' && a.length && !SECS.test(a[0]) && THING.test(a.join(' '))) {
      return make('hold', raw, { keys: ['w'], ms: WALK_TO_MS, game, way: 'forward', to: thing(a), ...then });
    }
    const h = holdFor(game, a, raw, cfg);
    if (h.error) return bad('hold', raw, h.error, { game });
    return make('hold', raw, { keys: [WALK[game][0]], ms: h.ms, notes: h.notes, game, way: WALK[game][1], ...then });
  }
  switch (game) {
    case 'sprint': {
      const h = holdFor(game, a, raw, cfg);
      if (h.error) return bad('hold', raw, h.error, { game });
      return make('hold', raw, { keys: ['w'], with: ['l_ctrl'], ms: h.ms, notes: h.notes, game, way: 'forward', ...then });
    }
    case 'sneak': return a.length ? bad('key', raw, 'it takes nothing: !sneak', { game }) : make('key', raw, { keys: ['l_shift'], game });
    case 'mine': {
      if (!a.length) return make('hold', raw, { keys: ['mouse_left'], ms: cfg.limits.ceilings.holdMs, game, auto: true });
      if (!SECS.test(a[0]) && THING.test(a.join(' '))) return make('hold', raw, { keys: ['mouse_left'], ms: cfg.limits.ceilings.holdMs, game, auto: true, face: thing(a) });
      const h = holdFor(game, a, raw, cfg);
      if (h.error) return bad('hold', raw, h.error, { game });
      return make('hold', raw, { keys: ['mouse_left'], ms: h.ms, notes: h.notes, game });
    }
    case 'hit': {
      const n = a.length ? toInt(a[0]) : 1;
      if (a.length > 1 || !(n >= 1)) return bad('repeat', raw, 'it takes a count, like !hit 3', { game });
      return make('repeat', raw, { keys: ['mouse_left'], count: Math.min(n, HIT_MAX), game, notes: n > HIT_MAX ? [`capped at ${HIT_MAX} hits`] : [] });
    }
    case 'mv': {
      const [from, to, n] = a.map((x) => (SLOT_N.test(x) ? Number(x) : NaN));
      if (!a.length || a.length > 3 || [from, to, n].slice(0, a.length).some((x) => !(x >= 1))) return bad('mv', raw, 'like !mv 12 3, or !mv 12 3 16 for 16 of them', { game });
      if (to === from) return bad('mv', raw, 'that is the same slot', { game });
      const count = a.length === 3 ? Math.min(n, STACK_MAX) : null;
      return make('mv', raw, { from, to: to ?? null, count, game, notes: n > STACK_MAX ? [`a stack is at most ${STACK_MAX}`] : [] });
    }
    case 'craft': {
      const n = a.length > 1 && SLOT_N.test(a.at(-1)) ? Number(a.at(-1)) : null;
      const what = (n == null ? a : a.slice(0, -1)).join(' ').toLowerCase().replace(/_/g, ' ');
      if (!CRAFT_WHAT.test(what)) return bad('craft', raw, 'like !craft oak planks, or !craft stick 4', { game });
      if (n != null && n < 1) return bad('craft', raw, 'like !craft stick 4', { game });
      return make('craft', raw, { what, count: n == null ? null : Math.min(n, STACK_MAX), game, notes: n > STACK_MAX ? [`at most ${STACK_MAX}`] : [] });
    }
    case 'use': {
      if (!a.length) return make('key', raw, { keys: ['mouse_right'], game });
      const h = holdFor(game, a, raw, cfg);
      return h.error ? bad('hold', raw, h.error, { game }) : make('hold', raw, { keys: ['mouse_right'], ms: h.ms, notes: h.notes, game });
    }
    case 'eat': return a.length ? bad('hold', raw, 'it takes nothing: !eat', { game }) : make('hold', raw, { keys: ['mouse_right'], ms: EAT_MS, game });
    case 'jump': case 'swim': {
      if (!a.length && game === 'jump') return make('key', raw, { keys: ['space'], game });
      const h = holdFor(game, a, raw, cfg, 2000);
      return h.error ? bad('hold', raw, h.error, { game }) : make('hold', raw, { keys: ['space'], ms: h.ms, notes: h.notes, game });
    }
    case 'inv': return a.length ? bad('key', raw, 'it takes nothing: !inv', { game }) : make('key', raw, { keys: ['e'], game });
    case 'fly': {
      if (!a.length) return make('key', raw, { keys: ['space'], game });
      const way = a[0].toLowerCase();
      if (way !== 'up' && way !== 'down') return bad('key', raw, 'like !fly, !fly up 2 or !fly down 2', { game });
      const h = holdFor(`fly ${way}`, a.slice(1), raw, cfg);
      if (h.error) return bad('hold', raw, h.error, { game });
      return way === 'up'
        ? make('hold', raw, { keys: ['space'], ms: h.ms, notes: h.notes, game, way })
        : make('key', raw, { keys: ['l_shift'], ms: h.ms, notes: h.notes, game, way });
    }
    case 'slot': {
      const n = toInt(a[0]);
      if (a.length !== 1 || !(n >= 1 && n <= 9)) return bad('key', raw, 'it takes a slot from 1 to 9, like !slot 3', { game });
      return make('key', raw, { keys: [String(n)], game, slot: n });
    }
    case 'look': {
      const sq = a.length === 1 ? parseSquare(a[0]) : null;
      if (sq) return make('move', raw, { dx: 0, dy: 0, target: sq, game, way: 'at' });
      const bare = a.length === 1 && /^-?\d{1,3}°?$/.test(a[0]) ? parseInt(a[0], 10) : NaN;
      if (bare) a = [bare < 0 ? 'left' : 'right', String(Math.abs(bare))];
      const dir = LOOK[a[0]?.toLowerCase()];
      if (!dir && a.length && THING.test(a.join(' '))) return make('move', raw, { dx: 0, dy: 0, face: thing(a), game, way: 'face' });
      if (!dir || a.length > 2) return bad('move', raw, 'like !look cow, !look C7 or !look left 90', { game });
      const deg = a.length > 1 ? toInt(a[1].replace(/°$/, '')) : 45;
      if (!(deg >= 1)) return bad('move', raw, 'it takes degrees, like !look left 90', { game });
      const max = dir[0] ? LOOK_MAX.x : LOOK_MAX.y;
      const d = Math.min(deg, max);
      const counts = Math.round(d * COUNTS_PER_DEGREE);
      return make('move', raw, { dx: dir[0] * counts, dy: dir[1] * counts, game, way: a[0].toLowerCase(), degrees: d, notes: deg > max ? [`turns stop at ${max}°`] : [] });
    }
    default: return bad(game, raw, 'not a command');
  }
}

const INT = /^-?\d{1,6}$/;
const toInt = (s) => (INT.test(s ?? '') ? Number(s) : NaN);
const linkCache = new Map();

function linkPattern(tlds) {
  const key = tlds.join('|');
  if (!linkCache.has(key)) {
    linkCache.set(key, new RegExp(String.raw`(https?:|www\.|\.(${key})\b|@\w+\.\w+)`, 'i'));
  }
  return linkCache.get(key);
}

const TEXTLIKE_KEYS = new Set(['home', 'menu', 'left', 'right', 'up', 'down']);
const INVISIBLE = /[\u{E0000}-\u{E007F}\u200B-\u200D\u2060\uFEFF\u034F\u180E\u00AD]/gu;
const bare = (verb, a, raw) => (a.length ? bad(verb, raw, `it takes nothing: ${raw.split(/\s/)[0]}`) : make(verb, raw));
const make = (verb, raw, fields = {}) => Object.freeze({ verb, raw, notes: [], ...fields });
const bad = (verb, raw, error, fields = {}) => make(verb, raw, { ...fields, error });

function snapshotLabel(name) {
  if (/^\d+[mh]?$/.test(name)) return `!revert ${/\d$/.test(name) ? `${name}m` : name}`;
  if (name === 'base') return '!revert base';
  if (name === 'undo') return '!undo';
  return null;
}

export function parse(message, cfg, ctx = {}) {
  const found = [];
  let cur = null;
  let at = 0;
  for (const token of glued(String(message).replace(INVISIBLE, '').trim().split(/\s+/), cfg)) {
    if (/^![a-z][a-z0-9]*$/i.test(token)) {
      cur = { word: token.slice(1), args: [], raw: token, first: at === 0 };
      found.push(cur);
    } else if (cur && token) {
      cur.args.push(token);
      cur.raw += ` ${token}`;
    }
    at++;
  }
  return found.flatMap((c) => (joinThen(c, cfg) ?? [c]).map((x) => ({ ...x, first: c.first })))
    .map((c) => ({ cmd: parseOne(c.word, c.args, c.raw, cfg, ctx), first: c.first }))
    .filter(({ cmd, first }) => first || !cmd.error)
    .map(({ cmd }) => cmd);
}

function glued(tokens, cfg) {
  const known = (w) => {
    const v = w.toLowerCase();
    return VERBS.has(v) || GAME.has(v) || Object.hasOwn(cfg.aliases.verbs, v);
  };
  const out = [];
  for (const t of tokens) {
    let rest = t;
    for (let m; (m = /^(.+?)!([a-z][a-z0-9]*)(?=$|[^a-z0-9])/i.exec(rest)) && known(m[2]);) {
      out.push(m[1]);
      rest = rest.slice(m[1].length);
    }
    out.push(rest);
  }
  return out;
}

function joinThen(c, cfg) {
  const w = c.word.toLowerCase();
  if ((Object.hasOwn(cfg.aliases.verbs, w) ? cfg.aliases.verbs[w] : w) !== 'join' || !c.args.some((a) => a.includes(','))) return null;
  const all = c.args.join(' ');
  const at = all.indexOf(',');
  const head = all.slice(0, at).trim().split(/\s+/).filter(Boolean);
  const rest = all.slice(at + 1).trim().replace(/^!/, '');
  const out = [{ word: c.word, args: head, raw: [`!${c.word}`, ...head].join(' ') }];
  const [word, ...args] = rest.split(/\s+/).filter(Boolean);
  if (word) out.push({ word, args, raw: `!${rest}` });
  return out;
}

const NOT_COMMANDS = {
  spawn: 'now !join 2',
  help: 'How to play lists them all',
  commands: 'How to play lists them all',
};

export function parseOne(word, args, raw, cfg, ctx = {}) {
  const w = word.toLowerCase();
  const verb = Object.hasOwn(cfg.aliases.verbs, w) ? cfg.aliases.verbs[w] : w;
  if (Object.hasOwn(NOT_COMMANDS, verb)) return bad(w, raw, NOT_COMMANDS[verb]);
  if (GAME.has(verb)) return gameMove(verb, args, raw, cfg);
  if (!VERBS.has(verb)) {
    if (Object.hasOwn(cfg.aliases.os, w) && !/^\d+$/.test(w)) return PARSERS.os('os', [w], raw, cfg, ctx);
    const glued = /^k(.+)$/i.exec(w);
    const key = glued ? resolveKey(glued[1], cfg.aliases.keys) : null;
    if (key) return bad(w, raw, `not a command · try !k ${glued[1].toLowerCase()}`);
    if (w === 'respawn') return bad(w, raw, 'not a command · try !p respawn');
    const near = nearestWord(w, [...VERBS, ...GAME], 2);
    return bad(w, raw, `not a command${near ? ` · try !${near}` : ''}`);
  }
  return PARSERS[verb](verb, args, raw, cfg, ctx);
}

function pickOs(systems) {
  const can = listSystems().filter((s) => !systems || systems.includes(s.id));
  const words = [...can.filter((s) => s.kind === 'game'), ...can.filter((s) => s.kind !== 'game')].map((s) => s.word);
  if (!words.length) return 'no systems here yet';
  return `pick ${words.length > 1 ? `${words.slice(0, -1).join(', ')} or ${words.at(-1)}` : words[0]}`;
}

function readTargets(args, n) {
  const list = [];
  const renames = [];
  let i = 0;
  while (list.length < n) {
    const token = args[i];
    if (token === undefined) return { error: null };
    const square = parseSquare(token);
    if (square) {
      list.push(square);
      if (/^\d/.test(token)) renames.push([token, squareName(square)]);
      i += 1;
      continue;
    }
    const x = toInt(token);
    const y = toInt(args[i + 1]);
    if (Number.isInteger(x) && Number.isInteger(y)) { list.push({ kind: 'point', x, y }); i += 2; continue; }
    return { error: squareHint(token) };
  }
  return { list, renames };
}

function withNames(raw, renames) {
  let out = raw;
  for (const [from, to] of renames) out = out.replace(new RegExp(`(^|\\s)${from.replace('.', '\\.')}(?=\\s|$)`), `$1${to}`);
  return out;
}

function readKeys(names, cfg) {
  const keys = [];
  const notes = [];
  let hintKey = null;
  for (const name of names) {
    let key = resolveKey(name, cfg.aliases.keys);
    if (!key) {
      const near = nearestKey(name, cfg.aliases.keys);
      if (near && near.distance <= 1 && name.length > 2) {
        key = near.key;
        notes.push(`read '${name}' as ${near.key}`);
        hintKey = near.key;
      } else {
        const hint = near && near.distance <= 2 ? near.key : null;
        return { error: `'${name}' isn't a key${hint ? `. Try ${hint}` : ''}`, hintKey: hint };
      }
    }
    keys.push(key);
  }
  return { keys, notes, hintKey };
}

function chord(verb, names, raw, cfg) {
  if (!names.length) return bad(verb, raw, 'it needs a key name');
  const r = readKeys(names, cfg);
  if (r.error) return bad(verb, raw, r.error, { hintKey: r.hintKey });
  return make(verb, raw, { keys: r.keys, notes: r.notes, hintKey: r.hintKey });
}

function oneTarget(verb, args, raw) {
  const r = readTargets(args, 1);
  if (!r.list) return bad(verb, raw, r.error ?? 'it needs x y, or a square like C7 or C7.5');
  return make(verb, withNames(raw, r.renames), { target: r.list[0] });
}

function joinPlus(a, keys) {
  const out = [];
  for (const [i, w] of a.entries()) {
    const prev = out.at(-1);
    if (prev != null && ((w === '+' && i + 1 < a.length) || (w.length > 1 && w.startsWith('+') && !resolveKey(w, keys)))) out[out.length - 1] += w;
    else if (prev != null && prev.length > 1 && prev.endsWith('+') && !resolveKey(prev, keys)) out[out.length - 1] += w;
    else out.push(w);
  }
  return out;
}

function plusKeys(words, keys) {
  return joinPlus(words, keys).flatMap((w) => (resolveKey(w, keys) || !w.includes('+') ? [w] : w.split('+').filter(Boolean)));
}

function combo(verb, args, raw, cfg) {
  if (!args.length) return bad(verb, raw, 'it needs keys, like !combo ctrl s');
  const joined = args.join(' ');
  const ks = plusKeys(args, cfg.aliases.keys);
  if (!joined.includes(',') && ks.every((a) => resolveKey(a, cfg.aliases.keys))) return chord(verb, ks, raw, cfg);

  const max = cfg.limits.ceilings.comboSteps;
  let parts = joined.split(',').map((p) => p.trim()).filter(Boolean);
  const notes = [];
  if (parts.length > max) {
    parts = parts.slice(0, max);
    notes.push(`only the first ${max} steps`);
  }
  const steps = [];
  for (const [i, part] of parts.entries()) {
    const [first, ...rest] = part.split(/\s+/);
    const w = first.toLowerCase();
    const v = Object.hasOwn(cfg.aliases.verbs, w) ? cfg.aliases.verbs[w] : w;
    if (v === 'combo') return bad(verb, raw, "a combo can't hold another combo");
    const step = INPUT.has(v) || (GAME.has(v) && !LOOK[v]) ? parseOne(first, rest, part, cfg) : chord('combo', plusKeys(part.split(/\s+/), cfg.aliases.keys), part, cfg);
    if (step.error) return bad(verb, raw, `step ${i + 1}: ${step.error}`, { hintKey: step.hintKey });
    steps.push(step);
  }
  if (steps.length === 1 && steps[0].verb === 'combo') return make(verb, raw, { ...steps[0], raw, notes: [...notes, ...steps[0].notes] });
  const hintKey = steps.find((s) => s.hintKey)?.hintKey ?? null;
  let shown = raw;
  for (const [i, step] of steps.entries()) if (step.raw !== parts[i]) shown = shown.replace(parts[i], step.raw);
  return make(verb, shown, { steps, notes: [...notes, ...steps.flatMap((s) => s.notes)], hintKey });
}

const PARSERS = {
  aim: (verb, a, raw) => oneTarget(verb, a, raw),
  click(verb, a, raw, cfg) {
    const mods = [];
    while (a.length && mods.length < 2) {
      const k = resolveKey(a[0], cfg.aliases.keys);
      if (!k || !MODIFIERS.has(k) || mods.includes(k)) break;
      mods.push(k);
      a = a.slice(1);
    }
    const c = a.length === 1 && SLOT_N.test(a[0]) ? make(verb, raw, { target: { kind: 'slot', n: Number(a[0]) } })
      : a.length ? oneTarget(verb, a, raw) : make(verb, raw, { target: null });
    return mods.length && !c.error ? make(verb, c.raw, { ...c, mods }) : c;
  },
  rclick: (verb, a, raw, cfg) => PARSERS.click(verb, a, raw, cfg),
  dclick: (verb, a, raw, cfg) => PARSERS.click(verb, a, raw, cfg),
  hover: (verb, a, raw) => (a.length === 1 && SLOT_N.test(a[0]) ? make(verb, raw, { target: { kind: 'slot', n: Number(a[0]) } }) : oneTarget(verb, a, raw)),

  drag(verb, a, raw) {
    if (a.length === 2 && a.every((x) => SLOT_N.test(x))) return make(verb, raw, { target: { kind: 'slot', n: Number(a[0]) }, target2: { kind: 'slot', n: Number(a[1]) } });
    const r = readTargets(a, 2);
    if (!r.list) return bad(verb, raw, r.error ?? 'it needs two places, like C7 F9 or x y x y');
    return make(verb, withNames(raw, r.renames), { target: r.list[0], target2: r.list[1] });
  },

  move(verb, a, raw, cfg) {
    const dx = toInt(a[0]);
    const dy = toInt(a[1]);
    if (!Number.isInteger(dx) || !Number.isInteger(dy)) return bad(verb, raw, 'it needs two numbers, dx and dy');
    const max = cfg.limits.ceilings.movePx;
    const cx = Math.max(-max, Math.min(max, dx));
    const cy = Math.max(-max, Math.min(max, dy));
    return make(verb, raw, { dx: cx, dy: cy, notes: cx !== dx || cy !== dy ? [`nudges stop at ${max} px`] : [] });
  },

  scroll(verb, a, raw, cfg) {
    const { scrollDefault, scrollNotches: max } = cfg.limits.ceilings;
    const square = a.length ? parseSquare(a[0]) : null;
    let shown = raw;
    if (square) {
      if (/^\d/.test(a[0])) shown = withNames(raw, [[a[0], squareName(square)]]);
      a = a.slice(1);
    }
    const dir = { up: -1, down: 1 }[a[0]?.toLowerCase()];
    if (dir) a = a.slice(1);
    const n = a.length ? toInt(a[0]) : scrollDefault;
    if (!Number.isInteger(n) || a.length > 1 || (dir && n < 0)) return bad(verb, raw, 'it needs a number, like !scroll -3 or !scroll up 3');
    const c = Math.max(-max, Math.min(max, dir ? dir * n : n));
    return make(verb, shown, { count: c, target: square, notes: Math.abs(c) !== Math.abs(n) ? [`capped at ${max} notches`] : [] });
  },

  key(verb, a, raw, cfg) {
    a = joinPlus(a, cfg.aliases.keys);
    const parts = (a[0] ?? '').split('+').filter(Boolean);
    if (parts.length > 1) return chord('combo', parts, raw, cfg);
    const first = resolveKey(a[0] ?? '', cfg.aliases.keys);
    if (a.length === 2 && first && !MODIFIERS.has(first) && /^\d{1,6}$/.test(a[1]) && Number(a[1]) >= 1) return PARSERS.repeat('repeat', a, raw, cfg);
    if (a.length > 1 && a.every((k) => resolveKey(k, cfg.aliases.keys))) return chord('combo', a, raw, cfg);
    return chord(verb, a.slice(0, 1), raw, cfg);
  },
  combo,

  repeat(verb, a, raw, cfg) {
    const c = { click: 'c', rclick: 'rc', rc: 'rc', dclick: 'dc', dc: 'dc' }[(a[0] ?? '').toLowerCase()];
    if (c) {
      return bad(verb, raw, `!repeat is for keys · clicks: !combo ${Array(Math.min(Math.max(toInt(a[1]) || 3, 2), 6)).fill(c).join(', ')}`);
    }
    const k = chord(verb, a.slice(0, 1), raw, cfg);
    if (k.error) return k;
    const n = toInt(a[1]);
    if (!(n >= 1)) return bad(verb, raw, 'it needs a count, like !repeat a 5');
    const max = cfg.limits.ceilings.repeatPresses;
    const notes = n > max ? [...k.notes, `capped at ${max} presses`] : k.notes;
    return make(verb, raw, { ...k, count: Math.min(n, max), notes });
  },

  hold(verb, a, raw, cfg) {
    const k = chord(verb, a.slice(0, 1), raw, cfg);
    if (k.error) return k;
    const { holdMs: max, holdMinMs: min, holdDefaultMs } = cfg.limits.ceilings;
    const asked = a.length > 1 ? toInt(a[1]) : holdDefaultMs;
    if (!Number.isInteger(asked)) return bad(verb, raw, 'it needs milliseconds, like !hold w 800');
    const ms = Math.max(min, Math.min(max, asked));
    const notes = asked > max ? [...k.notes, `capped at ${max / 1000} seconds`] : k.notes;
    return make(verb, raw, { ...k, ms, notes });
  },

  type(verb, a, raw, cfg) {
    let text = a.join(' ');
    if (!text) return bad(verb, raw, 'there was no text');
    if (linkPattern(cfg.limits.words.linkTlds).test(text.normalize('NFKD'))) return bad(verb, raw, 'links and emails are blocked');
    const max = cfg.limits.ceilings.textChars;
    const chars = [...text];
    const notes = [];
    if (chars.length > max) {
      text = chars.slice(0, max).join('');
      notes.push(`cut to ${max} characters`);
    }
    const alone = text.trim().toLowerCase();
    if (alone.length > 1 && KEY_SET.has(alone) && !TEXTLIKE_KEYS.has(alone)) notes.push(`typed as letters · the key is !k ${alone}`);
    return make(verb, raw, { text, notes });
  },
  send: (verb, a, raw, cfg) => PARSERS.type(verb, a, raw, cfg),
  grid: (verb, a, raw) => bare(verb, a, raw),
  clear: (verb, a, raw) => (a.length ? bad(verb, raw, 'it takes nothing: !clear') : make(verb, raw, {})),

  press(verb, a, raw) {
    const label = a.join(' ').replace(/^["'`“”‘’«»]+|["'`“”‘’«»]+$/g, '').trim();
    return label ? make(verb, raw, { label }) : bad(verb, raw, 'it needs a button name, like !p Save');
  },

  install: (verb, a, raw) => bad(verb, raw, 'no !install · open !p Apps'),

  revert(verb, a, raw, cfg) {
    if (!a.length) return make(verb, raw, { back: cfg.limits.snapshots.revertDefaultMinutes });
    if (/^base$/i.test(a[0])) return PARSERS.reset('reset', a.slice(1), raw, cfg);
    const m = /^(\d{1,4})(m|min|h)?$/i.exec(a[0]);
    if (!m || Number(m[1]) < 1) return bad(verb, raw, 'it needs how far back, like !revert 3m');
    return make(verb, raw, { back: Number(m[1]) * (m[2]?.toLowerCase() === 'h' ? 60 : 1) });
  },
  unrevert: (verb, a, raw) => bare(verb, a, raw),
  reset: (verb, a, raw) => bare(verb, a, raw),
  reboot: (verb, a, raw) => bare(verb, a, raw),
  close(verb, a, raw) {
    const n = toInt(a[0]);
    return n >= 1 && n <= VM_MAX ? make(verb, raw, { number: n }) : bad(verb, raw, 'it names the VM, like !close 2');
  },

  os(verb, a, raw, cfg, ctx) {
    const all = a.join('').toLowerCase().replace(/[-_.]/g, '');
    const w = [(a[0] ?? '').toLowerCase(), all, all.replace(/^(windows|win)/, '')].find((t) => t && Object.hasOwn(cfg.aliases.os, t));
    const os = w ? cfg.aliases.os[w] : null;
    if (os) return make(verb, raw, { os });
    for (const [re, name, family] of [[/^win(dows)?$/, 'Windows', 'windows'], [/^linux$/, 'Linux', 'linux'], [/^android$/, 'Android', 'android']]) {
      const have = listSystems().filter((s) => s.family === family && (!ctx?.systems || ctx.systems.includes(s.id)))
        .sort((x, y) => versionNumber(y.version) - versionNumber(x.version)).map((s) => s.id);
      if (re.test(all) && have.length > 1) return bad(verb, raw, `which ${name}? ${have.map((o) => `!os ${OS_WORD[o]}`).join(' or ')}`);
    }
    if (all.length >= 4) {
      const names = Object.keys(cfg.aliases.os).filter((k) => k.length >= 4 && (!ctx?.systems || ctx.systems.includes(cfg.aliases.os[k])));
      const near = nearestWord(all, names, 2);
      if (near) return bad(verb, raw, `try !os ${OS_WORD[cfg.aliases.os[near]]}`);
    }
    return bad(verb, raw, pickOs(ctx?.systems));
  },

  save(verb, a, raw, cfg) {
    const max = cfg.limits.bookmarks.nameMax;
    const name = foldName(a.join(''), 1000);
    if (!name) return bad(verb, raw, `it needs a name, like !${verb} castle`);
    if (name.length > max) return bad(verb, raw, `name too long · ${max} at most`);
    const snap = snapshotLabel(name);
    if (snap) return bad(verb, raw, verb === 'save' ? `${name} is a snapshot name · pick another` : `${name} is a snapshot · ${snap}`);
    return make(verb, raw, { name });
  },
  load: (verb, a, raw, cfg) => PARSERS.save(verb, a, raw, cfg),

  yes(verb, a, raw) {
    const n = toInt(a[0]?.replace(/^#/, ''));
    return n >= 0 ? make(verb, raw, { number: n }) : bad(verb, raw, `it needs the vote number, like !${verb} 145`);
  },
  no: (verb, a, raw) => PARSERS.yes(verb, a, raw),
  pass: (verb, a, raw) => PARSERS.yes(verb, a, raw),
  veto: (verb, a, raw) => PARSERS.yes(verb, a, raw),

  report(verb, a, raw) {
    const query = a.join(' ').replace(/^@/, '');
    return query ? make(verb, raw, { query }) : bad(verb, raw, 'it needs a name');
  },

  join(verb, a, raw) {
    const n = toInt(a[0]);
    return n >= 1 && n <= VM_MAX ? make(verb, raw, { number: n }) : bad(verb, raw, `pick 1 to ${VM_MAX}`);
  },


  brb(verb, a, raw) {
    const w = (a[0] ?? '').toLowerCase();
    if (!w) return make(verb, raw, { on: null });
    if (w === 'on' || w === 'off') return make(verb, raw, { on: w === 'on' });
    return bad(verb, raw, `!${verb} on its own, or !${verb} on or off`);
  },
  cinema: (verb, a, raw) => PARSERS.brb(verb, a, raw),

  keys: (verb, a, raw) => bare(verb, a, raw),
};
