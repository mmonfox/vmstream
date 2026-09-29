#!/usr/bin/env node
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { readdir, stat, link, rename, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { DATA } from './vm.js';

const run = promisify(execFile);
const os = process.argv[2];
const pruneOnly = process.argv.includes('--prune');
if (!os || !/^[a-z0-9]+$/.test(os)) {
  console.error('usage: swapbase.mjs <os>');
  process.exit(2);
}
const exists = (p) => stat(p).then(() => true, () => false);
const dirs = [join(DATA, os), join(DATA, `${os}@vm2`)];
const fresh = join(DATA, os, 'base.qcow2.new');
if (!pruneOnly && !await exists(fresh)) {
  console.error(`${fresh} isn't there: nothing to swap in (build with --replace first)`);
  process.exit(1);
}

async function overlays(dir, { shared = false } = {}) {
  const out = [];
  for (const sub of ['', 'state']) {
    const names = await readdir(join(dir, sub)).catch(() => []);
    for (const n of names) {
      if (!n.endsWith('.qcow2') || /^base(-\d+)?\.qcow2$/.test(n)) continue;
      const path = join(dir, sub, n);
      const { stdout } = await run('qemu-img', ['info', ...(shared ? ['-U'] : []), '--output=json', path]).catch((e) => {
        throw new Error(/lock/i.test(String(e.stderr)) ? `${path} is in use: ${os} runs on a VM; switch it away first` : `${path}: ${String(e.stderr || e.message).trim()}`);
      });
      out.push({ path, backing: JSON.parse(stdout)['backing-filename'] ?? null });
    }
  }
  return out;
}

async function prune() {
  for (const dir of dirs) {
    if (!await exists(dir)) continue;
    const used = new Set((await overlays(dir, { shared: true })).map((o) => o.backing?.replace(/^\.\.\//, '')));
    for (const n of await readdir(dir)) {
      if (!/^base-\d+\.qcow2$/.test(n) || used.has(n)) continue;
      await rm(join(dir, n));
      console.log(`${os}: deleted ${join(dir, n)}, which no disk uses any more`);
    }
  }
}
if (pruneOnly) {
  await prune();
  process.exit(0);
}

for (const dir of dirs) {
  if (await exists(join(dir, 'state', 'park.json'))) {
    console.error(`${join(dir, 'state', 'park.json')}: ${os} is parked, still running paused. It stops by itself when its parking time is up, or set limits.snapshots.parkMinutes to 0 in config/limits.js and wait a minute; then run this again.`);
    process.exit(1);
  }
}

const found = [];
for (const dir of dirs) if (await exists(join(dir, 'base.qcow2'))) found.push({ dir, list: await overlays(dir) });

const old = await stat(join(DATA, os, 'base.qcow2'));
const stamp = old.mtime.toISOString().slice(0, 19).replace(/\D/g, '');
const kept = `base-${stamp}.qcow2`;
let moved = 0;
for (const { dir, list } of found) {
  if (!await exists(join(dir, kept))) await link(join(dir, 'base.qcow2'), join(dir, kept));
  for (const { path, backing } of list) {
    const to = { 'base.qcow2': kept, '../base.qcow2': `../${kept}` }[backing];
    if (!to) continue;
    await run('qemu-img', ['rebase', '-u', '-f', 'qcow2', '-F', 'qcow2', '-b', to, path]);
    moved++;
  }
}
await rename(fresh, join(DATA, os, 'base.qcow2'));
const vm2 = join(DATA, `${os}@vm2`, 'base.qcow2');
if (await exists(vm2)) await rm(vm2);
console.log(`${os}: the new image is base.qcow2; ${moved} disks made on the old one now use ${kept}. Next: bin/vmstream base ${os}, then this again with --prune (the old base state still uses the old image until then)`);
await prune();
