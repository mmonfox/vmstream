import { createHash } from 'node:crypto';

export const APPS_IP = '10.0.2.100';
export const APPS_PORTS = [21, ...Array.from({ length: 10 }, (_, i) => 30000 + i)];
export const PROXY_PORT = 3128;

export function userNet(connect) {
  const fwds = APPS_PORTS.map((p) => `guestfwd=tcp:${APPS_IP}:${p}-cmd:${connect.replace('{path}', `/run/apps/${p}.sock`)}`);
  fwds.push(`guestfwd=tcp:${APPS_IP}:${PROXY_PORT}-cmd:${connect.replace('{path}', '/run/vm/proxy.sock')}`);
  return ['user,id=net0,restrict=on,ipv6=off,net=10.0.2.0/24,dhcpstart=10.0.2.15', ...fwds].join(',');
}

export const lanNet = () =>
  'dgram,id=lan,local.type=unix,local.path=/run/lan/self/lan.sock,remote.type=unix,remote.path=/run/lan/peer/lan.sock';

export function lanMac(os) {
  const h = createHash('sha256').update(`vmstream lan ${os}`).digest();
  return `52:54:00:77:${h.toString('hex', 0, 1)}:${h.toString('hex', 1, 2)}`;
}

export const AUDIO_FIFO = '/run/vm/audio.fifo';
export const AUDIO_FORMAT = { rate: 48000, channels: 2 };

export function audioArgv(kind) {
  if (!kind || kind === 'none') return [[], ['-audio', 'none']];
  const backend = ['-audiodev', `wav,id=snd0,path=${AUDIO_FIFO},out.frequency=${AUDIO_FORMAT.rate},out.channels=${AUDIO_FORMAT.channels},out.format=s16`];
  switch (kind) {
    case 'hda': return [[], [...backend, '-device', 'ich9-intel-hda,id=hda', '-device', 'hda-output,bus=hda.0,audiodev=snd0']];
    case 'ac97': return [[], [...backend, '-device', 'AC97,audiodev=snd0']];
    case 'sb16': return [[], [...backend, '-device', 'sb16,audiodev=snd0']];
    case 'pcspk': return [['pcspk-audiodev=snd0'], backend];
    case 'usb': return [[], backend];
    default: throw new Error(`unknown audio ${kind}`);
  }
}

export const RENDER_NODE = '/dev/dri/renderD128';

function gpuDisplay(p, rest) {
  const [xres, yres] = p.mode.split('x');
  const extra = [];
  for (let i = 0; i < rest.length; i++) {
    if (rest[i] === '-global' && /^VGA\.[xy]res=/.test(rest[i + 1] ?? '')) i++;
    else extra.push(rest[i]);
  }
  return { display: `egl-headless,rendernode=${RENDER_NODE}`, device: ['-device', `virtio-vga-gl,xres=${xres},yres=${yres}`], extra };
}

export const bootFiles = (p) => [p.cdrom, p.boot?.kernel, p.boot?.initrd, p.firmware === 'uefi' ? 'efivars.fd' : null].filter(Boolean);

export const ovmfCode = () => `${process.env.VMSTREAM_OVMF ?? '/usr/share/OVMF'}/OVMF_CODE.fd`;
export const ovmfVars = () => `${process.env.VMSTREAM_OVMF ?? '/usr/share/OVMF'}/OVMF_VARS.fd`;

export function qemuArgv(p, slot, { connect, incoming = false, keepOnShutdown = false }) {
  const [machineAudio, audio] = audioArgv(p.audio);
  const gpu = p.gpu ? gpuDisplay(p, p.extra) : null;
  const a = [
    'qemu-system-x86_64',
    '-name', `vmstream-vm${slot}-${p.os}`,
    '-machine', [`${p.machine},accel=kvm`, ...machineAudio].join(','),
    ...(p.machine === 'pc' ? ['-global', 'PIIX4_PM.acpi-root-pci-hotplug=off'] : []),
    '-m', String(p.memoryMb),
    '-smp', String(p.cpus),
    '-nodefaults',
    '-vga', gpu ? 'none' : p.vga,
    '-display', gpu ? gpu.display : 'none',
    '-vnc', 'unix:/run/vm/vnc.sock,lossy=on',
    '-qmp', 'unix:/run/vm/qmp.sock,server=on,wait=off',
    ...audio,
    '-sandbox', 'on,obsolete=deny,elevateprivileges=allow,resourcecontrol=deny',
    '-drive', 'file=/vm/run.qcow2,if=ide,format=qcow2,cache=writeback',
    ...(p.cdrom ? ['-drive', `file=/vm/${p.cdrom},media=cdrom,if=ide,index=2,readonly=on,format=raw`, '-boot', 'order=dc'] : []),
    ...(p.firmware === 'uefi' ? ['-drive', `if=pflash,format=raw,unit=0,readonly=on,file=${ovmfCode()}`, '-drive', 'if=pflash,format=raw,unit=1,file=/vm/efivars.fd'] : []),
    ...(p.boot ? ['-kernel', `/vm/${p.boot.kernel}`, '-initrd', `/vm/${p.boot.initrd}`, '-append', p.boot.append] : []),
    '-netdev', userNet(connect),
    '-device', `${p.nic},netdev=net0`,
  ];
  if (p.lan) a.push('-netdev', lanNet(), '-device', `${p.nic},netdev=lan,mac=${lanMac(p.os)}`);
  if (p.audio === 'usb') {
    const bus = p.machine === 'q35' ? 'pcie.0' : 'pci.0';
    a.push('-device', `ich9-usb-ehci1,id=usb,bus=${bus},addr=0x1d.0x7`,
      '-device', `ich9-usb-uhci1,masterbus=usb.0,firstport=0,bus=${bus},addr=0x1d.0x0,multifunction=on`,
      '-device', `ich9-usb-uhci2,masterbus=usb.0,firstport=2,bus=${bus},addr=0x1d.0x1`,
      '-device', `ich9-usb-uhci3,masterbus=usb.0,firstport=4,bus=${bus},addr=0x1d.0x2`,
      '-device', 'usb-audio,audiodev=snd0');
    if (p.pointer === 'tablet') a.push('-device', 'usb-tablet');
  } else if (p.pointer === 'tablet') a.push('-usb', '-device', 'usb-tablet');
  if (p.helper) a.push('-chardev', 'socket,id=helper,path=/run/vm/helper.sock,server=on,wait=off', '-serial', 'chardev:helper');
  if (gpu && p.feed) {
    a.push('-device', 'virtio-serial-pci,id=vser',
      '-chardev', 'socket,id=feed,path=/run/vm/feed.sock,server=on,wait=off',
      '-device', 'virtserialport,bus=vser.0,chardev=feed,name=vmstream.feed');
  }
  if (gpu) a.push(...gpu.device);
  a.push(...(gpu ? gpu.extra : p.extra));
  if (keepOnShutdown) a.push('-no-shutdown');
  if (incoming) a.push('-incoming', 'defer');
  return a;
}

const HOST_ONLY = new Set(['-name', '-qmp', '-vnc', '-display', '-sandbox', '-incoming']);
const PROXY_FWD = new RegExp(`,guestfwd=tcp:${APPS_IP.replaceAll('.', '\\.')}:${PROXY_PORT}-cmd:[^,]*`);

export function stateFingerprint(argv, qemuVersion) {
  const kept = [];
  for (let i = 0; i < argv.length; i++) {
    if (HOST_ONLY.has(argv[i])) i++;
    else if (argv[i - 1] === '-netdev') kept.push(argv[i].replace(PROXY_FWD, ''));
    else if (argv[i] !== '-no-shutdown') kept.push(argv[i]);
  }
  return createHash('sha256').update(JSON.stringify([qemuVersion, kept])).digest('hex').slice(0, 32);
}
