// Offline host smoke test with a minimal fake DSH context.
import { apply } from '../index.js';
import { readFile } from 'node:fs/promises';

process.env.DSH_HOME = '/tmp/dsh-tokenplan-test-home';

const routes = new Map();
const effects = [];
const records = new Map();
const ctx = {
  get(name) {
    if (name === 'connection') return { requestRejection: () => undefined };
    return undefined;
  },
  effect(fn) {
    const dispose = fn();
    effects.push(dispose);
    return dispose;
  },
  webServer: {
    register(route) {
      routes.set(route.path, route);
      return () => routes.delete(route.path);
    },
  },
  credentials: {
    async readRecord(key) { return records.get(key); },
    async modifyRecord(key, mutate) {
      const current = records.get(key);
      const next = await mutate(current);
      if (next === undefined) return current;
      records.set(key, next);
      return next;
    },
    async deleteRecord(key) { records.delete(key); },
  },
};

apply(ctx);

function request(method, url, body) {
  const text = body === undefined ? '' : JSON.stringify(body);
  const req = {
    method,
    url,
    headers: text ? { 'content-type': 'application/json' } : {},
    async *[Symbol.asyncIterator]() {
      if (text) yield Buffer.from(text, 'utf8');
    },
    socket: { remoteAddress: '127.0.0.1' },
  };
  return new Promise((resolve, reject) => {
    const res = {
      statusCode: 0,
      headers: undefined,
      writeHead(status, headers) { this.statusCode = status; this.headers = headers; },
      end(payload) {
        try { resolve({ status: this.statusCode, json: payload ? JSON.parse(String(payload)) : undefined }); }
        catch (error) { reject(error); }
      },
    };
    const route = [...routes.values()].find((candidate) => candidate.path === url.split('?')[0]);
    if (!route) return reject(new Error('route not found: ' + url));
    Promise.resolve(route.handler(req, res, { signal: { aborted: false } })).catch(reject);
  });
}

const overview = await request('GET', '/api/dsh-tokenplan/overview');
if (overview.status !== 200 || overview.json.ok !== true || overview.json.providers.length !== 10) throw new Error('overview failed');
console.log('overview providers:', overview.json.providers.length, 'unconfigured:', overview.json.providers.filter((p) => p.status === 'unconfigured').length);

const originalFetch = globalThis.fetch;
globalThis.fetch = async () => new Response(JSON.stringify({
  object: 'token_plan', plan_code: 'pro',
  period: { start_at: '2026-12-01 00:00:00', end_at: '2027-01-01 00:00:00' },
  quota: { total_credits: 1000, used_credits: 250, remaining_credits: 750 },
}), { status: 200, headers: { 'content-type': 'application/json' } });

const saved = await request('POST', '/api/dsh-tokenplan/config', {
  providerId: 'xiaomi',
  credentials: { apiKey: 'tp-test-key' },
  manual: { total: 2000, unit: 'credits' },
});
if (saved.status !== 200 || saved.json.ok !== true) throw new Error('config failed: ' + JSON.stringify(saved));
const xiaomi = saved.json.providers.find((p) => p.id === 'xiaomi');
if (!xiaomi.configured || !xiaomi.quota || xiaomi.quota.total !== 1000 || xiaomi.quota.remaining !== 750) throw new Error('xiaomi quota failed: ' + JSON.stringify(xiaomi));
if (JSON.stringify(saved).includes('tp-test-key')) throw new Error('credential leaked in API response');
console.log('xiaomi configured:', xiaomi.configured, 'quota:', xiaomi.quota.total, xiaomi.quota.used, xiaomi.quota.remaining, 'status:', xiaomi.status);

const usage = await request('GET', '/api/dsh-tokenplan/usage?period=day');
if (usage.status !== 200 || usage.json.ok !== true) throw new Error('usage failed');
console.log('usage route:', usage.json.period, usage.json.from, usage.json.to, 'rows:', usage.json.providers.length);

const reset = await request('POST', '/api/dsh-tokenplan/reset', {});
if (reset.status !== 200 || reset.json.ok !== true) throw new Error('reset failed: ' + JSON.stringify(reset));
const resetXiaomi = reset.json.providers.find((p) => p.id === 'xiaomi');
if (!resetXiaomi.configured) throw new Error('reset removed credentials unexpectedly');
if (resetXiaomi.quota !== undefined || resetXiaomi.manual !== null) throw new Error('reset did not clear quota/manual state: ' + JSON.stringify(resetXiaomi));
if (!records.has('dsh-tokenplan/xiaomi')) throw new Error('credential record missing after reset');
const persisted = JSON.parse(await readFile('/tmp/dsh-tokenplan-test-home/dsh-tokenplan/state.json', 'utf8'));
if (Object.keys(persisted.manual).length !== 0 || Object.keys(persisted.snapshots).length !== 0) throw new Error('reset state not persisted');
if (JSON.stringify(reset).includes('tp-test-key')) throw new Error('credential leaked in reset response');
console.log('reset route: quota/manual cleared, credentials retained, state persisted empty');

globalThis.fetch = originalFetch;
for (const dispose of effects) { try { if (typeof dispose === 'function') dispose(); } catch {} }
console.log('host mock tests passed');
process.exit(0);
