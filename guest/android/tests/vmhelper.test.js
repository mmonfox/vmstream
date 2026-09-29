import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { parseBox } from '../../../core/helper.js';

const SCRIPT = new URL('../vmhelper.sh', import.meta.url).pathname;
const DUMP = new URL('./ui.xml', import.meta.url).pathname;
const ask = (req) => execFileSync('sh', [SCRIPT, '--answer', req], { env: { ...process.env, VMHELPER_DUMP: `cat '${DUMP}'` }, encoding: 'utf8' }).trim();

test('ping, with and without a tag', () => {
  assert.equal(ask('PING'), 'PONG vmhelper-android 1');
  assert.equal(ask('#12 PING'), '#12 PONG vmhelper-android 1');
});

test('find by text or content-desc, ignoring case, in the host helper\'s box format', () => {
  assert.equal(ask('#3 FIND settings'), '#3 BOX 40 100 100 110 android.widget.TextView|Settings');
  assert.deepEqual(parseBox(ask('FIND Navigate up')), { x: 0, y: 24, w: 56, h: 56, role: 'android.widget.ImageButton', name: 'Navigate up' });
  assert.equal(ask('FIND Files'), 'BOX 160 100 100 110 android.widget.TextView|Files', 'an exact match needn\'t be clickable');
});

test('names with XML escapes match as written on screen', () => {
  assert.equal(ask('FIND tom & jerry "hd"'), 'BOX 300 300 200 60 android.widget.Button|Tom & Jerry "HD"');
});

test('a prefix only finds something clickable', () => {
  assert.equal(ask('FIND Sett'), 'BOX 40 100 100 110 android.widget.TextView|Settings');
  assert.equal(ask('FIND Settings for'), 'NONE', 'the only match is a label nobody can press');
});

test('nothing, empty boxes and unknown requests', () => {
  assert.equal(ask('FIND nope'), 'NONE');
  assert.equal(ask('FIND Empty'), 'NONE', 'zero width');
  assert.equal(ask('FIND '), 'NONE');
  assert.equal(ask('WHAT'), 'ERR');
});

test('TIME sets the clock from UTC seconds, and refuses anything else', () => {
  const run = (req) => execFileSync('sh', [SCRIPT, '--answer', req], { env: { ...process.env, VMHELPER_DUMP: 'true', VMHELPER_SETDATE: 'echo' }, encoding: 'utf8' }).trim();
  assert.equal(run('#4 TIME 1790265600'), '#4 OK');
  assert.equal(run('#5 time 1790265600'), '#5 OK', 'a port that lowercases what it reads');
  for (const bad of ['TIME ', 'TIME 12x', 'TIME -5', 'TIME 1000']) assert.equal(run(bad), 'ERR', bad);
  const stamp = execFileSync('sh', ['-c', 'date -u -d @1790265600 +%m%d%H%M%Y.%S'], { encoding: 'utf8' }).trim();
  assert.equal(stamp, '092416002026.00');
});
