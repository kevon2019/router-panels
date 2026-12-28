import fs from 'node:fs';
import path from 'node:path';

// 只读工具：不改动任何状态
const READ_ONLY = new Set([
  'web_search', 'web_fetch', 'list_files', 'read_file',
  'router_status', 'router_network', 'router_logs',
  'router_processes', 'router_services',
]);

// 写类工具：改动工作区文件
const WRITE = new Set(['write_file', 'delete_file']);

// 硬禁止：命中即拒绝，任何模式都不可放开
const HARD_DENY = [
  /\breboot\b/i, /\bpoweroff\b/i, /\bhalt\b/i,
  /\bifdown\b/i, /\bkillall\s+pppd\b/i,
  /\bmwan3\s+(stop|restart)\b/i,
  /\bwifi\s+(down|reload)\b/i,
  /sysrq-trigger/i,
];

// 智能审核：写这些目标需要人工确认（当前无交互面板，按拒绝处理）
const SENSITIVE_PATH = [
  /(^|\/)config\.json$/i,
  /LOGIN_PASSWORD/i,
  /panel\.db/i,
  /(^|\/)\.ssh(\/|$)/,
  /(^|\/)crontab/i,
  /^\/etc\//i,
  /^\/mnt\/data\/ai-panel\/bin\//i,
  /(^|\/)init\.d(\/|$)/i,
];

export const APPROVAL_MODES = [
  { id: 'auto', name: '自动审批', desc: '所有工具自动放行，只记审计（硬禁名单除外）' },
  { id: 'smart', name: '智能审核', desc: '只读放行；写工作区普通文件放行；敏感路径与第三方工具拒绝' },
  { id: 'strict', name: '有限审批', desc: '仅允许只读工具；写文件、MCP 工具全部拒绝' },
];

export const MODE_IDS = APPROVAL_MODES.map((m) => m.id);

export function normalizeMode(value) {
  const id = String(value || '').trim();
  return MODE_IDS.includes(id) ? id : 'auto';
}

export function modeForWorkspace(config, workspaceId) {
  const cfg = config.approval || {};
  const map = cfg.byWorkspace && typeof cfg.byWorkspace === 'object' ? cfg.byWorkspace : {};
  const key = String(workspaceId || '').trim();
  if (key && typeof map[key] === 'string') return normalizeMode(map[key]);
  return normalizeMode(cfg.mode);
}

export function classifyTool(name) {
  if (READ_ONLY.has(name)) return 'read';
  if (WRITE.has(name)) return 'write';
  return 'unknown';
}

export function evaluateToolCall({ name, args, config, workspaceId }) {
  const cfg = config.approval || {};
  const mode = modeForWorkspace(config, workspaceId);
  const tier = classifyTool(name);

  // 硬禁止：只读工具跑固定命令，参数里出现禁词不执行，跳过扫描
  if (tier !== 'read') {
    const scanTarget = tier === 'write'
      ? `${args?.path ?? ''} ${args?.name ?? ''}`
      : JSON.stringify(args ?? {});
    for (const re of HARD_DENY) {
      if (re.test(scanTarget)) {
        return { decision: 'deny', tier, rule: 'hard-deny', reason: `参数命中禁止模式 ${re}，已拒绝` };
      }
    }
  }

  if (tier === 'read') {
    return { decision: 'allow', tier, rule: 'read-only', reason: '只读工具自动放行' };
  }

  if (mode === 'auto') {
    return { decision: 'allow', tier, rule: `auto-${tier}`, reason: '自动审批：放行' };
  }

  if (mode === 'smart') {
    if (tier === 'write') {
      const target = String(args?.path ?? args?.name ?? '');
      for (const re of SENSITIVE_PATH) {
        if (re.test(target)) {
          return { decision: 'deny', tier, rule: 'smart-sensitive', reason: `智能审核：${target} 属于敏感目标，需要人工确认，已拒绝` };
        }
      }
      return { decision: 'allow', tier, rule: 'smart-write', reason: '智能审核：工作区普通文件，放行' };
    }
    return { decision: 'deny', tier, rule: 'smart-unknown', reason: `智能审核：${name} 是第三方工具，需要人工确认，已拒绝` };
  }

  // strict（有限审批）：只读已放行，这里只剩写操作与未知工具
  const fallback = cfg.onAsk === 'allow' ? 'allow' : 'deny';
  return {
    decision: fallback,
    tier,
    rule: 'strict',
    reason: `有限审批：${name} 需要确认，当前策略 ${fallback}`,
  };
}

export function auditToolCall({ name, args, verdict, session, config }) {
  const cfg = config.approval || {};
  if (cfg.audit === false) return;
  const file = cfg.auditLog || path.join(config.logDir || '/tmp', 'approval.log');
  let brief;
  try {
    brief = JSON.stringify(args ?? {});
  } catch {
    brief = '{}';
  }
  if (brief.length > 400) brief = `${brief.slice(0, 400)}...`;
  const line = JSON.stringify({
    at: new Date().toISOString(),
    session: session?.id || null,
    tool: name,
    mode: modeForWorkspace(config, session && session.workspace_id),
    workspace: (session && session.workspace_id) || null,
    decision: verdict.decision,
    rule: verdict.rule,
    tier: verdict.tier,
    args: brief,
  });
  try {
    fs.appendFileSync(file, `${line}\n`, 'utf8');
  } catch {
    // 审计写失败不影响主流程
  }
}
