import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile, rename, stat, rm } from 'node:fs/promises';
import { createReadStream } from 'node:fs';
import { dirname, join } from 'node:path';

const HERE = new URL('.', import.meta.url).pathname;
const ROOT = join(HERE, '..', '..');
const OUT = join(process.env.VMSTREAM_DATA || join(ROOT, 'data'), 'minecraft', 'files');
const LOCK = join(HERE, 'lock.json');

export const MINECRAFT = '26.2';
const FABRIC_LOADER = '0.19.5';
const MODS = ['sodium', 'lithium', 'ferrite-core', 'immediatelyfast'];

const json = async (url) => {
  const r = await fetch(url, { headers: { 'user-agent': 'vmstream (offline Minecraft guest image)' } });
  if (!r.ok) throw new Error(`${url}: HTTP ${r.status}`);
  return r.json();
};

const mavenPath = (name) => {
  const [group, artifact, version, classifier] = name.split(':');
  return `${group.replaceAll('.', '/')}/${artifact}/${version}/${artifact}-${version}${classifier ? `-${classifier}` : ''}.jar`;
};

const forLinux = (rules) => !rules || rules.reduce((ok, r) => (!r.os || r.os.name === 'linux' ? r.action === 'allow' : ok), false);

async function lock() {
  const manifest = await json('https://piston-meta.mojang.com/mc/game/version_manifest_v2.json');
  const entry = manifest.versions.find((v) => v.id === MINECRAFT);
  if (!entry) throw new Error(`no Minecraft ${MINECRAFT} in Mojang's manifest`);
  const version = await json(entry.url);
  const files = [];
  const add = (path, url, hash, size) => files.push({ path, url, ...hash, ...(size != null ? { size } : {}) });

  add(`versions/${MINECRAFT}/${MINECRAFT}.json`, entry.url, { sha1: entry.sha1 });
  add(`versions/${MINECRAFT}/${MINECRAFT}.jar`, version.downloads.client.url, { sha1: version.downloads.client.sha1 }, version.downloads.client.size);
  const classpath = [];
  for (const l of version.libraries.filter((x) => forLinux(x.rules))) {
    const a = l.downloads?.artifact;
    if (!a) continue;
    add(`libraries/${a.path}`, a.url, { sha1: a.sha1 }, a.size);
    classpath.push(`libraries/${a.path}`);
  }
  const index = version.assetIndex;
  add(`assets/indexes/${index.id}.json`, index.url, { sha1: index.sha1 }, index.size);
  const objects = (await json(index.url)).objects;
  for (const o of new Map(Object.values(objects).map((x) => [x.hash, x])).values()) {
    add(`assets/objects/${o.hash.slice(0, 2)}/${o.hash}`, `https://resources.download.minecraft.net/${o.hash.slice(0, 2)}/${o.hash}`, { sha1: o.hash }, o.size);
  }

  const fabric = await json(`https://meta.fabricmc.net/v2/versions/loader/${MINECRAFT}/${FABRIC_LOADER}/profile/json`);
  const fabricPaths = [];
  for (const l of fabric.libraries) {
    const path = mavenPath(l.name);
    const hash = l.sha256 ? { sha256: l.sha256 } : l.sha1 ? { sha1: l.sha1 } : { sha1: (await (await fetch(`${l.url}${path}.sha1`)).text()).trim().slice(0, 40) };
    add(`libraries/${path}`, `${l.url}${path}`, hash, l.size);
    fabricPaths.push(`libraries/${path}`);
  }

  const mods = [];
  for (const slug of MODS) {
    const versions = await json(`https://api.modrinth.com/v2/project/${slug}/version?loaders=${encodeURIComponent('["fabric"]')}&game_versions=${encodeURIComponent(JSON.stringify([MINECRAFT]))}`);
    const v = versions.find((x) => x.version_type === 'release') ?? versions[0];
    if (!v) throw new Error(`${slug} has no Fabric build for ${MINECRAFT}`);
    const f = v.files.find((x) => x.primary) ?? v.files[0];
    add(`mods/${f.filename}`, f.url, { sha512: f.hashes.sha512 }, f.size);
    mods.push({ slug, version: v.version_number, file: f.filename, license: null });
  }
  for (const m of mods) m.license = (await json(`https://api.modrinth.com/v2/project/${m.slug}`)).license?.id ?? null;

  const launch = {
    minecraft: MINECRAFT,
    java: version.javaVersion.majorVersion,
    mainClass: fabric.mainClass,
    classpath: [...fabricPaths, ...classpath, `versions/${MINECRAFT}/${MINECRAFT}.jar`],
    assetIndex: index.id,
    jvm: fabric.arguments?.jvm ?? [],
  };
  await writeFile(LOCK, `${JSON.stringify({ minecraft: MINECRAFT, fabricLoader: FABRIC_LOADER, mods, launch, files }, null, 1)}\n`);
  const bytes = files.reduce((a, f) => a + (f.size ?? 0), 0);
  console.log(`lock.json: ${files.length} files, ${(bytes / 1e6).toFixed(0)} MB; mods ${mods.map((m) => `${m.slug} ${m.version} (${m.license})`).join(', ')}`);
}

async function hashOf(path, algo) {
  const h = createHash(algo);
  for await (const chunk of createReadStream(path)) h.update(chunk);
  return h.digest('hex');
}

const algoOf = (f) => (f.sha512 ? 'sha512' : f.sha256 ? 'sha256' : 'sha1');

async function download() {
  const { files, launch } = JSON.parse(await readFile(LOCK, 'utf8'));
  let got = 0;
  let kept = 0;
  const queue = [...files];
  const one = async (f) => {
    const dst = join(OUT, f.path);
    const algo = algoOf(f);
    try {
      if ((f.size == null || (await stat(dst)).size === f.size) && await hashOf(dst, algo) === f[algo]) { kept++; return; }
    } catch { }
    await mkdir(dirname(dst), { recursive: true });
    for (let attempt = 1; ; attempt++) {
      try {
        const r = await fetch(f.url);
        if (!r.ok) throw new Error(`HTTP ${r.status}`);
        const buf = Buffer.from(await r.arrayBuffer());
        const h = createHash(algo).update(buf).digest('hex');
        if (h !== f[algo]) throw new Error(`${algo} mismatch`);
        await writeFile(`${dst}.part`, buf);
        await rename(`${dst}.part`, dst);
        got++;
        return;
      } catch (e) {
        await rm(`${dst}.part`, { force: true });
        if (attempt >= 4) throw new Error(`${f.path}: ${e.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: 16 }, async () => { for (let f; (f = queue.shift());) await one(f); }));
  await writeFile(join(OUT, 'launch.json'), `${JSON.stringify(launch, null, 1)}\n`);
  console.log(`${OUT}: ${got} downloaded, ${kept} already there, all ${files.length} checked`);
}

await (process.argv.includes('--lock') ? lock() : download());
