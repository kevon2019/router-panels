// Local DSH usage-ledger aggregation for the Token Plan page.
// Reads the ledger written by @linxin666/dsh-usage; it does not modify it.
import { readFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PROVIDER_BY_ID } from './providers.js';

export const PERIODS = ['day', 'week', 'month', 'year'];

const DSH_PROVIDER_MAP = {
  'ali-tokenplan': 'aliyun',
  'ali-cloud': 'aliyun',
  'aliyun': 'aliyun',
  'deepseek-official': 'deepseek',
  'deepseek': 'deepseek',
  'kimi-coding': 'kimi',
  'moonshotai-cn': 'kimi',
  'moonshotai': 'kimi',
  'moonshot': 'kimi',
  'zai-coding-cn': 'zhipu',
  'zai-coding': 'zhipu',
  'zai': 'zhipu',
  'minimax-cn': 'minimax',
  'minimax': 'minimax',
  'qianfan-token-plan': 'baidu',
  'qianfan': 'baidu',
  'volcengine': 'volcengine',
  'ark': 'volcengine',
  'xiaomi': 'xiaomi',
  'mimo': 'xiaomi',
  'qiniu': 'qiniu',
  'ctyun': 'tianyi',
};

const EXTRA_LABELS = {
  deepseek: 'DeepSeek（非本页订阅）',
};

function pad2(value) {
  return String(value).padStart(2, '0');
}

export function dateKey(date) {
  return `${date.getFullYear()}-${pad2(date.getMonth() + 1)}-${pad2(date.getDate())}`;
}

function addDays(date, days) {
  const next = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  next.setDate(next.getDate() + days);
  return next;
}

export function periodRange(period, now = new Date()) {
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  let from;
  if (period === 'day') {
    from = today;
  } else if (period === 'week') {
    const weekday = today.getDay() || 7;
    from = addDays(today, -(weekday - 1));
  } else if (period === 'month') {
    from = new Date(today.getFullYear(), today.getMonth(), 1);
  } else if (period === 'year') {
    from = new Date(today.getFullYear(), 0, 1);
  } else {
    throw new Error('period must be one of day, week, month, year');
  }
  return { from: dateKey(from), to: dateKey(today), fromDate: from, toDate: today };
}

function number(value) {
  const result = Number(value);
  return Number.isFinite(result) ? result : 0;
}

function emptyTotals() {
  return {
    inputTokens: 0,
    outputTokens: 0,
    cacheReadTokens: 0,
    cacheWriteTokens: 0,
    reasoningTokens: 0,
    calls: 0,
    cost: 0,
    tokens: 0,
  };
}

function addTotals(target, row, multiplier = 1) {
  target.inputTokens += number(row.inputTokens) * multiplier;
  target.outputTokens += number(row.outputTokens) * multiplier;
  target.cacheReadTokens += number(row.cacheReadTokens) * multiplier;
  target.cacheWriteTokens += number(row.cacheWriteTokens) * multiplier;
  target.reasoningTokens += number(row.reasoningTokens) * multiplier;
  target.calls += number(row.calls) * multiplier;
  target.cost += number(row.cost) * multiplier;
}

function finishTotals(target) {
  target.tokens = target.inputTokens + target.outputTokens + target.cacheReadTokens + target.cacheWriteTokens;
  return target;
}

function providerInfo(dshProvider) {
  const mapped = DSH_PROVIDER_MAP[dshProvider] || dshProvider;
  const known = PROVIDER_BY_ID[mapped];
  return {
    provider: mapped,
    providerLabel: known?.short || known?.label || EXTRA_LABELS[mapped] || mapped,
  };
}

export function ledgerPath(env = process.env) {
  const home = env.DSH_HOME && env.DSH_HOME.trim() ? env.DSH_HOME.trim() : join(homedir(), '.dsh');
  return join(home, 'dsh-usage', 'usage-ledger.json');
}

async function readLedger(env = process.env) {
  try {
    const raw = await readFile(ledgerPath(env), 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' && parsed.days && typeof parsed.days === 'object' ? parsed : { days: {} };
  } catch {
    return { days: {} };
  }
}

/**
 * Aggregate the local DSH ledger for calendar day/week/month/year.
 * @param {'day'|'week'|'month'|'year'} period
 * @param {{ now?: Date, env?: NodeJS.ProcessEnv }} [options]
 */
export async function localUsage(period, options = {}) {
  const now = options.now instanceof Date ? options.now : new Date();
  const range = periodRange(period, now);
  const ledger = await readLedger(options.env);
  const rows = new Map();
  const dayTotals = new Map();
  const dates = new Map();
  for (const day of Object.keys(ledger.days)) {
    if (day < range.from || day > range.to) continue;
    const providers = ledger.days[day];
    if (!providers || typeof providers !== 'object') continue;
    for (const [dshProvider, models] of Object.entries(providers)) {
      if (!models || typeof models !== 'object') continue;
      const info = providerInfo(dshProvider);
      for (const [model, row] of Object.entries(models)) {
        if (!row || typeof row !== 'object') continue;
        const key = `${info.provider}\u0000${model}`;
        const existing = rows.get(key) || {
          ...info,
          model,
          ...emptyTotals(),
          firstDate: day,
          lastDate: day,
        };
        addTotals(existing, row);
        existing.firstDate = existing.firstDate < day ? existing.firstDate : day;
        existing.lastDate = existing.lastDate > day ? existing.lastDate : day;
        rows.set(key, existing);
        const dayEntry = dayTotals.get(day) || emptyTotals();
        addTotals(dayEntry, row);
        dayTotals.set(day, dayEntry);
      }
    }
  }

  const allDates = [];
  for (let date = new Date(range.fromDate); date <= range.toDate; date = addDays(date, 1)) {
    allDates.push(dateKey(date));
  }
  const series = allDates.map((date) => {
    const totals = finishTotals(dayTotals.get(date) || emptyTotals());
    return { date, ...totals };
  });
  const totalRow = finishTotals(series.reduce((acc, day) => {
    acc.inputTokens += day.inputTokens;
    acc.outputTokens += day.outputTokens;
    acc.cacheReadTokens += day.cacheReadTokens;
    acc.cacheWriteTokens += day.cacheWriteTokens;
    acc.reasoningTokens += day.reasoningTokens;
    acc.calls += day.calls;
    acc.cost += day.cost;
    return acc;
  }, emptyTotals()));

  const details = [...rows.values()]
    .map((row) => {
      finishTotals(row);
      row.cost = Math.round(row.cost * 1e6) / 1e6;
      return row;
    })
    .sort((a, b) => b.tokens - a.tokens || a.providerLabel.localeCompare(b.providerLabel) || a.model.localeCompare(b.model));

  return {
    period,
    from: range.from,
    to: range.to,
    source: 'DSH 本机使用账本',
    totals: totalRow,
    providers: details,
    series,
  };
}
