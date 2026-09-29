import { mkdir, readFile, rename, rm, stat, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { join } from 'node:path';
import { BuildVm, Frame, profile, DATA } from './vm.js';
import { Iso } from './iso.js';
import { SerialShell, serialArgs } from './serial.js';
import { lanMac } from '../core/qemu.js';

const run = promisify(execFile);

export const ISO = 'ubuntu-24.04.5.1-desktop-amd64.iso';
export const ISO_SHA256 = '4da4a0c9035da8e68a59a838674f403f0a54472c78a83b4fb7f78d03588f85a7';

const MiB = 1048576;
const DISK = '25G';
const W = 1024, H = 768;
const USER = 'user';
const UNUSED_HASH = '$6$vmstream$zXc9MedNvAWS/YisTYR1LFLwaQnbGr9nRHbAECiHDwaGQ2./zaWose/Zm0n0yJvehsaIqRmqbXhaULYE6ic0b1';

export const USER_DATA = `#cloud-config
autoinstall:
  version: 1
  refresh-installer: {update: false}
  locale: en_US.UTF-8
  keyboard: {layout: us}
  timezone: Etc/UTC
  source: {id: ubuntu-desktop, search_drivers: false}
  identity: {hostname: ubuntu, realname: User, username: ${USER}, password: '${UNUSED_HASH}'}
  storage:
    layout: {name: direct}
    swap: {size: 0}
  apt: {fallback: offline-install, geoip: false}
  codecs: {install: false}
  drivers: {install: false}
  oem: {install: false}
  updates: security
  late-commands:
    - mkdir -p /run/vmstream && mount -o ro /dev/disk/by-label/CIDATA /run/vmstream && cp /run/vmstream/late.sh /target/root/vmstream-late.sh && umount /run/vmstream
    - curtin in-target --target=/target -- sh -e /root/vmstream-late.sh
    - rm -f /target/root/vmstream-late.sh
  shutdown: poweroff
`;

export const DCONF = `[org/gnome/desktop/session]
idle-delay=uint32 0

[org/gnome/desktop/screensaver]
lock-enabled=false
idle-activation-enabled=false
ubuntu-lock-on-suspend=false

[org/gnome/desktop/lockdown]
disable-lock-screen=true

[org/gnome/settings-daemon/plugins/power]
sleep-inactive-ac-type='nothing'
sleep-inactive-battery-type='nothing'
idle-dim=false
power-button-action='nothing'

[org/gnome/desktop/interface]
enable-animations=false

[org/gnome/desktop/privacy]
report-technical-problems=false

[org/gnome/software]
download-updates=false
allow-updates=false
first-run=false

[org/gnome/shell]
welcome-dialog-last-shown-version='4294967295'
`;

export const LATE = `
U=${USER}
cat > /etc/gdm3/custom.conf <<'EOF'
[daemon]
AutomaticLoginEnable=true
AutomaticLogin=${USER}

[security]

[xdmcp]

[chooser]

[debug]
EOF
passwd -d $U
echo "$U ALL=(ALL) NOPASSWD:ALL" > /etc/sudoers.d/vmstream && chmod 440 /etc/sudoers.d/vmstream
mkdir -p /etc/polkit-1/rules.d
echo 'polkit.addRule(function (action, subject) { if (subject.user == "${USER}") return polkit.Result.YES; });' > /etc/polkit-1/rules.d/49-vmstream.rules
mkdir -p /etc/dconf/profile /etc/dconf/db/local.d
printf 'user-db:user\\nsystem-db:local\\n' > /etc/dconf/profile/user
cat > /etc/dconf/db/local.d/00-vmstream <<'EOF'
${DCONF}EOF
dconf update
mkdir -p /home/$U/.config && echo yes > /home/$U/.config/gnome-initial-setup-done && chown -R $U:$U /home/$U/.config
for p in update-notifier update-manager apport apport-gtk ubuntu-advantage-desktop-daemon unattended-upgrades; do
  if dpkg -s $p >/dev/null 2>&1; then apt-get -y purge $p; fi
done
systemctl disable apt-daily.timer apt-daily-upgrade.timer motd-news.timer 2>/dev/null || true
sed -i -e 's/^GRUB_TIMEOUT=.*/GRUB_TIMEOUT=0/' -e 's/^GRUB_TIMEOUT_STYLE=.*/GRUB_TIMEOUT_STYLE=hidden/' /etc/default/grub
echo 'GRUB_RECORDFAIL_TIMEOUT=0' >> /etc/default/grub
update-grub
cat > /etc/NetworkManager/system-connections/vmstream-lan.nmconnection <<'EOF'
[connection]
id=LAN
type=ethernet
autoconnect=true

[ethernet]
mac-address=${lanMac('ubuntu').toUpperCase()}

[ipv4]
method=link-local

[ipv6]
method=link-local
EOF
chmod 600 /etc/NetworkManager/system-connections/vmstream-lan.nmconnection
mkdir -p /etc/cloud/cloud.cfg.d
echo 'network: {config: disabled}' > /etc/cloud/cloud.cfg.d/99-vmstream.cfg
rm -f /etc/netplan/50-cloud-init.yaml
chmod 600 /etc/netplan/*.yaml
cat > /usr/local/sbin/vmstream-clock <<'EOF'
#!/bin/sh
r=$(cat /sys/class/rtc/rtc0/since_epoch) || exit 0
d=$((r - $(date +%s)))
[ "\${d#-}" -gt 3 ] && date -u -s "@$r" >/dev/null
exit 0
EOF
chmod 755 /usr/local/sbin/vmstream-clock
cat > /etc/systemd/system/vmstream-clock.service <<'EOF'
[Unit]
Description=Take the time from the RTC after a resume

[Service]
Type=oneshot
ExecStart=/usr/local/sbin/vmstream-clock
EOF
cat > /etc/systemd/system/vmstream-clock.timer <<'EOF'
[Unit]
Description=Take the time from the RTC after a resume

[Timer]
OnBootSec=10
OnUnitActiveSec=15
AccuracySec=1

[Install]
WantedBy=timers.target
EOF
systemctl enable vmstream-clock.timer
systemctl disable systemd-timesyncd.service 2>/dev/null || true
mkdir -p /etc/systemd/system/serial-getty@ttyS0.service.d
cat > /etc/systemd/system/serial-getty@ttyS0.service.d/vmstream-build.conf <<'EOF'
[Service]
ExecStart=
ExecStart=-/sbin/agetty --autologin root --noclear --keep-baud 115200,38400,9600 %I $TERM
EOF
systemctl enable serial-getty@ttyS0.service
`;

async function answersDisk(path) {
  const dir = `${path}.d`;
  await rm(dir, { recursive: true, force: true });
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'user-data'), USER_DATA);
  await writeFile(join(dir, 'meta-data'), 'instance-id: vmstream-ubuntu\n');
  await writeFile(join(dir, 'late.sh'), LATE);
  await rm(path, { force: true });
  await run('mkfs.fat', ['-C', '-n', 'CIDATA', path, '2048']);
  await run('mcopy', ['-i', path, join(dir, 'user-data'), join(dir, 'meta-data'), join(dir, 'late.sh'), '::']);
  await rm(dir, { recursive: true, force: true });
}

const atDesktop = (f, ref) => f.w === W && f.h === H && f.diff(ref) < W * H * 0.01;

export async function build({ log = console.log, check, from = 'install' } = {}) {
  const isoPath = join(DATA, 'iso', ISO);
  await check?.(isoPath, 'sha256', ISO_SHA256);
  const p = await profile('ubuntu');
  const outDir = join(DATA, 'ubuntu');
  const buildDir = join(outDir, 'build');
  if (from === 'install') await rm(buildDir, { recursive: true, force: true });
  await mkdir(join(buildDir, 'boot'), { recursive: true });
  const result = {};

  if (from === 'install') {
    const iso = await Iso.open(isoPath);
    try {
      for (const f of ['vmlinuz', 'initrd']) await writeFile(join(buildDir, 'boot', f), await iso.file(`casper/${f}`));
    } finally { await iso.close(); }
    await answersDisk(join(buildDir, 'cidata.img'));
    const vm = new BuildVm({
      os: 'ubuntu', p, log,
      extra: [
        '-drive', `file=/iso/${ISO},media=cdrom,if=ide,index=2,readonly=on,format=raw`,
        '-drive', 'file=/vm/cidata.img,if=virtio,format=raw,readonly=on',
        '-kernel', '/vm/boot/vmlinuz', '-initrd', '/vm/boot/initrd', '-append', 'autoinstall quiet splash',
      ],
      binds: ['--ro-bind', isoPath, `/iso/${ISO}`],
    });
    await vm.prepare({ size: DISK });
    await vm.start();
    const t0 = Date.now();
    try {
      let n = 0;
      for (;;) {
        try { await vm.exited(60_000); break; } catch { }
        n++;
        if (Date.now() - t0 > 75 * 60_000) throw new Error('ubuntu: still installing after 75 min');
        const gib = (await vm.written().catch(() => 0)) / 1024 ** 3;
        log(`ubuntu: installing, ${n} min, ${gib.toFixed(1)} GiB written`);
        if (n % 5 === 0) await vm.shot(`install-${n}m`).catch(() => {});
      }
    } catch (e) {
      await vm.shot('failed').catch(() => {});
      await vm.stop();
      throw e;
    }
    result.installMin = Math.round((Date.now() - t0) / 60_000);
    log(`ubuntu: installed in ${result.installMin} min`);
    await rm(join(buildDir, 'cidata.img'), { force: true });
  }

  {
    const vm = new BuildVm({ os: 'ubuntu', p, log, extra: serialArgs('/run/vm/console.sock') });
    vm.seq = 100;
    await vm.start();
    const sh = new SerialShell(join(vm.hp.run, 'console.sock'));
    try {
      await sh.connect();
      await sh.ready(600_000);
      await sh.run('unalias -a');
      const get = async (c, timeoutMs) => (await sh.run(c, { check: false, timeoutMs })).out.trim();
      log(`ubuntu: first boot, kernel line: ${await get('cat /proc/cmdline')}`);
      await sh.run(`n=0; until pgrep -u ${USER} -x gnome-shell >/dev/null || [ $n -ge 300 ]; do sleep 1; n=$((n+1)); done; pgrep -u ${USER} -x gnome-shell`, { timeoutMs: 320_000 });
      result.seeded = await get('snap wait system seed.loaded && snap list | tail -n +2 | wc -l', 900_000);
      const gs = (k) => get(`sudo -u ${USER} DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/$(id -u ${USER})/bus gsettings get ${k}`);
      const bad = [];
      if (await gs('org.gnome.desktop.session idle-delay') !== 'uint32 0') bad.push('the screen blanks');
      if (await gs('org.gnome.desktop.screensaver lock-enabled') !== 'false') bad.push('the screen locks');
      if (await gs('org.gnome.desktop.interface enable-animations') !== 'false') bad.push('animations');
      if (await get(`passwd -S ${USER} | cut -d' ' -f2`) !== 'NP') bad.push('the user has a password');
      await get(`n=0; until ip -4 -o addr show | grep -q 'inet 169\\.254\\.' || [ $n -ge 90 ]; do sleep 1; n=$((n+1)); done`, 100_000);
      const lan = await get(`ip -4 -o addr show | grep -i "$(ip -o link | grep -i '${lanMac('ubuntu')}' | cut -d: -f2 | tr -d ' ')" | grep -o 'inet [0-9.]*'`);
      if (!/^inet 169\.254\.\d+\.\d+$/.test(lan)) bad.push(`LAN address "${lan}"`);
      result.sound = await get('cat /proc/asound/cards');
      if (!/HDA/i.test(result.sound)) bad.push(`no sound card: ${result.sound}`);
      if (await get('systemctl is-active vmstream-clock.timer') !== 'active') bad.push('the clock timer is off');
      const clock = await get('/usr/local/sbin/vmstream-clock 2>&1; echo $?');
      if (clock !== '0') bad.push(`the clock script: ${clock}`);
      const running = await get('pgrep -a -f "update-notifier|gnome-initial-setup|apport" || true');
      if (running) bad.push(`running: ${running}`);
      result.mem = await get("free -m | awk 'NR==2{print $3\" MiB used of \"$2}'");
      if (bad.length) throw new Error(`ubuntu: not as set: ${bad.join('; ')}`);
      log(`ubuntu: settings as set, LAN ${lan.replace('inet ', '')}, ${result.seeded} snaps, sound "${result.sound.split('\n')[0].trim()}", ${result.mem}`);

      const first = await vm.frame();
      if (first.w !== W || first.h !== H) throw new Error(`ubuntu: the screen is ${first.w}x${first.h}, not ${W}x${H}`);
      await vm.settle('desktop', { quietMs: 8000, timeoutMs: 300_000, box: [0, 0.05, 1, 0.95] });
      await vm.vm.cmd('screendump', { filename: '/vm/desktop.ppm', format: 'ppm' });
      await vm.shot('desktop');
      await sh.run('touch /etc/cloud/cloud-init.disabled');
      await sh.run('rm -rf /etc/systemd/system/serial-getty@ttyS0.service.d && systemctl disable serial-getty@ttyS0.service');
      sh.write('systemctl poweroff\n');
      await vm.exited(180_000);
    } catch (e) {
      await vm.shot('failed').catch(() => {});
      await vm.stop();
      throw e;
    } finally {
      await writeFile(join(buildDir, 'console-check.log'), sh.log).catch(() => {});
      sh.close();
    }
  }

  const ref = Frame.parse(await readFile(join(buildDir, 'desktop.ppm')));
  {
    const vm = new BuildVm({ os: 'ubuntu', p, log });
    vm.seq = 200;
    await vm.start();
    try {
      await vm.waitFor('desktop', (f) => atDesktop(f, ref), { timeoutMs: 600_000, everyMs: 1000 });
      result.boot = { desktopS: Math.round((Date.now() - vm.started) / 1000) };
      await vm.shot('boot-desktop');
      log(`ubuntu: from power-on, the desktop after ${result.boot.desktopS} s`);
    } finally {
      await vm.stop();
    }
  }
  await rm(join(buildDir, 'boot'), { recursive: true, force: true });
  await rename(join(buildDir, 'run.qcow2'), join(outDir, 'base.qcow2'));
  result.base = join(outDir, 'base.qcow2');
  result.baseMiB = Math.round((await stat(result.base)).size / MiB);
  return result;
}

export function proof() {
  let ref = null;
  return {
    async ready(f) {
      ref ??= Frame.parse(await readFile(join(DATA, 'ubuntu', 'build', 'desktop.ppm')));
      return atDesktop(f, ref);
    },
    tolerance: W * H * 0.01,
    bootMs: 600_000,
  };
}
