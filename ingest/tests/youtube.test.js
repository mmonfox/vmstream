import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseChatPage, parseChatResponse, extractJson, findLiveVideoId, YouTubeChat, YouTubeModeration, youtubeToken } from '../youtube.js';
import { fixture, fakeHttp, fakeSleep, ok, json, NOW } from './fakes.js';

const PAGE = 'GET https://www.youtube.com/live_chat?is_popout=1&v=';
const POLL = 'POST https://www.youtube.com/youtubei/v1/live_chat/get_live_chat?key=AIzaFAKE-web-key';

test('the live_chat page gives the key, the client version and the "Live chat" token', () => {
  assert.deepEqual(parseChatPage(fixture('live_chat.html')), {
    apiKey: 'AIzaFAKE-web-key', clientVersion: '2.20260920.01.00', continuation: 'ALL_CHAT_TOKEN',
  });
  assert.throws(() => parseChatPage('<html>nothing</html>'), /has changed/);
  assert.throws(() => parseChatPage('ytcfg.set({"INNERTUBE_API_KEY":"k","INNERTUBE_CONTEXT_CLIENT_VERSION":"v"});'), /no live chat/);
});

test('embedded JSON is found even with braces and quotes inside strings', () => {
  assert.deepEqual(extractJson('var x = 1; var ytInitialData = {"a":"}{\\"","b":{"c":[1]}};</script>', 'ytInitialData'), { a: '}{"', b: { c: [1] } });
  assert.equal(extractJson('nothing here', 'ytInitialData'), null);
});

test('a channel page tells whether it is live', () => {
  assert.equal(findLiveVideoId(fixture('channel_live.html')), 'Vid_eo-1234');
  assert.equal(findLiveVideoId(fixture('channel_offline.html')), null);
});

test('chat answers become messages: text with emoji, owners, mods, paid messages; the rest is skipped', () => {
  const one = parseChatResponse(JSON.parse(fixture('get_live_chat_1.json')));
  assert.deepEqual([one.continuation, one.timeoutMs], ['NEXT_1', 800]);
  assert.deepEqual(one.items.map((i) => i.id), ['m-old', 'm-1', 'm-2']);
  assert.deepEqual(one.items[1].msg, {
    platform: 'youtube', channelId: 'UCpixel', rawName: 'Pixel Goose 🦆', text: '!c C7 🦆 go', ts: 1_790_000_100_500, isMod: false, isOwner: false,
  });
  assert.deepEqual([one.items[2].msg.text, one.items[2].msg.isOwner], ['!os xp :yt-custom:', true]);
  const two = parseChatResponse(JSON.parse(fixture('get_live_chat_2.json')));
  assert.deepEqual([two.items[1].msg.text, two.items[1].msg.isMod], ['!veto 145', true]);
  assert.deepEqual(parseChatResponse(JSON.parse(fixture('get_live_chat_ended.json'))), { ended: true, items: [] });
});

test('polling follows the tokens, delivers each message once, skips the backlog, and stops when chat ends', async () => {
  const { http, calls } = fakeHttp([
    [PAGE, ok(fixture('live_chat.html'))],
    [POLL, [ok(fixture('get_live_chat_1.json')), ok(fixture('get_live_chat_2.json')), ok(fixture('get_live_chat_ended.json'))]],
  ]);
  const got = [];
  const status = [];
  const controller = new AbortController();
  const { sleep, waits } = fakeSleep(controller);
  const chat = new YouTubeChat({ videoId: 'Vid_eo-1234', http, onMessage: (m) => got.push(m), onStatus: (s) => status.push(s), sleep, now: () => NOW });
  await chat.run(controller.signal);

  assert.deepEqual(got.map((m) => [m.rawName, m.text]), [
    ['Pixel Goose 🦆', '!c C7 🦆 go'], ['The Owner', '!os xp :yt-custom:'], ['A Mod', '!veto 145'],
  ]);
  const bodies = calls.filter((c) => c.method === 'POST').map((c) => JSON.parse(c.body));
  assert.deepEqual(bodies.map((b) => b.continuation), ['ALL_CHAT_TOKEN', 'NEXT_1', 'NEXT_2']);
  assert.equal(bodies[0].context.client.clientVersion, '2.20260920.01.00');
  assert.deepEqual(waits, [1000, 5000], 'the wait is kept between 1 and 5 s');
  assert.deepEqual(status.map((s) => s.state), ['live', 'ended']);
});

test('a channel waits while offline, then follows its stream', async () => {
  const { http } = fakeHttp([
    ['GET https://www.youtube.com/@somechannel/live', [ok(fixture('channel_offline.html')), ok(fixture('channel_live.html'))]],
    [PAGE, ok(fixture('live_chat.html'))],
    [POLL, ok(fixture('get_live_chat_1.json'))],
  ]);
  const got = [];
  const controller = new AbortController();
  const { sleep, waits } = fakeSleep(controller, 3);
  const chat = new YouTubeChat({ channel: '@somechannel', http, onMessage: (m) => got.push(m), sleep, now: () => NOW });
  await chat.run(controller.signal);
  assert.equal(waits[0], 30_000, 'offline: look again in 30 s');
  assert.equal(chat.videoId, 'Vid_eo-1234');
  assert.equal(got.length, 2);
});

test('errors back off, then start again from a fresh page', async () => {
  const { http, calls } = fakeHttp([
    [PAGE, ok(fixture('live_chat.html'))],
    [POLL, [{ status: 500, text: '{"error":{"message":"backend error"}}' }, ok(fixture('get_live_chat_ended.json'))]],
  ]);
  const status = [];
  const controller = new AbortController();
  const { sleep, waits } = fakeSleep(controller);
  await new YouTubeChat({ videoId: 'Vid_eo-1234', http, onMessage: () => {}, onStatus: (s) => status.push(s), sleep, now: () => NOW }).run(controller.signal);
  assert.deepEqual(waits, [1000]);
  assert.equal(calls.filter((c) => c.line.startsWith(PAGE)).length, 2);
  assert.equal(status[1].detail, 'www.youtube.com/youtubei/v1/live_chat/get_live_chat answered 500: backend error');
  assert.ok(!status.some((s) => s.detail?.includes('AIza')), 'no key in status lines');
});

test('time-outs go through the Data API, with a refreshed token that never shows in errors', async () => {
  let t = 0;
  const { http, calls } = fakeHttp([
    ['POST https://oauth2.googleapis.com/token', json({ access_token: 'ya29.fresh', expires_in: 3600 })],
    ['GET https://www.googleapis.com/youtube/v3/videos?part=liveStreamingDetails&id=Vid_eo-1234', json({ items: [{ liveStreamingDetails: { activeLiveChatId: 'CHAT-1' } }] })],
    ['POST https://www.googleapis.com/youtube/v3/liveChat/bans?part=snippet', [json({ kind: 'youtube#liveChatBan' }), json({ error: { message: 'Forbidden' } }, 403)]],
  ]);
  const token = youtubeToken({ access_token: 'ya29.old', expires_at: 1000, refresh_token: 'r', client_id: 'c', client_secret: 's' }, http, () => t);
  const mod = new YouTubeModeration({ videoId: () => 'Vid_eo-1234', token, http });
  t = 5000;
  await mod.timeOut('UCspam', 600);
  const ban = calls.at(-1);
  assert.equal(ban.headers.Authorization, 'Bearer ya29.fresh');
  assert.deepEqual(JSON.parse(ban.body), { snippet: { liveChatId: 'CHAT-1', type: 'temporary', banDurationSeconds: 600, bannedUserDetails: { channelId: 'UCspam' } } });
  assert.match(calls[0].body, /grant_type=refresh_token/);

  const err = await mod.timeOut('UCspam', 600).catch((e) => e);
  assert.equal(err.message, 'www.googleapis.com/youtube/v3/liveChat/bans answered 403: Forbidden');
  assert.ok(!err.message.includes('ya29'));
  assert.equal(calls.filter((c) => c.line.includes('/videos?')).length, 1, 'the chat id is looked up once');
});
