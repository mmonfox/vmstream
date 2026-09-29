import { test } from 'node:test';
import assert from 'node:assert/strict';
import { foldName, fallbackName, NameBook } from '../names.js';

test('stream names are folded from YouTube names', () => {
  assert.equal(foldName('Čėūna'), 'ceuna');
  assert.equal(foldName('Pixel Goose 🦆'), 'pixelgoose');
  assert.equal(foldName('Ріхеl'), 'pixel');
  assert.equal(foldName('ＫＩＷＩ_bytes'), 'kiwi_bytes');
  assert.equal(foldName('__a___b__'), 'a_b');
  assert.equal(foldName('x'.repeat(30)), 'x'.repeat(20));
  assert.equal(foldName('🦆🦆🦆'), '');
});

test('nothing left means viewer plus 4 digits from the channel id, the same every time', () => {
  const book = new NameBook();
  const name = book.nameFor('UCduck', '🦆🦆');
  assert.match(name, /^viewer\d{4}$/);
  assert.equal(name, fallbackName('UCduck'));
  assert.equal(book.nameFor('UCduck', 'now has a name'), name, 'stable for the whole stream');
});

test('collisions get a short number, still within 20 characters', () => {
  const book = new NameBook();
  assert.equal(book.nameFor('a', 'Pixel Goose'), 'pixelgoose');
  assert.equal(book.nameFor('b', 'pixelgoose!'), 'pixelgoose2');
  assert.equal(book.nameFor('c', 'PIXELGOOSE'), 'pixelgoose3');
  const long = 'y'.repeat(20);
  assert.equal(book.nameFor('d', long), long);
  assert.equal(book.nameFor('e', long), `${'y'.repeat(19)}2`);
});

test('a name with a blocked word becomes viewer plus digits', () => {
  const book = new NameBook({ isBlocked: (n) => n.includes('idiot') });
  assert.match(book.nameFor('UCx', 'big_idiot'), /^viewer\d{4}$/);
});

test('reports find people however their name is written', () => {
  const book = new NameBook();
  book.nameFor('s', 'Spamton 🙂');
  book.nameFor('p1', 'pixelgoose');
  book.nameFor('p2', 'pixelmoose');
  assert.deepEqual(book.lookup('@Spämtön🙂'), { id: 's', name: 'spamton' });
  assert.deepEqual(book.lookup('ЅРАМТОN'), { id: 's', name: 'spamton' });
  assert.deepEqual(book.lookup('spam'), { id: 's', name: 'spamton' }, 'unambiguous prefix of 4');
  assert.equal(book.lookup('spa').error, 'none', 'prefixes need 4 characters');
  assert.equal(book.lookup('pixel').error, 'ambiguous');
  assert.deepEqual(book.lookup('pixelg'), { id: 'p1', name: 'pixelgoose' });
  assert.equal(book.lookup('nobody').error, 'none');
});

test("names can't be borrowed across platforms: the owner's are theirs, and a mod takes theirs back", async () => {
  const { People } = await import('../people.js');
  const limits = () => ({ names: { maxLen: 20, reserved: ['moss_byte'] }, people: { activeMinutes: 10, newMinutes: 5 } });
  const people = new People(new NameBook(), limits);
  const see = (platform, channelId, rawName, roles = {}) => people.see({ platform, channelId, rawName, ...roles }, 0);
  assert.equal(see('youtube', 'UCfake', 'moss_byte').name, 'moss_byte_yt');
  assert.equal(see('youtube', 'UCfake2', 'MOSS BYTE!').name, 'mossbyte_yt', 'underscores or not');
  assert.equal(see('twitch', '111', 'moss_byte', { isOwner: true }).name, 'moss_byte');
  assert.equal(see('host', 'owner', 'moss_byte', { isOwner: true }).name, 'moss_byte2', "the owner's own second account: a number is fine");
  assert.equal(see('youtube', 'UCcopy', 'coolmod').name, 'coolmod');
  assert.equal(see('twitch', '222', 'CoolMod', { isMod: true }).name, 'coolmod');
  assert.equal(people.get('youtube:UCcopy').name, 'coolmod_yt');
  assert.equal(see('youtube', 'UCcopy2', 'coolmod').name, 'coolmod_yt2', "never a bare number after a mod's name");
  assert.equal(see('twitch', '333', 'helper').name, 'helper');
  assert.equal(see('youtube', 'UChelper', 'helper').name, 'helper2');
  assert.equal(see('youtube', 'UChelper', 'helper', { isMod: true }).name, 'helper', 'made a mod: they take it back');
  assert.equal(people.get('twitch:333').name, 'helper_tw');
});
