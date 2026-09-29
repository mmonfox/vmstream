import { test } from 'node:test';
import assert from 'node:assert/strict';
import { cardsFor } from '../page/js/guide.js';
import { parse } from '../../bot/parser.js';
import limits from '../../config/limits.js';
import aliases from '../../config/aliases.js';

const want = { p: true, net: true, tip: true, stream: true };
const S = (slots, extra = {}) => ({ layout: slots[2] ? 2 : 1, slots, systems: ['vista', 'win10', 'minecraft'], ...extra });
const keys = (cards) => cards.map((c) => c[0]);
const codes = (cards) => cards.flatMap((c) => c[3].join(' ').match(/<code>[^<]*<\/code>/g) ?? [])
  .map((h) => h.slice(6, -7).replace(/&amp;/g, '&').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&#39;/g, "'").replace(/&quot;/g, '"'));

test('every command a card shows is one the bot takes', () => {
  const all = [
    cardsFor(S({ 1: 'vista', 2: 'win10' }), want),
    cardsFor(S({ 1: 'minecraft' }), want),
    cardsFor(S({ 1: 'minecraft' }, { items: { 1: true } }), want),
    cardsFor(S({ 1: 'vista' }), want),
    cardsFor(S({ 1: 'sm64' }), want),
  ];
  const seen = new Set(all.flatMap(codes).filter((t) => t.startsWith('!')));
  assert.ok(seen.size > 30, `only ${seen.size} commands`);
  for (const t of seen) {
    const r = parse(t, { limits, aliases });
    assert.equal(r.length, 1, `${t}: one command`);
    assert.equal(r[0].error, undefined, `${t}: ${r[0].error}`);
  }
});

test('the round follows what runs', () => {
  const pc = keys(cardsFor(S({ 1: 'vista' }), want));
  assert.equal(pc[0], 'squares', 'where C7 is comes first');
  assert.ok(pc.includes('admin'), 'Vista has UAC');
  assert.ok(!pc.some((k) => k.startsWith('mc-')));
  for (const gone of ['mods', 'revert', 'bookmark', 'apps', 'keynames', 'finer']) assert.ok(!pc.includes(gone), `no ${gone} card`);
  assert.ok(!keys(cardsFor(S({ 1: 'xp' }), want)).includes('admin'), 'XP has no UAC prompt to click');
  assert.ok(!keys(cardsFor(S({ 1: 'vista' }), { ...want, p: false })).includes('press'), '!p only with the helper');
  assert.ok(!keys(cardsFor(S({ 1: 'vista' }), { ...want, stream: false })).includes('video'), 'the phone page has no clicks on the video');
  assert.ok(!keys(cardsFor(S({ 1: 'vista' }), { ...want, tip: false })).includes('tip'));

  const mc = keys(cardsFor(S({ 1: 'minecraft' }), want));
  assert.ok(mc[0].startsWith('mc-') && !mc.includes('keys') && !mc.includes('drag'), 'Minecraft alone: its own cards, not a PC\'s');
  const menu = keys(cardsFor(S({ 1: 'minecraft' }, { items: { 1: true } }), want));
  assert.ok(menu.every((k) => k.startsWith('inv-')) && menu.includes('inv-craft'), 'a chest or the inventory: only its clicks');
  const both = keys(cardsFor(S({ 1: 'vista', 2: 'minecraft' }), want));
  assert.ok(both.includes('mc-walk') && both.includes('drag'), 'one of each: both sets');
  assert.deepEqual(keys(cardsFor(S({ 1: 'vista', 2: 'win10' }), want)).filter((k) => k === 'join'), ['join']);
  const m64 = keys(cardsFor(S({ 1: 'sm64' }), want));
  assert.ok(m64[0].startsWith('m64-') && !m64.some((k) => ['squares', 'drag', 'keys', 'video'].includes(k) || k.startsWith('mc-')), 'Mario 64 alone: its own cards, no clicks or menus');
  assert.ok(keys(cardsFor(S({ 1: 'sm64', 2: 'minecraft' }), want)).includes('mc-mine'), 'with Minecraft beside it, both games');
});

test("an item screen's cards use its real slot numbers: the inventory's grid and result, a furnace's input and fuel", () => {
  const want = { p: true, net: true, tip: false, stream: false };
  const inv = [[1, 0, 0, 48], [37, 300, 60, 48, 'grid', 0, ''], [41, 420, 80, 48, 'result', 0, ''], [42, 20, 20, 48, 'armor', 0, '']];
  const cards = cardsFor({ layout: 1, slots: { 1: 'minecraft' }, items: { 1: true }, slotmap: { 1: inv }, itemScreen: { 1: 'inventory' } }, want);
  const text = cards.map((x) => x[3].join(' ')).join(' | ');
  assert.equal(cards[0][0], 'inv-craft', 'crafting by name comes first');
  assert.match(text, /!mv 12 37/);
  assert.match(text, /!c 41/);
  const furnace = [[37, 0, 0, 48, 'input', 0, ''], [38, 0, 60, 48, 'fuel', 0, ''], [39, 90, 30, 48, 'result', 0, '']];
  const f = cardsFor({ layout: 1, slots: { 1: 'minecraft' }, items: { 1: true }, slotmap: { 1: furnace }, itemScreen: { 1: 'furnace' } }, want);
  assert.match(f.map((x) => x[3].join(' ')).join(' '), /!mv 12 37.*!mv 12 38/);
  assert.ok(!f.some((x) => x[0] === 'inv-quick'), 'no chest line on a furnace');
  const old = cardsFor({ layout: 1, slots: { 1: 'minecraft' }, items: { 1: true }, slotmap: { 1: [[1, 0, 0, 48]] }, itemScreen: { 1: null } }, want);
  assert.deepEqual(old.map((x) => x[0]), ['inv-nums', 'inv-mv', 'inv-quick', 'inv-take', 'inv-name', 'inv-craft', 'inv-spread']);
});
