import { join } from 'node:path';
import { rename, rm, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { makeBase } from '../core/base.js';

const run = promisify(execFile);

export function realTools(dataRoot) {
  return {
    makeBase: (id, o) => makeBase(id, { dataRoot, ...o }),

    async buildWindows(id, { log, started, stopper }) {
      const { build } = await import('../images/windows/windows.js');
      await build(id, { log, check: null, proofRun: false, started, stopper });
    },

    async installByHand(id, { saved, started, stopper, log }) {
      const { BuildVm, profile } = await import('../images/vm.js');
      const p = await profile(id);
      const small = p.memoryMb <= 256;
      const answer = join(dataRoot, id, 'answer');
      const floppy = await stat(answer).then(() => true, () => false);
      const vm = new BuildVm({
        os: id, p, log,
        extra: ['-drive', 'file=/iso/install.iso,media=cdrom,if=ide,index=2,readonly=on,format=raw', '-boot', 'once=d',
          ...(floppy ? ['-drive', 'file=fat:floppy:/answer,if=floppy,format=raw,readonly=on'] : [])],
        binds: ['--ro-bind', join(dataRoot, id, 'install.iso'), '/iso/install.iso', ...(floppy ? ['--ro-bind', answer, '/answer'] : [])],
      });
      await vm.prepare({ size: small ? '4G' : '32G' });
      let stopped = false;
      stopper(async () => { stopped = true; await vm.stop(); });
      await vm.start();
      started(vm.hp.run);
      await saved();
      if (stopped) throw new Error('stopped');
      log(`${id}: shutting it down`);
      await vm.vm?.cmd('system_powerdown').catch(() => {});
      const end = Date.now() + 120_000;
      while (Date.now() < end && await vm.launcher.isActive(1)) await sleep(1000);
      await vm.stop();
      const part = join(dataRoot, id, 'base.qcow2.part');
      await run('qemu-img', ['convert', '-O', 'qcow2', vm.disk, part]);
      await rename(part, join(dataRoot, id, 'base.qcow2'));
      await rm(vm.disk, { force: true });
    },
  };
}
