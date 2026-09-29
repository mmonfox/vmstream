const MIN = 60_000;
const TOP_MINUTES = 60;

export class People {
  constructor(names, limits, data = { all: new Map() }) {
    this.names = names;
    this.limits = limits;
    this.d = data;
  }

  see(msg, now) {
    const id = `${msg.platform}:${msg.channelId}`;
    let p = this.d.all.get(id);
    const trusted = Boolean(msg.isMod || msg.isOwner);
    const named = this.names.claim(id, msg.rawName, {
      trusted, owner: Boolean(msg.isOwner), reserved: this.limits().names?.reserved ?? [],
      isTrusted: (other) => { const o = this.d.all.get(other); return Boolean(o?.isMod || o?.isOwner); },
    });
    if (named.renamed) {
      const [otherId, otherName] = named.renamed;
      const other = this.d.all.get(otherId);
      if (other) other.name = otherName;
    }
    if (p) p.name = named.name;
    if (!p) {
      p = {
        id,
        platform: msg.platform,
        channelId: msg.channelId,
        name: named.name,
        firstSeen: now,
        lastAccepted: -Infinity,
        minutes: [],
        stamps: [],
        strikes: [],
        timedOutUntil: 0,
        slowNoticeAt: -Infinity,
        vm: 1,
      };
      this.d.all.set(id, p);
    }
    p.isMod = Boolean(msg.isMod);
    p.isOwner = Boolean(msg.isOwner);
    if (msg.accountAgeDays !== undefined) p.accountAgeDays = msg.accountAgeDays;
    return p;
  }

  get(id) {
    return this.d.all.get(id) ?? null;
  }

  all() {
    return [...this.d.all.values()];
  }

  isNew(p, now) {
    return this.newFor(p, now) > 0;
  }

  newFor(p, now) {
    if (p.isMod || p.isOwner) return 0;
    return Math.max(0, p.firstSeen + this.limits().people.newMinutes * MIN - now);
  }

  accept(p, now) {
    p.lastAccepted = now;
    const m = Math.floor(now / MIN);
    const marks = (p.minutes ??= []);
    if (marks[marks.length - 1] === m) return;
    marks.push(m);
    while (marks[0] <= m - TOP_MINUTES) marks.shift();
  }

  activeMinutes(p, now) {
    const m = Math.floor(now / MIN);
    let n = 0;
    for (const x of p.minutes ?? []) if (x > m - TOP_MINUTES && x <= m) n += 1;
    return n;
  }

  top(now, { n = 3, min = 2, skip = () => false } = {}) {
    const since = now - TOP_MINUTES * MIN;
    const out = [];
    for (const p of this.d.all.values()) {
      if (!(p.lastAccepted >= since) || p.platform === 'bot') continue;
      const minutes = this.activeMinutes(p, now);
      if (minutes >= min && !skip(p)) out.push({ name: p.name, minutes });
    }
    return out.sort((a, b) => b.minutes - a.minutes || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0)).slice(0, n);
  }

  activeCount(now, also = null) {
    const since = now - this.limits().people.activeMinutes * MIN;
    let n = 0;
    for (const p of this.d.all.values()) if ((p.lastAccepted >= since && p.platform !== 'bot') || p === also) n += 1;
    return n;
  }

  rateWait(p, now) {
    const { commands, windowS } = this.limits().rate;
    const windowMs = windowS * 1000;
    p.stamps = p.stamps.filter((t) => now - t < windowMs);
    if (p.stamps.length >= commands) return windowMs - (now - p.stamps[0]);
    p.stamps.push(now);
    return 0;
  }

  strike(p, now) {
    const windowMs = this.limits().timeouts.strikeWindowMinutes * MIN;
    p.strikes = p.strikes.filter((t) => now - t < windowMs);
    p.strikes.push(now);
    return p.strikes.length;
  }

  timeOut(p, now, ms) {
    p.timedOutUntil = Math.max(p.timedOutUntil, now + ms);
  }

  isTimedOut(p, now) {
    return now < p.timedOutUntil;
  }
}
