import { connectWebSocket, fetchHttp } from './net.js';
import { chatMessage, SeenIds } from './message.js';

const PUSHER = 'wss://ws-us2.pusher.com/app/32cbd69e4b950bf97679?protocol=7&client=js&version=8.4.0&flash=false';
const realSleep = (ms, signal) => new Promise((r) => { const t = setTimeout(r, ms); signal?.addEventListener('abort', () => { clearTimeout(t); r(); }, { once: true }); });
const backoff = (n) => Math.min(60_000, 1000 * 2 ** Math.min(n, 6));

export function kickMessage(data, channel) {
  const d = typeof data === 'string' ? JSON.parse(data) : data;
  const who = d?.sender;
  if (!who?.id) return null;
  const badges = (who.identity?.badges ?? []).map((b) => b.type);
  const msg = chatMessage({
    platform: 'kick', channelId: who.id, rawName: who.username ?? who.slug ?? '', text: String(d.content ?? ''),
    ts: Date.parse(d.created_at) || Date.now(),
    isMod: badges.includes('moderator'), isOwner: badges.includes('broadcaster') || who.slug === channel,
  });
  return msg && { id: String(d.id ?? `${who.id}-${d.created_at}`), msg };
}

export class KickChat {
  constructor({ channel, chatroomId = null, onMessage, onStatus = () => {}, connect = connectWebSocket, http = fetchHttp, sleep = realSleep, now = Date.now }) {
    if (!/^[a-z0-9_-]{1,25}$/i.test(channel ?? '')) throw new Error('Kick chat needs a channel name');
    Object.assign(this, { channel: channel.toLowerCase(), chatroomId, onMessage, onStatus, connect, http, sleep, now });
    this.seen = new SeenIds();
  }

  #status(state, detail) { this.onStatus({ platform: 'kick', state, ...(detail ? { detail } : {}) }); }

  async #room() {
    if (this.chatroomId) return this.chatroomId;
    const url = `https://kick.com/api/v2/channels/${encodeURIComponent(this.channel)}`;
    const r = await this.http({ url, headers: { accept: 'application/json' } });
    let id = null;
    try { id = JSON.parse(r.text ?? '{}')?.chatroom?.id; } catch { }
    if (!id) throw new Error(`no chat room for ${this.channel} (${r.status}): set settings chat.kick.chatroomId`);
    this.chatroomId = id;
    return id;
  }

  async run(signal) {
    let failures = 0;
    while (!signal?.aborted) {
      let joined = false;
      try {
        joined = await this.#session(await this.#room(), signal);
      } catch (e) {
        this.#status('error', e.message);
      }
      if (signal?.aborted) return;
      failures = joined ? 1 : failures + 1;
      this.#status('reconnecting');
      await this.sleep(backoff(failures), signal);
    }
  }

  #session(room, signal) {
    return new Promise((resolve) => {
      let joined = false, finished = false;
      const since = this.now();
      const ws = this.connect(PUSHER);
      const finish = () => { if (finished) return; finished = true; signal?.removeEventListener('abort', stop); resolve(joined); };
      const stop = () => { try { ws.close(); } catch { } finish(); };
      signal?.addEventListener('abort', stop, { once: true });
      ws.addEventListener('message', (ev) => {
        let m;
        try { m = JSON.parse(String(ev.data)); } catch { return; }
        if (m.event === 'pusher:connection_established') ws.send(JSON.stringify({ event: 'pusher:subscribe', data: { auth: '', channel: `chatrooms.${room}.v2` } }));
        else if (m.event === 'pusher_internal:subscription_succeeded' && !joined) { joined = true; this.#status('live', this.channel); }
        else if (m.event === 'pusher:ping') ws.send(JSON.stringify({ event: 'pusher:pong', data: {} }));
        else if (m.event === 'App\\Events\\ChatMessageEvent') {
          const k = kickMessage(m.data, this.channel);
          if (k && k.msg.ts >= since - 5000 && this.seen.first(k.id)) this.onMessage(k.msg);
        }
      });
      ws.addEventListener('error', () => this.#status('error', 'connection error'));
      ws.addEventListener('close', finish);
    });
  }
}
