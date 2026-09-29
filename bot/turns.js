import { typeable } from './keys.js';

const unit = (steps, ms, split = false) => ({ steps, ms, split });
const MINE_FALLBACK_MS = 3000;
const MINE_WALK_MS = 3000;
const HIT_MS = 650;
const USE_MAX_MS = 3000;
const FLY_GAP_MS = 120;
const CRAFT_MS = 3000;

export function plan(cmd, limits) {
  const notes = [];
  const units = unitsOf(cmd, limits.timing, notes);
  const budget = limits.ceilings.commandMs;
  let total = 0;
  let keep = 0;
  while (keep < units.length && (keep === 0 || total + units[keep].ms <= budget)) total += units[keep++].ms;
  if (keep < units.length) notes.push(`cut to ${budget / 1000} s`);
  return { units: units.slice(0, keep), notes };
}

function unitsOf(cmd, timing, notes) {
  switch (cmd.verb) {
    case 'key':
      if (cmd.game === 'use') return [unit([{ do: 'use', maxMs: USE_MAX_MS }], USE_MAX_MS)];
      if (cmd.game === 'fly' && cmd.way === 'down') return [unit([{ do: 'tap', keys: ['l_shift'] }, { do: 'wait', ms: cmd.ms }, { do: 'tap', keys: ['l_shift'] }], cmd.ms + 2 * timing.keyMs)];
      if (cmd.game === 'fly') return [unit([{ do: 'tap', keys: ['space'] }, { do: 'wait', ms: FLY_GAP_MS }, { do: 'tap', keys: ['space'] }], FLY_GAP_MS + 2 * timing.keyMs)];
      return [unit([{ do: 'tap', keys: [cmd.keys[0]] }], timing.keyMs)];
    case 'repeat':
      if (cmd.game === 'hit') return Array.from({ length: cmd.count }, (_, i) => unit(i ? [{ do: 'wait', ms: HIT_MS }, { do: 'tap', keys: ['mouse_left'] }] : [{ do: 'tap', keys: ['mouse_left'] }], i ? HIT_MS : timing.keyMs));
      return Array.from({ length: cmd.count }, () => unit([{ do: 'tap', keys: [cmd.keys[0]] }], timing.keyMs));
    case 'hold':
      if (cmd.auto && cmd.face) {
        const steps = [{ do: 'approach', what: cmd.face, maxMs: MINE_WALK_MS, far: true }, { do: 'face', what: cmd.face, reach: true }, { do: 'mine', maxMs: cmd.ms, fallbackMs: MINE_FALLBACK_MS }];
        return [unit(steps, cmd.ms + MINE_WALK_MS + timing.moveMs * 2)];
      }
      if (cmd.auto) return [unit([{ do: 'mine', maxMs: cmd.ms, fallbackMs: MINE_FALLBACK_MS }], cmd.ms)];
      if (cmd.to) return [unit([{ do: 'approach', what: cmd.to, maxMs: cmd.ms, ...(cmd.then ? { then: cmd.then } : {}) }], cmd.ms)];
      if (cmd.game === 'use') return [unit([{ do: 'use', ms: cmd.ms, maxMs: cmd.ms }], cmd.ms, false)];
      return [unit([{ do: 'hold', key: cmd.keys[0], ms: cmd.ms, ...(cmd.with ? { with: cmd.with } : {}), ...(cmd.then ? { then: cmd.then } : {}) }], cmd.ms, !['mine', 'eat', 'use'].includes(cmd.game))];
    case 'combo':
      if (!cmd.steps) return [unit([{ do: 'tap', keys: [...cmd.keys] }], timing.keyMs)];
      return cmd.steps.map((s) => {
        const inner = unitsOf(s, timing, notes);
        return unit(inner.flatMap((u) => u.steps), inner.reduce((a, u) => a + u.ms, 0));
      });
    case 'clear': return [unit([{ do: 'tap', keys: ['home'] }, { do: 'tap', keys: ['l_shift', 'end'] }, { do: 'tap', keys: ['backspace'] }], timing.keyMs * 3)];
    case 'type': case 'send': {
      const chars = [...cmd.text];
      const ok = chars.filter(typeable);
      if (ok.length < chars.length) notes.push(`skipped ${chars.length - ok.length} characters with no key`);
      const units = ok.map((ch) => unit([{ do: 'char', ch }], timing.charMs));
      if (cmd.verb === 'send') units.push(unit([{ do: 'tap', keys: ['enter'] }], timing.keyMs));
      return units;
    }
    case 'click': case 'rclick': case 'dclick':
      return [unit([{ do: 'click', target: cmd.target, button: cmd.verb === 'rclick' ? 'right' : 'left', count: cmd.verb === 'dclick' ? 2 : 1, ...(cmd.mods ? { mods: cmd.mods } : {}) }], timing.clickMs)];
    case 'hover': return [unit([{ do: 'hover', target: cmd.target }], timing.moveMs)];
    case 'drag':
      if (cmd.path) return [unit([{ do: 'drag', from: cmd.target, to: cmd.target2, path: cmd.path, ms: cmd.ms }], cmd.ms)];
      return [unit([{ do: 'drag', from: cmd.target, to: cmd.target2 }], timing.dragMs)];
    case 'mousehold': return [unit([{ do: 'mousehold', target: cmd.target, button: 'left', ms: cmd.ms }], cmd.ms)];
    case 'move':
      if (cmd.target) return [unit([{ do: 'lookat', target: cmd.target }], timing.moveMs)];
      if (cmd.face) return [unit([{ do: 'face', what: cmd.face, hint: true }], timing.moveMs * 2)];
      return [unit([{ do: 'move', dx: cmd.dx, dy: cmd.dy, ...(cmd.game && { glide: true }) }], timing.moveMs)];
    case 'scroll': return [unit([{ do: 'scroll', n: cmd.count, target: cmd.target ?? null }], timing.scrollMs)];
    case 'press': return [unit([{ do: 'press', label: cmd.label }], timing.pressMs)];
    case 'mv': return [unit([{ do: 'mv', from: cmd.from, to: cmd.to, count: cmd.count }], timing.clickMs * 3 + (cmd.count ?? 0) * 120)];
    case 'craft': return [unit([{ do: 'craft', what: cmd.what, count: cmd.count ?? null }], CRAFT_MS)];
    default: return [];
  }
}

export function turnIsUp(startedAt, now, sliceMs, othersWaiting) {
  return othersWaiting && now - startedAt >= sliceMs;
}
