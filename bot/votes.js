export function needFor(kind, active, sizes) {
  if (active <= 1) return 0;
  const s = sizes[kind];
  const base = Math.min(s.max, Math.max(s.min, Math.floor(active * s.share + 0.5)));
  return Math.min(active, base);
}

export class Votes {
  constructor(limits, data = { seq: 0, open: new Map(), passedAt: new Map() }) {
    this.limits = limits;
    this.d = data;
  }

  openCount() {
    return this.d.open.size;
  }

  get(id) {
    return this.d.open.get(id) ?? null;
  }

  running(key) {
    for (const v of this.d.open.values()) if (v.key === key) return v;
    return null;
  }

  refuse(family, now) {
    const { maxOpen, againS } = this.limits();
    if (now - (this.d.passedAt.get(family) ?? -Infinity) < againS * 1000) return 'just passed · try in a minute';
    for (const v of this.d.open.values()) if (v.family === family) return `vote #${v.id} is on it · !yes ${v.id}`;
    if (this.d.open.size >= maxOpen) return 'two votes are running, try again when one ends';
    return null;
  }

  open(o, now) {
    const { idWrap, seconds } = this.limits();
    let id;
    do { this.d.seq += 1; id = this.d.seq % idWrap; } while (id === 0 || this.d.open.has(id));
    const vote = {
      ...o,
      id,
      slim: this.d.open.size > 0,
      yes: new Map(),
      no: new Map(),
      openedAt: now,
      closesAt: now + seconds * 1000,
      state: 'open',
    };
    this.d.open.set(id, vote);
    return vote;
  }

  cast(id, person, yes, now, isNew) {
    const vote = this.d.open.get(id);
    if (!vote || now >= vote.closesAt || isNew) return { counted: false, vote };
    if (vote.yes.has(person.id) || vote.no.has(person.id)) return { counted: false, vote };
    (yes ? vote.yes : vote.no).set(person.id, person.name);
    if (vote.yes.size >= vote.need && vote.yes.size > vote.no.size) {
      this.#close(vote, 'passed', now);
      return { counted: true, vote, passed: true };
    }
    return { counted: true, vote, passed: false };
  }

  decide(id, pass, now) {
    const vote = this.d.open.get(id);
    if (!vote) return null;
    this.#close(vote, pass ? 'passed' : 'vetoed', now);
    return vote;
  }

  tick(now) {
    const failed = [];
    for (const v of this.d.open.values()) {
      if (now >= v.closesAt) {
        this.#close(v, 'failed', now);
        failed.push(v);
      }
    }
    return failed;
  }

  #close(vote, state, now) {
    vote.state = state;
    this.d.open.delete(vote.id);
    if (state === 'passed') this.d.passedAt.set(vote.family, now);
  }
}
