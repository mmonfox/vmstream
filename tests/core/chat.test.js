import { test } from 'node:test';
import assert from 'node:assert/strict';
import { startIngest } from '../../ingest/index.js';
import { FakeSocket, fixture, NOW } from '../../ingest/tests/fakes.js';
import { makeBot } from '../../bot/tests/fakes.js';

test('a Twitch message reaches the bot with platform twitch', async () => {
  const b = await makeBot();
  b.clock.t = NOW + 60_000;
  const sockets = [];
  const controller = new AbortController();
  const ingest = await startIngest({
    chat: { youtube: {}, twitch: { enabled: true, channel: 'moss_byte' } },
    onMessage: (m) => b.gate.handle(m),
    connect: () => { const s = new FakeSocket(); sockets.push(s); return s; },
    keysDir: '/nonexistent',
    signal: controller.signal,
  });
  const [irc] = sockets;
  irc.open();
  assert.equal(irc.sent[3], 'JOIN #moss_byte');
  irc.receive(fixture('twitch_join.txt'));
  const line = '@badges=;display-name=Pixel\\sGoose;id=tw-9;mod=0;room-id=3141592653;tmi-sent-ts=' + (Date.now() + 1000) + ';user-id=777 :pixelgoose!pixelgoose@pixelgoose.tmi.twitch.tv PRIVMSG #moss_byte :!k enter';
  irc.receive(line);
  const person = b.gate.people.get('twitch:777');
  assert.ok(person, 'known as twitch:777');
  assert.equal(person.platform, 'twitch');
  const shown = [...b.stage.lines.values()].find((l) => l.raw === '!k enter');
  assert.equal(shown.platform, 'twitch');
  assert.equal(shown.who, 'pixelgoose');
  controller.abort();
  await ingest.done;
});
