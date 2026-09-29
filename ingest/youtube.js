import { chatMessage, SeenIds } from './message.js';
import { jsonOf, sleep as realSleep, backoff, where } from './net.js';

const WEB = 'https://www.youtube.com';
const HEADERS = {
  'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/140.0 Safari/537.36',
  'Accept-Language': 'en-US,en;q=0.9',
  Cookie: 'SOCS=CAI',
};

export function extractJson(html, name) {
  const at = html.search(new RegExp(`${name}\\W{1,8}=\\s*\\{|${name}\\.set\\(\\{`));
  if (at < 0) return null;
  const start = html.indexOf('{', at);
  let depth = 0;
  let inString = false;
  for (let i = start; i < html.length; i++) {
    const ch = html[i];
    if (inString) {
      if (ch === '\\') i += 1;
      else if (ch === '"') inString = false;
    } else if (ch === '"') inString = true;
    else if (ch === '{') depth += 1;
    else if (ch === '}' && --depth === 0) {
      try { return JSON.parse(html.slice(start, i + 1)); } catch { return null; }
    }
  }
  return null;
}

export function findLiveVideoId(html) {
  const canonical = /<link rel="canonical" href="https:\/\/www\.youtube\.com\/watch\?v=([\w-]{11})"/.exec(html);
  if (!canonical) return null;
  return /"isLive(?:Now|Content)":true/.test(html) ? canonical[1] : null;
}

const tokenOf = (c) => c?.invalidationContinuationData ?? c?.timedContinuationData ?? c?.reloadContinuationData ?? null;

export function parseChatPage(html) {
  const cfg = extractJson(html, 'ytcfg') ?? {};
  const apiKey = cfg.INNERTUBE_API_KEY ?? /"INNERTUBE_API_KEY":"([^"]+)"/.exec(html)?.[1];
  const clientVersion = cfg.INNERTUBE_CONTEXT_CLIENT_VERSION ?? /"INNERTUBE_CONTEXT_CLIENT_VERSION":"([^"]+)"/.exec(html)?.[1];
  const chat = extractJson(html, 'ytInitialData')?.contents?.liveChatRenderer;
  if (!apiKey || !clientVersion) throw new Error('the live chat page has changed: no API key or client version');
  if (!chat) throw new Error('this video has no live chat');
  const views = chat.header?.liveChatHeaderRenderer?.viewSelector?.sortFilterSubMenuRenderer?.subMenuItems ?? [];
  const all = views.at(-1)?.continuation?.reloadContinuationData?.continuation;
  const continuation = all ?? tokenOf(chat.continuations?.[0])?.continuation;
  if (!continuation) throw new Error('the live chat page has no continuation token');
  return { apiKey, clientVersion, continuation };
}

const textOf = (runs = []) => runs.map((r) => r.text ?? (r.emoji ? (r.emoji.isCustomEmoji ? r.emoji.shortcuts?.[0] : r.emoji.emojiId) : '') ?? '').join('');

export function toMessage(item) {
  const r = item?.liveChatTextMessageRenderer ?? item?.liveChatPaidMessageRenderer;
  if (!r?.message) return null;
  const badges = (r.authorBadges ?? []).map((b) => b.liveChatAuthorBadgeRenderer?.icon?.iconType);
  const msg = chatMessage({
    platform: 'youtube',
    channelId: r.authorExternalChannelId,
    rawName: r.authorName?.simpleText ?? '',
    text: textOf(r.message.runs),
    ts: Math.floor(Number(r.timestampUsec) / 1000),
    isMod: badges.includes('MODERATOR'),
    isOwner: badges.includes('OWNER'),
  });
  return msg && { id: r.id, msg };
}

export function parseChatResponse(json) {
  const live = json?.continuationContents?.liveChatContinuation;
  const next = tokenOf(live?.continuations?.[0]);
  if (!live || !next?.continuation) return { ended: true, items: [] };
  const items = (live.actions ?? []).map((a) => toMessage(a.addChatItemAction?.item)).filter(Boolean);
  return { items, continuation: next.continuation, timeoutMs: next.timeoutMs ?? null };
}

export class YouTubeChat {
  constructor({ videoId = null, channel = null, http, onMessage, onStatus = () => {}, sleep = realSleep, now = Date.now, poll = {} }) {
    if (!videoId && !channel) throw new Error('YouTube chat needs a video id or a channel');
    Object.assign(this, { videoId, channel, http, onMessage, onStatus, sleep, now });
    this.poll = { minMs: 1000, maxMs: 5000, offlineMs: 30_000, ...poll };
    this.seen = new SeenIds();
  }

  #status(state, detail) {
    this.onStatus({ platform: 'youtube', state, ...(detail ? { detail } : {}) });
  }

  async #get(url) {
    const res = await this.http({ url, headers: HEADERS });
    if (res.status !== 200) throw new Error(`${where(url)} answered ${res.status}`);
    return res.text;
  }

  async findLive() {
    const path = this.channel.startsWith('@') ? this.channel : `channel/${this.channel}`;
    return findLiveVideoId(await this.#get(`${WEB}/${path}/live`));
  }

  async run(signal) {
    let failures = 0;
    while (!signal?.aborted) {
      try {
        if (this.channel) {
          this.videoId = await this.findLive();
          if (!this.videoId) {
            this.#status('offline');
            await this.sleep(this.poll.offlineMs, signal);
            continue;
          }
        }
        const ended = await this.#follow(signal, () => { failures = 0; });
        if (ended && !this.channel) return;
      } catch (e) {
        failures += 1;
        this.#status('error', e.message);
        await this.sleep(backoff(failures), signal);
      }
    }
  }

  async #follow(signal, ok) {
    const page = parseChatPage(await this.#get(`${WEB}/live_chat?is_popout=1&v=${encodeURIComponent(this.videoId)}`));
    const url = `${WEB}/youtubei/v1/live_chat/get_live_chat?key=${encodeURIComponent(page.apiKey)}&prettyPrint=false`;
    const since = this.now();
    let { continuation } = page;
    this.#status('live', this.videoId);
    while (!signal?.aborted) {
      const body = JSON.stringify({ context: { client: { clientName: 'WEB', clientVersion: page.clientVersion, hl: 'en' } }, continuation });
      const answer = parseChatResponse(jsonOf(await this.http({ method: 'POST', url, headers: { ...HEADERS, 'Content-Type': 'application/json' }, body }), url));
      ok();
      if (answer.ended) {
        this.#status('ended', this.videoId);
        return true;
      }
      for (const { id, msg } of answer.items) {
        if (msg.ts >= since && this.seen.first(id)) this.onMessage(msg);
      }
      continuation = answer.continuation;
      const wait = Math.min(this.poll.maxMs, Math.max(this.poll.minMs, answer.timeoutMs ?? this.poll.minMs));
      await this.sleep(wait, signal);
    }
    return false;
  }
}

export function youtubeToken(key, http, now = Date.now) {
  let token = key.access_token ?? null;
  let expiresAt = key.expires_at ?? (token ? Infinity : 0);
  return async () => {
    if (token && now() < expiresAt - 60_000) return token;
    if (!key.refresh_token || !key.client_id || !key.client_secret) throw new Error('the YouTube token has expired and there is nothing to refresh it with');
    const url = 'https://oauth2.googleapis.com/token';
    const body = new URLSearchParams({ grant_type: 'refresh_token', refresh_token: key.refresh_token, client_id: key.client_id, client_secret: key.client_secret }).toString();
    const j = jsonOf(await http({ method: 'POST', url, headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body }), url);
    token = j.access_token;
    expiresAt = now() + (j.expires_in ?? 3600) * 1000;
    return token;
  };
}

export class YouTubeModeration {
  #chatIds = new Map();

  constructor({ videoId, token, http }) {
    Object.assign(this, { videoId, token, http });
  }

  async #call(method, url, body) {
    const headers = { Authorization: `Bearer ${await this.token()}`, Accept: 'application/json' };
    if (body) headers['Content-Type'] = 'application/json';
    return jsonOf(await this.http({ method, url, headers, body: body && JSON.stringify(body) }), url);
  }

  async liveChatId() {
    const video = this.videoId();
    if (!video) throw new Error('no live video');
    if (!this.#chatIds.has(video)) {
      const j = await this.#call('GET', `https://www.googleapis.com/youtube/v3/videos?part=liveStreamingDetails&id=${encodeURIComponent(video)}`);
      const id = j.items?.[0]?.liveStreamingDetails?.activeLiveChatId;
      if (!id) throw new Error('the video has no active live chat');
      this.#chatIds.set(video, id);
    }
    return this.#chatIds.get(video);
  }

  async timeOut(channelId, seconds) {
    const snippet = { liveChatId: await this.liveChatId(), type: 'temporary', banDurationSeconds: Math.round(seconds), bannedUserDetails: { channelId } };
    await this.#call('POST', 'https://www.googleapis.com/youtube/v3/liveChat/bans?part=snippet', { snippet });
  }
}
