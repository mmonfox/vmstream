#!/usr/bin/env node
import { parseArgs } from 'node:util';
import { join } from 'node:path';
import { check } from '../build.mjs';
import { profile, DATA } from '../vm.js';
import { build, proof, SYSTEMS } from './windows.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    replace: { type: 'boolean' }, 'skip-hash': { type: 'boolean' }, 'keep-proof': { type: 'boolean' },
    'proof-only': { type: 'boolean' }, qemu: { type: 'string', multiple: true },
  },
});
const os = positionals[0];
if (!SYSTEMS[os]) {
  console.error(`usage: build.mjs ${Object.keys(SYSTEMS).join('|')} [--replace] [--skip-hash] [--keep-proof] [--proof-only] [--qemu ARG]...`);
  process.exit(2);
}
const t0 = Date.now();
const log = (m) => console.log(`[${((Date.now() - t0) / 1000).toFixed(0).padStart(5)} s] ${m}`);
try {
  const result = values['proof-only']
    ? await proof(os, await profile(os), { log, buildDir: join(DATA, os, 'build'), seq: 80, keep: values['keep-proof'] })
    : await build(os, {
      log, check: values['skip-hash'] ? null : check, replace: values.replace, keepProof: values['keep-proof'], extraQemu: values.qemu ?? [],
    });
  log(`done: ${JSON.stringify(result)}`);
} catch (e) {
  log(`failed: ${e.message}`);
  process.exitCode = 1;
}
