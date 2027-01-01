// Token Plan provider templates and adapters.
// Provider response contracts and portions of the parsing/signing helpers are adapted
// from dsh-balance-hub (MIT, Copyright (c) 2026 d1019296026); see LICENSE.balance-hub.
import { BalanceError, resolveBaseUrl, safeRawSnippet, toFiniteNumber } from './result.js';
import { fetchJson, httpErrorFromStatus } from './http.js';
import { signAcs3 } from './sign/aliyun-acs3.js';
import { tc3Sign } from './sign/tc3.js';
import { assertVolcResponse, volcSign } from './sign/volc.js';
import { qiniuAuth } from './sign/qiniu.js';
import { parseGlmQuota, parseKimiQuota, parseMiniMaxQuota } from './adapters/coding-plan.js';

const AI_TOKEN_HOST = 'api.qnaigc.com';
const BASE_FIELD = {
  key: 'baseUrl',
  label: '模型 API Base URL（可选覆盖）',
  secret: false,
  placeholder: '',
  help: '仅记录/展示；额度查询始终使用内置官方端点。留空使用默认值。',
};

function field(key, label, secret = false, extra = {}) {
  return { key, label, secret, ...extra };
}

/** @type {readonly any[]} */
export const PROVIDERS = [
  {
    id: 'aliyun',
    label: '阿里云百炼 Token Plan',
    short: '阿里云百炼',
    group: '阿里云',
    modelBaseUrl: 'https://token-plan.cn-beijing.maas.aliyuncs.com/compatible-mode/v1',
    quotaApi: true,
    authType: 'alibaba-ak',
    fields: [
      field('accessKeyId', 'AccessKey ID', false, { required: true, placeholder: 'RAM 用户 AccessKey ID' }),
      field('accessKeySecret', 'AccessKey Secret', true, { required: true, placeholder: 'RAM 用户 AccessKey Secret' }),
      BASE_FIELD,
    ],
    permission: 'RAM 用户需要 GetSubscriptionStats 权限',
    quotaNote: '官方 GetSubscriptionStats；返回订阅周期、席位和 Credits，个人版是否返回取决于账号套餐。',
    docsUrl: 'https://help.aliyun.com/zh/model-studio/get-subscription-stats',
  },
  {
    id: 'tencent',
    label: '腾讯云 TokenHub Token Plan',
    short: '腾讯云 TokenHub',
    group: '腾讯云',
    modelBaseUrl: '',
    quotaApi: true,
    authType: 'tencent-ak',
    fields: [
      field('secretId', 'SecretId', false, { required: true }),
      field('secretKey', 'SecretKey', true, { required: true }),
      field('region', 'Region', false, { placeholder: 'ap-guangzhou', default: 'ap-guangzhou' }),
      field('productType', 'ProductType', false, { placeholder: 'personal', default: 'personal' }),
      BASE_FIELD,
    ],
    permission: '云账号 SecretId/SecretKey，需要 TokenHub 套餐读取权限',
    quotaNote: 'DescribeTokenPlanPersonalPackage（2026-03-22）；返回个人版套餐总额度、已用、周期及到期时间。',
    docsUrl: 'https://cloud.tencent.com/document/product/1823/140967',
  },
  {
    id: 'baidu',
    label: '百度千帆 Token Plan',
    short: '百度千帆',
    group: '百度智能云',
    modelBaseUrl: 'https://qianfan.baidubce.com/v2/tokenplan/personal',
    quotaApi: true,
    authType: 'cookie',
    fields: [
      field('cookie', '控制台 Cookie', true, { required: true, placeholder: '从已登录的 console.bce.baidu.com 复制 Cookie' }),
      BASE_FIELD,
    ],
    permission: '个人版没有 AK/SK 额度接口，只能使用控制台登录 Cookie',
    quotaNote: '控制台 tokenPlanPersonal/resource 接口；Cookie 过期后需要重新粘贴。不会保存响应中的 apiKey。',
    docsUrl: 'https://github.com/yezi794/dsh-qianfan-token-plan',
  },
  {
    id: 'volcengine',
    label: '火山方舟 Agent Plan',
    short: '火山方舟',
    group: '火山引擎',
    modelBaseUrl: 'https://ark.cn-beijing.volces.com/api/v3',
    quotaApi: true,
    authType: 'volcengine-ak',
    fields: [
      field('accessKey', 'AccessKey', false, { required: true }),
      field('secretKey', 'SecretKey', true, { required: true }),
      field('region', 'Region', false, { placeholder: 'cn-beijing', default: 'cn-beijing' }),
      BASE_FIELD,
    ],
    permission: '火山引擎 IAM AccessKey，需要方舟套餐读取权限',
    quotaNote: 'GetAFPUsage（2024-01-01）；返回 5 小时、日、周、月四个 AFP 窗口。',
    docsUrl: 'https://docs.volcengine.com/docs/ark/get-afp-usage-api?lang=zh',
  },
  {
    id: 'zhipu',
    label: '智谱 GLM Coding Plan',
    short: '智谱 GLM',
    group: '智谱 AI',
    modelBaseUrl: 'https://open.bigmodel.cn/api/paas/v4',
    quotaApi: true,
    authType: 'api-key',
    fields: [
      field('apiKey', 'API Key', true, { required: true, placeholder: 'GLM Coding Plan API Key' }),
      BASE_FIELD,
    ],
    permission: '模型 API Key（GLM Coding Plan）',
    quotaNote: '/api/monitor/usage/quota/limit；返回 5 小时/周/月额度窗口。',
    docsUrl: 'https://open.bigmodel.cn/glm-coding',
  },
  {
    id: 'kimi',
    label: 'Kimi Coding Plan',
    short: 'Kimi',
    group: '月之暗面',
    modelBaseUrl: 'https://api.kimi.com/coding/v1',
    quotaApi: true,
    authType: 'api-key',
    fields: [
      field('apiKey', 'API Key', true, { required: true, placeholder: 'Kimi For Coding / Kimi Code API Key' }),
      BASE_FIELD,
    ],
    permission: 'Kimi For Coding / Kimi Code API Key',
    quotaNote: '/coding/v1/usages；返回 5 小时和周度窗口；Kimi 会员 API 可能只返回百分比。',
    docsUrl: 'https://www.kimi.com/membership/pricing',
  },
  {
    id: 'minimax',
    label: 'MiniMax Token Plan',
    short: 'MiniMax',
    group: 'MiniMax',
    modelBaseUrl: 'https://api.minimaxi.com/v1',
    quotaApi: true,
    authType: 'api-key',
    fields: [
      field('apiKey', 'API Key', true, { required: true, placeholder: 'MiniMax API Key' }),
      BASE_FIELD,
    ],
    permission: 'MiniMax 模型 API Key',
    quotaNote: '/v1/token_plan/remains，兼容旧 /v1/api/openplatform/coding_plan/remains；返回 5 小时/周窗口。',
    docsUrl: 'https://platform.minimaxi.com/document/guides',
  },
  {
    id: 'xiaomi',
    label: '小米 MiMo Token Plan',
    short: '小米 MiMo',
    group: '小米',
    modelBaseUrl: 'https://token-plan-cn.xiaomimimo.com/v1',
    quotaApi: true,
    authType: 'api-key',
    fields: [
      field('apiKey', 'Token Plan API Key', true, { required: true, placeholder: 'tp- 开头的 Token Plan 专属 Key' }),
      BASE_FIELD,
    ],
    permission: 'Token Plan 专属 API Key（tp-）',
    quotaNote: 'Token Plan 查询套餐余量接口；返回周期总额度、已用和剩余 Credits。',
    docsUrl: 'https://mimo.mi.com/docs/zh-CN/api/asset/credits-get',
  },
  {
    id: 'tianyi',
    label: '天翼云星辰 TokenHub',
    short: '天翼云 TokenHub',
    group: '天翼云',
    modelBaseUrl: '',
    quotaApi: false,
    authType: 'manual',
    fields: [BASE_FIELD],
    permission: '暂无公开额度 API；使用手工额度 + 本机用量',
    quotaNote: '当前只支持手工填写订阅总额/已用/剩余；本机 DSH 用量照常统计。',
    docsUrl: 'https://www.ctyun.cn/document/11061839/11097678',
  },
  {
    id: 'qiniu',
    label: '七牛云 Token Plan',
    short: '七牛云',
    group: '七牛云',
    modelBaseUrl: 'https://api.qnaigc.com/v1',
    quotaApi: true,
    authType: 'qiniu-ak',
    fields: [
      field('accessKey', 'AccessKey', false, { placeholder: '七牛 AK（与 SecretKey 二选一，可与 API Key 同时填）' }),
      field('secretKey', 'SecretKey', true, { placeholder: '七牛 SK' }),
      field('apiKey', 'API Key', true, { placeholder: 'sk- 开头的正式 API Key（可选）' }),
      BASE_FIELD,
    ],
    permission: '七牛 AK/SK（aitoken/GetUsage）或 sk- API Key',
    quotaNote: '官方 /v4/stat/usage 查询本自然月 Token 用量；订阅总额度需手工填写后计算剩余。',
    docsUrl: 'https://developer-doc.qiniu.com/products/aitokenapi/usage-billing-api/0-new-usage-api',
    manualUnit: 'tokens',
  },
];

/** @type {Record<string, any>} */
export const PROVIDER_BY_ID = Object.fromEntries(PROVIDERS.map((provider) => [provider.id, provider]));

function toIso(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    const date = new Date(ms);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  if (typeof value === 'string' && value.trim() !== '') {
    const text = value.trim();
    if (/^\d+$/.test(text)) return toIso(Number(text));
    const normalized = text.includes('T') ? text : `${text.replace(' ', 'T')}Z`;
    const date = new Date(normalized);
    return Number.isNaN(date.getTime()) ? undefined : date.toISOString();
  }
  return undefined;
}

function numeric(value) {
  return toFiniteNumber(value);
}

function positiveOrUndefined(value) {
  const n = numeric(value);
  return n !== undefined && n >= 0 ? n : undefined;
}

function numberOrZero(value) {
  return numeric(value) ?? 0;
}

function windowTotalUsed(total, used, remaining) {
  const t = positiveOrUndefined(total);
  const u = positiveOrUndefined(used);
  const r = positiveOrUndefined(remaining);
  let totalValue = t;
  let usedValue = u;
  let remainingValue = r;
  if (totalValue !== undefined && usedValue === undefined && remainingValue !== undefined) usedValue = Math.max(totalValue - remainingValue, 0);
  if (totalValue !== undefined && remainingValue === undefined && usedValue !== undefined) remainingValue = Math.max(totalValue - usedValue, 0);
  if (totalValue === undefined && usedValue !== undefined && remainingValue !== undefined) totalValue = usedValue + remainingValue;
  return {
    total: totalValue,
    used: usedValue,
    remaining: remainingValue,
  };
}

function windowFrom(label, key, total, used, remaining, resetAt, percent) {
  const values = windowTotalUsed(total, used, remaining);
  const pct = percent !== undefined
    ? Math.max(0, Math.min(100, percent))
    : values.total !== undefined && values.total > 0 && values.used !== undefined
      ? Math.max(0, Math.min(100, (values.used / values.total) * 100))
      : undefined;
  return { key, label, ...values, ...(pct !== undefined ? { percent: pct } : {}), ...(resetAt ? { resetAt } : {}) };
}

function topFromWindows(windows, preferredKey) {
  if (!Array.isArray(windows) || windows.length === 0) return undefined;
  const picked = windows.find((window) => window.key === preferredKey) ?? windows.find((window) => window.total !== undefined) ?? windows[0];
  return {
    total: picked.total,
    used: picked.used,
    remaining: picked.remaining,
    ...(picked.resetAt ? { resetAt: picked.resetAt } : {}),
  };
}

function jsonError(status, json, fallback = '上游接口返回错误') {
  const message = json?.message || json?.msg || json?.error?.message || fallback;
  return httpErrorFromStatus(status, message);
}

function ensureResponse(status, json, providerName) {
  if (status >= 400) throw jsonError(status, json, `${providerName} HTTP ${status}`);
}

function requireCredentials(credentials, keys, providerName) {
  for (const key of keys) {
    if (typeof credentials?.[key] !== 'string' || credentials[key].trim() === '') {
      throw new BalanceError('auth_failed', 'MISSING_CREDENTIAL', `${providerName} 缺少凭据字段 ${key}`, false);
    }
  }
}

async function fetchJsonChecked(url, options, providerName) {
  const { status, json } = await fetchJson(url, options);
  ensureResponse(status, json, providerName);
  return { status, json };
}

async function queryAlibaba(credentials) {
  requireCredentials(credentials, ['accessKeyId', 'accessKeySecret'], '阿里云百炼');
  const signed = signAcs3({
    accessKeyId: credentials.accessKeyId.trim(),
    accessKeySecret: credentials.accessKeySecret.trim(),
    path: '/tokenplan/subscription/stats',
    action: 'GetSubscriptionStats',
    version: '2026-02-10',
  });
  const { json } = await fetchJsonChecked(signed.url, { method: 'GET', headers: signed.headers }, '阿里云百炼');
  if (json?.Success === false) {
    const code = String(json.Code || 'ALIYUN_ERROR');
    const message = String(json.Message || code);
    const kind = /InvalidAccessKey|SignatureDoesNotMatch|Forbidden|NoPermission/i.test(code) ? 'auth_failed' : 'upstream_error';
    throw new BalanceError(kind, code, message, false);
  }
  const data = json?.Data;
  const items = Array.isArray(data?.Items) ? data.Items : [];
  if (items.length === 0) {
    throw new BalanceError('parse_error', 'NO_SUBSCRIPTION_ITEMS', 'GetSubscriptionStats 未返回订阅席位；个人版套餐可能不在此接口返回', false);
  }
  let total = 0;
  let remaining = 0;
  const seats = items.map((item) => ({
    type: String(item?.SeatType || 'unknown'),
    totalSeats: numeric(item?.TotalSeats) ?? 0,
    assignedSeats: numeric(item?.AssignedSeats) ?? 0,
    totalCredits: numeric(item?.SeatCredits) ?? 0,
    remainingCredits: numeric(item?.SeatRemainingCredits) ?? 0,
    refreshAt: toIso(item?.SeatRefreshTime),
  }));
  for (const item of items) {
    total += numeric(item?.SeatCredits) ?? 0;
    remaining += numeric(item?.SeatRemainingCredits) ?? 0;
  }
  const used = Math.max(total - remaining, 0);
  const resetAt = toIso(data?.SubscriptionEndTime);
  const windows = [windowFrom('订阅周期', 'subscription', total, used, remaining, resetAt)];
  return {
    planName: '阿里云百炼 Token Plan',
    unit: 'credits',
    quota: { total, used, remaining, unit: 'credits', ...(resetAt ? { resetAt } : {}) },
    windows,
    details: {
      席位类型: seats.map((seat) => `${seat.type} ${seat.assignedSeats}/${seat.totalSeats}`).join('；'),
      订阅开始: toIso(data?.SubscriptionStartTime) || '—',
      订阅结束: resetAt || '—',
    },
  };
}

async function queryTencent(credentials) {
  requireCredentials(credentials, ['secretId', 'secretKey'], '腾讯云 TokenHub');
  const region = credentials.region?.trim() || 'ap-guangzhou';
  const productType = credentials.productType?.trim() || 'personal';
  const payload = JSON.stringify({ ProductType: productType });
  const signed = tc3Sign({
    secretId: credentials.secretId.trim(),
    secretKey: credentials.secretKey.trim(),
    service: 'tokenhub',
    host: 'tokenhub.tencentcloudapi.com',
    action: 'DescribeTokenPlanPersonalPackage',
    version: '2026-03-22',
    payload,
    region,
  });
  const { json } = await fetchJsonChecked(
    'https://tokenhub.tencentcloudapi.com/',
    { method: 'POST', headers: signed.headers, body: signed.body },
    '腾讯云 TokenHub',
  );
  const response = json?.Response;
  if (response?.Error) {
    const code = String(response.Error.Code || 'TENCENT_ERROR');
    const message = String(response.Error.Message || code);
    const kind = /AuthFailure|UnauthorizedOperation|InvalidCredential/i.test(code) ? 'auth_failed' : 'upstream_error';
    throw new BalanceError(kind, code, message, false);
  }
  const total = numeric(response?.TotalCredits);
  const used = numeric(response?.TotalUsed);
  const remaining = total !== undefined && used !== undefined ? Math.max(total - used, 0) : undefined;
  if (total === undefined && used === undefined) {
    throw new BalanceError('parse_error', 'NO_TENCENT_PACKAGE', `套餐详情缺少 TotalCredits/TotalUsed；status=${response?.PackageStatus || 'unknown'}`, false);
  }
  const resetAt = toIso(response?.PeriodEndDate) || toIso(response?.ExpireTime);
  const cycleTotal = numeric(response?.CycleCredits);
  const windows = [
    windowFrom('当前周期', 'cycle', cycleTotal ?? total, cycleTotal !== undefined && used !== undefined ? Math.min(used, cycleTotal) : used, cycleTotal !== undefined && used !== undefined ? Math.max(cycleTotal - Math.min(used, cycleTotal), 0) : remaining, resetAt),
  ];
  return {
    planName: String(response?.ProductType || 'Token Plan'),
    unit: 'credits',
    quota: { total, used, remaining, unit: 'credits', ...(resetAt ? { resetAt } : {}) },
    windows,
    details: {
      套餐状态: response?.PackageStatus || '—',
      周期: response?.CurrentCycle !== undefined ? `${response.CurrentCycle}/${response.TotalCycles ?? '?'}` : '—',
      剩余周期: response?.RemainCycles !== undefined ? String(response.RemainCycles) : '—',
      到期时间: toIso(response?.ExpireTime) || '—',
    },
  };
}

async function queryVolcengine(credentials) {
  requireCredentials(credentials, ['accessKey', 'secretKey'], '火山方舟');
  const region = credentials.region?.trim() || 'cn-beijing';
  const host = `ark.${region}.volcengineapi.com`;
  const signed = volcSign({
    accessKey: credentials.accessKey.trim(),
    secretKey: credentials.secretKey.trim(),
    service: 'ark',
    region,
    host,
    action: 'GetAFPUsage',
    version: '2024-01-01',
    payload: '{}',
  });
  const { status, json } = await fetchJson(signed.url, { method: 'POST', headers: signed.headers, body: signed.body });
  try {
    assertVolcResponse(status, json);
  } catch (error) {
    if (error instanceof BalanceError) throw error;
    throw new BalanceError('upstream_error', 'VOLC_UNKNOWN', String(error?.message || error), true);
  }
  const result = json?.Result;
  if (!result || typeof result !== 'object') {
    throw new BalanceError('parse_error', 'MISSING_VOLC_RESULT', `GetAFPUsage 缺少 Result；raw=${safeRawSnippet(json, 500)}`, false);
  }
  const definitions = [
    ['AFPFiveHour', '5h', '5 小时'],
    ['AFPDaily', 'day', '日'],
    ['AFPWeekly', 'week', '周'],
    ['AFPMonthly', 'month', '月'],
  ];
  const windows = [];
  for (const [fieldName, key, label] of definitions) {
    const row = result[fieldName];
    if (!row || typeof row !== 'object') continue;
    windows.push(windowFrom(label, key, row.Quota, row.Used, undefined, toIso(row.ResetTime)));
  }
  if (windows.length === 0) throw new BalanceError('parse_error', 'NO_VOLC_WINDOWS', 'GetAFPUsage 未返回 AFP 窗口', false);
  const top = topFromWindows(windows, 'month');
  return {
    planName: String(result.PlanType || 'Agent Plan'),
    unit: 'AFP',
    quota: { ...top, unit: 'AFP' },
    windows,
    details: { 套餐: result.PlanType || '—' },
  };
}

async function queryXiaomi(credentials) {
  requireCredentials(credentials, ['apiKey'], '小米 MiMo');
  const { status, json } = await fetchJson('https://token-plan-cn.xiaomimimo.com/v1/platform/token_plan', {
    method: 'GET',
    headers: { Authorization: `Bearer ${credentials.apiKey.trim()}` },
  });
  if (status >= 400) throw jsonError(status, json, '小米 MiMo');
  if (json?.object !== 'token_plan') throw new BalanceError('parse_error', 'INVALID_XIAOMI_RESPONSE', '小米 MiMo 响应不是 token_plan', false);
  const quota = json?.quota;
  const total = numeric(quota?.total_credits);
  const used = numeric(quota?.used_credits);
  const remaining = numeric(quota?.remaining_credits) ?? (total !== undefined && used !== undefined ? Math.max(total - used, 0) : undefined);
  const resetAt = toIso(json?.period?.end_at);
  return {
    planName: String(json?.plan_code || 'Token Plan'),
    unit: 'credits',
    quota: { total, used, remaining, unit: 'credits', ...(resetAt ? { resetAt } : {}) },
    windows: [windowFrom('当前周期', 'cycle', total, used, remaining, resetAt)],
    details: {
      套餐: json?.plan_code || '—',
      周期开始: toIso(json?.period?.start_at) || '—',
      周期结束: resetAt || '—',
      自动续费: json?.auto_renew ? '是' : '否',
    },
  };
}

async function queryKimi(credentials) {
  requireCredentials(credentials, ['apiKey'], 'Kimi');
  const response = await fetchJsonChecked('https://api.kimi.com/coding/v1/usages', {
    method: 'GET',
    headers: { Authorization: `Bearer ${credentials.apiKey.trim()}` },
  }, 'Kimi');
  const parsed = parseKimiQuota(response.json);
  const windows = parsed.windows.map((window) => windowFrom(window.label, window.label === '7d' ? 'week' : window.label, window.total, window.used, window.remaining, toIso(window.resetAt), window.usedPercent));
  return {
    planName: parsed.plan || 'Kimi Coding Plan',
    unit: 'credits',
    quota: { ...topFromWindows(windows, 'week'), unit: 'credits' },
    windows,
    details: { 会员: parsed.plan || '—' },
  };
}

async function queryZhipu(credentials) {
  requireCredentials(credentials, ['apiKey'], '智谱 GLM');
  const response = await fetchJsonChecked('https://open.bigmodel.cn/api/monitor/usage/quota/limit', {
    method: 'GET',
    headers: { Authorization: `Bearer ${credentials.apiKey.trim()}` },
  }, '智谱 GLM');
  const parsed = parseGlmQuota(response.json);
  const windows = parsed.windows.map((window) => {
    const key = window.label === '5h' ? '5h' : window.label === '7d' ? 'week' : window.label === '30d' ? 'month' : window.label;
    return windowFrom(window.label === '7d' ? '周' : window.label === '30d' ? '月' : window.label, key, window.total, window.used, window.total !== undefined && window.used !== undefined ? Math.max(window.total - window.used, 0) : undefined, toIso(window.resetAt), window.usedPercent);
  });
  return {
    planName: parsed.plan || 'GLM Coding Plan',
    unit: 'credits',
    quota: { ...topFromWindows(windows, 'month'), unit: 'credits' },
    windows,
    details: { 套餐: parsed.plan || '—' },
  };
}

async function queryMinimax(credentials) {
  requireCredentials(credentials, ['apiKey'], 'MiniMax');
  const headers = { Authorization: `Bearer ${credentials.apiKey.trim()}` };
  let response = await fetchJson('https://api.minimaxi.com/v1/token_plan/remains', { method: 'GET', headers });
  if (response.status === 404 || response.status === 405) {
    response = await fetchJson('https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains', { method: 'GET', headers });
  }
  if (response.status >= 400) throw jsonError(response.status, response.json, 'MiniMax');
  const code = response.json?.base_resp?.status_code;
  if (code !== undefined && code !== 0) {
    const msg = String(response.json?.base_resp?.status_msg || `status_code=${code}`);
    if (code === 1004 || code === 2049) throw new BalanceError('auth_failed', `MINIMAX_${code}`, msg, false);
    throw new BalanceError('upstream_error', `MINIMAX_${code}`, msg, true);
  }
  const parsed = parseMiniMaxQuota(response.json);
  const windows = parsed.windows.map((window) => windowFrom(window.label === '5h' ? '5 小时' : window.label === '7d' ? '周' : window.label, window.label === '7d' ? 'week' : window.label, window.total, window.used, window.total !== undefined && window.used !== undefined ? Math.max(window.total - window.used, 0) : undefined, toIso(window.resetAt), window.usedPercent));
  return {
    planName: 'MiniMax Token Plan',
    unit: 'credits',
    quota: { ...topFromWindows(windows, 'week'), unit: 'credits' },
    windows,
    details: parsed.models ? { 模型: parsed.models } : {},
  };
}

function rfc3339Shanghai(value) {
  const parts = new Intl.DateTimeFormat('sv-SE', {
    timeZone: 'Asia/Shanghai',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(value);
  const map = Object.fromEntries(parts.map((part) => [part.type, part.value]));
  return `${map.year}-${map.month}-${map.day}T${map.hour}:${map.minute}:${map.second}+08:00`;
}

function qiniuMonthStart(now = new Date()) {
  const parts = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit' }).formatToParts(now);
  const year = parts.find((part) => part.type === 'year')?.value;
  const month = parts.find((part) => part.type === 'month')?.value;
  return `${year}-${month}-01T00:00:00+08:00`;
}

function tokenUnitMultiplier(unit) {
  const text = String(unit || '').toLowerCase();
  if (text.includes('ktoken') || text.includes('k_token') || text === 'k') return 1000;
  if (text.includes('mtoken') || text.includes('million') || text === 'm') return 1000000;
  if (text.includes('token')) return 1;
  return undefined;
}

function sumQiniuTokenItems(data) {
  let total = 0;
  let counted = false;
  const visitModels = (models) => {
    if (!Array.isArray(models)) return;
    for (const model of models) {
      const items = Array.isArray(model?.items) ? model.items : [];
      for (const item of items) {
        const multiplier = tokenUnitMultiplier(item?.unit);
        const value = numeric(item?.total);
        if (multiplier !== undefined && value !== undefined) {
          total += value * multiplier;
          counted = true;
        }
      }
    }
  };
  if (Array.isArray(data)) {
    for (const entry of data) {
      if (Array.isArray(entry?.models)) visitModels(entry.models);
      else visitModels([entry]);
    }
  }
  return counted ? total : undefined;
}

async function queryQiniu(credentials, options = {}) {
  const apiKey = typeof credentials?.apiKey === 'string' ? credentials.apiKey.trim() : '';
  const accessKey = typeof credentials?.accessKey === 'string' ? credentials.accessKey.trim() : '';
  const secretKey = typeof credentials?.secretKey === 'string' ? credentials.secretKey.trim() : '';
  if (!apiKey && !(accessKey && secretKey)) {
    throw new BalanceError('auth_failed', 'MISSING_QINIU_CREDENTIAL', '七牛需要 API Key，或 AccessKey + SecretKey', false);
  }
  const now = options.now instanceof Date ? options.now : new Date();
  const start = qiniuMonthStart(now);
  const end = rfc3339Shanghai(now);
  const query = [
    ['granularity', 'day'],
    ['start', start],
    ['end', end],
    ['timezone', 'Asia/Shanghai'],
  ].map(([key, value]) => `${encodeURIComponent(key)}=${encodeURIComponent(value)}`).join('&');
  const auth = apiKey
    ? `Bearer ${apiKey}`
    : qiniuAuth({ accessKey, secretKey, path: '/v4/stat/usage', query, host: AI_TOKEN_HOST });
  const response = await fetchJson(`https://${AI_TOKEN_HOST}/v4/stat/usage?${query}`, {
    method: 'GET',
    headers: { Authorization: auth },
  });
  if (response.status >= 400 || response.json?.status === false) {
    const message = response.json?.error || response.json?.message || `HTTP ${response.status}`;
    if (response.status === 401 || response.status === 403) throw new BalanceError('auth_failed', 'QINIU_AUTH_FAILED', String(message), false);
    throw new BalanceError('upstream_error', 'QINIU_API_ERROR', String(message), response.status >= 500);
  }
  const tokens = sumQiniuTokenItems(response.json?.data);
  const manualTotal = positiveOrUndefined(options.manual?.total);
  const quota = tokens !== undefined && manualTotal !== undefined
    ? { total: manualTotal, used: tokens, remaining: Math.max(manualTotal - tokens, 0), unit: 'tokens' }
    : { used: tokens, unit: 'tokens' };
  return {
    planName: 'Token Plan',
    unit: 'tokens',
    quota,
    windows: manualTotal !== undefined && tokens !== undefined
      ? [windowFrom('本自然月', 'month', manualTotal, tokens, Math.max(manualTotal - tokens, 0), toIso(new Date(now.getFullYear(), now.getMonth() + 1, 1)))]
      : [],
    details: {
      本自然月Token用量: tokens !== undefined ? tokens.toLocaleString('en-US') : '—',
      数据源: 'v4/stat/usage（本自然月）',
      ...(manualTotal === undefined ? { 提示: '请在配置中填写订阅总额度（tokens），才能计算余量' } : {}),
    },
  };
}

async function queryBaidu(credentials) {
  const cookie = typeof credentials?.cookie === 'string' ? credentials.cookie.trim() : '';
  if (!cookie) throw new BalanceError('auth_failed', 'MISSING_BAIDU_COOKIE', '百度千帆个人版需要控制台 Cookie', false);
  const url = 'https://console.bce.baidu.com/api/qianfan/charge/tokenPlanPersonal/resource';
  const { status, json } = await fetchJson(url, {
    method: 'GET',
    headers: {
      Cookie: cookie,
      Accept: 'application/json, text/plain, */*',
      'X-Requested-With': 'XMLHttpRequest',
      Referer: 'https://console.bce.baidu.com/qianfan/resource/token-plan',
      Origin: 'https://console.bce.baidu.com',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/143.0.0.0 Safari/537.36',
    },
  });
  if (status >= 300 && status < 400) throw new BalanceError('auth_failed', 'BAIDU_SESSION_EXPIRED', '百度控制台登录态已过期，请重新复制 Cookie', false);
  if (status >= 400 || json?.success !== true) {
    const code = String(json?.code || json?.errorCode || `HTTP_${status}`);
    const message = String(json?.message || json?.msg || code);
    const kind = status === 401 || status === 403 || /auth|login|session/i.test(`${code} ${message}`) ? 'auth_failed' : 'upstream_error';
    throw new BalanceError(kind, code, message, false);
  }
  const items = Array.isArray(json?.result?.items) ? json.result.items : Array.isArray(json?.result) ? json.result : [];
  const item = items.find((entry) => entry && (entry.resourceStatus === 'Running' || entry.resourceStatus === 'running')) ?? items[0];
  if (!item) throw new BalanceError('parse_error', 'NO_BAIDU_PLAN', '百度千帆未返回 Token Plan 套餐', false);
  const total = numeric(item.totalCredits);
  const used = numeric(item.usedCredits);
  const planType = String(item.planType || 'Token Plan');
  const resetAt = toIso(item.expiresAt);
  return {
    planName: `${planType} Token Plan`,
    unit: 'credits',
    quota: { total, used, remaining: total !== undefined && used !== undefined ? Math.max(total - used, 0) : undefined, unit: 'credits', ...(resetAt ? { resetAt } : {}) },
    windows: [windowFrom('当前套餐', 'cycle', total, used, total !== undefined && used !== undefined ? Math.max(total - used, 0) : undefined, resetAt)],
    details: {
      套餐类型: planType,
      状态: item.resourceStatus || '—',
      到期时间: resetAt || '—',
      ...(item.billingMode ? { 计费方式: item.billingMode } : {}),
    },
  };
}

const QUERIES = {
  aliyun: queryAlibaba,
  tencent: queryTencent,
  baidu: queryBaidu,
  volcengine: queryVolcengine,
  zhipu: queryZhipu,
  kimi: queryKimi,
  minimax: queryMinimax,
  xiaomi: queryXiaomi,
  qiniu: queryQiniu,
};

/**
 * Query one provider with the user's stored credentials.
 * @param {string} providerId
 * @param {Record<string, unknown>} credentials
 * @param {{ manual?: Record<string, unknown>, now?: Date }} [options]
 */
export async function queryProvider(providerId, credentials, options = {}) {
  const query = QUERIES[providerId];
  if (!query) throw new BalanceError('unsupported', 'NO_QUOTA_API', `${providerId} 暂无公开额度 API`, false);
  return query(credentials, options);
}

/** Resolve the documented model base URL (optional credential override is only returned, never used for quota calls). */
export function modelBaseUrlOf(providerId, credentials) {
  const provider = PROVIDER_BY_ID[providerId];
  const override = typeof credentials?.baseUrl === 'string' && credentials.baseUrl.trim() ? credentials.baseUrl.trim() : '';
  return override || provider?.modelBaseUrl || '';
}
