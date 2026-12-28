import crypto from 'node:crypto';
import { sseSend } from './http-utils.js';
import { streamChat } from './provider-client.js';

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

function toProviderMessage(message) {
  if (message.role === 'user') {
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

async function executeTool({ name, args, tools, builtinTools, mcpManager, allowedNames, signal, config }) {
  if (!allowedNames.has(name)) throw new Error(`当前任务未启用工具 ${name}`);
  const builtin = builtinTools.find((tool) => tool.name === name);
  if (builtin) {
    return timeoutRace(builtin.execute(args, { signal, config }), config.toolTimeoutMs, signal);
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

  const builtinDefs = builtinToolDefinitions(builtinTools);
  const mcpDefs = session.tools_enabled && mcpManager ? mcpManager.toolDefinitions() : [];
  const tools = session.tools_enabled ? [...builtinDefs, ...mcpDefs] : [];
  const toolNames = new Set(tools.map((tool) => tool.function.name));
  const history = store.listMessages(session.id);
  const context = buildContext({ config, session, messages: history, provider, tools });

  sseSend(res, {
    type: 'context',
    trimmed: context.trimmed,
    estimatedTokens: context.estimatedTokens,
    contextWindow: context.contextWindow,
    tools: toolNames.size,
  });

  let loopMessages = context.messages;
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
          const value = await executeTool({
            name: toolName,
            args,
            tools,
            builtinTools,
            mcpManager,
            allowedNames: toolNames,
            signal,
            config,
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

  sseSend(res, { type: 'error', message: `工具调用次数已达到上限（${maxIterations}），请继续对话或新建任务。` });
}
