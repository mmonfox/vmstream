import RFB from '/vendor/novnc/core/rfb.js';

const params = new URLSearchParams(location.search);
const token = params.get('t') ?? '';
const DEMO = params.get('demo') === '1';
const apiUrl = (path) => `/api/${path}${path.includes('?') ? '&' : '?'}t=${encodeURIComponent(token)}`;
const api = (path, init) => fetch(apiUrl(path), init)
  .then(async (r) => (r.ok ? r.json() : Promise.reject(new Error((await r.json().catch(() => null))?.error ?? `${path}: ${r.status}`))));
const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];
const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

let settings = {};
let defaults = {};
const at = (o, path) => path.split('.').reduce((x, k) => x?.[k], o);
const get = (path) => at(settings, path) ?? at(defaults, path);
function set(path, value) {
  const keys = path.split('.');
  let o = settings;
  for (const k of keys.slice(0, -1)) o = o[k] && typeof o[k] === 'object' ? o[k] : (o[k] = {});
  o[keys.at(-1)] = value;
}

function valueOf(el) {
  if (el.type === 'checkbox') return el.checked;
  if (el.type === 'radio') return 'num' in el.dataset ? Number(el.value) : el.value;
  if ('num' in el.dataset) return el.value === '' ? undefined : Number(el.value);
  if ('list' in el.dataset) return el.value.split(',').map((s) => s.trim()).filter(Boolean);
  if ('lines' in el.dataset) return el.value.split('\n').map((s) => s.trim()).filter(Boolean);
  return el.value;
}
function fill(el) {
  const v = get(el.dataset.path);
  if (el.type === 'checkbox') el.checked = Boolean(v);
  else if (el.type === 'radio') el.checked = String(v) === el.value;
  else if (Array.isArray(v)) el.value = v.join('list' in el.dataset ? ', ' : '\n');
  else el.value = v ?? '';
}

function showHide() {
  for (const el of $$('[data-show]')) {
    const [, path, not, want] = /^([\w.]+)(!?)=(.*)$/.exec(el.dataset.show) ?? [];
    const is = String(get(path) ?? '') === want;
    el.hidden = not ? is : !is;
  }
}

let saveTimer = null;
function changed(el) {
  set(el.dataset.path, valueOf(el));
  showHide();
  drawStart();
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 400);
}
async function save() {
  if (DEMO) return flash();
  try {
    await api('settings', { method: 'PUT', headers: { 'content-type': 'application/json' }, body: JSON.stringify(settings) });
    flash();
    restyle();
  } catch (e) { flash(e.message, true); }
}

let lastLook = '';
function restyle() {
  const look = JSON.stringify(settings.theme ?? {});
  if (look === lastLook) return;
  lastLook = look;
  const link = $('#preview').contentDocument?.querySelector('link[href^="/theme.css"]');
  if (link) link.href = `/theme.css?${Date.now()}`;
}
function flash(text = 'Saved', bad = false) {
  const el = $('#saved');
  el.textContent = text;
  el.style.color = bad ? 'var(--bad)' : '';
  el.hidden = false;
  clearTimeout(flash.t);
  flash.t = setTimeout(() => { el.hidden = true; }, 1600);
}

let SYS = { systems: [], packs: [], setup: null, uploads: [] };
let found = null;

const BITS = { x86: '32-bit', x86_64: '64-bit' };
const FAMILY = { windows: 'Windows', linux: 'Linux', android: 'Android', steamos: 'SteamOS', dos: 'DOS', templeos: 'TempleOS', other: '' };
const kindText = (s) => (s.kind === 'game' ? 'Game' : [FAMILY[s.family] ?? '', s.family === 'windows' || s.family === 'templeos' ? '' : s.version, BITS[s.arch]].filter(Boolean).join(' · '));
const pill = (text, cls = '') => `<span class="pill ${cls}">${esc(text)}</span>`;
const ico = (name) => `<img class="ico" src="/vendor/lucide/${esc(name)}.svg" alt="">`;

function drawStart() {
  if (!SYS) return;
  const obs = (get('output.mode') ?? 'obs') === 'obs';
  const ready = SYS.systems.filter((s) => s.base || s.gpu);
  const steps = {
    system: ready.length > 0,
    chat: ['youtube', 'twitch', 'kick'].some((p) => String(get(`chat.${p}.channel`) ?? '').trim()),
    out: obs ? SYS.pages > 0 : ['youtube', 'twitch', 'kick'].some((p) => haveKeys[p] && get(`outputs.destinations.${p}.enabled`)),
  };
  const next = Object.keys(steps).find((k) => !steps[k]);
  $('#start').hidden = !next;
  for (const [k, done] of Object.entries(steps)) {
    for (const li of $$(`#start [data-step="${k}"]`)) {
      li.classList.toggle('done', done);
      li.classList.toggle('next', k === next);
    }
  }
  $('#startCount').textContent = `${Object.values(steps).filter(Boolean).length} of 3`;
  $('#stepOutObs').hidden = !obs;
  const direct = $('input[name="mode"][value="direct"]');
  direct.disabled = Boolean(SYS.noDirect) && obs;
  $('#directWhy').textContent = SYS.noDirect ?? '';
  $('#directWhy').hidden = !SYS.noDirect;
  $('#stepOutKey').hidden = obs;
  const state = $('#state');
  const on = (SYS.onStream ?? []).map((id) => SYS.systems.find((s) => s.id === id)?.short ?? id);
  state.dataset.s = on.length && SYS.pages ? 'running' : 'stopped';
  state.textContent = SYS.asleep ? 'Asleep · chat wakes it' : !on.length ? (ready.length ? 'Nothing running' : 'No systems yet')
    : `${on.join(' + ')}${SYS.pages ? '' : obs ? ' · not in OBS yet' : ''}`;
}

function mcBlock() {
  const m = SYS.minecraft;
  if (!m) return '';
  if (m.pending) return `<div class="mc"><span>Sign in at <a href="${esc(m.pending.url)}" target="_blank" rel="noopener">${esc(m.pending.url.replace(/^https?:\/\/(www\.)?/, ''))}</a> with this code:</span><code class="code">${esc(m.pending.code)}</code>${m.pending.error ? `<small class="bad">${esc(m.pending.error)}</small>` : ''}</div>`;
  if (m.allowed) return `<div class="mc ok">${esc(m.owner)} owns it <button class="link" data-mc="signout">Sign out</button></div>`;
  if (!m.clientId) return '<div class="mc"><small class="needs">Only for an account that owns Minecraft: Java Edition. Its sign-in needs a Microsoft app ID first (README, Minecraft)</small><span class="appid"><input placeholder="App ID" aria-label="Microsoft app (client) ID" spellcheck="false" autocomplete="off"><button class="btn small" data-mc="appid">Save</button></span></div>';
  return `<div class="mc">${m.said ? `<small class="needs">${esc(m.said)}</small>` : '<small class="needs">Needs a Microsoft account that owns Minecraft: Java Edition</small>'}<button class="btn small" data-mc="signin">Sign in with Microsoft</button><button class="link" data-mc="newid">Change the app ID</button></div>`;
}
async function mcAct(what, b) {
  if (DEMO) return flash('Demo: nothing happens');
  if (what === 'newid') {
    set('minecraft.clientId', '');
    await save();
    return loadSystems();
  }
  if (what === 'appid') {
    const id = b.closest('.appid').querySelector('input').value.trim();
    if (!id) return flash('The app ID from portal.azure.com goes in the field', true);
    set('minecraft.clientId', id);
    await save();
    return loadSystems();
  }
  try { await api(`minecraft/${what}`, { method: 'POST' }); await loadSystems(); } catch (e) { flash(e.message, true); }
}

function stateOf(s) {
  if (s.running) return pill('On stream', 'ready');
  if (s.pack === 'minecraft' && !SYS.minecraft?.allowed) return pill('Needs your account', 'need');
  if (SYS.setup && !SYS.setup.done && SYS.setup.id === s.id) return pill('Setting up', 'need');
  if (!s.disk && !s.gpu) return pill('Not set up', 'need');
  if (!s.base && !s.gpu) return pill('Needs its base', 'need');
  return pill('Ready', 'ready');
}

function sure(b, ask) {
  const back = () => { delete b.dataset.sure; b.textContent = b.dataset.was; b.classList.remove('danger'); };
  if (b.dataset.sure) { clearTimeout(Number(b.dataset.sure)); back(); return true; }
  b.dataset.was = b.textContent;
  b.textContent = ask;
  b.classList.add('danger');
  b.dataset.sure = String(setTimeout(back, 4000));
  return false;
}

function drawSystems() {
  const pic = (s) => (s.base ? `style="background-image:url('${apiUrl(`systems/${s.id}/picture?v=${s.baseAt}`)}')"` : '');
  const busy = (s) => SYS.setup && !SYS.setup.done && SYS.setup.id === s.id;
  const html = SYS.systems.map((s) => `
    <div class="pack" data-id="${esc(s.id)}">
      <div class="pic" ${pic(s)}>${s.base ? '' : ico(s.icon)}</div>
      <div class="body">
        <b>${esc(s.label)}</b>
        <small>${esc(kindText(s))}</small><small><code class="cmd">!os ${esc(s.word)}</code></small>
        ${s.pack === 'minecraft' ? mcBlock() : ''}
        <div class="row">${stateOf(s)}<label class="offer" title="Whether chat can switch to it"><span>In chat</span><input type="checkbox" class="toggle" data-offer="${esc(s.id)}" ${s.offered ? 'checked' : ''}></label></div>
        <div class="acts">
          ${s.base && !busy(s) ? `<button class="btn small" data-act="edit">Edit base</button>` : ''}
          ${!s.base && !s.gpu && !s.pack && !busy(s) ? `<button class="btn small" data-act="setup">${s.disk ? 'Make its base' : 'Set up'}</button>` : ''}
          <button class="btn small ghost" data-act="remove">Remove</button>
        </div>
      </div>
    </div>`).join('') + SYS.packs.map((p) => {
    const missing = (p.needs ?? []).filter((n) => !n.have);
    const account = p.requires === 'minecraft-account' ? mcBlock() : '';
    const can = !missing.length && (p.requires !== 'minecraft-account' || SYS.minecraft?.allowed);
    return `
    <div class="pack add" data-pack="${esc(p.id)}">
      <div class="pic">${ico(p.icon ?? 'package')}</div>
      <div class="body"><b>${esc(p.label)}</b><small>${esc(p.about ?? '')}</small>
        ${account}
        ${missing.map((n) => `<label class="btn small give">Give ${esc(n.what)}<input type="file" data-need="${n.n}" class="sr"></label>`).join('')}
        <div class="acts">${can ? '<button class="btn small go" data-build>Add it</button>' : ''}</div>
      </div>
    </div>`;
  }).join('');
  if (html === drawSystems.last) return;
  drawSystems.last = html;
  $('#packs').innerHTML = html;
  for (const b of $$('[data-build]')) {
    b.addEventListener('click', () => {
      if (DEMO) return flash('Demo: nothing happens');
      api(`packs/${b.closest('[data-pack]').dataset.pack}/build`, { method: 'POST' }).then(loadSystems, (e) => flash(e.message, true));
    });
  }
  for (const i of $$('[data-need]')) {
    i.addEventListener('change', async () => {
      const f = i.files[0];
      if (!f || DEMO) return;
      try { await upload(f, `packs/${i.closest('[data-pack]').dataset.pack}/needs/${i.dataset.need}`, $('#sysBar')); await loadSystems(); } catch (e) { flash(e.message, true); }
    });
  }
  for (const b of $$('[data-mc]')) b.addEventListener('click', () => mcAct(b.dataset.mc, b));
  for (const i of $$('.appid input')) i.addEventListener('keydown', (e) => { if (e.key === 'Enter') mcAct('appid', i); });
  for (const t of $$('[data-offer]')) {
    t.addEventListener('change', () => {
      const off = new Set(get('systems.off') ?? []);
      if (t.checked) off.delete(t.dataset.offer); else off.add(t.dataset.offer);
      set('systems.off', [...off]);
      clearTimeout(saveTimer);
      saveTimer = setTimeout(save, 400);
    });
  }
  for (const b of $$('[data-act]')) {
    const id = b.closest('[data-id]').dataset.id;
    const s = SYS.systems.find((x) => x.id === id);
    b.addEventListener('click', () => act(b.dataset.act, s, b).catch((e) => flash(e.message, true)));
  }
}

async function act(what, s, b) {
  if (DEMO) return flash('Demo: nothing happens');
  if (what === 'remove') {
    if (!sure(b, 'Delete?')) return;
    await api(`systems/${s.id}`, { method: 'DELETE' });
  } else if (what === 'edit') await api(`systems/${s.id}/edit`, { method: 'POST' });
  else if (what === 'setup') await api(`systems/${s.id}/setup`, { method: 'POST' });
  await loadSystems();
}

let rfb = null;
let closed = (() => { try { return sessionStorage.getItem('vmstream.closedJob'); } catch { return null; } })();
const jobKey = (j) => `${j.id} ${j.since}`;
function drawJob(j) {
  if (j?.done && jobKey(j) === closed) j = null;
  $('#job').hidden = !j;
  if (!j) return liveOff();
  const s = SYS.systems.find((x) => x.id === j.id);
  const name = s?.label ?? SYS.packs?.find((p) => p.id === j.id)?.label ?? j.id;
  $('#jobTitle').textContent = j.done ? (j.error ? `${name}: stopped` : `${name} is ready`) : `Setting up ${name}`;
  $('#jobSay').textContent = j.done && !j.error ? `Chat can switch to it with !os ${s?.word ?? j.id}`
    : j.error === 'stopped' ? (s?.base ? 'Its base is as it was.' : 'Set it up again from its card below.') : j.say;
  $('#jobLog').textContent = (j.lines ?? []).join('\n');
  const handInstall = j.how === 'hand' && j.phase === 'installing';
  $('#jobSave').textContent = handInstall ? 'Installed' : 'Save as base';
  $('#jobSave').hidden = j.done || !(handInstall || j.phase === 'waiting');
  if (!$('#jobStop').dataset.sure) $('#jobStop').textContent = j.done ? 'Close' : 'Stop';
  $('#jobAutoWrap').hidden = j.done || handInstall || j.phase !== 'waiting';
  $('#jobAuto').checked = j.auto;
  $('#live').hidden = j.done || !j.live;
  if (j.live && !rfb) liveOn(); else if (!j.live) liveOff();
}

function liveOn() {
  const el = $('#live');
  $('#liveNone').hidden = true;
  const proto = location.protocol === 'https:' ? 'wss:' : 'ws:';
  rfb = new RFB(el, `${proto}//${location.host}/api/setup/vnc?t=${encodeURIComponent(token)}`, { shared: true });
  rfb.scaleViewport = true;
  rfb.qualityLevel = 6;
  rfb.addEventListener('disconnect', () => { rfb = null; $('#liveNone').hidden = false; });
  const mine = () => { if (SYS.setup?.auto) api('setup/manual', { method: 'POST' }).catch(() => {}); };
  el.addEventListener('pointerdown', mine, { once: true });
  el.addEventListener('keydown', mine, { once: true });
}
function liveOff() { if (rfb) { rfb.disconnect(); rfb = null; } }

let seenDone = new Set();
function drawGets() {
  const sel = $('#getWhich');
  if (!sel.options.length) sel.innerHTML = (SYS.sources ?? []).map((x) => `<option value="${esc(x.id)}">${esc(x.label)} · ${esc(x.about)}</option>`).join('');
  $('#gets').innerHTML = (SYS.downloads ?? []).filter((d) => d.state !== 'done' || !seenDone.has(d.file)).map((d) => `<li><b>${esc(d.label)}</b>
    ${d.state === 'failed' ? `<small class="bad">${esc(d.error)}</small>` : `<div class="bar"><i style="width:${d.total ? (d.got / d.total) * 100 : 5}%"></i></div><small>${(d.got / 1048576).toFixed(0)}${d.total ? ` of ${(d.total / 1048576).toFixed(0)}` : ''} MB</small>`}</li>`).join('');
  for (const d of SYS.downloads ?? []) {
    if (d.state !== 'done' || seenDone.has(d.file)) continue;
    seenDone.add(d.file);
    api('systems/inspect', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ file: d.file }) })
      .then((r) => { found = { file: d.file, ...r }; drawFound(); }, (e) => flash(e.message, true));
  }
}

async function loadSystems() {
  SYS = DEMO ? DEMO_DATA.sys : await api('systems');
  drawStart();
  drawSystems();
  drawGets();
  drawJob(SYS.setup);
  drawFound();
}

function upload(file, path, bar) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('POST', apiUrl(`${path}?name=${encodeURIComponent(file.name)}`));
    x.upload.onprogress = (e) => { bar.hidden = false; bar.firstElementChild.style.width = `${(e.loaded / e.total) * 100}%`; };
    x.onload = () => { bar.hidden = true; try { const r = JSON.parse(x.responseText); x.status === 200 ? resolve(r) : reject(new Error(r.error ?? x.status)); } catch { reject(new Error(String(x.status))); } };
    x.onerror = () => { bar.hidden = true; reject(new Error('upload failed')); };
    x.send(file);
  });
}

const MEMORY = [256, 512, 1024, 2048, 3072, 4096, 6144, 8192, 12288, 16384];
function drawFound() {
  const box = $('#found');
  box.hidden = !found;
  if (!found) return;
  const i = found.info;
  if (i.type !== 'system') {
    $('#foundWhat').textContent = found.file;
    $('#foundNote').textContent = i.what ?? 'Not something vmstream can boot.';
    $('#foundIcon').innerHTML = ico('monitor');
    for (const el of $$('#found .grid3, #found .adv, #fGo')) el.hidden = true;
    return;
  }
  for (const el of $$('#found .grid3, #found .adv, #fGo')) el.hidden = false;
  $('#foundIcon').innerHTML = ico(i.names?.icon ?? 'monitor');
  $('#foundWhat').textContent = [i.names?.label, BITS[i.arch]].filter(Boolean).join(', ');
  $('#foundNote').textContent = (i.notes ?? []).join(' ');
  $('#fLabel').value = i.names?.label ?? '';
  $('#fWord').value = i.names?.word ?? found.id;
  $('#fMem').innerHTML = MEMORY.map((m) => `<option value="${m}" ${m === (found.memoryMb ?? 2048) ? 'selected' : ''}>${m >= 1024 ? `${m / 1024} GB` : `${m} MB`}</option>`).join('');
  $('#fFamily').value = i.family;
  $('#fVersion').value = i.version ?? '';
  $('#fArch').value = i.arch;
  $('#fHow').value = i.how;
  $('#fId').value = found.id;
  $('#fKeyWrap').hidden = !(i.family === 'windows' && /^5\./.test(i.version ?? '') && i.how === 'hand');
  $('#fKey').value = '';
}

function systemDrop() {
  const zone = $('#sysDrop');
  const take = async (file) => {
    if (!file) return;
    zone.querySelector('b').textContent = `Reading ${file.name}…`;
    try {
      found = DEMO ? DEMO_DATA.found : await upload(file, 'systems/upload', $('#sysBar'));
      drawFound();
    } catch (e) { flash(e.message, true); }
    zone.querySelector('b').textContent = 'Drop an ISO or disk image here';
  };
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('over'); take(e.dataTransfer.files[0]); });
  $('#sysPick').addEventListener('change', (e) => take(e.target.files[0]));
  $('#fGo').addEventListener('click', async () => {
    try {
      if (!DEMO) {
        await api('systems', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({
          file: found.file, id: $('#fId').value.trim(), label: $('#fLabel').value.trim(), word: $('#fWord').value.trim().toLowerCase(),
          memoryMb: Number($('#fMem').value), family: $('#fFamily').value, version: $('#fVersion').value.trim(), arch: $('#fArch').value, how: $('#fHow').value,
          ...($('#fKeyWrap').hidden ? {} : { productKey: $('#fKey').value.trim() }),
        }) });
      }
      found = null;
      await loadSystems();
    } catch (e) { flash(e.message, true); }
  });
  $('#fDrop').addEventListener('click', async () => {
    if (!DEMO) await api(`uploads/${encodeURIComponent(found.file)}`, { method: 'DELETE' }).catch(() => {});
    found = null;
    drawFound();
  });
  $('#getGo').addEventListener('click', () => {
    if (DEMO) return flash('Demo: nothing happens');
    api(`sources/${$('#getWhich').value}`, { method: 'POST' }).then(loadSystems, (e) => flash(e.message, true));
  });
  $('#jobSave').addEventListener('click', () => api('setup/save', { method: 'POST' }).then(loadSystems, (e) => flash(e.message, true)));
  $('#jobStop').addEventListener('click', () => {
    if (SYS.setup?.done) {
      closed = jobKey(SYS.setup);
      try { sessionStorage.setItem('vmstream.closedJob', closed); } catch { }
      drawJob(null);
      return;
    }
    if (sure($('#jobStop'), 'Sure? Stop')) api('setup/stop', { method: 'POST' }).then(loadSystems, (e) => flash(e.message, true));
  });
  $('#jobAuto').addEventListener('change', (e) => { if (!e.target.checked) api('setup/manual', { method: 'POST' }).catch(() => {}); });
}

const versionNumber = (v) => { const [a, b = 0] = String(v ?? '').split('.').map(Number); return Number.isFinite(a) ? a + (Number.isFinite(b) ? b / 100 : 0) : 0; };
const platformOf = (s) => ({ windows: 'windows', android: 'android', linux: 'linux', steamos: 'linux' })[s.family] ?? null;
function fits(e, s) {
  if (!platformOf(s)) return false;
  if (e.only) return e.only.includes(s.id);
  if (!['music', 'pictures'].includes(e.platform) && e.platform !== platformOf(s)) return false;
  const r = e.runs ?? {}, v = versionNumber(s.version);
  if (r.arch && r.arch !== s.arch) return false;
  if (r.min && v && v < versionNumber(r.min)) return false;
  if (r.max && v && v > versionNumber(r.max)) return false;
  return true;
}

let builtInApps = [];
const PLATFORM = { windows: 'Windows', android: 'Android', linux: 'Linux', music: 'every system (music)', pictures: 'every system (pictures)' };
function findApps() {
  const q = $('#findApp').value.trim().toLowerCase();
  const list = $('#foundApps');
  if (!q) { list.innerHTML = ''; return; }
  const hits = builtInApps.filter((e) => `${e.name} ${e.id} ${e.filename ?? ''}`.toLowerCase().includes(q)).slice(0, 8);
  const systems = SYS.systems.filter(platformOf);
  list.innerHTML = hits.map((e) => {
    const on = systems.filter((s) => fits(e, s)).map((s) => s.short);
    const where = systems.length ? (on.length ? on.join(', ') : 'none of your systems') : PLATFORM[e.platform] ?? e.platform;
    return `<li><span><b>${esc(e.name)}</b> <small>${esc(e.version ?? '')}</small></span><small>${esc(where)}</small></li>`;
  }).join('') || '<li class="none">Not there: drop its installer above, and it shows where it runs</li>';
}

function drawApps({ dropped = [], builtIn = [] }) {
  const systems = SYS.systems.filter(platformOf);
  $('#apps').innerHTML = dropped.map((a) => `<li data-file="${esc(a.file)}">
      <div class="app-main"><b>${esc(a.file)}</b><small>${esc(a.what ?? '')}</small></div>
      <div class="chips">${systems.map((s) => `<button class="chip" data-sys="${esc(s.id)}" aria-pressed="${fits(a, s)}">${esc(s.short)}</button>`).join('') || '<small class="muted">no system with an Apps drive yet</small>'}</div>
      <button class="btn small ghost" data-del>Remove</button>
    </li>`).join('');
  $('#builtInCard').hidden = !builtIn.length;
  $('#builtIn').textContent = `${builtIn.length} free programs, games and songs come with vmstream, each fetched from its maker the first time a VM opens it`;
  builtInApps = builtIn;
  findApps();
  for (const li of $$('#apps li')) {
    const file = li.dataset.file;
    const entry = dropped.find((x) => x.file === file);
    for (const c of $$('.chip', li)) {
      c.addEventListener('click', async () => {
        c.setAttribute('aria-pressed', String(c.getAttribute('aria-pressed') !== 'true'));
        const only = $$('.chip', li).filter((x) => x.getAttribute('aria-pressed') === 'true').map((x) => x.dataset.sys);
        entry.only = only;
        if (!DEMO) await api(`programs/${encodeURIComponent(file)}`, { method: 'PATCH', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ only }) }).catch((e) => flash(e.message, true));
      });
    }
    $('[data-del]', li).addEventListener('click', async () => {
      if (!DEMO) await api(`programs/${encodeURIComponent(file)}`, { method: 'DELETE' }).catch((e) => flash(e.message, true));
      li.remove();
    });
  }
}

async function loadApps() { drawApps(DEMO ? DEMO_DATA.apps : await api('programs')); }

const THEMES = [
  { id: 'midnight', label: 'Midnight', sw: ['#0a0c0f', '#14171d', '#8fb4ff', '#eef1f6'] },
  { id: 'paper', label: 'Paper', sw: ['#f4f1ea', '#ffffff', '#2f6fdd', '#1b1d22'] },
  { id: 'neon', label: 'Neon', sw: ['#07030f', '#150b26', '#ff4fd8', '#e9fbff'] },
  { id: 'forest', label: 'Forest', sw: ['#0b120d', '#142018', '#7fd88f', '#e8f3ea'] },
  { id: 'sunset', label: 'Sunset', sw: ['#140b0b', '#221313', '#ff9f5a', '#fff1e6'] },
  { id: 'contrast', label: 'High contrast', sw: ['#000000', '#111111', '#ffe600', '#ffffff'] },
];
function drawThemes() {
  const now = get('theme.preset') ?? 'midnight';
  $('#themes').innerHTML = THEMES.map((t) => `<button type="button" class="theme" data-theme="${t.id}" aria-pressed="${t.id === now}"><div class="sw">${t.sw.map((c) => `<i style="background:${c}"></i>`).join('')}</div><b>${t.label}</b></button>`).join('');
  for (const b of $$('[data-theme]')) {
    b.addEventListener('click', () => {
      set('theme.preset', b.dataset.theme);
      drawThemes();
      clearTimeout(saveTimer);
      saveTimer = setTimeout(save, 400);
    });
  }
}

function dropZone() {
  const zone = $('#drop');
  const send = async (files) => {
    for (const f of files) {
      zone.querySelector('b').textContent = `Adding ${f.name}…`;
      try {
        if (!DEMO) await upload(f, 'programs/upload', $('#appBar'));
      } catch (e) { flash(e.message, true); }
    }
    zone.querySelector('b').textContent = 'Drop .exe, .zip, .apk or any file here';
    await loadApps();
  };
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('over'); send([...e.dataTransfer.files]); });
  $('#pick').addEventListener('change', (e) => send([...e.target.files]));
}

function drawSongs({ songs = [] }) {
  $('#songs').innerHTML = songs.map((s) => `<li data-file="${esc(s.file)}"><b>${esc(s.file)}</b><small>${(s.bytes / 1048576).toFixed(1)} MB</small><button class="btn small ghost" data-del>Remove</button></li>`).join('');
  for (const li of $$('#songs li')) {
    $('[data-del]', li).addEventListener('click', async () => {
      if (!DEMO) await api(`music/${encodeURIComponent(li.dataset.file)}`, { method: 'DELETE' }).catch((e) => flash(e.message, true));
      li.remove();
    });
  }
}

async function loadSongs() { drawSongs(DEMO ? DEMO_DATA.songs : await api('music').catch(() => ({}))); }

function musicDrop() {
  const zone = $('#musicDrop');
  const send = async (files) => {
    for (const f of files) {
      zone.querySelector('b').textContent = `Adding ${f.name}…`;
      try {
        if (!DEMO) await upload(f, 'music/upload', $('#musicBar'));
      } catch (e) { flash(e.message, true); }
    }
    zone.querySelector('b').textContent = 'Drop songs here';
    await loadSongs();
  };
  zone.addEventListener('dragover', (e) => { e.preventDefault(); zone.classList.add('over'); });
  zone.addEventListener('dragleave', () => zone.classList.remove('over'));
  zone.addEventListener('drop', (e) => { e.preventDefault(); zone.classList.remove('over'); send([...e.dataTransfer.files]); });
  $('#pickMusic').addEventListener('change', (e) => send([...e.target.files]));
}

let haveKeys = {};
async function keys() {
  const have = haveKeys = DEMO ? { youtube: true } : await api('keys').catch(() => ({}));
  for (const el of $$('[data-key]')) {
    const name = el.dataset.key;
    el.placeholder = have[name] ? 'Saved · type a new one to replace it' : 'Stream key';
    el.addEventListener('change', async () => {
      const key = el.value.trim();
      if (DEMO) { el.value = ''; return flash(); }
      try {
        await api(`keys/${name}`, { method: 'PUT', body: key });
        haveKeys[name] = Boolean(key);
        drawStart();
        el.value = '';
        el.placeholder = key ? 'Saved · type a new one to replace it' : 'Stream key';
        flash(key ? 'Key saved' : 'Key removed');
      } catch (e) { flash(e.message, true); }
    });
  }
}

function navFollowsScroll() {
  const links = $$('#nav a');
  const io = new IntersectionObserver((es) => {
    for (const e of es) if (e.isIntersecting) for (const a of links) a.setAttribute('aria-current', String(a.hash === `#${e.target.id}`));
  }, { rootMargin: '-30% 0px -60% 0px' });
  for (const s of $$('main section')) io.observe(s);
}

const DEMO_DATA = {
  settings: {
    output: { mode: 'obs' },
    chat: { twitch: { channel: 'yourchannel' }, youtube: { channel: '@yourchannel' } },
    limits: { vms: { max: 1 }, rate: { commands: 3, windowS: 6 }, autoClose: { idleMinutes: 10 }, names: { reserved: ['yourchannel'] } },
    idle: { sleepMinutes: 15 }, network: { mode: 'off', dns: 'cloudflare-family', allow: [] }, theme: { preset: 'midnight' },
  },
  sys: {
    systems: [
      { id: 'win10', label: 'Windows 10', short: 'Win10', word: '10', icon: 'hourglass', kind: 'desktop', family: 'windows', version: '10.0', arch: 'x86_64', disk: true, base: false, offered: true },
      { id: 'xp', label: 'Windows XP', short: 'XP', word: 'xp', icon: 'hourglass', kind: 'desktop', family: 'windows', version: '5.1', arch: 'x86', disk: true, base: false, offered: true },
      { id: 'ubuntu', label: 'Ubuntu 24.04', short: 'Ubuntu', word: 'ubuntu', icon: 'disc-3', kind: 'desktop', family: 'linux', version: '24.04', arch: 'x86_64', disk: true, base: false, offered: true },
      { id: 'android13', label: 'Android 13', short: 'Android 13', word: 'android13', icon: 'smartphone', kind: 'desktop', family: 'android', version: '13', arch: 'x86_64', disk: true, base: false, offered: false },
    ],
    packs: [
      { id: 'minecraft', label: 'Minecraft', about: 'Survival, played by chat words: !walk 2, !mine log.', icon: 'pickaxe', requires: 'minecraft-account', needs: [] },
      { id: 'sm64', label: 'Super Mario 64', about: 'The PC port, built from your own cartridge dump.', icon: 'star', needs: [{ n: 0, what: 'your own Super Mario 64 (US) cartridge dump', have: false }] },
    ],
    sources: [{ id: 'android13', label: 'Android 13', about: 'BlissOS 16.9.7, no Google apps' }, { id: 'android9', label: 'Android 9', about: 'Android-x86 9.0-r2' }, { id: 'ubuntu', label: 'Ubuntu 24.04', about: 'The full GNOME desktop, live' }],
    downloads: [{ id: 'android13', file: 'x.iso', label: 'Android 13', got: 734003200, total: 2147483648, state: 'getting' }],
    minecraft: { clientId: true, allowed: false, owner: null, pending: { code: 'F7K2-QX9M', url: 'https://www.microsoft.com/link' } },
    setup: { id: 'ubuntu', how: 'live', phase: 'waiting', say: 'waiting for it to settle; press Save when it looks right', auto: true, lines: ['20:41:02 starting it', '20:41:40 waiting for it to settle'], done: false, live: false },
  },
  found: {
    file: 'Win11_24H2_English_x64.iso', id: 'win11', memoryMb: 4096,
    info: { type: 'system', family: 'windows', version: '11.0', arch: 'x86_64', how: 'install', names: { label: 'Windows 11', word: '11', icon: 'hourglass' }, notes: ['Windows 11 64-bit, build 26100; installs Windows 11 Pro. Installs by itself, about an hour.'] },
  },
  songs: { songs: [{ file: 'public-domain-lofi/01 Morning.mp3', bytes: 4404019 }, { file: 'public-domain-lofi/02 Rain.mp3', bytes: 3879731 }] },
  apps: {
    dropped: [
      { file: 'doom-shareware.zip', what: 'DOS: 32-bit Windows only (in a zip)', platform: 'windows', runs: { arch: 'x86' } },
      { file: 'notepad-plus-plus-x64.exe', what: 'Windows, 64-bit', platform: 'windows', runs: { arch: 'x86_64' } },
      { file: 'f-droid.apk', what: 'Android, any', platform: 'android', runs: {} },
    ],
    builtIn: Array.from({ length: 135 }),
  },
};

async function main() {
  settings = (DEMO ? DEMO_DATA.settings : await api('settings')) ?? {};
  lastLook = JSON.stringify(settings.theme ?? {});
  defaults = DEMO ? {} : await api('defaults').catch(() => ({}));
  if (DEMO) found = DEMO_DATA.found;
  for (const el of $$('[data-path]')) {
    fill(el);
    el.addEventListener(el.matches('input[type=radio], input[type=checkbox], select') ? 'change' : 'input', () => changed(el));
  }
  for (const b of $$('[data-copy]')) b.addEventListener('click', () => navigator.clipboard?.writeText($(`#${b.dataset.copy}`).textContent));
  $('#obsUrl').textContent = $('#startUrl').textContent = `${location.origin}/?audio=1`;
  showHide();
  drawThemes();
  dropZone();
  musicDrop();
  $('#findApp').addEventListener('input', findApps);
  systemDrop();
  keys();
  navFollowsScroll();
  await loadSystems();
  await loadApps();
  await loadSongs();
  const tick = async () => {
    if (!DEMO) await loadSystems().catch(() => {});
    setTimeout(tick, (SYS.setup && !SYS.setup.done) || SYS.downloads?.some((d) => d.state === 'getting') ? 1000 : 5000);
  };
  setTimeout(tick, 1000);
}
main().catch((e) => flash(e.message, true));
