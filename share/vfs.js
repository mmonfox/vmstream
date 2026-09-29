import { SHARED, FOLDERS } from './catalogue.js';

export const MAX_PATH = 255;
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const DIR_DATE = new Date('2026-01-01T00:00:00Z');

const trees = new WeakMap();

const dir = (name, path) => ({ type: 'dir', name, path, size: 0, date: DIR_DATE, children: new Map(), list: [] });

function seal(d) {
  d.list = [...d.children.values()].sort((a, b) => a.name.localeCompare(b.name, 'en'));
  if (d.list.length) d.date = new Date(Math.max(...d.list.map((n) => n.date.getTime())));
}

export function treeFor(snap, view) {
  let byView = trees.get(snap);
  if (!byView) trees.set(snap, (byView = new Map()));
  let tree = byView.get(view.name);
  if (tree) return tree;
  const root = dir('/', '/');
  for (const p of view.platforms) {
    const top = dir(p, `/${p}`);
    for (const f of FOLDERS) top.children.set(f, dir(f, `/${p}/${f}`));
    root.children.set(p, top);
  }
  for (const e of snap.entries) {
    if (!view.shows(e)) continue;
    const tops = SHARED.includes(e.platform) ? view.platforms : [e.platform];
    for (const p of tops) {
      const d = root.children.get(p)?.children.get(e.folder);
      if (d) d.children.set(e.filename.toLowerCase(), { type: 'file', name: e.filename, path: `${d.path}/${e.filename}`, size: e.size, date: e.date, entry: e });
    }
  }
  for (const top of root.children.values()) {
    for (const [name, d] of top.children) {
      if (!d.children.size) top.children.delete(name);
      else seal(d);
    }
    seal(top);
  }
  root.list = [...root.children.values()];
  tree = { root };
  byView.set(view.name, tree);
  return tree;
}

export function segments(cwd, arg) {
  if (typeof arg !== 'string' || arg.length > MAX_PATH) return null;
  if (!/^[\x20-\x7e]*$/.test(arg)) return null;
  const parts = arg.startsWith('/') ? [] : cwd.split('/').filter(Boolean);
  for (const seg of arg.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') parts.pop();
    else parts.push(seg);
    if (parts.length > 3) return null;
  }
  return parts;
}

export function resolve(tree, cwd, arg) {
  const parts = segments(cwd, arg);
  if (!parts) return null;
  let node = tree.root;
  for (const name of parts) {
    if (node.type !== 'dir') return null;
    node = node.list.find((n) => n.name === name) ?? node.children.get(name.toLowerCase()) ?? null;
    if (!node) return null;
  }
  if (node.type === 'file' && arg.endsWith('/')) return null;
  return { node, path: node.path };
}

const children = (tree, node) => node.list;

function globToRegExp(glob) {
  const src = glob.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${src}$`, 'i');
}

export function listing(tree, cwd, arg) {
  if (!arg) arg = '.';
  const r = resolve(tree, cwd, arg);
  if (r) return r.node.type === 'dir' ? children(tree, r.node) : [r.node];
  const cut = arg.lastIndexOf('/');
  const last = arg.slice(cut + 1);
  if (!/[*?]/.test(last) || last.length > 100) return null;
  const parent = resolve(tree, cwd, cut < 0 ? '.' : arg.slice(0, cut) || '/');
  if (!parent || parent.node.type !== 'dir') return null;
  const re = globToRegExp(last);
  return children(tree, parent.node).filter((n) => re.test(n.name));
}

export function stripListOptions(arg) {
  let rest = arg.trim();
  while (/^-[A-Za-z]+(\s|$)/.test(rest)) rest = rest.replace(/^-[A-Za-z]+\s*/, '');
  return rest;
}

const pad2 = (n) => String(n).padStart(2, '0');

export function lsLine(n) {
  const d = n.date;
  const mode = n.type === 'dir' ? 'dr-xr-xr-x' : '-r--r--r--';
  const when = `${MONTHS[d.getUTCMonth()]} ${pad2(d.getUTCDate())}  ${d.getUTCFullYear()}`;
  return `${mode}    1 ftp      ftp      ${String(n.size).padStart(8)} ${when} ${n.name}`;
}

export const mdtm = (d) =>
  `${d.getUTCFullYear()}${pad2(d.getUTCMonth() + 1)}${pad2(d.getUTCDate())}${pad2(d.getUTCHours())}${pad2(d.getUTCMinutes())}${pad2(d.getUTCSeconds())}`;

export const facts = (n) =>
  n.type === 'dir' ? `type=dir;modify=${mdtm(n.date)};perm=el;` : `type=file;size=${n.size};modify=${mdtm(n.date)};perm=r;`;

export const mlsdLine = (n) => `${facts(n)} ${n.name}`;
