import { systemOf, versionNumber } from '../config/systems.js';

const MIN = 60_000;
const HOUR = 60 * MIN;
const ZONE = Intl.DateTimeFormat().resolvedOptions().timeZone;
const SYS32_MS = 10 * MIN;

const typed = (cmd) => (cmd && (cmd.verb === 'type' || cmd.verb === 'send') ? String(cmd.text ?? '') : '');
const keysOf = (cmd) => (cmd?.keys ?? []).map((k) => String(k).toLowerCase());
const hasKeys = (cmd, ...want) => { const k = keysOf(cmd); return want.every((w) => k.some((x) => x === w || x.endsWith(`_${w}`))); };
const ok = (e) => e.state === 'ok' || e.state === 'adjusted';
const game = (e, g) => e.cmd?.game === g && ok(e);
const said = (e, re) => re.test(`${e.cmd?.label ?? ''}`);

const FEATS = [
  { id: 'first', title: 'Press Start', on: 'cmd', test: (e) => e.state !== 'failed' },
  { id: 'hello', title: 'Hello, World', on: 'cmd', test: (e) => /hello,?\s+world/i.test(typed(e.cmd)) },
  { id: 'altf4', title: 'Have You Tried Alt+F4', on: 'cmd', test: (e) => hasKeys(e.cmd, 'alt', 'f4') },
  { id: 'cad', title: 'Three-Finger Salute', on: 'cmd', test: (e) => hasKeys(e.cmd, 'ctrl', 'alt', 'del') },
  { id: 'sys32try', title: 'Tried to Delete System32', on: 'cmd', test: (e) => /system32/i.test(typed(e.cmd)) && /\b(del|rd|rmdir|erase|rm|delete|remove)\b/i.test(typed(e.cmd)) },
  { id: 'rmrf', title: 'Root Canal', on: 'cmd', test: (e) => /\brm\s+-(rf|fr)\s+(\/|~)|--no-preserve-root/i.test(typed(e.cmd)) },
  { id: 'format', title: 'Format C:', on: 'cmd', test: (e) => /\bformat\s+c:/i.test(typed(e.cmd)) },
  { id: 'shutdown', title: 'Lights Out', on: 'cmd', test: (e) => /\b(shutdown|poweroff|halt)\b/i.test(typed(e.cmd)) },
  { id: 'sudo', title: 'Sudo Make Me a Sandwich', on: 'cmd', test: (e) => /(^|\s)sudo\s+\S/i.test(typed(e.cmd)) },
  { id: 'yell', title: 'WHY ARE WE YELLING', on: 'cmd', test: (e) => { const t = typed(e.cmd).replace(/[^a-z]/gi, ''); return t.length >= 15 && t === t.toUpperCase(); } },
  { id: 'novel', title: 'Novelist', on: 'cmd', test: (e) => typed(e.cmd).length >= 150 },
  { id: 'skill', title: 'Skill Issue', on: 'cmd', test: (e, c) => (e.state === 'failed' ? c('failsInRow') >= 5 : (c('failsInRow', -Infinity), false)) },
  { id: 'regular', title: 'Regular', on: 'cmd', test: (e, c) => e.state !== 'failed' && c('commands') >= 100 },
  { id: 'grass', title: 'Touch Grass', on: 'cmd', test: (e, c) => e.state !== 'failed' && c('commands', 0) >= 1000 },
  { id: 'owl', title: 'Night Owl', on: 'cmd', test: (e) => e.state !== 'failed' && [3, 4].includes(e.hour) },
  { id: 'marathon', title: 'Marathon', on: 'cmd', test: (e) => (e.minutes ?? 0) >= 60 },
  { id: 'party', title: 'Party Time', on: 'cmd', test: (e) => e.state !== 'failed' && (e.active ?? 0) >= 5 },
  { id: 'slow', title: 'Speed Demon', on: 'slow', test: () => true },
  { id: 'join2', title: 'Second Screen', on: 'cmd', test: (e) => e.cmd?.verb === 'join' && e.cmd.number === 2 && e.state !== 'failed' },
  { id: 'grid', title: 'Graph Paper', on: 'cmd', test: (e) => e.cmd?.verb === 'grid' && e.state !== 'failed' },

  { id: 'reboot', title: 'Off and On Again', on: 'change', test: (e) => e.change.kind === 'reboot' },
  { id: 'reset', title: 'Clean Slate', on: 'change', test: (e) => e.change.kind === 'reset' },
  { id: 'revert', title: 'Time Traveler', on: 'change', test: (e) => e.change.kind === 'revert' },
  { id: 'unrevert', title: 'Undo the Undo', on: 'change', test: (e) => e.change.kind === 'unrevert' },
  { id: 'save', title: 'Save Scum', on: 'change', test: (e) => e.change.kind === 'save' },
  { id: 'load', title: 'Déjà Vu', on: 'change', test: (e) => e.change.kind === 'load' },
  { id: 'close', title: 'Closing Time', on: 'change', test: (e) => e.change.kind === 'close' },
  { id: 'temple', title: 'Divine Intellect', on: 'change', test: (e) => e.change.kind === 'os' && systemOf(e.change.os)?.family === 'templeos' },
  { id: 'win98', title: "Party Like It's 1998", on: 'change', test: (e) => e.change.kind === 'os' && systemOf(e.change.os)?.family === 'windows' && versionNumber(systemOf(e.change.os).version) < 5 },
  { id: 'hopper', title: 'Distro Hopper', on: 'change', test: (e, c, r) => e.change.kind === 'os' && r(`os:${e.change.os}`, HOUR) >= 3 },

  { id: 'bomb', title: 'Too Many Windows', on: 'crash', test: (e) => /black/.test(e.why) },
  { id: 'hang', title: 'Not Responding', on: 'crash', test: (e) => /answer/.test(e.why) },
  { id: 'crasher', title: 'Serial Crasher', on: 'crash', test: (e, c) => c('crashes') >= 5 },
  { id: 'sys32', title: 'Deleted System32', on: 'sys32', test: () => true },

  { id: 'wood', title: 'Getting Wood', on: 'ran', test: (e) => game(e, 'mine') && /\blog\b/.test(e.faced) },
  { id: 'diamond', title: 'Diamonds!', on: 'ran', test: (e) => game(e, 'mine') && /diamond/.test(e.faced) },
  { id: 'miner', title: 'Strip Miner', on: 'ran', test: (e, c) => game(e, 'mine') && c('mined') >= 100 },
  { id: 'table', title: 'Benchmarking', on: 'ran', test: (e) => game(e, 'craft') && /crafting table/.test(e.detail) },
  { id: 'pickaxe', title: 'Time to Mine', on: 'ran', test: (e) => game(e, 'craft') && /pickaxe/.test(e.detail) },
  { id: 'crafty', title: 'Crafty', on: 'ran', test: (e, c) => game(e, 'craft') && c('crafted') >= 10 },
  { id: 'pole', title: 'Nerd Pole', on: 'ran', test: (e, c) => game(e, 'use') && /jump|pillar/.test(e.detail) && c('pillars') >= 10 },
  { id: 'tower', title: 'Skyscraper', on: 'ran', test: (e) => game(e, 'use') && /pillar/.test(e.detail) && (e.cmd.ms ?? 0) >= 5000 },
  { id: 'died', title: 'Oops', on: 'ran', test: (e) => e.cmd?.verb === 'press' && ok(e) && said(e, /respawn/i) },
  { id: 'flyer', title: 'Frequent Flyer', on: 'ran', test: (e, c) => e.cmd?.verb === 'press' && ok(e) && said(e, /respawn/i) && c('deaths') >= 10 },
  { id: 'snack', title: 'Snack Time', on: 'ran', test: (e) => game(e, 'eat') },
  { id: 'masher', title: 'Button Masher', on: 'ran', test: (e) => game(e, 'hit') && (e.cmd.count ?? 0) >= 10 },
  { id: 'about', title: 'Wait, Go Back', on: 'ran', test: (e) => game(e, 'look') && e.cmd.degrees >= 180 },
  { id: 'hugger', title: 'Tree Hugger', on: 'ran', test: (e) => game(e, 'walk') && /tree|log/.test(e.cmd.to ?? '') },
  { id: 'bunny', title: 'Bunny Hop', on: 'ran', test: (e) => game(e, 'jump') && (e.cmd.ms ?? 0) >= 5000 },
  { id: 'sneaky', title: 'Sneaky', on: 'ran', test: (e) => game(e, 'sneak') },
  { id: 'fast', title: 'Gotta Go Fast', on: 'ran', test: (e) => game(e, 'sprint') && (e.cmd.ms ?? 0) >= 5000 },
  { id: 'edge', title: 'Edgelord', on: 'ran', test: (e) => /stopped at the edge/.test(e.detail) },
  { id: 'bin', title: 'Dumpster Diver', on: 'ran', test: (e) => e.cmd?.verb === 'press' && ok(e) && said(e, /recycle bin/i) },
  { id: 'start', title: 'Start Me Up', on: 'ran', test: (e) => (e.cmd?.verb === 'press' && ok(e) && said(e, /^start$/i)) || (ok(e) && keysOf(e.cmd).length === 1 && keysOf(e.cmd)[0] === 'win') },

  { id: 'point', title: 'Point and Click', on: 'gesture', test: (e) => e.kind === 'click' },
  { id: 'artist', title: 'Artist', on: 'gesture', test: (e, c) => e.kind === 'drag' && c('drags') >= 20 },
];

export const featData = () => ({ people: {}, first: {}, sys32: {} });

export class Feats {
  constructor(data, announce) {
    this.d = data;
    this.d.people ??= {};
    this.d.first ??= {};
    this.d.sys32 ??= {};
    this.announce = announce;
  }

  event(kind, p, e, now) {
    if (!p?.id) return [];
    const me = (this.d.people[p.id] ??= { got: {}, n: {}, seen: {} });
    const c = (key, by = 1) => (me.n[key] = by === -Infinity ? 0 : (me.n[key] ?? 0) + by);
    const r = (key, ms) => {
      me.seen[key] = now;
      const prefix = key.split(':')[0];
      for (const [k, at] of Object.entries(me.seen)) if (now - at > ms) delete me.seen[k];
      return Object.keys(me.seen).filter((k) => k.startsWith(`${prefix}:`)).length;
    };
    const ev = { ...e, hour: hourAt(now), faced: String(e.faced ?? me.faced ?? '').toLowerCase(), detail: String(e.detail ?? '').toLowerCase() };
    if (kind === 'ran' && ev.cmd?.game === 'look' && ok(ev) && ev.detail) me.faced = ev.detail;
    const won = [];
    for (const f of FEATS) {
      if (f.on !== kind) continue;
      let hit = false;
      try { hit = Boolean(f.test(ev, c, r)); } catch { hit = false; }
      if (!hit || this.d.first[f.id]) continue;
      me.got[f.id] = now;
      this.d.first[f.id] = { id: p.id, name: p.name, at: now };
      won.push(f.title);
      this.announce(p, f.title);
    }
    if (won.includes('Tried to Delete System32')) this.d.sys32[e.vm] = { id: p.id, name: p.name, at: now };
    return won;
  }

  undone(vm, now) {
    const t = this.d.sys32[vm];
    if (!t || now - t.at > SYS32_MS) return [];
    delete this.d.sys32[vm];
    return this.event('sys32', { id: t.id, name: t.name }, { vm }, now);
  }

  countOf(id) {
    return { got: Object.keys(this.d.people[id]?.got ?? {}).length, of: FEATS.length };
  }
}

function hourAt(now) {
  try { return Number(new Intl.DateTimeFormat('en-GB', { timeZone: ZONE, hour: 'numeric', hourCycle: 'h23' }).format(now)); } catch { return null; }
}

export const FEAT_COUNT = FEATS.length;
