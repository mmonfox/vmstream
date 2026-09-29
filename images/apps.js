import { constants } from 'node:fs';
import { copyFile, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { start } from '../share/main.js';
import { FetchError } from '../share/cache.js';

export async function serveLocal({ sockets, dir, entries, check, log = () => {} }) {
  await rm(dir, { recursive: true, force: true });
  try {
    const cache = join(dir, 'cache');
    await mkdir(cache, { recursive: true, mode: 0o700 });
    for (const e of entries) {
      await copyFile(e.file, join(cache, e.sha256), constants.COPYFILE_FICLONE);
      await check(join(cache, e.sha256), 'sha256', e.sha256);
    }
    const list = entries.map(({ file, ...e }) => e);
    const catalogue = join(dir, 'catalogue.mjs');
    const cacheMaxMB = Math.max(4096, Math.ceil(entries.reduce((s, e) => s + e.size, 0) / 1048576) + 1);
    await writeFile(catalogue, `export default ${JSON.stringify(list, null, 2)};\nexport const share = { minFreeMB: 0, cacheMaxMB: ${cacheMaxMB} };\n`);
    const fetch = async (e) => { throw new FetchError('upstream', `${e.filename}: nothing is downloaded during a build`); };
    const { share, cache: c } = await start({ catalogue, cache, sockets, fetch, systems: [], flat: true }, (m) => log(`apps: ${m}`));
    return {
      async stop() {
        c.close();
        await share.close();
        await rm(dir, { recursive: true, force: true });
      },
    };
  } catch (e) {
    await rm(dir, { recursive: true, force: true });
    throw e;
  }
}
