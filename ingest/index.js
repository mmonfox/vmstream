import { YouTubeChat, YouTubeModeration, youtubeToken } from './youtube.js';
import { TwitchChat, TwitchModeration, twitchToken } from './twitch.js';
import { GreenHeat } from './greenheat.js';
import { KickChat } from './kick.js';
import { readKeyFile, writeKeyFile, KEYS_DIR } from './keys.js';
import { fetchHttp, connectWebSocket } from './net.js';

export { chatMessage } from './message.js';

export async function startIngest({ chat, onMessage, onGesture, onStatus = () => {}, signal, keysDir = KEYS_DIR, http = fetchHttp, connect = connectWebSocket, sleep }) {
  const readers = [];
  const mods = {};
  const extra = sleep ? { sleep } : {};

  const yt = chat.youtube ?? {};
  if (yt.videoId || yt.channel) {
    const reader = new YouTubeChat({ videoId: yt.videoId || null, channel: yt.channel || null, http, onMessage, onStatus, ...extra });
    readers.push(reader.run(signal));
    const key = await readKeyFile('youtube-oauth.json', keysDir);
    if (key) mods.youtube = new YouTubeModeration({ videoId: () => reader.videoId, token: youtubeToken(key, http), http });
  }

  const tw = chat.twitch ?? {};
  if (tw.enabled) {
    readers.push(new TwitchChat({ channel: tw.channel, onMessage, onStatus, connect, ...extra }).run(signal));
    if (tw.greenheat && onGesture) readers.push(new GreenHeat({ channel: tw.channel, onGesture, onStatus, connect, ...extra }).run(signal));
    const key = await readKeyFile('twitch-oauth.json', keysDir);
    if (key?.access_token) {
      const token = twitchToken(key, http, { save: (next) => writeKeyFile('twitch-oauth.json', next, keysDir) });
      mods.twitch = new TwitchModeration({ channel: tw.channel, token, http });
    }
  }

  const kick = chat.kick ?? {};
  if (kick.channel) readers.push(new KickChat({ channel: kick.channel, chatroomId: kick.chatroomId ?? null, onMessage, onStatus, connect, http, ...extra }).run(signal));

  const moderation = {
    timeOut(who, seconds) {
      const client = mods[who.platform];
      if (!client) {
        onStatus({ platform: who.platform, state: 'error', detail: `no ${who.platform} token, ${who.name} not timed out` });
        return Promise.resolve(false);
      }
      return client.timeOut(who.channelId, seconds).then(
        () => true,
        (e) => { onStatus({ platform: who.platform, state: 'error', detail: `time-out for ${who.name} failed: ${e.message}` }); return false; },
      );
    },
    tellMods() {},
  };

  return { moderation, done: Promise.all(readers) };
}
