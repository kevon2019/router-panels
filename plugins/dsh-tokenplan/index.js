import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { BalanceError, redact } from './lib/result.js';
import { PROVIDERS, PROVIDER_BY_ID, modelBaseUrlOf, queryProvider } from './lib/providers.js';
import { PERIODS, localUsage } from './lib/usage.js';

export const name = 'dsh-tokenplan';
export const inject = ['webServer', 'credentials', 'connection'];

const SCOPE = 'dsh-tokenplan';
const POLL_MS = 300_000;
const MAX_BODY_BYTES = 16_384;
const FULL_REFRESH_MIN_MS = 5_000;

function dshHome() {
  const value = process.env.DSH_HOME;
  return value && value.trim() ? value.trim() : join(homedir(), '.dsh');
}

function statePath() {
  return join(dshHome(), 'dsh-tokenplan', 'state.json');
}

function defaultState() {
  return { version: 1, manual: {}, snapshots: {}, updatedAt: 0 };
}

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function cleanNumber(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0 ? number : undefined;
}

function normalizeQuota(total, used, remaining) {
  let t = cleanNumber(total);
  let u = cleanNumber(used);
  let r = cleanNumber(remaining);
  if (t !== undefined && u === undefined && r !== undefined) u = Math.max(t - r, 0);
  if (t !== undefined && r === undefined && u !== undefined) r = Math.max(t - u, 0);
  if (t === undefined && u !== undefined && r !== undefined) t = u + r;
  return { total: t, used: u, remaining: r };
}

function sanitizeState(raw) {
  const state = defaultState();
  if (!isObject(raw)) return state;
  state.updatedAt = Number.isFinite(Number(raw.updatedAt)) ? Number(raw.updatedAt) : 0;
  if (isObject(raw.manual)) state.manual = raw.manual;
  if (isObject(raw.snapshots)) state.snapshots = raw.snapshots;
  return state;
}

function manualQuota(provider, manual) {
  if (!isObject(manual)) return undefined;
  const values = normalizeQuota(manual.total, manual.used, manual.remaining);
  if (values.total === undefined && values.used === undefined && values.remaining === undefined) return undefined;
  return {
    ...values,
    unit: typeof manual.unit === 'string' && manual.unit.trim() ? manual.unit.trim() : provider.manualUnit || 'credits',
    ...(typeof manual.resetAt === 'string' && manual.resetAt.trim() ? { resetAt: manual.resetAt.trim() } : {}),
  };
}

function credentialKey(providerId) {
  return `${SCOPE}/${providerId}`;
}

function missingRequiredFields(provider, payload) {
  const missing = [];
  for (const field of provider.fields) {
    if (field.required && (typeof payload[field.key] !== 'string' || payload[field.key].trim() === '')) missing.push(field.key);
  }
  if (provider.id === 'qiniu') {
    const apiKey = typeof payload.apiKey === 'string' ? payload.apiKey.trim() : '';
    const accessKey = typeof payload.accessKey === 'string' ? payload.accessKey.trim() : '';
    const secretKey = typeof payload.secretKey === 'string' ? payload.secretKey.trim() : '';
    if (!apiKey && !(accessKey && secretKey)) missing.push('apiKey 或 accessKey+secretKey');
  }
  return missing;
}

function hasAnyCredentialPayload(provider, payload) {
  if (!isObject(payload)) return false;
  return provider.fields.some((field) => typeof payload[field.key] === 'string' && payload[field.key].trim() !== '');
}

function sendJson(res, status, payload) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
  res.end(JSON.stringify(payload));
}

function errorPayload(error) {
  if (error instanceof BalanceError) {
    return { ok: false, error: { code: error.code || error.status || 'ERROR', message: redact(error.message), status: error.status } };
  }
  return { ok: false, error: { code: 'ERROR', message: redact(error?.message || String(error)) } };
}

async function readJsonBody(req, optional = false) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    const buffer = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk;
    size += buffer.length;
    if (size > MAX_BODY_BYTES) throw Object.assign(new Error('Request body exceeds 16 KiB'), { statusCode: 413 });
    chunks.push(buffer);
  }
  const raw = Buffer.concat(chunks).toString('utf8').trim();
  if (!raw) {
    if (optional) return {};
    throw Object.assign(new Error('Request body is required'), { statusCode: 400 });
  }
  const contentType = String(req.headers['content-type'] || '').toLowerCase();
  if (!contentType.includes('application/json')) throw Object.assign(new Error('Content-Type must be application/json'), { statusCode: 415 });
  try {
    return JSON.parse(raw);
  } catch {
    throw Object.assign(new Error('Malformed JSON body'), { statusCode: 400 });
  }
}

function registerProtectedRoute(ctx, route) {
  // WebServer enforces DSH connection admission for auth=required before the handler runs.
  // Keep all routes behind that gate; no extra legacy connection check is needed.
  return ctx.webServer.register({ ...route, auth: 'required' });
}

async function mapLimit(items, limit, worker) {
  const results = new Array(items.length);
  let cursor = 0;
  async function run() {
    while (true) {
      const index = cursor;
      cursor += 1;
      if (index >= items.length) return;
      results[index] = await worker(items[index], index);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => run()));
  return results;
}

export function apply(ctx) {
  let state = defaultState();
  let ready;
  let persistChain = Promise.resolve();
  const inFlight = new Map();
  let pollTimer;
  let kickoffTimer;
  let stopped = false;
  let lastFullRefreshAt = 0;
  let stateGeneration = 0;

  const persist = () => {
    const snapshot = JSON.stringify(state, null, 2);
    persistChain = persistChain.then(async () => {
      const file = statePath();
      await mkdir(dirname(file), { recursive: true, mode: 0o700 });
      const temp = `${file}.${process.pid}.${Date.now()}.tmp`;
      await writeFile(temp, snapshot, { encoding: 'utf8', mode: 0o600 });
      await rename(temp, file);
    }).catch((error) => {
      console.warn('[dsh-tokenplan] state write failed:', redact(error?.message || error));
    });
    return persistChain;
  };

  ready = (async () => {
    try {
      const raw = await readFile(statePath(), 'utf8');
      state = sanitizeState(JSON.parse(raw));
    } catch {
      state = defaultState();
    }
  })();

  const readCredential = async (providerId) => {
    try {
      const record = await ctx.credentials.readRecord(credentialKey(providerId));
      if (!record) return undefined;
      if (record.kind === 'grant' && isObject(record.payload)) return record.payload;
      if (record.kind === 'api-key' && typeof record.key === 'string') return { apiKey: record.key, ...(isObject(record.env) ? record.env : {}) };
      return undefined;
    } catch {
      return undefined;
    }
  };

  const saveCredential = async (provider, input) => {
    const fields = provider.fields;
    const key = credentialKey(provider.id);
    let written = false;
    await ctx.credentials.modifyRecord(key, async (current) => {
      const base = current?.kind === 'grant' && isObject(current.payload) ? { ...current.payload } : {};
      for (const field of fields) {
        if (!(field.key in input)) continue;
        const value = input[field.key];
        if (value === null) { delete base[field.key]; continue; }
        if (typeof value !== 'string') continue;
        const trimmed = value.trim();
        if (trimmed !== '') base[field.key] = trimmed;
      }
      const missing = missingRequiredFields(provider, base);
      if (missing.length > 0) {
        throw new BalanceError('unsupported', 'MISSING_CREDENTIAL_FIELDS', `缺少必填凭据：${missing.join('、')}`, false);
      }
      written = true;
      return { kind: 'grant', payload: base };
    });
    return written;
  };

  const deleteCredential = async (providerId) => {
    await ctx.credentials.deleteRecord(credentialKey(providerId));
  };

  const updateManual = (provider, input) => {
    if (!isObject(input)) return;
    const next = isObject(state.manual[provider.id]) ? { ...state.manual[provider.id] } : {};
    for (const key of ['total', 'used', 'remaining']) {
      if (!(key in input)) continue;
      if (input[key] === '' || input[key] === null) { delete next[key]; continue; }
      const value = cleanNumber(input[key]);
      if (value === undefined) throw new BalanceError('unsupported', 'INVALID_MANUAL_VALUE', `${key} 必须是非负数字`, false);
      next[key] = value;
    }
    for (const key of ['unit', 'resetAt']) {
      if (!(key in input)) continue;
      if (input[key] === '' || input[key] === null) delete next[key];
      else next[key] = String(input[key]).trim();
    }
    const hasNumbers = ['total', 'used', 'remaining'].some((key) => next[key] !== undefined);
    if (!hasNumbers) delete state.manual[provider.id];
    else state.manual[provider.id] = next;
  };

  const pollOne = (providerId) => {
    if (inFlight.has(providerId)) return inFlight.get(providerId);
    const task = (async () => {
      const provider = PROVIDER_BY_ID[providerId];
      if (!provider || !provider.quotaApi) return;
      await ready;
      const generation = stateGeneration;
      const credentials = await readCredential(providerId);
      if (!credentials) return;
      try {
        const result = await queryProvider(providerId, credentials, { manual: state.manual[providerId], now: new Date() });
        if (generation !== stateGeneration) return;
        const quota = isObject(result.quota) ? result.quota : undefined;
        if (quota) {
          const values = normalizeQuota(quota.total, quota.used, quota.remaining);
          state.snapshots[providerId] = {
            updatedAt: Date.now(),
            quota: { ...quota, ...values },
            windows: Array.isArray(result.windows) ? result.windows : [],
            details: isObject(result.details) ? result.details : {},
            planName: typeof result.planName === 'string' ? result.planName : '',
            unit: typeof result.unit === 'string' ? result.unit : quota.unit,
            error: null,
          };
        } else {
          state.snapshots[providerId] = {
            updatedAt: Date.now(),
            windows: Array.isArray(result.windows) ? result.windows : [],
            details: isObject(result.details) ? result.details : {},
            planName: typeof result.planName === 'string' ? result.planName : '',
            unit: typeof result.unit === 'string' ? result.unit : undefined,
            error: null,
          };
        }
      } catch (error) {
        if (generation !== stateGeneration) return;
        const previous = isObject(state.snapshots[providerId]) ? state.snapshots[providerId] : {};
        state.snapshots[providerId] = {
          ...previous,
          lastAttemptAt: Date.now(),
          error: { code: error?.code || 'ERROR', message: redact(error?.message || String(error)) },
        };
      }
      await persist();
    })().finally(() => {
      inFlight.delete(providerId);
    });
    inFlight.set(providerId, task);
    return task;
  };

  const pollAll = async () => {
    await ready;
    const generation = stateGeneration;
    await mapLimit(PROVIDERS.filter((provider) => provider.quotaApi).map((provider) => provider.id), 3, pollOne);
    if (generation !== stateGeneration) return;
    state.updatedAt = Date.now();
    await persist();
  };

  const buildOverview = async () => {
    await ready;
    const providers = [];
    for (const provider of PROVIDERS) {
      const credentials = await readCredential(provider.id);
      const configured = Boolean(credentials && hasAnyCredentialPayload(provider, credentials));
      const snapshot = isObject(state.snapshots[provider.id]) ? state.snapshots[provider.id] : undefined;
      const manual = manualQuota(provider, state.manual[provider.id]);
      const snapshotQuota = snapshot && isObject(snapshot.quota) ? snapshot.quota : undefined;
      let quota = snapshotQuota ?? manual;
      let windows = Array.isArray(snapshot?.windows) && snapshot.windows.length > 0 ? snapshot.windows : manual ? [{
        key: 'manual',
        label: '手工额度',
        total: manual.total,
        used: manual.used,
        remaining: manual.remaining,
        unit: manual.unit,
        ...(manual.resetAt ? { resetAt: manual.resetAt } : {}),
      }] : [];
      let source = snapshotQuota ? 'api' : manual ? 'manual' : undefined;
      let error = snapshot?.error ? { code: snapshot.error.code, message: redact(snapshot.error.message) } : undefined;
      let status = 'unconfigured';
      if (error && !quota) status = 'error';
      else if (error && quota) status = 'stale';
      else if (quota) status = source === 'api' ? 'ok' : 'manual';
      else if (configured && provider.quotaApi) status = 'pending';
      else if (!provider.quotaApi) status = manual ? 'manual' : 'unconfigured';
      providers.push({
        id: provider.id,
        label: provider.label,
        short: provider.short,
        group: provider.group,
        quotaApi: provider.quotaApi,
        authType: provider.authType,
        fields: provider.fields,
        permission: provider.permission,
        quotaNote: provider.quotaNote,
        docsUrl: provider.docsUrl,
        modelBaseUrl: modelBaseUrlOf(provider.id, credentials),
        configured,
        manual: isObject(state.manual[provider.id]) ? state.manual[provider.id] : null,
        manualUnit: provider.manualUnit || 'credits',
        quota,
        windows,
        details: isObject(snapshot?.details) ? snapshot.details : {},
        planName: typeof snapshot?.planName === 'string' ? snapshot.planName : undefined,
        source,
        status,
        error,
        updatedAt: snapshot?.updatedAt,
        lastAttemptAt: snapshot?.lastAttemptAt,
      });
    }
    return {
      ok: true,
      generatedAt: Date.now(),
      updatedAt: state.updatedAt,
      pollIntervalSec: Math.round(POLL_MS / 1000),
      providers,
    };
  };

  const ensureProvider = (providerId) => {
    if (typeof providerId !== 'string' || !PROVIDER_BY_ID[providerId]) {
      throw new BalanceError('unsupported', 'UNKNOWN_PROVIDER', '未知的 Token Plan 服务商', false);
    }
    return PROVIDER_BY_ID[providerId];
  };

  // Protected routes follow the working DSH route pattern: auth=required plus a
  // second connection rejection check from the host connection service.
  ctx.effect(() => registerProtectedRoute(ctx, {
    kind: 'exact',
    path: '/api/dsh-tokenplan/reset',
    handler: async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'POST required' } });
      try { await readJsonBody(req, true); } catch (error) { return sendJson(res, error.statusCode || 400, errorPayload(error)); }
      try {
        await ready;
        stateGeneration += 1;
        state.manual = {};
        state.snapshots = {};
        state.updatedAt = Date.now();
        lastFullRefreshAt = 0;
        await persist();
        return sendJson(res, 200, await buildOverview());
      } catch (error) {
        return sendJson(res, 500, errorPayload(error));
      }
    },
  }), 'dsh-tokenplan: reset route');

  ctx.effect(() => registerProtectedRoute(ctx, {
    kind: 'exact',
    path: '/api/dsh-tokenplan/overview',
    handler: async (req, res) => {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'GET required' } });
      try {
        return sendJson(res, 200, await buildOverview());
      } catch (error) {
        return sendJson(res, 500, errorPayload(error));
      }
    },
  }), 'dsh-tokenplan: overview route');

  ctx.effect(() => registerProtectedRoute(ctx, {
    kind: 'exact',
    path: '/api/dsh-tokenplan/usage',
    handler: async (req, res) => {
      if (req.method !== 'GET') return sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'GET required' } });
      const period = new URL(req.url || '/', 'http://localhost').searchParams.get('period') || 'day';
      if (!PERIODS.includes(period)) return sendJson(res, 400, { ok: false, error: { code: 'BAD_PERIOD', message: 'period 必须是 day/week/month/year' } });
      try {
        return sendJson(res, 200, { ok: true, ...(await localUsage(period)) });
      } catch (error) {
        return sendJson(res, 500, errorPayload(error));
      }
    },
  }), 'dsh-tokenplan: usage route');

  ctx.effect(() => registerProtectedRoute(ctx, {
    kind: 'exact',
    path: '/api/dsh-tokenplan/refresh',
    handler: async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'POST required' } });
      let body;
      try { body = await readJsonBody(req, true); } catch (error) { return sendJson(res, error.statusCode || 400, errorPayload(error)); }
      try {
        await ready;
        if (typeof body.providerId === 'string' && body.providerId) {
          const provider = ensureProvider(body.providerId);
          await pollOne(provider.id);
          state.updatedAt = Date.now();
          await persist();
        } else {
          const now = Date.now();
          if (now - lastFullRefreshAt < FULL_REFRESH_MIN_MS) {
            return sendJson(res, 429, { ok: false, error: { code: 'RATE_LIMITED', message: '刷新过于频繁，请稍后再试' } });
          }
          lastFullRefreshAt = now;
          await pollAll();
        }
        return sendJson(res, 200, await buildOverview());
      } catch (error) {
        return sendJson(res, error instanceof BalanceError ? 400 : 500, errorPayload(error));
      }
    },
  }), 'dsh-tokenplan: refresh route');

  ctx.effect(() => registerProtectedRoute(ctx, {
    kind: 'exact',
    path: '/api/dsh-tokenplan/config',
    handler: async (req, res) => {
      if (req.method !== 'POST') return sendJson(res, 405, { ok: false, error: { code: 'METHOD_NOT_ALLOWED', message: 'POST required' } });
      let body;
      try { body = await readJsonBody(req, false); } catch (error) { return sendJson(res, error.statusCode || 400, errorPayload(error)); }
      try {
        await ready;
        const provider = ensureProvider(body.providerId);
        if (body.clearCredentials === true) {
          await deleteCredential(provider.id);
          if (isObject(state.snapshots[provider.id])) {
            delete state.snapshots[provider.id];
          }
        } else if (isObject(body.credentials) && provider.authType !== 'manual') {
          await saveCredential(provider, body.credentials);
        }
        if (isObject(body.manual)) updateManual(provider, body.manual);
        await persist();
        if (provider.quotaApi) await pollOne(provider.id);
        state.updatedAt = Date.now();
        await persist();
        return sendJson(res, 200, await buildOverview());
      } catch (error) {
        return sendJson(res, error instanceof BalanceError ? 400 : 500, errorPayload(error));
      }
    },
  }), 'dsh-tokenplan: config route');

  ctx.effect(() => {
    const tick = async () => {
      if (stopped) return;
      try { await pollAll(); } catch (error) { console.warn('[dsh-tokenplan] background poll failed:', redact(error?.message || error)); }
      if (stopped) return;
      pollTimer = setTimeout(tick, POLL_MS);
      pollTimer.unref?.();
    };
    kickoffTimer = setTimeout(tick, 2_000);
    kickoffTimer.unref?.();
    return () => {
      stopped = true;
      if (kickoffTimer) clearTimeout(kickoffTimer);
      if (pollTimer) clearTimeout(pollTimer);
    };
  }, 'dsh-tokenplan: poller');
}
