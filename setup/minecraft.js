import { join } from 'node:path';
import { readFile, writeFile, rm, mkdir } from 'node:fs/promises';

const DAY = 86_400_000;
const GRACE = 14 * DAY;
const MS = 'https://login.microsoftonline.com/consumers/oauth2/v2.0';
const SCOPE = 'XboxLive.signin offline_access';

const form = (o) => new URLSearchParams(o).toString();
const XERR = {
  2148916233: 'this Microsoft account has no Xbox profile yet: sign in once at minecraft.net, then try again',
  2148916235: 'Xbox Live is not available in this account\'s country',
  2148916236: 'this account needs adult verification on xbox.com first',
  2148916237: 'this account needs adult verification on xbox.com first',
  2148916238: 'this is a child account: an adult has to add it to a Microsoft family first',
};
async function post(url, body, { json = true, headers = {} } = {}) {
  const r = await fetch(url, {
    method: 'POST',
    headers: { 'content-type': json ? 'application/json' : 'application/x-www-form-urlencoded', accept: 'application/json', ...headers },
    body: json ? JSON.stringify(body) : form(body),
    signal: AbortSignal.timeout(20_000),
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(XERR[data.XErr] ?? data.error_description ?? data.errorMessage ?? data.error ?? `${new URL(url).host}: ${r.status}`), { code: data.error, status: r.status, data });
  return data;
}
async function get(url, token) {
  const r = await fetch(url, { headers: { authorization: `Bearer ${token}`, accept: 'application/json' }, signal: AbortSignal.timeout(20_000) });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw Object.assign(new Error(`${new URL(url).pathname}: ${r.status}`), { status: r.status });
  return data;
}

export async function minecraftOf(msToken, http = { post, get }) {
  const xbl = await http.post('https://user.auth.xboxlive.com/user/authenticate', {
    Properties: { AuthMethod: 'RPS', SiteName: 'user.auth.xboxlive.com', RpsTicket: `d=${msToken}` },
    RelyingParty: 'http://auth.xboxlive.com', TokenType: 'JWT',
  });
  const uhs = xbl.DisplayClaims?.xui?.[0]?.uhs;
  const xsts = await http.post('https://xsts.auth.xboxlive.com/xsts/authorize', {
    Properties: { SandboxId: 'RETAIL', UserTokens: [xbl.Token] }, RelyingParty: 'rp://api.minecraftservices.com/', TokenType: 'JWT',
  });
  const mc = await http.post('https://api.minecraftservices.com/authentication/login_with_xbox', { identityToken: `XBL3.0 x=${uhs};${xsts.Token}` });
  const ent = await http.get('https://api.minecraftservices.com/entitlements/mcstore', mc.access_token);
  const owns = (ent.items ?? []).some((i) => i.name === 'game_minecraft' || i.name === 'product_minecraft');
  const profile = owns ? await http.get('https://api.minecraftservices.com/minecraft/profile', mc.access_token).catch(() => null) : null;
  return { owns, name: profile?.name ?? null, id: profile?.id ?? null };
}

export class MinecraftAccount {
  constructor({ dataRoot, keysDir, clientId, log = () => {}, http = { post, get }, now = () => Date.now() }) {
    Object.assign(this, { dataRoot, keysDir, clientId, log, http, now });
    this.pending = null;
    this.state = null;
  }

  get file() { return join(this.dataRoot, 'minecraft-account.json'); }
  get tokenFile() { return join(this.keysDir, 'minecraft'); }

  async load() {
    this.state = JSON.parse(await readFile(this.file, 'utf8').catch(() => 'null'));
    return this.state;
  }

  allowed() {
    const s = this.state;
    return Boolean(s?.owns && this.now() - s.checkedAt < GRACE);
  }

  status() {
    const s = this.state;
    return {
      clientId: Boolean(this.clientId()), owner: s?.owns ? s.name ?? 'your account' : null, owns: Boolean(s?.owns),
      checkedAt: s?.checkedAt ?? null, allowed: this.allowed(), said: s?.said ?? null,
      pending: this.pending && { code: this.pending.code, url: this.pending.url, expiresAt: this.pending.expiresAt, error: this.pending.error ?? null },
    };
  }

  async #save(o) {
    this.state = o;
    await writeFile(this.file, `${JSON.stringify(o, null, 2)}\n`, { mode: 0o600 });
  }

  async #keep(refresh) {
    await mkdir(this.keysDir, { recursive: true, mode: 0o700 });
    await writeFile(this.tokenFile, `${refresh}\n`, { mode: 0o600 });
  }

  async signIn() {
    const client_id = this.clientId();
    if (!client_id) throw new Error('vmstream needs a Microsoft app ID for this: settings minecraft.clientId (see README, Minecraft)');
    const d = await this.http.post(`${MS}/devicecode`, { client_id, scope: SCOPE }, { json: false });
    this.pending = { code: d.user_code, url: d.verification_uri, expiresAt: this.now() + d.expires_in * 1000, device: d.device_code, every: (d.interval ?? 5) * 1000 };
    this.#poll(this.pending).catch((e) => { if (this.pending) this.pending.error = e.message; this.log(`minecraft: sign-in failed: ${e.message}`); });
    return this.status();
  }

  async #poll(p) {
    const client_id = this.clientId();
    while (this.pending === p && this.now() < p.expiresAt) {
      await new Promise((r) => setTimeout(r, p.every));
      let t;
      try {
        t = await this.http.post(`${MS}/token`, { grant_type: 'urn:ietf:params:oauth:grant-type:device_code', client_id, device_code: p.device }, { json: false });
      } catch (e) {
        if (e.code === 'authorization_pending') continue;
        if (e.code === 'slow_down') { p.every += 5000; continue; }
        throw e;
      }
      await this.#keep(t.refresh_token);
      await this.#check(t.access_token);
      this.pending = null;
      return;
    }
    if (this.pending === p) throw new Error('the code ran out; sign in again');
  }

  async #check(access) {
    const r = await minecraftOf(access, this.http);
    const said = r.owns ? `${r.name ?? 'the account'} owns Minecraft: Java Edition` : 'this account does not own Minecraft: Java Edition';
    await this.#save({ ...r, checkedAt: this.now(), said });
    this.log(`minecraft: ${said}`);
  }

  async recheck() {
    const refresh = (await readFile(this.tokenFile, 'utf8').catch(() => '')).trim();
    const client_id = this.clientId();
    if (!refresh || !client_id) return this.status();
    try {
      const t = await this.http.post(`${MS}/token`, { grant_type: 'refresh_token', client_id, refresh_token: refresh, scope: SCOPE }, { json: false });
      if (t.refresh_token) await this.#keep(t.refresh_token);
      await this.#check(t.access_token);
    } catch (e) {
      if (e.status === 400 || e.status === 401) await this.#save({ owns: false, name: null, id: null, checkedAt: this.now(), said: `the sign-in ran out: ${e.message}` });
      this.log(`minecraft: couldn't check the account: ${e.message}`);
    }
    return this.status();
  }

  async signOut() {
    this.pending = null;
    await rm(this.tokenFile, { force: true });
    await rm(this.file, { force: true });
    this.state = null;
  }
}
