import { hostFile, needTools, run, writeZip, output, BUILD, REPO } from './lib.mjs';
import { mkdtemp, readFile, rm, mkdir } from 'node:fs/promises';
import { join } from 'node:path';

needTools(['7z'], ['p7zip']);

const ISO = await hostFile({
  path: join(process.env.VMSTREAM_DATA || join(REPO, 'data'), 'iso', 'en_windows_xp_professional_with_service_pack_3_x86_cd_x14-80428.iso'),
  sha256: '62b6c91563bad6cd12a352aa018627c314cfc5162d8e9f8af0756a642e602a46', size: 617756672,
});

await mkdir(BUILD, { recursive: true, mode: 0o700 });
const tmp = await mkdtemp(join(BUILD, 'pinball-'));
try {
  const cabbed = (name) => name.toUpperCase().replace(/.$/, '_');
  const fromIso = (names) => run('7z', ['e', '-y', `-o${tmp}`, ISO, ...names.map((n) => `I386/${n}`)]);
  const expand = (cab) => {
    const list = run('7z', ['l', '-slt', '-tcab', join(tmp, cab)]).toString('utf8');
    const names = [...list.matchAll(/^Path = (.+)$/gm)].map((m) => m[1].trim()).filter((n) => n !== join(tmp, cab));
    if (names.length !== 1) throw new Error(`${cab} holds ${names.length} files`);
    return [names[0], run('7z', ['e', '-so', '-tcab', join(tmp, cab)])];
  };

  fromIso(['PINBALL.IN_']);
  const inf = expand('PINBALL.IN_')[1].toString('latin1').replace(/\r/g, '');
  const section = (s) => {
    const m = new RegExp(`^\\[${s}\\]\\n([\\s\\S]*?)(?=^\\[|(?![\\s\\S]))`, 'm').exec(inf);
    if (!m) throw new Error(`no [${s}] in PINBALL.INF`);
    return m[1].split('\n').map((l) => l.replace(/;.*/, '').trim()).filter(Boolean);
  };
  const wanted = [...section('BaseCopyProgramFiles'), ...section('PinballCopyFilesHelp').filter((f) => /\.chm$/i.test(f))];
  if (!wanted.some((f) => /^pinball\.exe$/i.test(f))) throw new Error('PINBALL.INF lists no PINBALL.EXE');

  const onDisc = new Set([...run('7z', ['l', '-slt', ISO]).toString('utf8').matchAll(/^Path = I386[\\/](.+)$/gm)].map((m) => m[1].trim().toUpperCase()));
  const plain = (f) => onDisc.has(f.toUpperCase());
  const missing = wanted.filter((f) => !plain(f) && !onDisc.has(cabbed(f)));
  if (missing.length) throw new Error(`not on the disc: ${missing.join(', ')}`);
  fromIso(wanted.map((f) => (plain(f) ? f.toUpperCase() : cabbed(f))));
  const files = {};
  for (const f of wanted) {
    if (plain(f)) { files[f] = await readFile(join(tmp, f.toUpperCase())); continue; }
    const [name, data] = expand(cabbed(f));
    if (name.toLowerCase() !== f.toLowerCase()) throw new Error(`${cabbed(f)} holds ${name}, not ${f}`);
    files[name] = data;
  }
  console.error(`pinball: ${Object.keys(files).length} files from ${ISO}`);
  await output('Pinball-XP.zip', writeZip(files));
} finally {
  await rm(tmp, { recursive: true, force: true });
}
