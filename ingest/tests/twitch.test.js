import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseIrc, toMessage, TwitchChat, TwitchModeration, IRC_URL, deviceAuth, twitchToken, MOD_SCOPE } from '../twitch.js';
import { fixture, fakeHttp, fakeSleep, json, FakeSocket, NOW } from './fakes.js';

const lines = (name) => fixture(name).split('\r\n').filter(Boolean);

test('IRC lines: tags with escapes, prefix, command, trailing', () => {
  const irc = parseIrc(lines('twitch_chat.txt')[1]);
  assert.equal(irc.command, 'PRIVMSG');
  assert.deepEqual(irc.params, ['#somechannel', '!veto 145']);
  assert.equal(irc.tags['display-name'], 'Mod Person');
  assert.equal(irc.prefix, 'modperson!modperson@modperson.tmi.twitch.tv');
  assert.deepEqual(parseIrc('PING :tmi.twitch.tv'), { tags: {}, prefix: null, command: 'PING', params: ['tmi.twitch.tv'] });
  assert.equal(parseIrc('@a=x\\:y\\\\z\\s :p CMD #c').tags.a, 'x;y\\z ');
});

test('chat lines become messages: the broadcaster is the owner, mods are mods, /me is plain text', () => {
  const [owner, mod, me, late] = lines('twitch_chat.txt').map(parseIrc).map(toMessage);
  assert.deepEqual(owner.msg, { platform: 'twitch', channelId: '111', rawName: 'SomeChannel', text: '!reset', ts: 1_790_000_100_500, isMod: false, isOwner: true });
  assert.deepEqual([mod.msg.rawName, mod.msg.isMod, mod.msg.isOwner], ['Mod Person', true, false]);
  assert.equal(me.msg.text, '!k enter');
  assert.equal(late.msg.rawName, 'late', 'no display name: the login');
  assert.equal(toMessage(parseIrc('PING :tmi.twitch.tv')), null);
});

test('reads anonymously, answers PING, skips the backlog and repeats, and reconnects', async () => {
  const sockets = [];
  const connect = (url) => { assert.equal(url, IRC_URL); const s = new FakeSocket(); sockets.push(s); return s; };
  const controller = new AbortController();
  const { sleep, waits } = fakeSleep(controller, 2);
  const got = [];
  const status = [];
  const chat = new TwitchChat({ channel: 'SomeChannel', onMessage: (m) => got.push(m), onStatus: (s) => status.push(s), connect, sleep, now: () => NOW });
  const running = chat.run(controller.signal);

  const [first] = sockets;
  first.open();
  assert.deepEqual(first.sent.slice(0, 2), ['CAP REQ :twitch.tv/tags twitch.tv/commands', 'PASS SCHMOOPIIE']);
  assert.match(first.sent[2], /^NICK justinfan\d+$/);
  assert.equal(first.sent[3], 'JOIN #somechannel');
  first.receive(fixture('twitch_join.txt'));
  first.receive(fixture('twitch_chat.txt'));
  first.receive(lines('twitch_chat.txt')[0]);
  assert.equal(first.sent.at(-1), 'PONG :tmi.twitch.tv');
  assert.deepEqual(got.map((m) => m.text), ['!reset', '!veto 145', '!k enter']);

  first.receive(':tmi.twitch.tv RECONNECT');
  await new Promise((r) => setImmediate(r));
  assert.equal(first.closed, true);
  assert.equal(sockets.length, 2, 'connected again');
  sockets[1].open();
  sockets[1].drop();
  await running;
  assert.deepEqual(waits, [1000, 2000], 'a dropped connection that never joined waits longer');
  assert.deepEqual(status.map((s) => s.state), ['live', 'reconnecting', 'reconnecting']);
});

test('time-outs go through Helix with the token owner as the moderator', async () => {
  const { http, calls } = fakeHttp([
    ['GET https://id.twitch.tv/oauth2/validate', json({ client_id: 'cid', login: 'modbot', user_id: '999' })],
    ['GET https://api.twitch.tv/helix/users?login=somechannel', json({ data: [{ id: '111' }] })],
    ['POST https://api.twitch.tv/helix/moderation/bans?broadcaster_id=111&moderator_id=999', json({ data: [{}] })],
  ]);
  const mod = new TwitchModeration({ channel: 'SomeChannel', token: async () => 'tw-secret', http });
  await mod.timeOut('333', 600);
  await mod.timeOut('444', 0.2);
  assert.equal(calls[0].headers.Authorization, 'OAuth tw-secret');
  const bans = calls.filter((c) => c.method === 'POST');
  assert.deepEqual(bans.map((c) => JSON.parse(c.body)), [{ data: { user_id: '333', duration: 600 } }, { data: { user_id: '444', duration: 1 } }]);
  assert.equal(bans[0].headers['Client-Id'], 'cid');
  assert.equal(calls.filter((c) => c.line.includes('validate')).length, 1, 'ids are looked up once');
});

test('a bad channel name is refused', () => {
  assert.throws(() => new TwitchChat({ channel: 'no spaces/allowed', onMessage() {} }), /channel login/);
});

test('a moderator token by the device code flow: the user approves, nothing is secret', async () => {
  const { http, calls } = fakeHttp([
    ['POST https://id.twitch.tv/oauth2/device', json({ device_code: 'dev-1', user_code: 'ABCD-EFGH', verification_uri: 'https://www.twitch.tv/activate?public=true&device-code=ABCDEFGH', expires_in: 1800, interval: 5 })],
    ['POST https://id.twitch.tv/oauth2/token', [json({ status: 400, message: 'authorization_pending' }, 400), json({ access_token: 'at-1', refresh_token: 'rt-1', expires_in: 14000, scope: [MOD_SCOPE], token_type: 'bearer' })]],
    ['GET https://id.twitch.tv/oauth2/validate', json({ client_id: 'abcdefghij0123456789', login: 'mossmod', user_id: '42', scopes: [MOD_SCOPE], expires_in: 14000 })],
  ]);
  const shown = [];
  let t = NOW;
  const key = await deviceAuth({ clientId: 'abcdefghij0123456789', http, onCode: (c) => shown.push(c), sleep: async (ms) => { t += ms; }, now: () => t });
  assert.deepEqual(shown, [{ uri: 'https://www.twitch.tv/activate?public=true&device-code=ABCDEFGH', code: 'ABCD-EFGH', expiresIn: 1800 }]);
  assert.deepEqual(key, { access_token: 'at-1', refresh_token: 'rt-1', expires_at: NOW + 10_000 + 14_000_000, client_id: 'abcdefghij0123456789', login: 'mossmod', user_id: '42', scope: [MOD_SCOPE] });
  const tokenCalls = calls.filter((c) => c.url.endsWith('/token'));
  assert.equal(tokenCalls.length, 2, 'it waited while the user had not approved yet');
  assert.match(tokenCalls[0].body, /grant_type=urn%3Aietf%3Aparams%3Aoauth%3Agrant-type%3Adevice_code/);
  assert.ok(!calls.some((c) => /secret/.test(c.body ?? '')), 'no client secret anywhere');
  await assert.rejects(deviceAuth({ clientId: '', http, onCode() {} }), /set twitch.clientId in config\/chat.js/);
});

test('the Twitch token refreshes before it expires, and every refresh is saved', async () => {
  const { http, calls } = fakeHttp([
    ['POST https://id.twitch.tv/oauth2/token', [json({ access_token: 'at-2', refresh_token: 'rt-2', expires_in: 14000, scope: [MOD_SCOPE] }), json({ access_token: 'at-3', refresh_token: 'rt-3', expires_in: 14000 })]],
  ]);
  let t = NOW;
  const saved = [];
  const key = { access_token: 'at-1', refresh_token: 'rt-1', expires_at: NOW + 120_000, client_id: 'abcdefghij0123456789', login: 'mossmod', user_id: '42', scope: [MOD_SCOPE] };
  const token = twitchToken(key, http, { save: async (k) => saved.push(k), now: () => t });
  assert.equal(await token(), 'at-1');
  t += 61_000;
  const [a, b] = await Promise.all([token(), token()]);
  assert.deepEqual([a, b], ['at-2', 'at-2'], 'one refresh for both');
  assert.equal(calls.length, 1);
  assert.match(calls[0].body, /grant_type=refresh_token&refresh_token=rt-1&client_id=abcdefghij0123456789/);
  assert.deepEqual([saved[0].refresh_token, saved[0].login, saved[0].user_id], ['rt-2', 'mossmod', '42'], 'the new refresh token is kept');
  t += 14_000_000;
  assert.equal(await token(), 'at-3');
  assert.match(calls[1].body, /refresh_token=rt-2/, 'the saved one is used next');
});
