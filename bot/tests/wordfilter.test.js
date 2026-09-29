import { test } from 'node:test';
import assert from 'node:assert/strict';
import { WordFilter, GuestWords, typedText, wordsOf, parseWordList } from '../wordfilter.js';
import { foldLetters } from '../textfold.js';
import { parse } from '../parser.js';
import { loadConfig } from './fakes.js';

const cfg = (await loadConfig()).current;
const filter = new WordFilter(cfg.words);
const one = (text) => parse(text, cfg)[0];

test('folding strips accents, zero-width marks and look-alike letters', () => {
  assert.equal(foldLetters('Čėū'), 'ceu');
  assert.equal(foldLetters('ІDІОТ'), 'idiot');
  assert.equal(foldLetters('i​d‍i⁠o­t'), 'idiot');
  assert.equal(foldLetters('ＩＤＩＯＴ'), 'idiot');
  assert.equal(foldLetters('αβο'), 'abo');
});

test('hidden words are found however they are written', () => {
  const tries = ['idiot', '1d.i0t', 'i d i o t', 'id i ot', 'I.D.I.O.T', 'stuuupid', 'ѕtupіd', 'M0R0N', 'l0s3r', 'you id​iot', 'ﾠidiot!', '|d|ot'];
  for (const t of tries) assert.ok(filter.find(t), t);
});

test('ordinary text passes, and the allow-list keeps real words', () => {
  for (const t of ['hello there', 'i do it', 'house', 'losership', 'bing bong']) assert.equal(filter.find(t), null, t);
  assert.equal(filter.find('losership idiot'), 'idiot');
});

test('words are joined from short pieces and repeats collapse', () => {
  assert.deepEqual(wordsOf('i d i o t'), ['idiot']);
  assert.deepEqual(wordsOf('id i ot and more'), ['idiot', 'and', 'more']);
  assert.deepEqual(wordsOf('stuuupiiid'), ['stupid']);
});

test('the word list file: one word per line, + for the allow-list', () => {
  assert.deepEqual(parseWordList('# c\nfoo\n\n+foobar\n  bar  \n'), { blocked: ['foo', 'bar'], allowed: ['foobar'] });
});

test('what a command would type', () => {
  assert.equal(typedText(one('!t hi')), 'hi');
  assert.equal(typedText(one('!s hi')), 'hi\n');
  assert.equal(typedText(one('!k a')), 'a');
  assert.equal(typedText(one('!k num7')), '7');
  assert.equal(typedText(one('!k enter')), '\n');
  assert.equal(typedText(one('!repeat bksp 5')), '\b\b\b\b\b');
  assert.equal(typedText(one('!repeat o 50')), 'ooo');
  assert.equal(typedText(one('!hold i 5000')), 'i');
  assert.equal(typedText(one('!combo shift i')), 'i');
  assert.equal(typedText(one('!combo ctrl s')), '');
  assert.equal(typedText(one('!combo c J2, t id, k i, t ot')), 'idiot');
  assert.equal(typedText(one('!c C7')), '');
});

test('the word the guest is in the middle of counts, across keys and messages', () => {
  const words = new GuestWords();
  for (const ch of 'idi') {
    assert.equal(filter.find(words.preview(1, ch)), null);
    words.commit(1, ch);
  }
  assert.equal(filter.find(words.preview(1, 'ot')), 'idiot');
  assert.equal(filter.find(words.preview(2, 'ot')), null, 'the other VM has its own word');
  words.commit(1, ' ');
  assert.equal(filter.find(words.preview(1, 'ot')), null, 'a space starts a new word');
  words.commit(1, 'idiox');
  assert.equal(filter.find(words.preview(1, '\bt')), 'idiot', 'backspace is applied');
});
