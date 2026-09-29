import { test } from 'node:test';
import assert from 'node:assert/strict';
import { KickChat, kickMessage } from '../kick.js';

test('a Kick chat event becomes the bot\'s message, with mods and the broadcaster marked', () => {
  const m = kickMessage({ id: 'a1', content: '!c C7', created_at: '2026-09-29T20:00:00Z', sender: { id: 42, username: 'Pixel_Otter', slug: 'pixel_otter', identity: { badges: [{ type: 'moderator' }] } } }, 'somechannel');
  assert.deepEqual(m, { id: 'a1', msg: { platform: 'kick', channelId: '42', rawName: 'Pixel_Otter', text: '!c C7', ts: Date.parse('2026-09-29T20:00:00Z'), isMod: true, isOwner: false } });
  assert.equal(kickMessage({ content: 'x', sender: {} }), null);
});

test('it subscribes to the channel\'s room and passes new messages on, once', async () => {
  const sent = [];
  let ws;
  const connect = () => {
    const on = {};
    ws = { addEventListener: (e, f) => { on[e] = f; }, send: (t) => sent.push(JSON.parse(t)), close: () => on.close?.(), on };
    return ws;
  };
  const got = [];
  const ctl = new AbortController();
  const chat = new KickChat({ channel: 'SomeChannel', chatroomId: 99, onMessage: (m) => got.push(m), connect, now: () => 0, sleep: async () => {} });
  const running = chat.run(ctl.signal);
  await new Promise((r) => setImmediate(r));
  const say = (event, data) => ws.on.message({ data: JSON.stringify({ event, data }) });
  say('pusher:connection_established', '{}');
  assert.deepEqual(sent[0], { event: 'pusher:subscribe', data: { auth: '', channel: 'chatrooms.99.v2' } });
  say('pusher_internal:subscription_succeeded', '{}');
  const msg = JSON.stringify({ id: 'm1', content: 'hi', created_at: '2026-09-29T20:00:00Z', sender: { id: 7, username: 'someone' } });
  say('App\\Events\\ChatMessageEvent', msg);
  say('App\\Events\\ChatMessageEvent', msg);
  assert.equal(got.length, 1);
  ctl.abort();
  await running;
});
