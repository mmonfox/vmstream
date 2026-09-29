const MIN = 60_000;

export function keepRolling(times, now, tiers) {
  const keep = new Set();
  for (const { everyMinutes, keepMinutes } of tiers) {
    const firstInBucket = new Map();
    for (const t of times) {
      if (t > now || now - t > keepMinutes * MIN) continue;
      const b = Math.floor(t / (everyMinutes * MIN));
      if (!firstInBucket.has(b) || t < firstInBucket.get(b)) firstInBucket.set(b, t);
    }
    for (const t of firstInBucket.values()) keep.add(t);
  }
  const newest = Math.max(...times.filter((t) => t <= now));
  if (Number.isFinite(newest)) keep.add(newest);
  return keep;
}

export function ageLabel(t, now) {
  const minutes = Math.max(1, Math.round((now - t) / MIN));
  return minutes < 60 ? `${minutes}m` : `${Math.round(minutes / 60)}h`;
}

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

export class Rolling {
  constructor(tiers, data = { times: new Map() }) {
    this.tiers = tiers;
    this.d = data;
  }

  taken(os, t) {
    const list = this.d.times.get(os) ?? [];
    list.push(t);
    this.d.times.set(os, list);
  }

  times(os) {
    return [...(this.d.times.get(os) ?? [])];
  }

  prune(os, now) {
    const list = this.d.times.get(os) ?? [];
    const keep = keepRolling(list, now, this.tiers());
    this.d.times.set(os, list.filter((t) => keep.has(t)));
    return list.filter((t) => !keep.has(t));
  }

  pick(os, now, minutes) {
    return pickRevert(this.d.times.get(os) ?? [], now, minutes);
  }

  forget(os, t) {
    this.d.times.set(os, (this.d.times.get(os) ?? []).filter((x) => x !== t));
  }

  replace(os, times) {
    this.d.times.set(os, [...times]);
  }

  replaceAll(byOs) {
    this.d.times.clear();
    for (const [os, times] of byOs) this.replace(os, times);
  }

  newest() {
    return [...this.d.times].filter(([, times]) => times.length).map(([os, times]) => ({ os, at: Math.max(...times) }));
  }
}

export class Bookmarks {
  constructor(perSystem, data = { list: [] }) {
    this.perSystem = perSystem;
    this.d = data;
  }

  list(os = null) {
    return this.d.list.filter((b) => !os || b.os === os).sort((a, b) => a.at - b.at);
  }

  get(name, os) {
    return this.d.list.find((b) => b.name === name && b.os === os) ?? null;
  }

  find(name, os, mine = () => true) {
    return this.get(name, os) ?? this.list().filter((b) => b.name === name && mine(b.os)).at(-1) ?? null;
  }

  replacedBy(name, os) {
    const same = this.get(name, os);
    if (same) return same;
    const mine = this.list(os);
    return mine.length < this.perSystem() ? null : mine[0];
  }

  replaceAll(list) {
    this.d.list = list.map((b) => ({ ...b }));
  }

  save({ name, os, vm, at }) {
    const gone = this.replacedBy(name, os);
    if (gone) this.d.list = this.d.list.filter((b) => b !== gone);
    this.d.list.push({ name, os, vm, at });
    return gone;
  }
}
