import { chatMessage, SeenIds } from './message.js';
import { jsonOf, sleep as realSleep, backoff, connectWebSocket } from './net.js';

export const IRC_URL = 'wss://irc-ws.chat.twitch.tv:443';
const HELIX = 'https://api.twitch.tv/helix';

const TAG_ESCAPES = { ':': ';', s: ' ', '\\': '\\', r: '\r', n: '\n' };
const unescapeTag = (v) => v.replace(/\\(.?)/g, (_, c) => TAG_ESCAPES[c] ?? c);

export function parseIrc(line) {
  let rest = line;
  const tags = {};
  if (rest.startsWith('@')) {
    const sp = rest.indexOf(' ');
    for (const kv of rest.slice(1, sp).split(';')) {
      const eq = kv.indexOf('=');
      tags[eq < 0 ? kv : kv.slice(0, eq)] = eq < 0 ? '' : unescapeTag(kv.slice(eq + 1));
    }
    rest = rest.slice(sp + 1);
  }
  let prefix = null;
  if (rest.startsWith(':')) {
    const sp = rest.indexOf(' ');
    prefix = rest.slice(1, sp);
    rest = rest.slice(sp + 1);
  }
  const trailingAt = rest.indexOf(' :');
  const head = trailingAt < 0 ? rest : rest.slice(0, trailingAt);
  const [command, ...params] = head.split(' ').filter(Boolean);
  if (trailingAt >= 0) params.push(rest.slice(trailingAt + 2));
  return { tags, prefix, command, params };
}

export function toMessage(irc) {
  if (irc.command !== 'PRIVMSG') return null;
  const t = irc.tags;
  const badges = (t.badges ?? '').split(',').map((b) => b.split('/')[0]);
  let text = irc.params[1] ?? '';
  const action = /^\x01ACTION (.*)\x01$/.exec(text);
  if (action) text = action[1];
  const msg = chatMessage({
    platform: 'twitch',
    channelId: t['user-id'],
    rawName: t['display-name'] || irc.prefix?.split('!')[0] || '',
    text,
    ts: Number(t['tmi-sent-ts']),
    isMod: t.mod === '1' || badges.includes('moderator'),
    isOwner: badges.includes('broadcaster'),
  });
  return msg && { id: t.id, msg };
}

export class TwitchChat {
  constructor({ channel, onMessage, onStatus = () => {}, connect = connectWebSocket, sleep = realSleep, now = Date.now }) {
    if (!/^[a-z0-9_]{1,25}$/i.test(channel ?? '')) throw new Error('Twitch chat needs a channel login');
    Object.assign(this, { channel: channel.toLowerCase(), onMessage, onStatus, connect, sleep, now });
    this.seen = new SeenIds();
  }

  #status(state, detail) {
    this.onStatus({ platform: 'twitch', state, ...(detail ? { detail } : {}) });
  }

  async run(signal) {
    let failures = 0;
    while (!signal?.aborted) {
      const joined = await this.#session(signal);
      if (signal?.aborted) return;
      failures = joined ? 1 : failures + 1;
      this.#status('reconnecting');
      await this.sleep(backoff(failures), signal);
    }
  }

  #session(signal) {
    return new Promise((resolve) => {
      let joined = false;
      let finished = false;
      const since = this.now();
      const ws = this.connect(IRC_URL);
      const finish = () => {
        if (finished) return;
        finished = true;
        signal?.removeEventListener('abort', stop);
        resolve(joined);
      };
      const stop = () => { try { ws.close(); } catch { } finish(); };
      signal?.addEventListener('abort', stop, { once: true });

      ws.addEventListener('open', () => {
        ws.send('CAP REQ :twitch.tv/tags twitch.tv/commands');
        ws.send('PASS SCHMOOPIIE');
        ws.send(`NICK justinfan${10000 + Math.floor(Math.random() * 89999)}`);
        ws.send(`JOIN #${this.channel}`);
      });
      ws.addEventListener('message', (ev) => {
        for (const line of String(ev.data).split('\r\n')) {
          if (!line) continue;
          const irc = parseIrc(line);
          if (irc.command === 'PING') ws.send(`PONG :${irc.params[0] ?? 'tmi.twitch.tv'}`);
          else if (irc.command === 'RECONNECT') stop();
          else if (irc.command === 'JOIN' && !joined) { joined = true; this.#status('live', this.channel); }
          else if (irc.command === 'PRIVMSG') {
            const m = toMessage(irc);
            if (m && m.msg.ts >= since && this.seen.first(m.id)) this.onMessage(m.msg);
          }
        }
      });
      ws.addEventListener('error', () => this.#status('error', 'connection error'));
      ws.addEventListener('close', finish);
    });
  }
}

export class TwitchModeration {
  #ids = null;

  constructor({ channel, token, http }) {
    Object.assign(this, { channel: channel.toLowerCase(), token, http });
  }

  async ids() {
    if (!this.#ids) {
      const token = await this.token();
      const vurl = 'https://id.twitch.tv/oauth2/validate';
      const v = jsonOf(await this.http({ url: vurl, headers: { Authorization: `OAuth ${token}` } }), vurl);
      const uurl = `${HELIX}/users?login=${encodeURIComponent(this.channel)}`;
      const u = jsonOf(await this.http({ url: uurl, headers: { Authorization: `Bearer ${token}`, 'Client-Id': v.client_id } }), uurl);
      const broadcaster = u.data?.[0]?.id;
      if (!broadcaster) throw new Error(`no Twitch channel ${this.channel}`);
      this.#ids = { clientId: v.client_id, moderator: v.user_id, broadcaster };
    }
    return this.#ids;
  }

  async timeOut(userId, seconds) {
    const { clientId, moderator, broadcaster } = await this.ids();
    const url = `${HELIX}/moderation/bans?broadcaster_id=${broadcaster}&moderator_id=${moderator}`;
    const headers = { Authorization: `Bearer ${await this.token()}`, 'Client-Id': clientId, 'Content-Type': 'application/json' };
    const body = JSON.stringify({ data: { user_id: String(userId), duration: Math.max(1, Math.round(seconds)) } });
    jsonOf(await this.http({ method: 'POST', url, headers, body }), url);
  }
}

export const TITLE_MAX = 140;
export const TAGS_MAX = 10;
export const TIMEOUT_MAX = 1_209_600;
const LOGIN = /^[a-z0-9_]{1,25}$/i;
const TAG = /^[\p{L}\p{N}]{1,25}$/u;

export function checkTitle(text) {
  const title = String(text ?? '').trim();
  if (!title) throw new Error('the title is empty');
  if ([...title].length > TITLE_MAX) throw new Error(`the title is ${[...title].length} characters; ${TITLE_MAX} at most`);
  if (/[\p{Cc}]/u.test(title)) throw new Error('the title has a control character in it');
  return title;
}

export function checkTags(list) {
  const tags = [];
  for (const t of list) {
    if (!TAG.test(t)) throw new Error(`"${t}" can't be a tag: 1 to 25 letters and digits, no spaces or symbols`);
    if (!tags.some((x) => x.toLowerCase() === t.toLowerCase())) tags.push(t);
  }
  if (tags.length > TAGS_MAX) throw new Error(`${tags.length} tags; ${TAGS_MAX} at most`);
  return tags;
}

export function checkLogin(login) {
  const l = String(login ?? '').replace(/^@/, '').toLowerCase();
  if (!LOGIN.test(l)) throw new Error(`"${login ?? ''}" isn't a Twitch login`);
  return l;
}

const wholeIn = (v, lo, hi, what) => {
  const s = String(v ?? '');
  if (!/^\d+$/.test(s) || Number(s) < lo || Number(s) > hi) throw new Error(`${what} is a whole number from ${lo} to ${hi}`);
  return Number(s);
};

export class TwitchChannel {
  #ids = null;

  constructor({ channel, token, http }) {
    if (!LOGIN.test(channel ?? '')) throw new Error('set twitch.channel in config/chat.js');
    Object.assign(this, { channel: channel.toLowerCase(), token, http });
  }

  async ids() {
    if (!this.#ids) {
      const v = await validateTwitch(await this.token(), this.http);
      if (String(v.login ?? '').toLowerCase() !== this.channel) {
        throw new Error(`the token is ${v.login ?? 'nobody'}'s, not #${this.channel}'s own: run bin/vmstream twitch-auth --broadcaster, logged in as ${this.channel}`);
      }
      this.#ids = { clientId: v.client_id, broadcaster: v.user_id };
    }
    return this.#ids;
  }

  async #helix(method, path, query, body) {
    const { clientId } = await this.ids();
    const url = `${HELIX}/${path}?${Object.entries(query).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join('&')}`;
    const headers = { Authorization: `Bearer ${await this.token()}`, 'Client-Id': clientId };
    if (body) headers['Content-Type'] = 'application/json';
    const res = await this.http({ method, url, headers, ...(body ? { body: JSON.stringify(body) } : {}) });
    if (res.status >= 200 && res.status < 300 && !res.text.trim()) return {};
    return jsonOf(res, url);
  }

  async #modify(fields) {
    const { broadcaster } = await this.ids();
    await this.#helix('PATCH', 'channels', { broadcaster_id: broadcaster }, fields);
  }

  async userId(login) {
    const l = checkLogin(login);
    const u = (await this.#helix('GET', 'users', { login: l })).data?.[0];
    if (!u?.id) throw new Error(`no Twitch user ${l}`);
    return u.id;
  }

  async info() {
    const { broadcaster } = await this.ids();
    const c = (await this.#helix('GET', 'channels', { broadcaster_id: broadcaster })).data?.[0];
    if (!c) throw new Error(`Twitch has no channel information for #${this.channel}`);
    return { title: c.title ?? '', category: c.game_name ?? '', categoryId: c.game_id ?? '', tags: c.tags ?? [], language: c.broadcaster_language ?? '' };
  }

  async setTitle(text) {
    const title = checkTitle(text);
    await this.#modify({ title });
    return title;
  }

  async setCategory(name) {
    const want = String(name ?? '').trim();
    if (!want) throw new Error('which category?');
    const found = (await this.#helix('GET', 'search/categories', { query: want, first: 100 })).data ?? [];
    const alike = found.filter((c) => String(c.name).toLowerCase() === want.toLowerCase());
    const pick = found.find((c) => c.name === want) ?? (alike.length === 1 ? alike[0] : null);
    if (!pick) return { set: null, suggestions: found.slice(0, 5).map((c) => c.name) };
    await this.#modify({ game_id: String(pick.id) });
    return { set: { id: String(pick.id), name: pick.name }, suggestions: [] };
  }

  async setTags(list) {
    const tags = checkTags(list);
    await this.#modify({ tags });
    return tags;
  }

  async mods() {
    const { broadcaster } = await this.ids();
    const logins = [];
    let after = '';
    for (let page = 0; page < 50; page++) {
      const r = await this.#helix('GET', 'moderation/moderators', { broadcaster_id: broadcaster, first: 100, ...(after ? { after } : {}) });
      logins.push(...(r.data ?? []).map((m) => m.user_login));
      after = r.pagination?.cursor ?? '';
      if (!after) break;
    }
    return logins;
  }

  async addMod(login) {
    const l = checkLogin(login);
    const { broadcaster } = await this.ids();
    await this.#helix('POST', 'moderation/moderators', { broadcaster_id: broadcaster, user_id: await this.userId(l) });
  }

  async removeMod(login) {
    const l = checkLogin(login);
    const { broadcaster } = await this.ids();
    await this.#helix('DELETE', 'moderation/moderators', { broadcaster_id: broadcaster, user_id: await this.userId(l) });
  }

  async automod() {
    const { broadcaster } = await this.ids();
    return (await this.#helix('GET', 'moderation/automod/settings', { broadcaster_id: broadcaster, moderator_id: broadcaster })).data?.[0] ?? null;
  }

  async setAutomod(level) {
    const overall_level = wholeIn(level, 0, 4, 'the AutoMod level');
    const { broadcaster } = await this.ids();
    return (await this.#helix('PUT', 'moderation/automod/settings', { broadcaster_id: broadcaster, moderator_id: broadcaster }, { overall_level })).data?.[0] ?? null;
  }

  async timeOut(login, seconds, reason = '') {
    const duration = wholeIn(seconds, 1, TIMEOUT_MAX, 'a time-out');
    const why = String(reason ?? '').trim();
    if ([...why].length > 500) throw new Error('the reason is over 500 characters');
    const l = checkLogin(login);
    const { broadcaster } = await this.ids();
    const data = { user_id: await this.userId(l), duration, ...(why ? { reason: why } : {}) };
    await this.#helix('POST', 'moderation/bans', { broadcaster_id: broadcaster, moderator_id: broadcaster }, { data });
  }

  async unban(login) {
    const l = checkLogin(login);
    const { broadcaster } = await this.ids();
    await this.#helix('DELETE', 'moderation/bans', { broadcaster_id: broadcaster, moderator_id: broadcaster, user_id: await this.userId(l) });
  }
}

const ID = 'https://id.twitch.tv/oauth2';
export const MOD_SCOPE = 'moderator:manage:banned_users';
export const BROADCASTER_SCOPES = Object.freeze([
  'channel:manage:broadcast',
  'channel:manage:moderators',
  'moderator:manage:automod_settings',
  'moderator:read:automod_settings',
  'moderator:manage:banned_users',
  'moderator:manage:chat_messages',
]);
export const STREAM_KEY_SCOPE = /stream_key|^channel_read$/i;
const form = (o) => ({ headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(o).toString() });

export function checkBroadcasterKey(key, channel) {
  const scopes = key?.scope ?? [];
  const keyScope = scopes.find((s) => STREAM_KEY_SCOPE.test(s));
  if (keyScope) throw new Error(`that token has ${keyScope}, which can read the stream key, so it isn't used: disconnect the app at https://www.twitch.tv/settings/connections and run bin/vmstream twitch-auth --broadcaster`);
  if (!LOGIN.test(channel ?? '')) throw new Error('set twitch.channel in config/chat.js');
  if (String(key?.login ?? '').toLowerCase() !== channel.toLowerCase()) {
    throw new Error(`that token is ${key?.login ?? 'nobody'}'s, not #${channel.toLowerCase()}'s own: log in to Twitch as ${channel.toLowerCase()} and run bin/vmstream twitch-auth --broadcaster`);
  }
  const missing = BROADCASTER_SCOPES.filter((s) => !scopes.includes(s));
  if (missing.length) throw new Error(`that token lacks ${missing.join(', ')}: run bin/vmstream twitch-auth --broadcaster again`);
}

export async function validateTwitch(accessToken, http) {
  const url = `${ID}/validate`;
  return jsonOf(await http({ url, headers: { Authorization: `OAuth ${accessToken}` } }), url);
}

function keyOf(t, clientId, v, now) {
  return {
    access_token: t.access_token, refresh_token: t.refresh_token, expires_at: now() + (t.expires_in ?? 3600) * 1000,
    client_id: clientId, login: v?.login ?? null, user_id: v?.user_id ?? null, scope: v?.scopes ?? t.scope ?? [],
  };
}

export async function deviceAuth({ clientId, http, onCode, scopes = [MOD_SCOPE], sleep = realSleep, now = Date.now }) {
  const keyScope = scopes.find((s) => STREAM_KEY_SCOPE.test(s));
  if (keyScope) throw new Error(`not asking for ${keyScope}: nothing here may read the stream key`);
  if (!/^[a-z0-9]{10,64}$/i.test(clientId ?? '')) throw new Error('no Twitch client id: set twitch.clientId in config/chat.js');
  const durl = `${ID}/device`;
  const d = jsonOf(await http({ method: 'POST', url: durl, ...form({ client_id: clientId, scopes: scopes.join(' ') }) }), durl);
  onCode({ uri: d.verification_uri, code: d.user_code, expiresIn: d.expires_in });
  const turl = `${ID}/token`;
  const until = now() + d.expires_in * 1000;
  let wait = (d.interval ?? 5) * 1000;
  while (now() < until) {
    await sleep(wait);
    const res = await http({ method: 'POST', url: turl, ...form({ client_id: clientId, scopes: scopes.join(' '), device_code: d.device_code, grant_type: 'urn:ietf:params:oauth:grant-type:device_code' }) });
    if (res.status === 200) {
      const t = JSON.parse(res.text);
      const v = await validateTwitch(t.access_token, http);
      for (const s of scopes) if (!(v.scopes ?? []).includes(s)) throw new Error(`the token lacks ${s}`);
      const extra = (v.scopes ?? []).find((s) => STREAM_KEY_SCOPE.test(s));
      if (extra) throw new Error(`Twitch gave a token with ${extra}, which can read the stream key; not keeping it. Revoke it at https://www.twitch.tv/settings/connections`);
      return keyOf(t, clientId, v, now);
    }
    let msg = '';
    try { msg = JSON.parse(res.text).message ?? ''; } catch { }
    if (/authorization_pending/.test(msg)) continue;
    if (/slow_down/.test(msg)) { wait += 5000; continue; }
    throw new Error(`Twitch said ${res.status}${msg ? `: ${msg}` : ''}`);
  }
  throw new Error('the code expired before it was approved; run it again');
}

export async function refreshTwitch(key, http, now = Date.now) {
  if (!key.refresh_token || !key.client_id) throw new Error('the Twitch token has nothing to refresh it with; run bin/vmstream twitch-auth');
  const url = `${ID}/token`;
  const t = jsonOf(await http({ method: 'POST', url, ...form({ grant_type: 'refresh_token', refresh_token: key.refresh_token, client_id: key.client_id }) }), url);
  return { ...key, ...keyOf(t, key.client_id, null, now), login: key.login, user_id: key.user_id, scope: t.scope ?? key.scope };
}

export function twitchToken(key, http, { save = async () => {}, now = Date.now } = {}) {
  let current = key;
  let pending = null;
  return async () => {
    if (current.access_token && now() < (current.expires_at ?? Infinity) - 60_000) return current.access_token;
    pending ??= refreshTwitch(current, http, now).then(async (next) => {
      current = next;
      await save(next);
      return next.access_token;
    }).finally(() => { pending = null; });
    return pending;
  };
}
