export function chatMessage({ platform, channelId, rawName, text, ts, isMod = false, isOwner = false, accountAgeDays }) {
  if (!channelId || typeof text !== 'string' || !text.trim()) return null;
  const m = {
    platform,
    channelId: String(channelId),
    rawName: String(rawName ?? ''),
    text,
    ts: Number.isFinite(ts) ? ts : Date.now(),
    isMod: Boolean(isMod),
    isOwner: Boolean(isOwner),
  };
  if (Number.isFinite(accountAgeDays)) m.accountAgeDays = accountAgeDays;
  return m;
}

export class SeenIds {
  #ids = new Set();

  constructor(max = 2000) {
    this.max = max;
  }

  first(id) {
    if (!id) return true;
    if (this.#ids.has(id)) return false;
    this.#ids.add(id);
    if (this.#ids.size > this.max) this.#ids.delete(this.#ids.values().next().value);
    return true;
  }
}
