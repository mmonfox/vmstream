import { loadIcons, icon } from './icons.js';
import { esc, colourOf, revertLabels, systemsOf, osCmd, osLong, learnSystems } from './words.js';

const $ = (s) => document.querySelector(s);
const $$ = (s) => [...document.querySelectorAll(s)];
const token = new URLSearchParams(location.search).get('t') ?? '';
const VERSION = document.documentElement.dataset.v;

await loadIcons();
for (const [id, ic] of [['hRestart', 'rotate-ccw'], ['hReset', 'power'], ['hRevert', 'undo-2'], ['hOs', 'arrow-left-right'], ['hRun', 'terminal'], ['hCinema', 'film'], ['hBrb', 'coffee']]) {
  $(`#${id}`).insertAdjacentHTML('afterbegin', icon(ic));
}

const frame = $('#stage');
frame.src = `/app.html?v=${encodeURIComponent(VERSION)}&host=1`;

let S = null;
let ws = null;
let target = 1;

function send(m) {
  if (ws?.readyState === 1) ws.send(JSON.stringify(m));
}

function setPath(path, value) {
  let node = S;
  for (const k of path.slice(0, -1)) {
    if (node[k] === null || typeof node[k] !== 'object') node[k] = {};
    node = node[k];
  }
  const last = path[path.length - 1];
  if (value === undefined) delete node[last];
  else node[last] = value;
}

let rev = 0;
let retry = 300;
function connect() {
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  ws = new WebSocket(`${proto}//${location.host}/ws?t=${encodeURIComponent(token)}`);
  ws.onopen = () => { $('#cOff').hidden = true; retry = 300; };
  ws.onmessage = (e) => {
    const m = JSON.parse(e.data);
    if (m.t === 'snap') { S = m.state; rev = m.rev; learnSystems(S.names); ui(); }
    else if (m.t === 'patch' && S) {
      if (m.rev !== rev + 1) return ws.close();
      rev = m.rev;
      for (const [p, v] of m.ops) setPath(p, v);
      learnSystems(S.names);
      if (m.ops.some(([p]) => ['host', 'console', 'layout', 'slots', 'view', 'vmsMax'].includes(p[0]))) ui();
    } else if (m.t === 'swap' && m.v !== VERSION) {
      location.reload();
    }
  };
  ws.onclose = () => {
    $('#cOff').hidden = false;
    setTimeout(connect, retry);
    retry = Math.min(3000, retry * 2);
  };
}
connect();

const vmNow = () => (target !== 1 && S?.slots?.[target] ? target : 1);
const run = (text) => send({ t: 'run', vm: vmNow(), text });

function ui() {
  if (!S) return;
  osPick();
  const t = vmNow();
  for (const b of $$('[data-t]')) {
    b.setAttribute('aria-pressed', String(Number(b.dataset.t) === t));
    b.disabled = Number(b.dataset.t) > 1 && !S.slots?.[b.dataset.t];
    b.hidden = Number(b.dataset.t) > Math.max(2, S.vmsMax ?? 4) && !S.slots?.[b.dataset.t];
  }
  const held = !!S.host?.[t];
  const take = $('#hTake');
  take.innerHTML = held ? `${icon('lock-open')}Release` : `${icon('lock')}Take control`;
  take.setAttribute('aria-pressed', String(held));
  const paused = !!S.console?.chatPaused;
  const p = $('#hPause');
  p.innerHTML = paused ? `${icon('play')}Resume chat input` : `${icon('pause')}Pause chat input`;
  p.setAttribute('aria-pressed', String(paused));
  $('#hCinema').setAttribute('aria-pressed', String(!!S.view?.cinema));
  $('#hBrb').setAttribute('aria-pressed', String(!!S.view?.brb));
  const rows = (S.console?.reports ?? []).slice(0, 8);
  $('#hList').innerHTML = rows.length ? rows.map((r) => {
    const what = [r.reports ? `${r.reports} report${r.reports > 1 ? 's' : ''}` : '', r.strikes ? `${r.strikes} strike${r.strikes > 1 ? 's' : ''}` : ''].filter(Boolean).join(' · ');
    const act = r.timedOut ? '<em>timed out</em>' : `<button type="button" data-out="${esc(r.name)}">${icon('ban')}Time out</button>`;
    return `<li><b style="color:${colourOf(r.name, S.colours)}">${esc(r.name)}</b><span>${esc(what)}</span>${act}</li>`;
  }).join('') : '<li class="c-none">No reports</li>';
  $('#grab').classList.toggle('free', !held);
  ages();
}

let picked = null;
function ages() {
  const sel = $('#hAge');
  const list = S?.snapshots?.[vmNow()] ?? [];
  const labels = revertLabels(list.filter((x) => !x.base).map((x) => x.at), Date.now());
  const opts = [...labels].sort((a, b) => b[0] - a[0]).map(([at, label]) => [String(at), label]);
  if (list.some((x) => x.base)) opts.push(['base', 'base']);
  const key = opts.map((o) => o.join('=')).join();
  if (sel.dataset.key === key) return;
  sel.dataset.key = key;
  sel.innerHTML = opts.map(([v, label]) => `<option value="${esc(v)}" data-arg="${esc(label)}">${esc(label === 'base' ? 'base' : label.replace(/m$/, ' min').replace(/h$/, ' h'))}</option>`).join('');
  if (opts.some(([v]) => v === picked)) sel.value = picked;
  $('#hRevert').disabled = !opts.length;
}
$('#hAge').addEventListener('change', (e) => { picked = e.target.value; });
setInterval(ages, 15_000);

for (const b of $$('[data-t]')) b.addEventListener('click', () => { target = Number(b.dataset.t); ui(); });
$('#hostForm').addEventListener('submit', (e) => {
  e.preventDefault();
  const i = $('#hostIn');
  if (i.value.trim()) run(i.value.trim());
  i.value = '';
});
$('#hTake').addEventListener('click', () => send({ t: S?.host?.[vmNow()] ? 'release' : 'take', vm: vmNow() }));
$('#hRestart').addEventListener('click', () => run('!reboot'));
$('#hReset').addEventListener('click', () => run('!reset'));
$('#hRevert').addEventListener('click', () => {
  const o = $('#hAge').selectedOptions[0];
  if (o) run(`!revert ${o.dataset.arg}`);
});
function osPick() {
  const sel = $('#hOsPick');
  const list = systemsOf(S);
  const key = list.join();
  if (sel.dataset.list === key) return;
  const picked = sel.value;
  sel.innerHTML = list.map((os) => `<option value="${esc(osCmd(os))}">${esc(osLong(os))}</option>`).join('');
  sel.dataset.list = key;
  if ([...sel.options].some((o) => o.value === picked)) sel.value = picked;
}
$('#hOs').addEventListener('click', () => run(`!os ${$('#hOsPick').value}`));
$('#hPause').addEventListener('click', () => send({ t: 'pause', on: !S?.console?.chatPaused }));
$('#hCinema').addEventListener('click', () => send({ t: 'view', cinema: !S?.view?.cinema }));
$('#hBrb').addEventListener('click', () => send({ t: 'view', brb: !S?.view?.brb }));
$('#hList').addEventListener('click', (e) => {
  const b = e.target.closest?.('[data-out]');
  if (b) send({ t: 'timeout', name: b.dataset.out });
});

const grab = $('#grab');
const held = () => !!S?.host?.[vmNow()];
function toGuest(ev, vm = vmNow(), clamp = false) {
  const st = frame.contentWindow?.__stage;
  if (!st) return null;
  const r = st.guestRect(vm);
  if (!r) return null;
  const box = frame.getBoundingClientRect();
  const k = box.width / 2560;
  const sx = (ev.clientX - box.left) / k;
  const sy = (ev.clientY - box.top) / k;
  const [gw, gh] = st.guestSize(vm);
  let x = Math.floor(((sx - r.x) / r.w) * gw);
  let y = Math.floor(((sy - r.y) / r.h) * gh);
  if (clamp) [x, y] = [Math.max(0, Math.min(gw - 1, x)), Math.max(0, Math.min(gh - 1, y))];
  if (x < 0 || y < 0 || x >= gw || y >= gh) return null;
  return { x, y };
}
const BUTTONS = ['left', 'middle', 'right'];
const pressed = new Set();
let pendingMove = null;
const input = (ev) => send({ t: 'input', vm: vmNow(), ev });
grab.addEventListener('pointermove', (ev) => {
  if (!held() && !pressed.size) return asViewer.move(ev);
  const p = toGuest(ev, vmNow(), pressed.size > 0);
  if (!p) return;
  if (!pendingMove) requestAnimationFrame(() => { input({ type: 'move', ...pendingMove }); pendingMove = null; });
  pendingMove = p;
});
for (const [type, down] of [['pointerdown', true], ['pointerup', false]]) {
  grab.addEventListener(type, (ev) => {
    const button = BUTTONS[ev.button] ?? 'left';
    if (!down && !pressed.has(button)) return;
    let p = toGuest(ev, vmNow(), !down);
    const other = !p && down && !pressed.size ? [1, 2, 3, 4].find((vm) => vm !== vmNow() && S?.slots?.[vm] && toGuest(ev, vm)) : null;
    if (other) {
      target = other;
      ui();
      p = toGuest(ev);
    }
    if (!p && down) return;
    ev.preventDefault();
    if (down) {
      grab.focus();
      grab.setPointerCapture?.(ev.pointerId);
      pressed.add(button);
    } else pressed.delete(button);
    if (pendingMove) { input({ type: 'move', ...pendingMove }); pendingMove = null; }
    input({ type: 'button', button, down, ...p });
  });
}
grab.addEventListener('lostpointercapture', () => {
  for (const button of pressed) input({ type: 'button', button, down: false });
  pressed.clear();
});
grab.addEventListener('contextmenu', (ev) => ev.preventDefault());
grab.addEventListener('wheel', (ev) => {
  ev.preventDefault();
  const p = toGuest(ev);
  if (!p) return;
  const n = Math.sign(ev.deltaY) * Math.max(1, Math.round(Math.abs(ev.deltaY) / 100));
  if (!pressed.size) input({ type: 'move', ...p });
  input({ type: 'wheel', n });
}, { passive: false });
for (const [type, down] of [['keydown', true], ['keyup', false]]) {
  grab.addEventListener(type, (ev) => {
    ev.preventDefault();
    if (ev.repeat) return;
    input({ type: 'key', code: ev.code, down });
  });
}

const asViewer = (() => {
  const HOVER_MS = 100;
  let hoverAt = 0;
  return {
    move(ev) {
      const box = frame.getBoundingClientRect();
      const x = (ev.clientX - box.left) / box.width;
      const y = (ev.clientY - box.top) / box.height;
      const now = performance.now();
      if (x < 0 || y < 0 || x > 1 || y > 1 || now - hoverAt < HOVER_MS) return;
      hoverAt = now;
      send({ t: 'gesture', g: { kind: 'hover', x, y } });
    },
  };
})();
