import { readFileSync } from 'node:fs';

export const fixture = (name) => readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
export const NOW = 1_790_000_100_000;

export function fakeHttp(routes) {
  const calls = [];
  const queues = routes.map(([match, answer]) => [match, Array.isArray(answer) ? [...answer] : answer]);
  const http = async (req) => {
    const line = `${req.method ?? 'GET'} ${req.url}`;
    calls.push({ ...req, line });
    const route = queues.find(([match]) => line.startsWith(match));
    if (!route) return { status: 404, text: 'no fixture' };
    const answer = Array.isArray(route[1]) ? (route[1].length > 1 ? route[1].shift() : route[1][0]) : route[1];
    return typeof answer === 'function' ? answer(req) : answer;
  };
  return { http, calls };
}

export const ok = (text) => ({ status: 200, text });
export const json = (value, status = 200) => ({ status, text: JSON.stringify(value) });

export function fakeSleep(controller, limit = Infinity) {
  const waits = [];
  const sleep = async (ms) => {
    waits.push(ms);
    if (waits.length >= limit) controller.abort();
  };
  return { sleep, waits };
}

export class FakeSocket {
  sent = [];
  closed = false;
  #handlers = { open: [], message: [], close: [], error: [] };

  addEventListener(type, fn) { this.#handlers[type].push(fn); }
  send(text) { this.sent.push(text); }
  close() { if (!this.closed) { this.closed = true; this.#fire('close', {}); } }

  #fire(type, ev) { for (const fn of this.#handlers[type]) fn(ev); }
  open() { this.#fire('open', {}); }
  receive(data) { this.#fire('message', { data }); }
  drop() { this.close(); }
}
