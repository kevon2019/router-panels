import { execFile } from 'node:child_process';

const MAX_COMMAND_OUTPUT = 6000;
const MAX_COMMAND_BUFFER = 4 * 1024 * 1024;

function getInt(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) ? Math.trunc(number) : fallback;
}

function clip(text, limit) {
  const value = String(text ?? '');
  if (value.length <= limit) return { text: value, truncated: false };
  return { text: value.slice(0, limit), truncated: true };
}

function tailLines(text, count) {
  const lines = String(text ?? '').split(/\r?\n/);
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  const selected = lines.slice(-count);
  return { text: selected.join('\n'), truncated: lines.length > selected.length };
}

function run(file, args = [], options = {}) {
  const { timeout = 8000, maxBuffer = MAX_COMMAND_BUFFER, maxOutput = MAX_COMMAND_OUTPUT, signal } = options;
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        timeout,
        maxBuffer,
        env: { ...process.env, LC_ALL: 'C' },
        ...(signal ? { signal } : {}),
      },
      (error, stdout, stderr) => {
        const output = clip(stdout, maxOutput);
        const errorText = clip(stderr, 2000);
        const exitCode = error && typeof error.code === 'number' ? error.code : error ? null : 0;
        let errorMessage = null;
        if (error) {
          if (error.code === 'ENOENT') errorMessage = `命令不存在: ${file}`;
          else if (error.killed || error.name === 'AbortError') errorMessage = `命令超时或已中止 (${file})`;
          else errorMessage = error.message;
        }
        resolve({
          command: [file, ...args].join(' '),
          ok: !error,
          exit_code: exitCode,
          stdout: output.text,
          stdout_truncated: output.truncated,
          stderr: errorText.text,
          stderr_truncated: errorText.truncated,
          error: errorMessage,
        });
      },
    );
  });
}

export function createRouterTools(config) {
  void config;
  return [
    {
      name: 'router_status',
      description:
        '只读查看路由器系统状态：ubus system info、内存/Swap、磁盘、uptime、loadavg。用于判断内存、负载、磁盘或进程异常。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const signal = ctx?.signal;
        const commands = await Promise.all([
          run('ubus', ['call', 'system', 'info'], { timeout: 6000, signal }),
          run('free', ['-m'], { timeout: 6000, signal }),
          run('df', ['-h'], { timeout: 6000, signal }),
          run('uptime', [], { timeout: 6000, signal }),
          run('cat', ['/proc/loadavg'], { timeout: 6000, signal }),
        ]);
        return {
          read_only: true,
          note: '固定只读命令；不包含任何修改、重启或断网操作。',
          commands,
        };
      },
    },
    {
      name: 'router_network',
      description:
        '只读查看路由器网络状态：四个接口 ifstatus、IPv4 地址、路由、mwan3 策略、WiFi、监听端口。用于排查 WAN/LAN/WiFi/PPPoE 问题。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const signal = ctx?.signal;
        const commands = await Promise.all([
          run('ifstatus', ['Wan10010'], { timeout: 8000, signal }),
          run('ifstatus', ['Wan10086'], { timeout: 8000, signal }),
          run('ifstatus', ['Wan5G'], { timeout: 8000, signal }),
          run('ifstatus', ['lan'], { timeout: 8000, signal }),
          run('ip', ['-4', 'addr'], { timeout: 6000, signal }),
          run('ip', ['route'], { timeout: 6000, signal }),
          run('mwan3', ['status'], { timeout: 8000, signal }),
          run('iw', ['dev'], { timeout: 6000, signal }),
          run('netstat', ['-tlnp'], { timeout: 6000, signal }),
        ]);
        return {
          read_only: true,
          note: '固定只读命令；不会修改接口、路由或防火墙。',
          commands,
        };
      },
    },
    {
      name: 'router_logs',
      description:
        '只读查看路由器日志：system(logread)、dmesg 或 blackbox(/root/boot-logs/blackbox.log)。返回最后若干行，适合排查掉线、重启、内存与驱动问题。',
      parameters: {
        type: 'object',
        properties: {
          source: {
            type: 'string',
            description: '日志来源：system、dmesg 或 blackbox',
            enum: ['system', 'dmesg', 'blackbox'],
          },
          lines: {
            type: 'integer',
            description: '返回最后多少行，1-200，默认 80',
            minimum: 1,
            maximum: 200,
          },
        },
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const source = ['system', 'dmesg', 'blackbox'].includes(args.source) ? args.source : 'system';
        const lines = Math.max(1, Math.min(200, getInt(args.lines, 80)));
        const signal = ctx?.signal;
        if (source === 'blackbox') {
          const result = await run('tail', ['-n', String(lines), '/root/boot-logs/blackbox.log'], {
            timeout: 8000,
            signal,
          });
          return {
            read_only: true,
            source,
            lines,
            text: result.stdout,
            truncated: result.stdout_truncated,
            error: result.error,
          };
        }
        const file = source === 'dmesg' ? 'dmesg' : 'logread';
        const result = await run(file, [], { timeout: 10000, maxOutput: MAX_COMMAND_BUFFER, signal });
        const tail = tailLines(result.stdout, lines);
        return {
          read_only: true,
          source,
          lines,
          text: tail.text,
          truncated: tail.truncated || result.stdout_truncated,
          error: result.error,
        };
      },
    },
    {
      name: 'router_processes',
      description: '只读查看路由器进程列表（ps w），用于判断哪些进程占用 CPU、内存或是否存在异常进程。',
      parameters: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const result = await run('ps', ['w'], { timeout: 6000, signal: ctx?.signal });
        return { read_only: true, ...result };
      },
    },
    {
      name: 'router_services',
      description:
        '只读查看路由器 procd 服务状态（ubus call service list），可按名称过滤。用于查看服务是否运行、PID 与实例。',
      parameters: {
        type: 'object',
        properties: {
          name: {
            type: 'string',
            description: '可选，按服务名过滤（子串匹配）。例如 ai-panel、network、wan。',
          },
        },
        additionalProperties: false,
      },
      async execute(args, ctx) {
        const filter = args.name === undefined || args.name === null ? '' : String(args.name).trim();
        if (filter && !/^[A-Za-z0-9_.-]{1,80}$/.test(filter)) {
          throw new Error('name 只允许字母、数字、下划线、点和连字符');
        }
        const result = await run('ubus', ['call', 'service', 'list'], {
          timeout: 10000,
          maxOutput: MAX_COMMAND_BUFFER,
          signal: ctx?.signal,
        });
        let parsed;
        try {
          parsed = JSON.parse(result.stdout);
        } catch {
          return {
            read_only: true,
            error: result.error || 'ubus 输出不是合法 JSON',
            raw: result.stdout,
          };
        }
        const services = [];
        for (const [serviceName, info] of Object.entries(parsed || {})) {
          if (filter && !serviceName.includes(filter)) continue;
          const instanceSource =
            info && typeof info === 'object' && info.instances && typeof info.instances === 'object'
              ? info.instances
              : {};
          const instances = Object.entries(instanceSource).map(([instanceName, instance]) => ({
            name: instanceName,
            running: Boolean(instance?.running),
            pid: instance?.pid ?? null,
          }));
          services.push({
            name: serviceName,
            running: instances.some((item) => item.running),
            instances,
          });
        }
        services.sort((a, b) => a.name.localeCompare(b.name));
        const limit = 120;
        const visible = services.slice(0, limit);
        return {
          read_only: true,
          filter: filter || null,
          total_services: Object.keys(parsed || {}).length,
          matched_services: services.length,
          services: visible,
          truncated: services.length > visible.length,
          error: result.error,
        };
      },
    },
  ];
}
