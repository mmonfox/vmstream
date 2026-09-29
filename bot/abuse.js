const WHY = {
  bigChange: 'big changes',
  quickBigChange: 'big changes in a row',
  afterOthersWork: "big changes over others' work",
  voteFailed: 'failed votes',
  votedDown: 'votes voted down',
  vetoed: 'vetoed votes',
  undoneByOthers: 'big changes others undid',
  reported: 'reported',
  filterHit: 'blocked words',
  timedOut: 'timed out',
  rateLimited: 'rate limit',
  gestureFlood: 'gesture floods',
  repeats: 'repeated text',
  destructiveKeys: 'destructive keys',
  destructiveText: 'destructive commands',
  destructiveTextNearOthers: 'destructive commands near others',
};
export const POINT_KINDS = Object.freeze(Object.keys(WHY));

const SIDE = { l_ctrl: 'ctrl', r_ctrl: 'ctrl', l_alt: 'alt', r_alt: 'alt', l_shift: 'shift', r_shift: 'shift' };
const HARMFUL_CHORDS = new Set(['alt+f4', 'alt+ctrl+del', 'l+win']);
const HARMFUL_TEXT = [
  /\b(?:Format|DelTree|Del)\s*\(/,
  /\bformat\s+[a-z]:/i,
  /\b(?:del|erase)\b[^\n]*\s\/s\b/i,
  /\brd\b[^\n]*\s\/s\b/i,
  /\brmdir\b/i,
  /\bshutdown\b/i,
  /\bdiskpart\b/i,
  /\bcipher\s+\/w/i,
  /\brm\s+(?:-\S*\s+)*-[a-z]*r/i,
  /\bmkfs\b/i,
  /\bdd\s+if=/i,
  /\bpoweroff\b/i,
  /\btaskkill\b[^\n]*\b(?:csrss|winlogon|wininit|smss|lsass|services)(?:\.exe)?\b/i,
];

export function harmOf(cmd) {
  const found = new Set();
  const walk = (c) => {
    if (!c || c.error) return;
    if (c.steps) for (const s of c.steps) walk(s);
    if ((c.verb === 'combo' || c.verb === 'key') && Array.isArray(c.keys) && c.keys.length > 1) {
      if (HARMFUL_CHORDS.has(c.keys.map((k) => SIDE[k] ?? k).sort().join('+'))) found.add('keys');
    }
    if ((c.verb === 'type' || c.verb === 'send') && HARMFUL_TEXT.some((re) => re.test(c.text ?? ''))) found.add('text');
  };
  walk(cmd);
  return found;
}

const exempt = (p) => !p || p.isMod || p.isOwner || p.id === 'host';

export class Abuse {
  constructor(limits, data = { byId: new Map() }) {
    this.limits = limits;
    this.d = data;
  }

  #age(e, now) {
    const { halfLifeMinutes, gateAt, releaseAt } = this.limits();
    const f = 0.5 ** (Math.max(0, now - e.at) / (halfLifeMinutes * 60_000));
    let score = 0;
    for (const k of Object.keys(e.parts)) {
      e.parts[k] *= f;
      if (e.parts[k] < 0.01) delete e.parts[k];
      else score += e.parts[k];
    }
    e.at = Math.max(e.at, now);
    if (score >= gateAt) e.gated = true;
    else if (score < releaseAt) e.gated = false;
    return score;
  }

  #entry(p, now) {
    let e = this.d.byId.get(p.id);
    if (!e) this.d.byId.set(p.id, (e = { name: p.name, parts: {}, at: now, gated: false, by: {} }));
    e.name = p.name;
    return e;
  }

  add(p, kind, now, times = 1) {
    if (exempt(p)) return 0;
    const w = this.limits().points[kind] ?? 0;
    if (!(w > 0 && times > 0)) return this.score(p, now);
    const e = this.#entry(p, now);
    this.#age(e, now);
    e.parts[kind] = (e.parts[kind] ?? 0) + w * times;
    return this.#age(e, now);
  }

  reported(p, reporterId, now) {
    if (exempt(p)) return false;
    const e = this.#entry(p, now);
    this.#forgetReports(e, now);
    if (e.by[reporterId] !== undefined) return false;
    e.by[reporterId] = now;
    this.add(p, 'reported', now);
    return true;
  }

  #forgetReports(e, now) {
    const ms = this.limits().halfLifeMinutes * 60_000;
    for (const [id, at] of Object.entries(e.by)) if (now - at >= ms) delete e.by[id];
  }

  score(p, now) {
    const e = this.d.byId.get(p.id);
    return e && !exempt(p) ? this.#age(e, now) : 0;
  }

  isGated(p, now) {
    const e = this.d.byId.get(p.id);
    if (!e || exempt(p)) return false;
    this.#age(e, now);
    return e.gated;
  }

  list(now, max = 10) {
    const out = [];
    for (const [id, e] of this.d.byId) {
      const score = this.#age(e, now);
      this.#forgetReports(e, now);
      if (score < 0.01 && !Object.keys(e.by).length) this.d.byId.delete(id);
      if (score < 0.5 && !e.gated) continue;
      const why = Object.entries(e.parts).sort((a, b) => b[1] - a[1]).slice(0, 3).map(([k]) => WHY[k] ?? k).join(', ');
      out.push({ name: e.name, score: Math.round(score), gated: e.gated, why });
    }
    return out.sort((a, b) => b.score - a.score).slice(0, max);
  }
}
