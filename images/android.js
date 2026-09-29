import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import net from 'node:net';
import { join } from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { BuildVm, Frame, profile, DATA, ROOT } from './vm.js';
import { Iso } from './iso.js';
import { SerialShell, serialArgs } from './serial.js';
import { serveLocal } from './apps.js';

const ISO = 'android-x86_64-9.0-r2.iso';
const SHA1 = '1cc85b5ed7c830ff71aecf8405c7281a9c995aa0';
const SRC = '/android-9.0-r2';
export const PARAMS = 'video=1024x768 HWACCEL=0 VIRT_WIFI=0 SETUPWIZARD=0';
export const MATERIAL_FILES = {
  id: 'material-files', name: 'Material Files', version: '1.7.5', platform: 'android', folder: 'programs', os: ['android'],
  package: 'me.zhanghai.android.files', filename: 'me.zhanghai.android.files_40.apk',
  url: 'https://f-droid.org/repo/me.zhanghai.android.files_40.apk',
  sha256: '2fe900bf43d725b655008d438f5ca46d0da0f301e3784403b5b96c3fc2df6e8a', size: 10944578,
  file: join(DATA, 'apk', 'me.zhanghai.android.files_40.apk'),
};
const MF = MATERIAL_FILES.package;
const HELPER = join(ROOT, 'guest', 'android', 'vmhelper.sh');
const MiB = 1048576;
const W = 1024, H = 768;

export const HOOK = `post_detect()
{
	cp /src/vmhelper.sh /android/vmhelper.sh && chmod 0755 /android/vmhelper.sh || return
	cat >> /android/init.rc <<'EOF'

service vmhelper /system/bin/sh /vmhelper.sh
    user root
    group root
    seclabel u:r:init:s0
    disabled

on property:sys.boot_completed=1
    start vmhelper
EOF
}
`;

const SETTINGS = [
  ['system', 'screen_off_timeout', '2147483647'],
  ['global', 'stay_on_while_plugged_in', '7'],
  ['secure', 'screensaver_enabled', '0'],
  ['secure', 'screensaver_activate_on_sleep', '0'],
  ['secure', 'screensaver_activate_on_dock', '0'],
  ['global', 'device_provisioned', '1'],
  ['secure', 'user_setup_complete', '1'],
  ['global', 'wifi_on', '0'],
  ['global', 'bluetooth_on', '0'],
  ['global', 'ota_disable_automatic_update', '1'],
  ['system', 'accelerometer_rotation', '0'],
  ['system', 'user_rotation', '0'],
  ['secure', 'icon_blacklist', 'battery'],
  ['global', 'adb_enabled', '0'],
  ['secure', 'immersive_mode_confirmations', 'confirmed'],
];
const COMMANDS = [
  'svc wifi disable',
  'locksettings set-disabled true',
  'cmd package set-home-activity com.android.launcher3/.Launcher',
  'pm disable-user --user 0 com.android.vending',
  'setprop persist.sys.usb.config none',
  'pm disable org.android_x86.analytics',
];

const APPS_URI = 'ftp://anonymous@10.0.2.100/android';
const APPS_INTENT = `#Intent;action=android.intent.action.VIEW;launchFlags=0x10008000;component=${MF}/.filelist.FileListActivity;` +
  `S.${MF}.extra.PATH_URI=${encodeURIComponent(APPS_URI)};end`;

const sha256 = (buf) => createHash('sha256').update(buf).digest('hex');
const kernelBoot = (append) => ['-kernel', '/vm/boot/kernel', '-initrd', '/vm/boot/initrd.img', '-append', append];
const q = (s) => `'${s.replace(/'/g, "'\\''")}'`;

const helperArgs = (p) => (p.helper ? [] : ['-chardev', 'socket,id=helper,path=/run/vm/helper.sock,server=on,wait=off', '-serial', 'chardev:helper']);

function transferDisk(files) {
  const parts = [], index = [];
  let off = 0;
  for (const f of files) {
    const pad = Math.ceil(f.data.length / 4096) * 4096;
    const buf = Buffer.alloc(pad);
    f.data.copy(buf);
    parts.push(buf);
    index.push({ ...f, off, size: f.data.length, sha256: sha256(f.data) });
    off += pad;
  }
  parts.push(Buffer.alloc(4096));
  return { image: Buffer.concat(parts), index };
}

class Ui {
  constructor(vm, sh, dir) { Object.assign(this, { vm, sh, dir }); }

  async nodes() {
    const { out } = await this.sh.run('uiautomator dump /data/local/tmp/ui.xml >/dev/null 2>&1; cat /data/local/tmp/ui.xml; rm -f /data/local/tmp/ui.xml', { timeoutMs: 60_000, check: false });
    const xml = Buffer.from(out, 'latin1').toString('utf8');
    const unxml = (s) => s.replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
    return [...xml.matchAll(/<node ([^>]*?)\/?>/g)].map((m) => {
      const a = Object.fromEntries([...m[1].matchAll(/([\w-]+)="([^"]*)"/g)].map((x) => [x[1], unxml(x[2])]));
      const b = (a.bounds ?? '').match(/\d+/g)?.map(Number) ?? [0, 0, 0, 0];
      return { id: (a['resource-id'] ?? '').split('/').pop(), text: a.text ?? '', desc: a['content-desc'] ?? '', cls: a.class ?? '', box: b, x: Math.round((b[0] + b[2]) / 2), y: Math.round((b[1] + b[3]) / 2) };
    });
  }

  async wait(what, test, timeoutMs = 30_000) {
    const end = Date.now() + timeoutMs;
    for (;;) {
      const nodes = await this.nodes();
      const hit = test(nodes);
      if (hit) return hit;
      if (Date.now() > end) {
        await this.vm.shot(`ui-${what}`).catch(() => {});
        await writeFile(join(this.dir, `ui-${what}.txt`), nodes.map((n) => `${n.box} ${n.cls} id=${n.id} text=${JSON.stringify(n.text)} desc=${JSON.stringify(n.desc)}`).join('\n'));
        throw new Error(`android: no "${what}" on screen after ${timeoutMs / 1000} s`);
      }
      await sleep(1000);
    }
  }

  async tap(what, pick, done, { timeoutMs = 30_000, doneMs = 8000, inject = false } = {}) {
    for (let tries = 1; ; tries++) {
      const n = await this.wait(what, pick, timeoutMs);
      if (inject) await this.sh.run(`input tap ${n.x} ${n.y}`);
      else await this.vm.click(n.x, n.y);
      try {
        return await this.wait(`${what}-done`, done, tries < 3 ? doneMs : timeoutMs);
      } catch (e) {
        if (tries >= 3) throw e;
      }
    }
  }

  async fill(id, text) {
    await this.tap(id, (ns) => ns.find((n) => n.id === id), (ns) => ns.find((n) => n.id === id));
    await this.vm.type(text);
    await this.wait(`${id}-filled`, (ns) => ns.find((n) => n.id === id && n.text === text), 10_000);
  }
}

export async function build({ log = console.log, check, apk = MATERIAL_FILES.file, apkSha256 = MATERIAL_FILES.sha256 } = {}) {
  await check?.(join(DATA, 'iso', ISO), 'sha1', SHA1);
  const p = await profile('android');
  const outDir = join(DATA, 'android');
  const buildDir = join(outDir, 'build');
  await rm(buildDir, { recursive: true, force: true });
  await mkdir(join(buildDir, 'boot'), { recursive: true });
  const iso = await Iso.open(join(DATA, 'iso', ISO));
  try {
    for (const f of ['kernel', 'initrd.img']) await writeFile(join(buildDir, 'boot', f), await iso.file(f));
  } finally {
    await iso.close();
  }
  let seq = 0;
  const result = {};

  {
    const vm = new BuildVm({
      os: 'android', p, log,
      extra: ['-drive', `file=/iso/${ISO},media=cdrom,if=ide,index=2,readonly=on,format=raw`,
        ...kernelBoot(`root=/dev/ram0 AUTO_INSTALL=force DEBUG= ${PARAMS}`), '-no-reboot'],
      binds: ['--ro-bind', join(DATA, 'iso', ISO), `/iso/${ISO}`],
    });
    await vm.prepare({ size: '24G' });
    await vm.start();
    const t0 = Date.now();
    try {
      let lastW = -1, since = Date.now();
      await vm.waitFor('installed', async (f) => {
        const w = await vm.written();
        if (w !== lastW) { lastW = w; since = Date.now(); }
        return w > 900 * MiB && Date.now() - since > 8000 && f.share([0, 0, 1, 1], [0, 0, 170], 8) > 0.3;
      }, { timeoutMs: 15 * 60_000, everyMs: 2000 });
      await vm.shot('installed');
      result.install = { s: Math.round((Date.now() - t0) / 1000), writtenMiB: Math.round(lastW / MiB) };
      log(`android: installed in ${result.install.s} s, ${result.install.writtenMiB} MiB written`);
      await vm.press('down');
      await vm.press('enter');
      await vm.exited(60_000);
    } finally {
      await vm.stop();
    }
    seq = vm.seq;
  }

  const helper = await readFile(HELPER);
  const xfer = transferDisk([
    { name: 'vmhelper.sh', data: helper, dest: `/data/local/tmp/p${SRC}/vmhelper.sh`, mode: '755' },
    { name: 'boot hook', data: Buffer.from(HOOK), dest: `/data/local/tmp/p${SRC}/scripts/99-vmstream`, mode: '644' },
  ]);
  await writeFile(join(buildDir, 'xfer.img'), xfer.image);

  const setupVm = (extra = []) => new BuildVm({
    os: 'android', p, log,
    extra: [...kernelBoot(`root=/dev/ram0 ${PARAMS} SRC=${SRC} console=ttyS1`), '-no-reboot',
      ...helperArgs(p), ...serialArgs('/run/vm/console.sock'), ...extra],
  });
  const withShell = async (vm, fn) => {
    vm.seq = seq;
    await vm.start();
    const sh = new SerialShell(join(vm.hp.run, 'console.sock'));
    try {
      await sh.connect();
      await sh.ready(180_000);
      await sh.run('n=0; while [ "$(getprop sys.boot_completed)" != 1 ] && [ $n -lt 300 ]; do sleep 1; n=$((n+1)); done; [ "$(getprop sys.boot_completed)" = 1 ]', { timeoutMs: 320_000 });
      await sleep(5000);
      return await fn(sh);
    } catch (e) {
      await vm.shot('failed').catch(() => {});
      throw e;
    } finally {
      await writeFile(join(buildDir, `console-${vm.seq}.log`), sh.log).catch(() => {});
      sh.close();
      await vm.stop();
      seq = vm.seq;
    }
  };
  const powerOff = async (vm, sh) => {
    sh.write('sync; reboot -p\n');
    await vm.exited(120_000);
  };

  {
    const vm = setupVm(['-drive', 'file=/vm/xfer.img,if=virtio,format=raw,readonly=on']);
    await vm.prepare({});
    const apps = await serveLocal({
      sockets: vm.hp.apps, dir: join(buildDir, 'apps'), check, log,
      entries: [{ ...MATERIAL_FILES, sha256: apkSha256, size: (await stat(apk)).size, file: apk }].map(({ package: _, ...e }) => e),
    });
    try {
      await withShell(vm, async (sh) => {
        log(`android: set-up boot, kernel line: ${(await sh.run('cat /proc/cmdline')).out.trim()}`);
        await sh.run(`mkdir -p /data/local/tmp/p && mount -t ext4 /dev/block/sda1 /data/local/tmp/p && mkdir -p /data/local/tmp/p${SRC}/scripts`);
        const menu = (await sh.run('cat /data/local/tmp/p/grub/menu.lst')).out;
        await writeFile(join(buildDir, 'menu.lst'), menu);
        const kernelLine = menu.split('\n').find((l) => /^\s*kernel\s/.test(l)) ?? '';
        if (!PARAMS.split(' ').every((k) => kernelLine.split(/\s+/).includes(k)) || /console=/.test(kernelLine)) {
          throw new Error(`GRUB's kernel line isn't the expected one: ${kernelLine}`);
        }
        log(`android: GRUB boots: ${kernelLine.trim()}`);
        const disk = (await sh.run('ls /dev/block/vd?')).out.trim().split('\n').at(-1);
        for (const f of xfer.index) {
          await sh.run(`dd if=${disk} bs=4096 skip=${f.off / 4096} count=${Math.ceil(f.size / 4096)} 2>/dev/null | head -c ${f.size} > ${f.dest} && chmod ${f.mode} ${f.dest}`, { timeoutMs: 120_000 });
          const got = (await sh.run(`sha256sum ${f.dest}`)).out.split(/\s/)[0];
          if (got !== f.sha256) throw new Error(`${f.name}: sha256 in the guest ${got}, expected ${f.sha256}`);
        }
        await sh.run('sync; umount /data/local/tmp/p && rmdir /data/local/tmp/p');
        log(`android: ${xfer.index.map((f) => f.name).join(' and ')} copied in and checked`);

        const apkPath = '/data/local/tmp/mf.apk';
        await sh.run(`busybox ftpget 10.0.2.100 ${apkPath} /android/${MATERIAL_FILES.folder}/${MATERIAL_FILES.filename}`, { timeoutMs: 120_000 });
        const got = (await sh.run(`sha256sum ${apkPath}`)).out.split(/\s/)[0];
        if (got !== apkSha256) throw new Error(`the APK in the guest has sha256 ${got}, expected ${apkSha256}`);
        const inst = await sh.run(`pm install -r -g ${apkPath}`, { timeoutMs: 180_000 });
        if (!/Success/.test(inst.out)) throw new Error(`pm install: ${inst.out}`);
        await sh.run(`rm -f ${apkPath}`);
        log(`android: Material Files over the apps share, sha256 checked, installed (${(await sh.run(`dumpsys package ${MF} | grep -m1 versionName`)).out.trim()})`);
        await sh.run(`appops set ${MF} REQUEST_INSTALL_PACKAGES allow`);
        const prefs = `/data/data/${MF}/shared_prefs`;
        await sh.run(`u=$(stat -c %u /data/data/${MF}) && mkdir -p ${prefs} && printf '%s\\n' ` +
          `${q("<?xml version='1.0' encoding='utf-8' standalone='yes' ?>")} '<map>' ${q('    <boolean name="key_read_remote_files_for_thumbnail" value="false" />')} '</map>' ` +
          `> ${prefs}/${MF}_preferences.xml && chown -R $u:$u ${prefs} && chmod 771 ${prefs} && chmod 660 ${prefs}/*.xml && restorecon -R ${prefs}`);

        for (const [ns, key, value] of SETTINGS) await sh.run(`settings put ${ns} ${key} ${value}`);
        for (const c of COMMANDS) await sh.run(c);

        const ui = new Ui(vm, sh, buildDir);
        await sh.run(`am start -W -n ${MF}/.filelist.FileListActivity >/dev/null`);
        await ui.tap('add-storage', (ns) => ns.find((n) => n.id === 'titleText' && n.text.startsWith('Add storage')),
          (ns) => ns.find((n) => n.text === 'FTP server' && n.id === 'text1'));
        await ui.tap('ftp-server', (ns) => ns.find((n) => n.text === 'FTP server' && n.id === 'text1'), (ns) => ns.find((n) => n.id === 'hostEdit'));
        await ui.fill('hostEdit', '10.0.2.100');
        await ui.fill('pathEdit', 'android');
        await ui.fill('nameEdit', 'Apps');
        for (let tries = 0; ; tries++) {
          const n = await ui.wait('authentication', (ns) => ns.find((x) => x.id === 'authenticationTypeEdit'));
          if (n.text === 'Anonymous') break;
          if (tries === 3) throw new Error('android: Material Files\' authentication stays at ' + n.text);
          await vm.click(n.x, n.y);
          await sleep(1500);
          await vm.click(n.box[0] + 66, n.box[3] + 81);
          await sleep(1500);
        }
        await sh.run('input swipe 512 600 512 200 300');
        await ui.wait('passive-utf8', (ns) => ns.find((n) => n.id === 'modeEdit' && n.text === 'Passive') && ns.find((n) => n.id === 'encodingEdit' && n.text === 'UTF-8'));
        await vm.shot('apps-storage-form');
        await ui.tap('connect-and-add', (ns) => ns.find((n) => n.id === 'saveOrConnectAndAddButton'),
          (ns) => ns.find((n) => n.id === 'titleText' && n.text === 'Apps'), { timeoutMs: 90_000, doneMs: 90_000 });
        await ui.tap('open-apps', (ns) => ns.find((n) => n.id === 'titleText' && n.text === 'Apps'),
          (ns) => ns.find((n) => n.id === 'nameText' && n.text === MATERIAL_FILES.folder), { timeoutMs: 90_000, doneMs: 60_000 });
        await ui.tap('open-folder', (ns) => ns.find((n) => n.id === 'nameText' && n.text === MATERIAL_FILES.folder),
          (ns) => ns.find((n) => n.id === 'nameText' && n.text === MATERIAL_FILES.filename), { timeoutMs: 90_000, doneMs: 60_000 });
        await vm.shot('apps-drive');
        await ui.tap('open-apk', (ns) => ns.find((n) => n.id === 'nameText' && n.text === MATERIAL_FILES.filename),
          (ns) => ns.find((n) => n.id === 'button1' && /install/i.test(n.text)));
        await ui.tap('install', (ns) => ns.find((n) => n.id === 'button1' && /install/i.test(n.text)),
          (ns) => ns.find((n) => n.id === 'ok_button'), { timeoutMs: 60_000, doneMs: 20_000, inject: true });
        await vm.shot('package-installer');
        await ui.tap('cancel-install', (ns) => ns.find((n) => n.id === 'cancel_button'), (ns) => !ns.find((n) => n.id === 'ok_button') && ns);
        log('android: Material Files lists the Apps drive (ftp://10.0.2.100/android) and hands an APK from it to the package installer');
        await sh.run(`am force-stop ${MF}`);

        const db = '/data/data/com.android.launcher3/databases/launcher.db';
        await sh.run('input keyevent KEYCODE_HOME');
        await sh.run(`n=0; until [ "$(sqlite3 ${db} 'select count(*) from favorites' 2>/dev/null)" -gt 0 ] 2>/dev/null || [ $n -ge 60 ]; do sleep 1; n=$((n+1)); done; sqlite3 ${db} 'select count(*) from favorites'`, { timeoutMs: 90_000 });
        await sleep(3000);
        await sh.run(`am force-stop com.android.launcher3 && sqlite3 ${db} ${q(
          "delete from favorites where itemType=6 or intent like '%package=com.android.vending;%'; " +
          'insert into favorites (title,intent,container,screen,cellX,cellY,spanX,spanY,itemType,iconPackage,iconResource,modified,profileId) ' +
          `values ('Apps','${APPS_INTENT}',-100,0,5,4,1,1,1,'${MF}','${MF}:mipmap/directory_shortcut_icon',${Date.now()},0);`)}`);

        const input = (await sh.run('dumpsys input')).out;
        const kbd = /AT Translated Set 2 keyboard\n(?:[ \t]+.*\n){0,10}?[ \t]+Descriptor: ([0-9a-f]+)/.exec(input)?.[1];
        if (!kbd) throw new Error('no PS/2 keyboard in dumpsys input');
        await sh.run(`printf '%s\\n' ${q("<?xml version='1.0' encoding='utf-8' standalone='yes' ?>")} '<input-manager-state>' '<input-devices>' ` +
          `${q(`<input-device descriptor="${kbd}">`)} ${q('<keyboard-layout descriptor="com.android.inputdevices/com.android.inputdevices.InputDeviceReceiver/keyboard_layout_english_us" current="true" />')} ` +
          `'</input-device>' '</input-devices>' '</input-manager-state>' > /data/system/input-manager-state.xml && chown system:system /data/system/input-manager-state.xml && chmod 600 /data/system/input-manager-state.xml`);

        await sh.run('input keyevent KEYCODE_HOME');
        await sleep(4000);
        await vm.shot('set-up');
        await powerOff(vm, sh);
      });
    } finally {
      await apps.stop();
    }
    await rm(join(buildDir, 'xfer.img'), { force: true });
  }

  {
    const vm = setupVm();
    await withShell(vm, async (sh) => {
      const bad = [];
      for (const [ns, key, value] of SETTINGS) {
        const got = (await sh.run(`settings get ${ns} ${key}`)).out.trim();
        if (got !== value) bad.push(`${ns}/${key}=${got}`);
      }
      const get = async (c) => (await sh.run(c, { check: false })).out.trim();
      const adbd = await get('getprop init.svc.adbd');
      const listening = await get('netstat -ltn | grep -c ":5555 "');
      if (adbd === 'running' || listening !== '0') bad.push(`adbd ${adbd}, ${listening} listening on 5555`);
      if ((await get('locksettings get-disabled')) !== 'true') bad.push('lock screen');
      if (!(await get(`cat /data/data/${MF}/shared_prefs/${MF}_preferences.xml`)).includes('key_read_remote_files_for_thumbnail" value="false"')) bad.push('thumbnail setting');
      const home = (await get('cmd package resolve-activity --brief -a android.intent.action.MAIN -c android.intent.category.HOME')).split('\n').at(-1);
      if (home !== 'com.android.launcher3/.Launcher') bad.push(`home ${home}`);
      const svc = await get('getprop init.svc.vmhelper');
      if (svc !== 'running') bad.push(`vmhelper ${svc}`);
      result.notifications = (await get('dumpsys notification --noredact | grep -o "android.title=String ([^)]*)"')).split('\n').filter(Boolean);
      result.crashes = (await get('logcat -d | grep -A1 "FATAL EXCEPTION" | grep -o "Process: [^,]*"')).split('\n').filter(Boolean);
      if (bad.length) throw new Error(`not as set: ${bad.join('; ')}`);
      log(`android: settings, adb off, no lock screen, Material Files settings, Launcher3 and vmhelper as set; notifications: ${result.notifications.join(', ') || 'none'}; crashes this boot: ${result.crashes.join(', ') || 'none'}`);

      await sh.run('input keyevent KEYCODE_HOME');
      await sleep(4000);
      const now = () => Math.floor(Date.now() / 1000);
      const skewNow = async () => Number((await sh.run('date +%s')).out.trim()) - Date.now() / 1000;
      const helperSock = join(vm.hp.run, 'helper.sock');
      result.helper = await askHelper(helperSock, ['PING', () => `TIME ${now() - 3600}`]);
      const back = await skewNow();
      result.helper.push(...await askHelper(helperSock, [() => `TIME ${now()}`, 'FIND Apps', 'FIND Contacts', 'FIND nothing-like-this'], { first: 3 }));
      const skew = await skewNow();
      result.clockSkewS = +skew.toFixed(1);
      log(`android: vmhelper: ${result.helper.map((r) => `${r.req} -> ${r.reply} (${r.ms} ms)`).join('; ')}; guest clock ${back.toFixed(1)} s off after the first TIME, ${result.clockSkewS} s after the second`);
      if (Math.abs(back + 3600) > 2) throw new Error(`vmhelper: TIME an hour back left the guest clock ${back.toFixed(1)} s off`);
      const expect = ['PONG vmhelper-android 1', 'OK', 'OK', /^BOX \d+ \d+ \d+ \d+ .*\|Apps$/, /^BOX .*\|Contacts$/, 'NONE'];
      const wrong = result.helper.filter((r, i) => !(typeof expect[i] === 'string' ? r.reply === expect[i] : expect[i].test(r.reply)));
      if (wrong.length) throw new Error(`vmhelper: ${wrong.map((r) => `${r.req} -> ${r.reply}`).join('; ')}`);
      if (Math.abs(skew) > 2) throw new Error(`vmhelper: TIME answered OK but the guest clock is ${skew} s off`);
      await vm.vm.cmd('screendump', { filename: '/vm/home.ppm', format: 'ppm' });
      await vm.shot('home');
      await powerOff(vm, sh);
    });
  }

  const ref = Frame.parse(await readFile(join(buildDir, 'home.ppm')));
  {
    const vm = new BuildVm({ os: 'android', p, log });
    vm.seq = seq;
    await vm.start();
    try {
      await vm.waitFor('home', (f) => atHome(f, ref), { timeoutMs: 300_000, everyMs: 1000 });
      result.boot = { homeS: Math.round((Date.now() - vm.started) / 1000) };
      await vm.shot('boot-home');
      log(`android: from power-on, home screen after ${result.boot.homeS} s (GRUB waits 6 s of it)`);
    } finally {
      await vm.stop();
    }
  }
  await rename(join(buildDir, 'run.qcow2'), join(outDir, 'base.qcow2'));
  await rm(join(buildDir, 'boot'), { recursive: true, force: true });
  result.base = join(outDir, 'base.qcow2');
  result.baseMiB = Math.round((await stat(result.base)).size / MiB);
  return result;
}

function atHome(f, ref) {
  return f.w === W && f.h === H && f.diff(ref, [0, 24, W, H - 24]) < W * H * 0.02;
}

async function askHelper(path, reqs, { timeoutMs = 60_000, first = 1 } = {}) {
  const sock = await new Promise((resolve, reject) => {
    const s = net.connect(path, () => resolve(s));
    s.once('error', reject);
  });
  let buf = '';
  sock.setEncoding('latin1');
  sock.on('data', (d) => { buf += d; });
  const out = [];
  try {
    let n = first - 1;
    for (const r of reqs) {
      const req = typeof r === 'function' ? r() : r;
      const tag = `#${++n}`;
      const t = Date.now();
      sock.write(`${tag} ${req}\r\n`);
      for (;;) {
        const m = new RegExp(`^${tag} (.*?)\\r?$`, 'm').exec(buf);
        if (m) { out.push({ req, reply: m[1], ms: Date.now() - t }); break; }
        if (Date.now() - t > timeoutMs) throw new Error(`vmhelper: no answer to "${req}" in ${timeoutMs / 1000} s`);
        await sleep(50);
      }
    }
  } finally {
    sock.destroy();
  }
  return out;
}

export function proof() {
  let ref = null;
  return {
    async ready(f) {
      ref ??= Frame.parse(await readFile(join(DATA, 'android', 'build', 'home.ppm')));
      return atHome(f, ref);
    },
    box: [0, 24, W, H - 24],
    tolerance: W * H * 0.02,
    bootMs: 300_000,
  };
}
