import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, chmod, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { startIngest } from '../index.js';
import { readKeyFile } from '../keys.js';
import { chatMessage } from '../message.js';
import { fakeHttp, fakeSleep, json, FakeSocket } from './fakes.js';
import { makeBot } from '../../bot/tests/fakes.js';

async function keysDir(t, files) {
  const dir = await mkdtemp(join(tmpdir(), 'vmstream-keys-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  for (const [name, [value, mode]] of Object.entries(files)) {
    await writeFile(join(dir, name), JSON.stringify(value));
    await chmod(join(dir, name), mode);
  }
  return dir;
}

test('key files: missing is fine, readable by others is refused, contents never in errors', async (t) => {
  const dir = await keysDir(t, { 'good.json': [{ access_token: 'secret-1' }, 0o600], 'open.json': [{ access_token: 'secret-2' }, 0o644] });
  assert.equal(await readKeyFile('none.json', dir), null);
  assert.deepEqual(await readKeyFile('good.json', dir), { access_token: 'secret-1' });
  await assert.rejects(readKeyFile('open.json', dir), { message: 'keys/open.json can be read by others; chmod 600 it' });
  await writeFile(join(dir, 'bad.json'), 'secret-3 not json');
  await chmod(join(dir, 'bad.json'), 0o600);
  await assert.rejects(readKeyFile('bad.json', dir), (e) => !e.message.includes('secret-3'));
});

test('one message shape; empty messages are dropped', () => {
  assert.equal(chatMessage({ platform: 'twitch', channelId: '1', rawName: 'a', text: '   ' }), null);
  assert.equal(chatMessage({ platform: 'twitch', channelId: '', rawName: 'a', text: 'hi' }), null);
  assert.deepEqual(Object.keys(chatMessage({ platform: 'youtube', channelId: 'UC1', rawName: 'a', text: 'hi', ts: 1, accountAgeDays: 30 })),
    ['platform', 'channelId', 'rawName', 'text', 'ts', 'isMod', 'isOwner', 'accountAgeDays']);
});

test('both platforms feed the bot, and time-outs go back to the platform they came from', async (t) => {
  const dir = await keysDir(t, { 'twitch-oauth.json': [{ access_token: 'tw-secret' }, 0o600] });
  const { http, calls } = fakeHttp([
    ['GET https://id.twitch.tv/oauth2/validate', json({ client_id: 'cid', user_id: '999' })],
    ['GET https://api.twitch.tv/helix/users', json({ data: [{ id: '111' }] })],
    ['POST https://api.twitch.tv/helix/moderation/bans', json({ data: [{}] })],
  ]);
  const socket = new FakeSocket();
  const controller = new AbortController();
  const status = [];
  const b = await makeBot();
  const ingest = await startIngest({
    chat: { youtube: {}, twitch: { enabled: true, channel: 'somechannel' } },
    onMessage: (m) => b.gate.handle(m),
    onStatus: (s) => status.push(s),
    signal: controller.signal, keysDir: dir, http, connect: () => socket, sleep: fakeSleep(controller, 1).sleep,
  });
  b.gate.moderation = ingest.moderation;

  socket.open();
  const ts = Date.now();
  socket.receive(`@badges=;display-name=Spammer;id=x1;tmi-sent-ts=${ts};user-id=555 :spammer!s@s PRIVMSG #somechannel :!t idiot\r\n`);
  socket.receive(`@badges=;display-name=Spammer;id=x2;tmi-sent-ts=${ts};user-id=555 :spammer!s@s PRIVMSG #somechannel :!t moron\r\n`);
  b.clock.t += 7000;
  socket.receive(`@badges=;display-name=Spammer;id=x3;tmi-sent-ts=${ts};user-id=555 :spammer!s@s PRIVMSG #somechannel :!t loser\r\n`);
  await new Promise((r) => setTimeout(r, 10));
  const ban = calls.find((c) => c.method === 'POST');
  assert.deepEqual(JSON.parse(ban.body), { data: { user_id: '555', duration: 600 } });

  assert.equal(await ingest.moderation.timeOut({ platform: 'youtube', channelId: 'UC1', name: 'someone' }, 600), false);
  assert.deepEqual(status.at(-1), { platform: 'youtube', state: 'error', detail: 'no youtube token, someone not timed out' });
  assert.ok(!JSON.stringify(status).includes('tw-secret'));
  socket.drop();
  await ingest.done;
});
