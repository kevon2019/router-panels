import crypto from 'node:crypto';
import fs from 'node:fs';
import { sseSend } from './http-utils.js';
import { streamChat } from './provider-client.js';
import { workspaceRootFor } from './workspaces.js';
import { findUpload, TEXT_EXT, IMAGE_EXT, OFFICE_EXT } from './attachments.js';
import { extractOfficeText } from './office.js';
import { evaluateToolCall, auditToolCall } from './policy.js';

const MAX_TOOL_RESULT_CHARS = 30000;

export function estimateTokens(value) {
  const text = typeof value === 'string' ? value : JSON.stringify(value ?? '');
  if (!text) return 0;
  let ascii = 0;
  let nonAscii = 0;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) < 128) ascii += 1;
    else nonAscii += 1;
  }
  return Math.ceil(ascii / 4 + nonAscii * 1.4);
}

async function attachmentParts(message, workspaceDir) {
  const atts = Array.isArray(message.meta?.attachments) ? message.meta.attachments : [];
  if (!atts.length || !workspaceDir) return null;
  const parts = [];
  for (const att of atts) {
    const found = await findUpload(workspaceDir, att.id);
    if (!found) continue;
    if (IMAGE_EXT.has(found.ext) && found.size <= 4 * 1024 * 1024) {
      const b64 = fs.readFileSync(found.path).toString('base64');
      const mime = found.ext === '.jpg' || found.ext === '.jpeg' ? 'image/jpeg'
        : found.ext === '.gif' ? 'image/gif' : found.ext === '.webp' ? 'image/webp' : 'image/png';
      parts.push({ type: 'image_url', image_url: { url: `data:${mime};base64,${b64}` } });
    } else if (OFFICE_EXT.has(found.ext) && found.size <= 10 * 1024 * 1024) {
      let extracted = null;
      try {
        extracted = extractOfficeText(fs.readFileSync(found.path), found.ext);
      } catch {
        extracted = null;
      }
      if (extracted) {
        parts.push({ type: 'text', text: `【附件 ${found.name}】\n${extracted.slice(0, 20000)}` });
      } else {
        parts.push({ type: 'text', text: `【附件 ${found.name}】(${found.size} 字节，抽取失败或为空)` });
      }
    } else if (TEXT_EXT.has(found.ext) && found.size <= 2 * 1024 * 1024) {
      const text = fs.readFileSync(found.path, 'utf8').slice(0, 20000);
      parts.push({ type: 'text', text: `【附件 ${found.name}】\n${text}` });
    } else {
      parts.push({ type: 'text', text: `【附件 ${found.name}】(${found.size} 字节，二进制类型，内容未内联)` });
    }
  }
  return parts.length ? parts : null;
}

function toProviderMessage(message) {
  if (message.role === 'user') {
    if (Array.isArray(message._att) && message._att.length) {
      const text = message.content || '';
      return { role: 'user', content: text ? [{ type: 'text', text }, ...message._att] : message._att };
    }
    return { role: 'user', content: message.content || '' };
  }
  if (message.role === 'assistant') {
    const base = { role: 'assistant', content: message.content || '' };
    if (Array.isArray(message.tool_calls) && message.tool_calls.length > 0) {
      base.content = message.content || null;
      base.tool_calls = message.tool_calls;
    }
    return base;
  }
  if (message.role === 'tool') {
    return {
      role: 'tool',
      tool_call_id: message.tool_call_id || '',
      name: message.name || undefined,
      content: message.content || '',
    };
  }
  return null;
}

function estimateMessages(messages) {
  return messages.reduce((sum, message) => sum + estimateTokens(message), 0);
}

export function buildContext({ config, session, messages, provider, tools }) {
  const systemMessages = session.system_prompt
    ? [{ role: 'system', content: session.system_prompt }]
    : [];
  const history = messages.map(toProviderMessage).filter(Boolean);
  const toolsTokens = Array.isArray(tools) && tools.length ? estimateTokens(tools) : 0;
  const contextWindow = Number(provider.context_window) || config.defaultContextWindow;
  const maxOutput = Number(provider.max_tokens) || config.defaultMaxTokens;
  const limit = Math.max(1000, contextWindow - maxOutput - 1024);

  let keepFrom = 0;
  const firstUser = history.findIndex((message) => message.role === 'user');
  if (firstUser > 0) keepFrom = firstUser;
  let payload = [...systemMessages, ...history.slice(keepFrom)];
  let estimated = estimateMessages(payload) + toolsTokens;

  while (estimated > limit) {
    let nextUser = -1;
    for (let i = keepFrom + 1; i < history.length; i += 1) {
      if (history[i].role === 'user') {
        nextUser = i;
        break;
      }
    }
    if (nextUser === -1) break;
    keepFrom = nextUser;
    payload = [...systemMessages, ...history.slice(keepFrom)];
    estimated = estimateMessages(payload) + toolsTokens;
  }

  return {
    messages: payload,
    trimmed: keepFrom > 0,
    estimatedTokens: estimated,
    contextWindow,
    maxOutput,
    limit,
    toolsTokens,
  };
}

export function builtinToolDefinitions(builtinTools) {
  return builtinTools.map((tool) => ({
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters,
    },
  }));
}

function stringifyToolResult(value) {
  if (typeof value === 'string') return value;
  if (value === undefined) return '';
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function truncateToolResult(text) {
  const value = String(text ?? '');
  if (value.length <= MAX_TOOL_RESULT_CHARS) return value;
  return `${value.slice(0, MAX_TOOL_RESULT_CHARS)}\n...[工具结果已截断]`;
}

function timeoutRace(promise, ms, signal) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(Object.assign(new Error('工具调用已取消'), { name: 'AbortError' }));
      return;
    }
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      reject(new Error('工具调用超时'));
    }, ms);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(Object.assign(new Error('工具调用已取消'), { name: 'AbortError' }));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    Promise.resolve(promise).then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        reject(error);
      },
    );
  });
}

async function executeTool({ name, args, tools, builtinTools, mcpManager, allowedNames, signal, config, workspaceDir }) {
  if (!allowedNames.has(name)) throw new Error(`当前任务未启用工具 ${name}`);
  const builtin = builtinTools.find((tool) => tool.name === name);
  if (builtin) {
    return timeoutRace(builtin.execute(args, { signal, config, workspaceDir }), config.toolTimeoutMs, signal);
  }
  if (mcpManager) {
    return timeoutRace(mcpManager.callTool(name, args), config.toolTimeoutMs, signal);
  }
  throw new Error(`未知工具: ${name}`);
}

function parseToolArguments(raw) {
  if (raw === undefined || raw === null || raw === '') return {};
  if (typeof raw === 'object') return raw;
  const parsed = JSON.parse(String(raw));
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('工具参数必须是 JSON 对象');
  }
  return parsed;
}

export async function runAgentTurn({
  config,
  store,
  mcpManager,
  builtinTools,
  session,
  res,
  signal,
  logger = () => {},
}) {
  const provider = store.getProvider(session.provider_id);
  if (!provider) throw new Error('任务没有可用的模型供应商');
  if (!session.model) throw new Error('任务没有选择模型');

  // 本会话绑定的工作区根（沙箱）
  const workspaceDir = workspaceRootFor(config, session.workspace_id);

  const builtinDefs = builtinToolDefinitions(builtinTools);
  const mcpDefs = session.tools_enabled && mcpManager ? mcpManager.toolDefinitions() : [];
  const tools = session.tools_enabled ? [...builtinDefs, ...mcpDefs] : [];
  const toolNames = new Set(tools.map((tool) => tool.function.name));
  const history = store.listMessages(session.id);
  for (const m of history) {
    if (m.role === 'user' && Array.isArray(m.meta?.attachments) && m.meta.attachments.length) {
      m._att = await attachmentParts(m, workspaceDir);
    }
  }
  const context = buildContext({ config, session, messages: history, provider, tools });

  sseSend(res, {
    type: 'context',
    trimmed: context.trimmed,
    estimatedTokens: context.estimatedTokens,
    contextWindow: context.contextWindow,
    tools: toolNames.size,
  });

  let loopMessages = context.messages;
  let continueCount = 0;
  const maxIterations = Math.max(1, Number(config.maxToolIterations) || 8);

  for (let iteration = 0; iteration < maxIterations; iteration += 1) {
    if (signal?.aborted) return;
    const assistantId = crypto.randomUUID();
    sseSend(res, { type: 'assistant_start', id: assistantId });

    let result;
    try {
      result = await streamChat({
        provider,
        model: session.model,
        messages: loopMessages,
        tools,
        signal,
        timeoutMs: config.providerRequestTimeoutMs,
        onDelta: (content) => sseSend(res, { type: 'delta', content }),
        onReasoning: (content) => sseSend(res, { type: 'reasoning', content }),
      });
    } catch (error) {
      const partial = error?.partial;
      if (partial && (partial.content || partial.reasoning)) {
        store.addMessage(session.id, {
          id: assistantId,
          role: 'assistant',
          content: partial.content || '',
          meta: {
            reasoning: partial.reasoning || '',
            provider_id: provider.id,
            model: session.model,
            finish_reason: partial.finishReason || null,
            error: error.message,
          },
        });
      }
      if (signal?.aborted || error?.name === 'AbortError') {
        logger('chat aborted');
        return;
      }
      logger(`provider error: ${error?.message || error}`);
      sseSend(res, { type: 'error', message: `模型请求失败：${error?.message || '未知错误'}` });
      return;
    }

    const hasToolCalls = Array.isArray(result.toolCalls) && result.toolCalls.length > 0;
    const meta = {
      provider_id: provider.id,
      model: session.model,
      finish_reason: result.finishReason || null,
      usage: result.usage || null,
    };
    if (result.reasoning) meta.reasoning = result.reasoning;

    // 输出被 max_tokens 截断但已有内容：不要把半句话当结论，先存半段再续写。
    if (!hasToolCalls && result.finishReason === 'length'
        && String(result.content || '').trim() && continueCount < 3) {
      continueCount += 1;
      const maxOut = Number(provider.max_tokens) || config.defaultMaxTokens;
      logger(`output truncated (length), max_tokens=${maxOut}, continue #${continueCount}`);
      // 先把这一半存下来，否则界面上有、库里丢
      store.addMessage(session.id, {
        id: assistantId,
        role: 'assistant',
        content: result.content || '',
        meta: { ...meta, truncated: true },
      });
      sseSend(res, { type: 'assistant_saved', id: assistantId });
      sseSend(res, { type: 'notice', message: `输出达到上限（${maxOut} tokens），自动续写第 ${continueCount} 段…` });
      loopMessages = [
        ...loopMessages,
        { role: 'assistant', content: result.content || '' },
        { role: 'user', content: '请从上次中断处继续写，不要重复已经输出的内容。' },
      ];
      continue;
    }

    // 空回复：内容为空且没有工具调用。最常见原因是输出被 max_tokens 截断，
    // 此时原来的代码会存一条空消息并 done，界面只剩空白气泡，看不出原因。
    if (!hasToolCalls && !String(result.content || '').trim()) {
      const fr = result.finishReason || 'unknown';
      const maxOut = Number(provider.max_tokens) || config.defaultMaxTokens;
      const hint = fr === 'length'
        ? `模型输出被上限截断（finish_reason=length，最大输出 ${maxOut} tokens），内容为空。请到「模型供应商」把最大输出调大，或把任务拆小后再试。`
        : `模型没有返回任何内容（finish_reason=${fr}）。可以重试、换个模型，或检查供应商额度。`;
      logger(`empty reply: finish_reason=${fr} max_tokens=${maxOut}`);
      sseSend(res, { type: 'error', message: hint });
      store.addMessage(session.id, {
        id: assistantId,
        role: 'assistant',
        content: hint,
        meta: { provider_id: provider.id, model: session.model, finish_reason: fr, empty_reply: true },
      });
      sseSend(res, { type: 'assistant_saved', id: assistantId });
      return;
    }

    store.addMessage(session.id, {
      id: assistantId,
      role: 'assistant',
      content: result.content || '',
      tool_calls: hasToolCalls ? result.toolCalls : null,
      meta,
    });
    sseSend(res, { type: 'assistant_saved', id: assistantId });

    if (!hasToolCalls) {
      sseSend(res, { type: 'done', messageId: assistantId, finishReason: result.finishReason || null });
      return;
    }

    loopMessages = [
      ...loopMessages,
      { role: 'assistant', content: result.content || null, tool_calls: result.toolCalls },
    ];

    for (const call of result.toolCalls) {
      if (signal?.aborted) return;
      const toolName = call.function?.name || '';
      let args = {};
      let argumentError = null;
      try {
        args = parseToolArguments(call.function?.arguments);
      } catch (error) {
        argumentError = error.message;
      }
      sseSend(res, {
        type: 'tool_start',
        id: call.id,
        name: toolName,
        arguments: args,
        ...(argumentError ? { argumentError } : {}),
      });

      let toolResult;
      let ok = true;
      if (argumentError) {
        ok = false;
        toolResult = `Error: 工具参数解析失败：${argumentError}`;
      } else {
        try {
          const verdict = evaluateToolCall({ name: toolName, args, config, workspaceId: session.workspace_id || null });
          auditToolCall({ name: toolName, args, verdict, session, config });
          sseSend(res, {
            type: 'approval',
            id: call.id,
            name: toolName,
            decision: verdict.decision,
            rule: verdict.rule,
            reason: verdict.reason,
          });
          if (verdict.decision !== 'allow') {
            throw new Error(`审批未通过：${verdict.reason}`);
          }
          const value = await executeTool({
            name: toolName,
            args,
            tools,
            builtinTools,
            mcpManager,
            allowedNames: toolNames,
            signal,
            config,
            workspaceDir,
          });
          toolResult = stringifyToolResult(value);
        } catch (error) {
          ok = false;
          toolResult = `Error: ${error?.message || '工具执行失败'}`;
        }
      }
      toolResult = truncateToolResult(toolResult);
      const toolMessageId = crypto.randomUUID();
      store.addMessage(session.id, {
        id: toolMessageId,
        role: 'tool',
        content: toolResult,
        tool_call_id: call.id,
        name: toolName,
        meta: { ok },
      });
      sseSend(res, {
        type: 'tool_result',
        id: call.id,
        messageId: toolMessageId,
        name: toolName,
        ok,
        content: toolResult,
      });
      loopMessages = [
        ...loopMessages,
        { role: 'tool', tool_call_id: call.id, name: toolName, content: toolResult },
      ];
    }
  }

  // 轮次用尽：不再抛红色错误，改做一次「不带工具」的收尾请求
  const wrapId = crypto.randomUUID();
  sseSend(res, { type: 'assistant_start', id: wrapId });
  try {
    const wrap = await streamChat({
      provider,
      model: session.model,
      messages: [
        ...loopMessages,
        {
          role: 'user',
          content: '工具调用轮次已用完。请基于上面已获得的工具结果直接给出最终结论，不要再调用工具。',
        },
      ],
      tools: [],
      signal,
      timeoutMs: config.providerRequestTimeoutMs,
      onDelta: (content) => sseSend(res, { type: 'delta', content }),
      onReasoning: (content) => sseSend(res, { type: 'reasoning', content }),
    });
    store.addMessage(session.id, {
      id: wrapId,
      role: 'assistant',
      content: wrap.content || '',
      meta: {
        provider_id: provider.id,
        model: session.model,
        finish_reason: wrap.finishReason || null,
        usage: wrap.usage || null,
        wrap_up: true,
      },
    });
    sseSend(res, { type: 'assistant_saved', id: wrapId });
    sseSend(res, {
      type: 'done',
      messageId: wrapId,
      finishReason: wrap.finishReason || null,
      note: '工具轮次已用尽，已自动收尾',
    });
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError') return;
    sseSend(res, {
      type: 'error',
      message: `工具调用次数已达到上限（${maxIterations}），且自动收尾失败：${error?.message || '未知错误'}`,
    });
  }
}
