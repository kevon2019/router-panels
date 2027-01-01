window.__ModuleLoader__.load({
  id: '@local/dsh-tokenplan',
  factory(require) {
    const React = require('react');
    const h = React.createElement;
    const { useCallback, useEffect, useState } = React;
    const API = 'api/dsh-tokenplan/';
    const PERIODS = [
      ['day', '今日'],
      ['week', '本周'],
      ['month', '本月'],
      ['year', '本年'],
    ];
    const STATUS = {
      ok: ['正常', 'success'],
      manual: ['手工额度', 'idle'],
      stale: ['使用上次结果', 'warn'],
      error: ['查询失败', 'error'],
      pending: ['等待刷新', 'idle'],
      unconfigured: ['未配置', 'idle'],
    };

    const CSS = `
.tp-root{max-width:1120px;margin:0 auto;padding:4px 2px 24px;color:var(--dsw-alias-label-primary);font-size:13px;line-height:1.55;box-sizing:border-box}
.tp-root *{box-sizing:border-box}
.tp-head{display:flex;align-items:flex-start;justify-content:space-between;gap:12px;flex-wrap:wrap;margin-bottom:12px}
.tp-title{font-size:20px;font-weight:650;margin:0}
.tp-sub{color:var(--dsw-alias-label-secondary);font-size:12px;margin-top:4px;max-width:760px}
.tp-actions{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.tp-btn{border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-primary);border-radius:7px;padding:6px 11px;font:inherit;cursor:pointer}
.tp-btn:hover{border-color:var(--dsw-alias-border-l2)}
.tp-btn.primary{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
.tp-btn.danger{color:var(--dsw-alias-state-error-primary)}
.tp-btn:disabled{opacity:.55;cursor:default}
.tp-card{border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);border-radius:11px;padding:12px}
.tp-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(290px,1fr));gap:10px}
.tp-card-head{display:flex;justify-content:space-between;align-items:flex-start;gap:8px;margin-bottom:10px}
.tp-name{font-size:14px;font-weight:600;line-height:1.35}
.tp-group{color:var(--dsw-alias-label-secondary);font-size:11px;margin-top:2px}
.tp-pill{font-size:11px;border-radius:999px;padding:2px 8px;white-space:nowrap;border:1px solid var(--dsw-alias-border-l1);color:var(--dsw-alias-label-secondary);background:var(--dsw-alias-bg-layer-2)}
.tp-pill.success{color:var(--dsw-alias-state-success-primary);border-color:var(--dsw-alias-state-success-primary)}
.tp-pill.warn{color:var(--dsw-alias-state-warn-primary);border-color:var(--dsw-alias-state-warn-primary)}
.tp-pill.error{color:var(--dsw-alias-state-error-primary);border-color:var(--dsw-alias-state-error-primary)}
.tp-pill.idle{color:var(--dsw-alias-state-idle-primary)}
.tp-numbers{display:grid;grid-template-columns:repeat(3,minmax(0,1fr));gap:8px;margin:8px 0}
.tp-num-box{background:var(--dsw-alias-bg-layer-2);border-radius:8px;padding:7px 8px;min-width:0}
.tp-num-label{font-size:11px;color:var(--dsw-alias-label-secondary)}
.tp-num-value{font-size:15px;font-weight:600;overflow-wrap:anywhere;font-variant-numeric:tabular-nums}
.tp-unit{font-size:11px;color:var(--dsw-alias-label-secondary);margin-left:3px;font-weight:400}
.tp-muted{color:var(--dsw-alias-label-secondary);font-size:11px}
.tp-small{font-size:12px}
.tp-error{color:var(--dsw-alias-state-error-primary);font-size:12px;margin-top:7px;overflow-wrap:anywhere}
.tp-window{margin-top:8px}
.tp-window-top{display:flex;justify-content:space-between;gap:8px;font-size:12px}
.tp-bar{height:6px;background:var(--dsw-alias-border-l1);border-radius:999px;overflow:hidden;margin-top:4px}
.tp-bar>span{display:block;height:100%;background:var(--dsw-alias-brand-primary);border-radius:999px}
.tp-meta{font-size:11px;color:var(--dsw-alias-label-secondary);margin-top:3px;overflow-wrap:anywhere}
.tp-card-foot{display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:11px}
.tp-link{color:var(--dsw-alias-brand-primary);text-decoration:none;font-size:12px}
.tp-link:hover{text-decoration:underline}
.tp-panel{margin:12px 0;border:1px solid var(--dsw-alias-brand-primary);background:var(--dsw-alias-bg-layer-1);border-radius:11px;padding:14px}
.tp-form-grid{display:grid;grid-template-columns:repeat(auto-fit,minmax(240px,1fr));gap:10px 14px;margin-top:10px}
.tp-field label{display:block;font-size:12px;font-weight:600;margin-bottom:4px}
.tp-input{width:100%;border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-base);color:var(--dsw-alias-label-primary);border-radius:7px;padding:6px 8px;font:inherit;font-size:12px}
.tp-input:focus{outline:2px solid var(--dsw-alias-brand-primary);outline-offset:-2px}
.tp-help{font-size:11px;color:var(--dsw-alias-label-secondary);margin-top:3px}
.tp-panel-actions{display:flex;gap:8px;align-items:center;flex-wrap:wrap;margin-top:12px}
.tp-section{margin-top:20px}
.tp-section-title{font-size:15px;font-weight:650;margin:0 0 8px}
.tp-tabs{display:flex;gap:6px;flex-wrap:wrap;margin:8px 0}
.tp-tab{border:1px solid var(--dsw-alias-border-l1);background:var(--dsw-alias-bg-layer-1);color:var(--dsw-alias-label-secondary);border-radius:999px;padding:4px 11px;font:inherit;font-size:12px;cursor:pointer}
.tp-tab.active{background:var(--dsw-alias-brand-primary);border-color:var(--dsw-alias-brand-primary);color:var(--dsw-alias-bg-base)}
.tp-summary{display:flex;gap:18px;flex-wrap:wrap;padding:10px 12px;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1);margin:8px 0}
.tp-summary-item{min-width:100px}
.tp-summary-value{font-size:18px;font-weight:650;font-variant-numeric:tabular-nums}
.tp-table-wrap{overflow:auto;border:1px solid var(--dsw-alias-border-l1);border-radius:10px;background:var(--dsw-alias-bg-layer-1)}
.tp-table{width:100%;border-collapse:collapse;font-size:12px;white-space:nowrap}
.tp-table th,.tp-table td{text-align:left;padding:7px 10px;border-bottom:1px solid var(--dsw-alias-border-l1)}
.tp-table th{color:var(--dsw-alias-label-secondary);font-weight:500;background:var(--dsw-alias-bg-layer-2)}
.tp-table tr:last-child td{border-bottom:0}
.tp-table td.num{text-align:right;font-variant-numeric:tabular-nums}
.tp-empty{padding:16px;text-align:center;color:var(--dsw-alias-label-secondary)}
.tp-note{margin-top:8px;color:var(--dsw-alias-label-secondary);font-size:11px}
.tp-error-box{border:1px solid var(--dsw-alias-state-error-primary);color:var(--dsw-alias-state-error-primary);border-radius:9px;padding:10px 12px;margin:8px 0}
.tp-success-box{border:1px solid var(--dsw-alias-state-success-primary);color:var(--dsw-alias-state-success-primary);border-radius:9px;padding:8px 10px;margin:8px 0;font-size:12px}
`;

    function fmt(value) {
      if (value === undefined || value === null || !Number.isFinite(Number(value))) return '—';
      return Number(value).toLocaleString('zh-CN', { maximumFractionDigits: 2 });
    }

    function compact(value) {
      if (!Number.isFinite(Number(value))) return '—';
      const n = Number(value);
      if (Math.abs(n) >= 1e9) return (n / 1e9).toFixed(2) + 'B';
      if (Math.abs(n) >= 1e6) return (n / 1e6).toFixed(2) + 'M';
      if (Math.abs(n) >= 1e3) return (n / 1e3).toFixed(1) + 'K';
      return String(Math.round(n));
    }

    function unitText(unit) {
      if (unit === 'credits') return 'Credits';
      if (unit === 'AFP') return 'AFP';
      if (unit === 'tokens') return 'Tokens';
      if (unit === 'CNY' || unit === 'USD') return unit;
      return unit || '';
    }

    function normalize(total, used, remaining) {
      let t = Number.isFinite(Number(total)) ? Number(total) : undefined;
      let u = Number.isFinite(Number(used)) ? Number(used) : undefined;
      let r = Number.isFinite(Number(remaining)) ? Number(remaining) : undefined;
      if (t !== undefined && u === undefined && r !== undefined) u = Math.max(t - r, 0);
      if (t !== undefined && r === undefined && u !== undefined) r = Math.max(t - u, 0);
      if (t === undefined && u !== undefined && r !== undefined) t = u + r;
      return { total: t, used: u, remaining: r };
    }

    function timeText(value) {
      if (!value) return '—';
      const date = new Date(value);
      if (Number.isNaN(date.getTime())) return String(value);
      return date.toLocaleString('zh-CN', { hour12: false });
    }

    async function api(path, options) {
      const response = await fetch(API + path, {
        ...(options || {}),
        headers: { Accept: 'application/json', ...(options && options.body ? { 'Content-Type': 'application/json' } : {}), ...(options && options.headers ? options.headers : {}) },
      });
      const text = await response.text();
      let data;
      try { data = text ? JSON.parse(text) : {}; } catch { throw new Error('接口返回了非 JSON 内容（HTTP ' + response.status + '）'); }
      if (!response.ok || data.ok === false) {
        const message = data?.error?.message || data?.error || ('HTTP ' + response.status);
        const error = new Error(String(message));
        error.status = response.status;
        error.code = data?.error?.code;
        throw error;
      }
      return data;
    }

    function StatusPill(props) {
      const pair = STATUS[props.status] || ['—', 'idle'];
      return h('span', { className: 'tp-pill ' + pair[1] }, pair[0]);
    }

    function QuotaNumbers(props) {
      const q = normalize(props.quota?.total, props.quota?.used, props.quota?.remaining);
      const unit = props.quota?.unit || 'credits';
      return h('div', { className: 'tp-numbers' },
        h('div', { className: 'tp-num-box' }, h('div', { className: 'tp-num-label' }, '总量'), h('div', { className: 'tp-num-value' }, fmt(q.total), h('span', { className: 'tp-unit' }, unitText(unit)))),
        h('div', { className: 'tp-num-box' }, h('div', { className: 'tp-num-label' }, '已用'), h('div', { className: 'tp-num-value' }, fmt(q.used), h('span', { className: 'tp-unit' }, unitText(unit)))),
        h('div', { className: 'tp-num-box' }, h('div', { className: 'tp-num-label' }, '剩余'), h('div', { className: 'tp-num-value' }, fmt(q.remaining), h('span', { className: 'tp-unit' }, unitText(unit)))),
      );
    }

    function WindowRow(props) {
      const w = props.window;
      const row = normalize(w.total, w.used, w.remaining);
      const percent = w.percent !== undefined ? w.percent : row.total && row.total > 0 && row.used !== undefined ? Math.min(100, Math.max(0, (row.used / row.total) * 100)) : undefined;
      return h('div', { className: 'tp-window' },
        h('div', { className: 'tp-window-top' },
          h('span', { className: 'tp-small' }, w.label || w.key),
          h('span', { className: 'tp-small' }, percent !== undefined ? (percent.toFixed(2) + '%') : '—'),
        ),
        h('div', { className: 'tp-bar', role: 'progressbar', 'aria-valuemin': 0, 'aria-valuemax': 100, 'aria-valuenow': percent === undefined ? 0 : Math.round(percent) }, h('span', { style: { width: (percent === undefined ? 0 : Math.min(100, percent)).toFixed(2) + '%' } })),
        h('div', { className: 'tp-meta' },
          '已用 ' + fmt(row.used) + ' / 总量 ' + fmt(row.total) + (row.remaining !== undefined ? ' · 剩余 ' + fmt(row.remaining) : '') + (w.resetAt ? ' · 重置 ' + timeText(w.resetAt) : ''),
        ),
      );
    }

    function ProviderCard(props) {
      const p = props.provider;
      const q = p.quota;
      const windows = Array.isArray(p.windows) ? p.windows : [];
      return h('div', { className: 'tp-card' },
        h('div', { className: 'tp-card-head' },
          h('div', null, h('div', { className: 'tp-name' }, p.label), h('div', { className: 'tp-group' }, p.group || p.id)),
          h(StatusPill, { status: p.status }),
        ),
        q ? h(QuotaNumbers, { quota: q }) : h('div', { className: 'tp-muted' }, p.quotaApi ? (p.configured ? '尚未取得额度数据' : '配置凭据后查询') : '使用手工额度或本机用量'),
        p.planName ? h('div', { className: 'tp-small' }, '套餐：' + p.planName) : null,
        windows.map((w, index) => h(WindowRow, { key: (w.key || 'w') + '-' + index, window: w })),
        p.error ? h('div', { className: 'tp-error' }, '查询失败：' + p.error.message) : null,
        Object.keys(p.details || {}).length > 0 ? h('div', { className: 'tp-meta', style: { marginTop: '8px' } },
          Object.entries(p.details || {}).slice(0, 5).map(([key, value]) => key + '：' + String(value)).join(' · ')
        ) : null,
        p.modelBaseUrl ? h('div', { className: 'tp-meta', style: { marginTop: '6px' } }, '模型 API：' + p.modelBaseUrl) : null,
        p.updatedAt ? h('div', { className: 'tp-meta' }, '更新：' + timeText(p.updatedAt) + (p.lastAttemptAt && p.lastAttemptAt > p.updatedAt ? ' · 最近尝试：' + timeText(p.lastAttemptAt) : '')) : null,
        h('div', { className: 'tp-card-foot' },
          h('span', { className: 'tp-muted' }, p.configured ? '凭据已保存' : '未保存凭据'),
          h('div', { style: { display: 'flex', gap: '8px', alignItems: 'center' } },
            p.docsUrl ? h('a', { className: 'tp-link', href: p.docsUrl, target: '_blank', rel: 'noopener noreferrer' }, '接口说明') : null,
            h('button', { type: 'button', className: 'tp-btn', onClick: () => props.onConfigure(p.id) }, '配置'),
          ),
        ),
      );
    }

    function ConfigPanel(props) {
      const p = props.provider;
      const [values, setValues] = useState(() => {
        const initial = {};
        for (const field of p.fields || []) initial[field.key] = '';
        return initial;
      });
      const [manual, setManual] = useState(() => ({
        total: p.manual?.total !== undefined ? String(p.manual.total) : '',
        used: p.manual?.used !== undefined ? String(p.manual.used) : '',
        remaining: p.manual?.remaining !== undefined ? String(p.manual.remaining) : '',
        unit: p.manual?.unit || p.manualUnit || '',
        resetAt: p.manual?.resetAt || '',
      }));
      const [saving, setSaving] = useState(false);
      const [message, setMessage] = useState('');
      const [error, setError] = useState('');

      const updateValue = (key, value) => setValues((previous) => ({ ...previous, [key]: value }));
      const updateManual = (key, value) => setManual((previous) => ({ ...previous, [key]: value }));

      const save = async (clearCredentials) => {
        setSaving(true); setMessage(''); setError('');
        try {
          const credentials = {};
          for (const field of p.fields || []) {
            const value = (values[field.key] || '').trim();
            if (value !== '') credentials[field.key] = value;
          }
          const body = { providerId: p.id, manual };
          if (clearCredentials === true) body.clearCredentials = true;
          else if (Object.keys(credentials).length > 0) body.credentials = credentials;
          const overview = await api('config', { method: 'POST', body: JSON.stringify(body) });
          props.onSaved(overview, clearCredentials === true ? '凭据已清除' : '已保存并刷新');
        } catch (err) {
          setError(err.message || String(err));
        } finally {
          setSaving(false);
        }
      };

      const manualHint = p.id === 'qiniu'
        ? '七牛额度接口只返回 Token 用量；填写“总量”后会用本自然月用量计算剩余。'
        : p.quotaApi
          ? '接口查不到时可在这里手工填写；手工值仅在接口没有结果时作为兜底显示。'
          : '该服务商暂无公开额度 API，请手工填写订阅额度。';

      return h('div', { className: 'tp-panel' },
        h('div', { style: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '12px' } },
          h('div', null,
            h('div', { className: 'tp-name' }, p.label + ' · 配置'),
            h('div', { className: 'tp-help' }, p.permission),
            h('div', { className: 'tp-help' }, p.quotaNote),
          ),
          h('button', { type: 'button', className: 'tp-btn', onClick: props.onClose }, '收起'),
        ),
        p.configured ? h('div', { className: 'tp-help', style: { marginTop: '8px' } }, '凭据已保存；留空的字段会保留现有值。') : null,
        h('div', { className: 'tp-form-grid' },
          (p.fields || []).map((field) => h('div', { className: 'tp-field', key: field.key },
            h('label', null, field.label + (field.required ? ' *' : '')),
            h('input', {
              className: 'tp-input',
              type: field.secret ? 'password' : 'text',
              autoComplete: 'off',
              value: values[field.key] || '',
              placeholder: field.placeholder || field.default || '',
              onChange: (event) => updateValue(field.key, event.target.value),
            }),
            field.help ? h('div', { className: 'tp-help' }, field.help) : null,
          )),
        ),
        h('div', { className: 'tp-section', style: { marginTop: '14px' } },
          h('div', { className: 'tp-small', style: { fontWeight: 600, marginBottom: '6px' } }, '手工额度兜底'),
          h('div', { className: 'tp-help', style: { marginBottom: '8px' } }, manualHint),
          h('div', { className: 'tp-form-grid' },
            [['total', '总量'], ['used', '已用'], ['remaining', '剩余']].map(([key, label]) => h('div', { className: 'tp-field', key },
              h('label', null, label),
              h('input', { className: 'tp-input', type: 'number', min: '0', step: 'any', inputMode: 'decimal', value: manual[key], onChange: (event) => updateManual(key, event.target.value) }),
            )),
            h('div', { className: 'tp-field' }, h('label', null, '单位'), h('input', { className: 'tp-input', value: manual.unit, placeholder: p.manualUnit || 'credits', onChange: (event) => updateManual('unit', event.target.value) })),
            h('div', { className: 'tp-field' }, h('label', null, '重置时间（可选）'), h('input', { className: 'tp-input', type: 'datetime-local', value: manual.resetAt, onChange: (event) => updateManual('resetAt', event.target.value) })),
          ),
        ),
        error ? h('div', { className: 'tp-error-box' }, error) : null,
        message ? h('div', { className: 'tp-success-box' }, message) : null,
        h('div', { className: 'tp-panel-actions' },
          h('button', { type: 'button', className: 'tp-btn primary', disabled: saving, onClick: () => save(false) }, saving ? '保存中…' : '保存并刷新'),
          p.configured ? h('button', { type: 'button', className: 'tp-btn danger', disabled: saving, onClick: () => save(true) }, '清除凭据') : null,
        ),
      );
    }

    function UsageTable(props) {
      const usage = props.usage;
      if (!usage) return h('div', { className: 'tp-empty' }, '加载用量明细…');
      const rows = Array.isArray(usage.providers) ? usage.providers : [];
      const totals = usage.totals || {};
      return h('div', null,
        h('div', { className: 'tp-summary' },
          h('div', { className: 'tp-summary-item' }, h('div', { className: 'tp-num-label' }, '总 Tokens'), h('div', { className: 'tp-summary-value' }, compact(totals.tokens))),
          h('div', { className: 'tp-summary-item' }, h('div', { className: 'tp-num-label' }, '调用次数'), h('div', { className: 'tp-summary-value' }, fmt(totals.calls))),
          h('div', { className: 'tp-summary-item' }, h('div', { className: 'tp-num-label' }, '估算费用'), h('div', { className: 'tp-summary-value' }, fmt(totals.cost))),
          h('div', { className: 'tp-summary-item' }, h('div', { className: 'tp-num-label' }, '区间'), h('div', { className: 'tp-small', style: { marginTop: '8px' } }, usage.from + ' ~ ' + usage.to)),
        ),
        rows.length === 0 ? h('div', { className: 'tp-empty' }, '该区间没有本机 DSH 用量记录') : h('div', { className: 'tp-table-wrap' },
          h('table', { className: 'tp-table' },
            h('thead', null, h('tr', null,
              h('th', null, '服务商'), h('th', null, '模型'),
              h('th', { className: 'num' }, '输入'), h('th', { className: 'num' }, '输出'),
              h('th', { className: 'num' }, '缓存读'), h('th', { className: 'num' }, '调用'),
              h('th', { className: 'num' }, '费用'),
            )),
            h('tbody', null, rows.map((row, index) => h('tr', { key: row.provider + ':' + row.model + ':' + index },
              h('td', null, row.providerLabel || row.provider),
              h('td', null, row.model),
              h('td', { className: 'num' }, compact(row.inputTokens)),
              h('td', { className: 'num' }, compact(row.outputTokens)),
              h('td', { className: 'num' }, compact(row.cacheReadTokens)),
              h('td', { className: 'num' }, fmt(row.calls)),
              h('td', { className: 'num' }, fmt(row.cost)),
            ))),
          ),
        ),
        h('div', { className: 'tp-note' }, '来源：' + (usage.source || '本机 DSH 使用账本') + '；表内按服务商与模型汇总，日期按本机本地时间。'),
      );
    }

    function TokenPlanPage() {
      const [overview, setOverview] = useState(null);
      const [loading, setLoading] = useState(true);
      const [error, setError] = useState('');
      const [selected, setSelected] = useState('');
      const [formVersion, setFormVersion] = useState(0);
      const [period, setPeriod] = useState('day');
      const [usage, setUsage] = useState(null);
      const [usageLoading, setUsageLoading] = useState(false);
      const [usageError, setUsageError] = useState('');
      const [refreshing, setRefreshing] = useState(false);
      const [resetting, setResetting] = useState(false);
      const [savedNote, setSavedNote] = useState('');

      const loadOverview = useCallback(async () => {
        setError('');
        try {
          const data = await api('overview');
          setOverview(data);
          setSelected((current) => current && data.providers?.some((p) => p.id === current) ? current : '');
        } catch (err) {
          setError(err.message || String(err));
        } finally {
          setLoading(false);
        }
      }, []);

      useEffect(() => { void loadOverview(); }, [loadOverview]);

      useEffect(() => {
        let cancelled = false;
        setUsageLoading(true); setUsageError('');
        api('usage?period=' + encodeURIComponent(period)).then((data) => {
          if (!cancelled) setUsage(data);
        }).catch((err) => {
          if (!cancelled) setUsageError(err.message || String(err));
        }).finally(() => {
          if (!cancelled) setUsageLoading(false);
        });
        return () => { cancelled = true; };
      }, [period]);

      const refresh = async () => {
        setRefreshing(true); setError(''); setSavedNote('');
        try {
          const data = await api('refresh', { method: 'POST', body: JSON.stringify({}) });
          setOverview(data);
        } catch (err) {
          setError(err.message || String(err));
        } finally {
          setRefreshing(false);
        }
      };

      const resetStats = async () => {
        if (typeof window !== 'undefined' && !window.confirm('确定重置额度统计吗？将清空所有服务商的额度快照和手工额度，凭据保留；本机 DSH 用量不受影响，需在使用统计插件中单独清理。')) return;
        setResetting(true); setError(''); setSavedNote('');
        try {
          const data = await api('reset', { method: 'POST', body: JSON.stringify({}) });
          setOverview(data);
          setSavedNote('额度统计已重置');
          setFormVersion((value) => value + 1);
        } catch (err) {
          setError(err.message || String(err));
        } finally {
          setResetting(false);
        }
      };

      const onSaved = (data, message) => {
        setOverview(data);
        setSavedNote(message || '已保存');
        setFormVersion((value) => value + 1);
      };

      const providers = overview?.providers || [];
      const selectedProvider = providers.find((provider) => provider.id === selected);

      return h('div', { className: 'tp-root' },
        h('style', null, CSS),
        h('div', { className: 'tp-head' },
          h('div', null,
            h('h2', { className: 'tp-title' }, 'Token Plan 订阅'),
            h('div', { className: 'tp-sub' }, '国内常见 10 家 Token Plan 的订阅总额、已用与剩余额度，以及本机 DSH 的日/周/月/年用量明细。额度来自服务商官方接口；模型 API Base URL 只记录展示，不用于额度查询。'),
          ),
          h('div', { className: 'tp-actions' },
            overview?.updatedAt ? h('span', { className: 'tp-muted' }, '上次刷新：' + timeText(overview.updatedAt)) : null,
            h('button', { type: 'button', className: 'tp-btn primary', disabled: refreshing || loading, onClick: refresh }, refreshing ? '刷新中…' : '立即刷新'),
            h('button', {
              type: 'button',
              className: 'tp-btn danger',
              disabled: resetting || refreshing || loading,
              title: '清空所有服务商的额度快照和手工额度；凭据保留。本机 DSH 用量需在使用统计插件中单独清理。',
              onClick: resetStats,
            }, resetting ? '重置中…' : '重置额度统计'),
          ),
        ),
        error ? h('div', { className: 'tp-error-box' }, error) : null,
        savedNote ? h('div', { className: 'tp-success-box' }, savedNote) : null,
        loading ? h('div', { className: 'tp-empty' }, '加载订阅额度…') : null,
        !loading && providers.length > 0 ? h('div', { className: 'tp-grid' }, providers.map((provider) => h(ProviderCard, { key: provider.id, provider, onConfigure: (id) => { setSelected(id); setSavedNote(''); } }))) : null,
        selectedProvider ? h(ConfigPanel, {
          key: selectedProvider.id + ':' + formVersion + ':' + (overview?.generatedAt || 0),
          provider: selectedProvider,
          onClose: () => setSelected(''),
          onSaved,
        }) : null,
        h('div', { className: 'tp-section' },
          h('h3', { className: 'tp-section-title' }, '本机 DSH 用量明细'),
          h('div', { className: 'tp-help' }, '按服务商/模型统计本机 DSH 账本；服务商额度窗口见上方卡片。切换日/周/月/年维度：'),
          h('div', { className: 'tp-tabs', role: 'tablist', 'aria-label': '用量周期' }, PERIODS.map(([key, label]) => h('button', {
            key,
            type: 'button',
            role: 'tab',
            'aria-selected': period === key ? 'true' : 'false',
            className: 'tp-tab' + (period === key ? ' active' : ''),
            onClick: () => setPeriod(key),
          }, label))),
          usageError ? h('div', { className: 'tp-error-box' }, '用量加载失败：' + usageError) : null,
          usageLoading ? h('div', { className: 'tp-empty' }, '加载用量明细…') : h(UsageTable, { usage }),
          h('div', { className: 'tp-note' }, '手工额度优先在接口不可用时作为兜底；接口数据与手工数据不会相加。'),
        ),
      );
    }

    function serviceOf(ctx) {
      try {
        const service = typeof ctx.get === 'function' ? ctx.get('webUiExtensions') : undefined;
        return service && typeof service.registerPage === 'function' ? service : undefined;
      } catch {
        return undefined;
      }
    }

    function installPage(ctx, page) {
      let disposed = false;
      let current = '';
      let dispose;
      const register = (mode) => {
        if (mode === 'integrated') {
          const service = serviceOf(ctx);
          if (!service) return undefined;
          return service.registerPage(page);
        }
        return ctx.slots.register({
          name: 'settings.section',
          id: page.key,
          order: page.order,
          label: page.label,
          locale: page.locale,
          inject: page.inject,
        }, page.component);
      };
      const reconcile = () => {
        if (disposed) return;
        const next = serviceOf(ctx) ? 'integrated' : 'legacy';
        if (current === next) return;
        try {
          dispose?.();
        } catch {}
        dispose = undefined;
        try {
          dispose = register(next);
          current = next;
        } catch (error) {
          current = '';
          try { console.warn('[dsh-tokenplan] page registration failed:', error); } catch {}
        }
      };
      const off = typeof ctx.on === 'function' ? ctx.on('slots/changed', reconcile) : undefined;
      reconcile();
      return () => {
        disposed = true;
        try { off?.(); } catch {}
        try { dispose?.(); } catch {}
      };
    }

    return {
      inject: ['slots', 'locale'],
      apply(ctx) {
        const page = {
          key: 'dsh-tokenplan',
          order: 152,
          locale: 'zh-CN',
          label: () => 'Token Plan 订阅',
          inject: () => ({}),
          component: TokenPlanPage,
        };
        ctx.effect(() => installPage(ctx, page), 'dsh-tokenplan: settings page');
      },
    };
  },
});
