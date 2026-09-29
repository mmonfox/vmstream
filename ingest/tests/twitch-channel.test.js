import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  TwitchChannel, BROADCASTER_SCOPES, STREAM_KEY_SCOPE, checkBroadcasterKey, deviceAuth, twitchToken, checkTags,
} from '../twitch.js';
import { fakeHttp, json, NOW } from './fakes.js';

const H = 'https://api.twitch.tv/helix';
const VALIDATE = ['GET https://id.twitch.tv/oauth2/validate', json({ client_id: 'cid', login: 'moss_byte', user_id: '111', scopes: [...BROADCASTER_SCOPES] })];
const NO_CONTENT = { status: 204, text: '' };

function channel(routes, { token = async () => 'tw-secret' } = {}) {
  const { http, calls } = fakeHttp([VALIDATE, ...routes]);
  return { ch: new TwitchChannel({ channel: 'Moss_Byte', token, http }), calls };
}
const helix = (calls) => calls.filter((c) => c.url.startsWith(H));
const bodyOf = (call) => JSON.parse(call.body);

function clean(calls) {
  for (const c of calls) {
    assert.ok(!c.url.includes('tw-secret') && !c.url.includes('at-'), `no token in ${c.url}`);
    assert.ok(!/stream[_/]key|streams\/key/i.test(c.url), `no stream key: ${c.url}`);
    if (c.url.startsWith(H)) {
      assert.match(c.headers.Authorization, /^Bearer /);
      assert.equal(c.headers['Client-Id'], 'cid');
    }
  }
}

test('the broadcaster scopes: the six asked for, none of them reads the stream key', () => {
  assert.deepEqual([...BROADCASTER_SCOPES].sort(), [
    'channel:manage:broadcast', 'channel:manage:moderators', 'moderator:manage:automod_settings',
    'moderator:manage:banned_users', 'moderator:manage:chat_messages', 'moderator:read:automod_settings',
  ]);
  assert.ok(!BROADCASTER_SCOPES.some((s) => STREAM_KEY_SCOPE.test(s)));
  assert.ok(STREAM_KEY_SCOPE.test('channel:read:stream_key') && STREAM_KEY_SCOPE.test('channel_read'));
  assert.throws(() => BROADCASTER_SCOPES.push('channel:read:stream_key'), TypeError, 'frozen');
});

test('the device code flow never asks for a stream-key scope, and never keeps a token that has one', async () => {
  const { http, calls } = fakeHttp([]);
  await assert.rejects(deviceAuth({ clientId: 'abcdefghij0123456789', http, onCode() {}, scopes: [...BROADCASTER_SCOPES, 'channel:read:stream_key'] }), /not asking for channel:read:stream_key/);
  assert.equal(calls.length, 0, 'refused before asking Twitch');

  const granted = fakeHttp([
    ['POST https://id.twitch.tv/oauth2/device', json({ device_code: 'dev-1', user_code: 'ABCD-EFGH', verification_uri: 'https://www.twitch.tv/activate', expires_in: 1800, interval: 5 })],
    ['POST https://id.twitch.tv/oauth2/token', json({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 14000 })],
    ['GET https://id.twitch.tv/oauth2/validate', json({ client_id: 'abcdefghij0123456789', login: 'moss_byte', user_id: '111', scopes: [...BROADCASTER_SCOPES, 'channel:read:stream_key'] })],
  ]);
  let t = NOW;
  await assert.rejects(deviceAuth({ clientId: 'abcdefghij0123456789', http: granted.http, onCode() {}, scopes: BROADCASTER_SCOPES, sleep: async (ms) => { t += ms; }, now: () => t }), /can read the stream key; not keeping it/);
  const asked = new URLSearchParams(granted.calls[0].body).get('scopes').split(' ');
  assert.deepEqual(asked, [...BROADCASTER_SCOPES], 'exactly the six');
});

test("a broadcaster key file must be the channel's own, with every scope, and no stream-key scope", () => {
  const key = { login: 'moss_byte', scope: [...BROADCASTER_SCOPES] };
  checkBroadcasterKey(key, 'Moss_Byte');
  assert.throws(() => checkBroadcasterKey({ ...key, login: 'mossmod' }, 'moss_byte'), /mossmod's, not #moss_byte's own: log in to Twitch as moss_byte/);
  assert.throws(() => checkBroadcasterKey({ ...key, login: null }, 'moss_byte'), /nobody's/);
  assert.throws(() => checkBroadcasterKey({ ...key, scope: ['moderator:manage:banned_users'] }, 'moss_byte'), /lacks channel:manage:broadcast, channel:manage:moderators/);
  assert.throws(() => checkBroadcasterKey({ ...key, scope: [...BROADCASTER_SCOPES, 'channel:read:stream_key'] }, 'moss_byte'), /can read the stream key/);
  assert.throws(() => checkBroadcasterKey(key, ''), /set twitch.channel/);
});

test("anyone else's token is refused before anything is changed", async () => {
  const { http, calls } = fakeHttp([['GET https://id.twitch.tv/oauth2/validate', json({ client_id: 'cid', login: 'mossmod', user_id: '999' })]]);
  const ch = new TwitchChannel({ channel: 'moss_byte', token: async () => 'tw-secret', http });
  await assert.rejects(ch.setTitle('hello'), /the token is mossmod's, not #moss_byte's own/);
  assert.equal(helix(calls).length, 0);
  assert.equal(calls[0].headers.Authorization, 'OAuth tw-secret', 'validated in a header');
});

test('info: title, category, tags and language', async () => {
  const { ch, calls } = channel([
    [`GET ${H}/channels?broadcaster_id=111`, json({ data: [{ broadcaster_id: '111', title: 'Chat runs Vista', game_id: '1469308723', game_name: 'Software and Game Development', tags: ['English', 'Windows'], broadcaster_language: 'en' }] })],
  ]);
  assert.deepEqual(await ch.info(), { title: 'Chat runs Vista', category: 'Software and Game Development', categoryId: '1469308723', tags: ['English', 'Windows'], language: 'en' });
  await ch.info();
  assert.equal(calls.filter((c) => c.url.includes('validate')).length, 1, 'validated once');
  clean(calls);
});

test('title: up to 140 characters, sent as the only field changed', async () => {
  const { ch, calls } = channel([[`PATCH ${H}/channels?broadcaster_id=111`, NO_CONTENT]]);
  const long = 'é'.repeat(140);
  assert.equal(await ch.setTitle(`  ${long} `), long, 'trimmed; 140 characters, not bytes');
  await assert.rejects(ch.setTitle('x'.repeat(141)), /141 characters; 140 at most/);
  await assert.rejects(ch.setTitle('   '), /empty/);
  await assert.rejects(ch.setTitle('two\nlines'), /control character/);
  const patches = helix(calls);
  assert.equal(patches.length, 1, 'the refused ones sent nothing');
  assert.deepEqual(bodyOf(patches[0]), { title: long });
  assert.equal(patches[0].headers['Content-Type'], 'application/json');
  clean(calls);
});

test('category: the exact name is set; otherwise nothing changes and the top 5 are offered', async () => {
  const found = ['Windows Simulator', 'Software and Game Development', 'Retro', 'Just Chatting', 'Minecraft', 'Windows'].map((name, i) => ({ id: String(500 + i), name, box_art_url: '' }));
  const { ch, calls } = channel([
    [`GET ${H}/search/categories?query=Windows&first=100`, json({ data: found })],
    [`GET ${H}/search/categories?query=software%20and%20game%20development&first=100`, json({ data: found })],
    [`GET ${H}/search/categories?query=Win`, json({ data: found })],
    [`PATCH ${H}/channels?broadcaster_id=111`, NO_CONTENT],
  ]);
  assert.deepEqual(await ch.setCategory('Windows'), { set: { id: '505', name: 'Windows' }, suggestions: [] }, 'the exact one, not the first');
  assert.deepEqual((await ch.setCategory('software and game development')).set, { id: '501', name: 'Software and Game Development' }, 'case alone may differ');
  const miss = await ch.setCategory('Win');
  assert.deepEqual(miss, { set: null, suggestions: ['Windows Simulator', 'Software and Game Development', 'Retro', 'Just Chatting', 'Minecraft'] });
  await assert.rejects(ch.setCategory(' '), /which category/);
  const patches = helix(calls).filter((c) => c.method === 'PATCH');
  assert.deepEqual(patches.map(bodyOf), [{ game_id: '505' }, { game_id: '501' }], 'no change for the miss');
  clean(calls);
});

test('tags: up to 10, each 1 to 25 letters and digits', async () => {
  const { ch, calls } = channel([[`PATCH ${H}/channels?broadcaster_id=111`, NO_CONTENT]]);
  assert.deepEqual(await ch.setTags(['English', 'Windows', 'Vista', 'windows', 'Español', 'Retro2007']), ['English', 'Windows', 'Vista', 'Español', 'Retro2007'], 'repeats dropped, any language');
  assert.deepEqual(await ch.setTags([]), [], 'an empty list clears them');
  await assert.rejects(ch.setTags(Array.from({ length: 11 }, (_, i) => `tag${i}`)), /11 tags; 10 at most/);
  await assert.rejects(ch.setTags(['x'.repeat(26)]), /1 to 25 letters and digits/);
  for (const bad of ['two words', 'no-dash', 'hash#', '']) assert.throws(() => checkTags([bad]), /can't be a tag/, bad);
  assert.deepEqual(helix(calls).map(bodyOf), [{ tags: ['English', 'Windows', 'Vista', 'Español', 'Retro2007'] }, { tags: [] }]);
  clean(calls);
});

test('moderators: listed across pages, added and removed by login', async () => {
  const { ch, calls } = channel([
    [`GET ${H}/moderation/moderators?broadcaster_id=111&first=100&after=c1`, json({ data: [{ user_id: '3', user_login: 'three' }], pagination: {} })],
    [`GET ${H}/moderation/moderators?broadcaster_id=111&first=100`, json({ data: [{ user_id: '1', user_login: 'one' }, { user_id: '2', user_login: 'two' }], pagination: { cursor: 'c1' } })],
    [`GET ${H}/users?login=mossmod`, json({ data: [{ id: '42', login: 'mossmod' }] })],
    [`GET ${H}/users?login=ghost`, json({ data: [] })],
    [`POST ${H}/moderation/moderators?broadcaster_id=111&user_id=42`, NO_CONTENT],
    [`DELETE ${H}/moderation/moderators?broadcaster_id=111&user_id=42`, NO_CONTENT],
  ]);
  assert.deepEqual(await ch.mods(), ['one', 'two', 'three']);
  await ch.addMod('@MossMod');
  await ch.removeMod('mossmod');
  await assert.rejects(ch.addMod('ghost'), /no Twitch user ghost/);
  await assert.rejects(ch.addMod('not a login'), /isn't a Twitch login/);
  const changes = helix(calls).filter((c) => c.method !== 'GET');
  assert.deepEqual(changes.map((c) => c.line), [
    `POST ${H}/moderation/moderators?broadcaster_id=111&user_id=42`,
    `DELETE ${H}/moderation/moderators?broadcaster_id=111&user_id=42`,
  ]);
  assert.ok(!calls.some((c) => c.url.includes('not%20a%20login')), 'a bad login is never sent');
  clean(calls);
});

test('AutoMod: shown, and set by its overall level 0 to 4', async () => {
  const settings = { broadcaster_id: '111', moderator_id: '111', overall_level: null, aggression: 1, bullying: 0, disability: 0, misogyny: 0, race_ethnicity_or_religion: 1, sex_based_terms: 0, sexuality_sex_or_gender: 0, swearing: 0 };
  const { ch, calls } = channel([
    [`GET ${H}/moderation/automod/settings?broadcaster_id=111&moderator_id=111`, json({ data: [settings] })],
    [`PUT ${H}/moderation/automod/settings?broadcaster_id=111&moderator_id=111`, (req) => json({ data: [{ ...settings, overall_level: JSON.parse(req.body).overall_level, aggression: 3 }] })],
  ]);
  assert.equal((await ch.automod()).overall_level, null);
  assert.equal((await ch.setAutomod('3')).overall_level, 3);
  assert.equal((await ch.setAutomod(0)).overall_level, 0);
  for (const bad of ['5', '-1', '2.5', 'high', '']) await assert.rejects(ch.setAutomod(bad), /whole number from 0 to 4/, bad);
  assert.deepEqual(helix(calls).filter((c) => c.method === 'PUT').map(bodyOf), [{ overall_level: 3 }, { overall_level: 0 }]);
  clean(calls);
});

test('time-outs and unbans, as the broadcaster', async () => {
  const { ch, calls } = channel([
    [`GET ${H}/users?login=spammer`, json({ data: [{ id: '333', login: 'spammer' }] })],
    [`POST ${H}/moderation/bans?broadcaster_id=111&moderator_id=111`, json({ data: [{ broadcaster_id: '111', user_id: '333' }] })],
    [`DELETE ${H}/moderation/bans?broadcaster_id=111&moderator_id=111&user_id=333`, NO_CONTENT],
  ]);
  await ch.timeOut('spammer', '600', ' links in chat ');
  await ch.timeOut('spammer', 1209600);
  await ch.unban('Spammer');
  for (const bad of ['0', '1209601', '10m', '-5', '']) await assert.rejects(ch.timeOut('spammer', bad), /a time-out is a whole number from 1 to 1209600/, bad);
  await assert.rejects(ch.timeOut('spammer', 60, 'x'.repeat(501)), /over 500 characters/);
  await assert.rejects(ch.unban('bad/login'), /isn't a Twitch login/);
  const bans = helix(calls).filter((c) => c.method === 'POST');
  assert.deepEqual(bans.map(bodyOf), [{ data: { user_id: '333', duration: 600, reason: 'links in chat' } }, { data: { user_id: '333', duration: 1209600 } }]);
  assert.equal(helix(calls).filter((c) => c.method === 'DELETE').length, 1);
  clean(calls);
});

test("Twitch's refusals come back as errors that say where, and never carry the token", async () => {
  const { ch, calls } = channel([
    [`GET ${H}/users?login=vipfriend`, json({ data: [{ id: '77' }] })],
    [`POST ${H}/moderation/moderators`, json({ error: 'Unprocessable Entity', status: 422, message: 'user is a vip' }, 422)],
  ]);
  const err = await ch.addMod('vipfriend').catch((e) => e);
  assert.equal(err.message, 'api.twitch.tv/helix/moderation/moderators answered 422: user is a vip');
  assert.ok(!String(err.stack).includes('tw-secret'));
  clean(calls);
});

test('an expired broadcaster token is refreshed first, saved, and the new one used', async () => {
  const saved = [];
  const { http, calls } = fakeHttp([
    ['POST https://id.twitch.tv/oauth2/token', json({ access_token: 'at-2', refresh_token: 'rt-2', expires_in: 14000, scope: [...BROADCASTER_SCOPES] })],
    VALIDATE,
    [`PATCH ${H}/channels?broadcaster_id=111`, NO_CONTENT],
  ]);
  const key = { access_token: 'at-1', refresh_token: 'rt-1', expires_at: NOW - 1, client_id: 'abcdefghij0123456789', login: 'moss_byte', user_id: '111', scope: [...BROADCASTER_SCOPES] };
  const token = twitchToken(key, http, { save: async (k) => saved.push(k), now: () => NOW });
  const ch = new TwitchChannel({ channel: 'moss_byte', token, http });
  await ch.setTitle('fresh');
  assert.equal(saved.length, 1);
  assert.deepEqual([saved[0].refresh_token, saved[0].login], ['rt-2', 'moss_byte']);
  assert.equal(helix(calls)[0].headers.Authorization, 'Bearer at-2');
  assert.match(calls[0].body, /refresh_token=rt-1/, 'the refresh token goes in the POST body');
  clean(calls);
});
