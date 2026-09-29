import { input, needTools, run, readZip, writeZip, crlf, output, BUILD } from './lib.mjs';
import { join } from 'node:path';

needTools(['7z'], ['p7zip']);

const INPUTS = {
  luanti: { name: 'luanti-5.17.0-win64.zip', url: 'https://github.com/luanti-org/luanti/releases/download/5.17.0/luanti-5.17.0-win64.zip',
    sha256: '3ce20c77f5c206a988d7a6b883439e2759e3cf67428c9dbcf99ecd2936da631c', size: 17539019 },
  voxelibre: { name: 'VoxeLibre-0.92.3.zip', url: 'https://content.luanti.org/uploads/6b12075e71.zip',
    sha256: '51ea9242aabb1f29575abbfb599c79bcde9435616ea097c0582e11ac1b2b279d', size: 84225955 },
  mineclonia: { name: 'Mineclonia-0.123.1.zip', url: 'https://content.luanti.org/uploads/0e17a07e64.zip',
    sha256: 'abeacf4e202d6e01a63119a36b46751eb6abfd42948a0b06e1ba8f63fb849e59', size: 29204259 },
  mesa: { name: 'mesa3d-26.2.1-release-mingw.7z', url: 'https://github.com/pal1000/mesa-dist-win/releases/download/26.2.1/mesa3d-26.2.1-release-mingw.7z',
    sha256: 'cbc2679d25a513ce02c79957f3c3eb9061ccf286dfd6495388687dc8a445964e', size: 57821221 },
  luantiLicense: { name: 'luanti-5.17.0-LICENSE.txt', url: 'https://raw.githubusercontent.com/luanti-org/luanti/5.17.0/LICENSE.txt',
    sha256: 'f37450f476f997f14fbed7a1ba96462864fe4f689024b6903f71cf31973e84a5', size: 8793 },
  mesaLicense: { name: 'mesa-26.2.1-licenses-MIT', url: 'https://gitlab.freedesktop.org/mesa/mesa/-/raw/mesa-26.2.1/licenses/MIT',
    sha256: '323c587d0ccf10e376f8bf9a7f31fb4ca6078105194b42e0b1e0ee2bc9bde71f', size: 1372 },
  mesaDistWinLicense: { name: 'mesa-dist-win-26.2.1-LICENSE', url: 'https://raw.githubusercontent.com/pal1000/mesa-dist-win/26.2.1/LICENSE',
    sha256: '9cd0121dc070f0ac65c1fc266bee74bdbbc22cea4210ae72ae0c1f076448d4cc', size: 1090 },
  llvmLicense: { name: 'llvm-21.1.0-LICENSE.TXT', url: 'https://raw.githubusercontent.com/llvm/llvm-project/llvmorg-21.1.0/llvm/LICENSE.TXT',
    sha256: '8d85c1057d742e597985c7d4e6320b015a9139385cff4cbae06ffc0ebe89afee', size: 15141 },
};

const got = {};
for (const [k, v] of Object.entries(INPUTS)) got[k] = await input(v);

function take(zip, from, to) {
  const out = {};
  for (const e of readZip(zip)) {
    if (e.dir || !e.name.startsWith(from)) continue;
    out[to + e.name.slice(from.length)] = e.data;
  }
  if (!Object.keys(out).length) throw new Error(`nothing under ${from}`);
  return out;
}

const games = { ...take(got.voxelibre, 'mineclone2/', 'games/mineclone2/'), ...take(got.mineclonia, 'mineclonia/', 'games/mineclonia/') };
const worlds = {
  'worlds/VoxeLibre/world.mt': Buffer.from('gameid = mineclone2\n'),
  'worlds/Mineclonia/world.mt': Buffer.from('gameid = mineclonia\n'),
};
const mesa = (file) => run('7z', ['e', '-so', join(BUILD, INPUTS.mesa.name), `x64/${file}`]);

const SOURCES = `Put together by share/local/luanti.mjs in vmstream from these files, unchanged:

- VoxeLibre 0.92.3 (games\\mineclone2), by the VoxeLibre team (formerly MineClone2)
  https://content.luanti.org/packages/Wuzzy/mineclone2/
  Code GPL 3.0 or later, media CC BY-SA 4.0: games\\mineclone2\\LICENSE.txt, LEGAL.md and CREDITS.md
  Source: https://git.minetest.land/VoxeLibre/VoxeLibre, commit a523240fb89713ffa6302696e8275bbd7de3bd49

- Mineclonia 0.123.1 (games\\mineclonia)
  https://content.luanti.org/packages/ryvnf/mineclonia/
  Code GPL 3.0 or later, media CC BY-SA 4.0: games\\mineclonia\\LICENSE.txt, LEGAL.md and CREDITS.md
  Source: https://codeberg.org/mineclonia/mineclonia, commit cdb1329ef4f46988592f400a8a09d71c6a8878db
`;

const WIN_README = `Luanti 5.17.0 with VoxeLibre and Mineclonia

Start: double-click Luanti.cmd. Pick a game at the bottom of the menu, its world, then Play Game.

This Windows has no OpenGL driver of its own, so Luanti draws with Mesa's llvmpipe, software OpenGL
on the CPU (bin\\opengl32.dll and bin\\libgallium_wgl.dll). Luanti.cmd picks llvmpipe; minetest.conf
trades looks for speed (short view, no smooth lighting, no post-processing, a small window).

${SOURCES}
- Luanti 5.17.0, luanti-5.17.0-win64.zip (everything else here)
  https://github.com/luanti-org/luanti/releases/tag/5.17.0
  Code LGPL 2.1 or later, textures and sounds CC BY-SA 3.0 and others: LICENSE-Luanti.txt
  Source: https://github.com/luanti-org/luanti/tree/5.17.0

- Mesa 26.2.1 (bin\\opengl32.dll, bin\\libgallium_wgl.dll), from mesa-dist-win 26.2.1,
  mesa3d-26.2.1-release-mingw.7z, x64: https://github.com/pal1000/mesa-dist-win/releases/tag/26.2.1
  Mesa: MIT (LICENSE-Mesa.txt), source https://gitlab.freedesktop.org/mesa/mesa/-/tree/mesa-26.2.1
  mesa-dist-win: MIT (LICENSE-mesa-dist-win.txt), https://github.com/pal1000/mesa-dist-win
  llvmpipe includes LLVM: Apache 2.0 with LLVM exceptions (LICENSE-LLVM.txt), https://llvm.org

Added for vmstream: Luanti.cmd, minetest.conf, worlds\\VoxeLibre and worlds\\Mineclonia (empty; made
when first played), the LICENSE-*.txt copies and this file.
`;

const LAUNCHER = `@echo off
set GALLIUM_DRIVER=llvmpipe
start "" /d "%~dp0bin" "%~dp0bin\\luanti.exe"
`;

const CONF = `viewing_range = 60
smooth_lighting = false
enable_post_processing = false
enable_3d_clouds = false
enable_dynamic_shadows = false
translucent_liquids = false
leaves_style = opaque
antialiasing = none
screen_w = 800
screen_h = 600
autosave_screensize = false
fps_max = 30
fps_max_unfocused = 5
menu_last_game = mineclone2
mainmenu_last_selected_world = 2
`;

const win = {
  ...take(got.luanti, 'luanti-5.17.0-win64/', ''),
  ...games,
  ...worlds,
  'bin/opengl32.dll': mesa('opengl32.dll'),
  'bin/libgallium_wgl.dll': mesa('libgallium_wgl.dll'),
  'Luanti.cmd': crlf(LAUNCHER),
  'minetest.conf': crlf(CONF),
  'README-vmstream.txt': crlf(WIN_README),
  'LICENSE-Luanti.txt': crlf(got.luantiLicense.toString('utf8')),
  'LICENSE-Mesa.txt': crlf(got.mesaLicense.toString('utf8')),
  'LICENSE-mesa-dist-win.txt': crlf(got.mesaDistWinLicense.toString('utf8')),
  'LICENSE-LLVM.txt': crlf(got.llvmLicense.toString('utf8')),
};
for (const f of ['opengl32.dll', 'libgallium_wgl.dll']) if (!(`bin/${f}` in win) || win[`bin/${f}`].length < 50_000) throw new Error(`${f} missing`);
if (!win['bin/luanti.exe']) throw new Error('no bin/luanti.exe');

const ANDROID_README = `VoxeLibre and Mineclonia for Luanti on Android

1. Install Luanti (luanti-5.17.0-x86_64.apk) and open it once, then leave it.
2. Extract this zip into Internal storage > Android > data > net.minetest.minetest > files,
   so its Minetest folder joins the one Luanti made there.
3. Open Luanti again: both games are at the bottom of the menu, each with a world ready.

${SOURCES}
Added for vmstream: the two empty worlds (made when first played) and this file.
`;
const android = { 'README-vmstream.txt': crlf(ANDROID_README) };
for (const [k, v] of Object.entries({ ...games, ...worlds })) android[`Minetest/${k}`] = v;

await output('Luanti-5.17.0-VoxeLibre-Mineclonia.zip', writeZip(win));
await output('Luanti-games-5.17.0-Android.zip', writeZip(android));
