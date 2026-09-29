export async function fetchHttp({ method = 'GET', url, headers = {}, body }) {
  const res = await fetch(url, { method, headers, body, redirect: 'follow', signal: AbortSignal.timeout(15_000) });
  return { status: res.status, text: await res.text() };
}

export const connectWebSocket = (url) => new WebSocket(url);

export function sleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) return resolve();
    const done = () => { clearTimeout(timer); signal?.removeEventListener('abort', done); resolve(); };
    const timer = setTimeout(done, ms);
    signal?.addEventListener('abort', done, { once: true });
  });
}

export function where(url) {
  try {
    const u = new URL(url);
    return `${u.host}${u.pathname}`;
  } catch {
    return 'a bad URL';
  }
}

export function jsonOf(res, url) {
  if (res.status < 200 || res.status >= 300) {
    let detail = '';
    try { detail = JSON.parse(res.text)?.error?.message ?? JSON.parse(res.text)?.message ?? ''; } catch { }
    throw new HttpError(res.status, `${where(url)} answered ${res.status}${detail ? `: ${String(detail).slice(0, 200)}` : ''}`);
  }
  try {
    return JSON.parse(res.text);
  } catch {
    throw new HttpError(res.status, `${where(url)} sent something that isn't JSON`);
  }
}

export class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}

export function backoff(failures, maxMs = 30_000) {
  return Math.min(maxMs, 1000 * 2 ** Math.max(0, failures - 1));
}
