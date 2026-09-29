import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm, readdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const SWAP = new URL('../swapbase.mjs', import.meta.url).pathname;

test('swapbase refuses while a machine of the system is parked, and changes nothing', async (t) => {
  const data = await mkdtemp(join(tmpdir(), 'vmstream-swap-'));
  t.after(() => rm(data, { recursive: true, force: true }));
  for (const m of ['minecraft', 'minecraft@vm2']) await mkdir(join(data, m, 'state'), { recursive: true });
  await writeFile(join(data, 'minecraft', 'base.qcow2'), 'old');
  await writeFile(join(data, 'minecraft', 'base.qcow2.new'), 'new');
  await writeFile(join(data, 'minecraft@vm2', 'state', 'park.json'), JSON.stringify({ key: '2g', at: Date.now() }));
  const r = spawnSync(process.execPath, [SWAP, 'minecraft'], { env: { ...process.env, VMSTREAM_DATA: data }, encoding: 'utf8' });
  assert.equal(r.status, 1);
  assert.match(r.stderr, /minecraft is parked, still running paused/);
  assert.deepEqual((await readdir(join(data, 'minecraft'))).sort(), ['base.qcow2', 'base.qcow2.new', 'state']);
});
