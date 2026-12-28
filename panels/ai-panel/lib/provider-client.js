import http from 'node:http';
import https from 'node:https';

function errorWithStatus(message, statusCode) {
  const error = new Error(message);
  if (statusCode) error.statusCode = statusCode;
  return error;
}

function abortError(partial) {
  const error = new Error('request aborted');
  error.name = 'AbortError';
  if (partial) error.partial = partial;
  return error;
}

function normalizeBase(provider) {
  const base = String(provider.base_url || '').trim().replace(/\/+$/, '');
  if (!/^https?:\/\//i.test(base)) throw errorWithStatus('provider base_url must start with http:// or https://', 400);
  return base;
}

function buildHeaders(provider, extra = {}) {
  const headers = {
    'User-Agent': 'AI-Panel/0.1',
    'Accept-Encoding': 'identity',
    ...(provider.headers || {}),
    ...extra,
  };
  if (provider.api_key) {
    const hasAuth = Object.keys(headers).some((key) => key.toLowerCase() === 'authorization');
    if (!hasAuth) headers.Authorization = `Bearer ${provider.api_key}`;
  }
  return headers;
}

function chooseModule(url) {
  return url.protocol === 'https:' ? https : http;
}

function extractError(bodyText) {
  try {
    const data = JSON.parse(bodyText);
    if (typeof data?.error === 'string') return data.error;
    if (data?.error?.message) return String(data.error.message);
    if (data?.message) return String(data.message);
  } catch {
    // ignore
  }
  const text = String(bodyText || '').trim();
  return text ? text.slice(0, 600) : 'provider returned an error';
}

function textFromContent(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((part) => {
        if (typeof part === 'string') return part;
        if (part && typeof part.text === 'string') return part.text;
        return '';
      })
      .join('');
  }
  if (content === null || content === undefined) return '';
  return String(content);
}

function addToolCall(state, call) {
  const index = Number.isInteger(call.index) ? call.index : 0;
  if (!state.toolCalls.has(index)) {
    state.toolCalls.set(index, {
      id: call.id || '',
      type: call.type || 'function',
      function: { name: '', arguments: '' },
    });
  }
  const target = state.toolCalls.get(index);
  if (call.id) target.id = call.id;
  if (call.type) target.type = call.type;
  if (call.function?.name) target.function.name += String(call.function.name);
  if (call.function?.arguments !== undefined) target.function.arguments += String(call.function.arguments);
}

function finalizeToolCalls(state) {
  return [...state.toolCalls.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([, call], i) => ({
      id: call.id || `call_${i}`,
      type: call.type || 'function',
      function: { name: call.function.name, arguments: call.function.arguments },
    }))
    .filter((call) => call.function.name);
}

function applyMessage(state, message, choice, callbacks) {
  if (!message) return;
  if (message.content !== undefined && message.content !== null) {
    const text = textFromContent(message.content);
    if (text) {
      state.content += text;
      callbacks.onDelta?.(text);
    }
  }
  if (message.reasoning_content !== undefined || message.reasoning !== undefined) {
    const text = textFromContent(message.reasoning_content ?? message.reasoning);
    if (text) {
      state.reasoning += text;
      callbacks.onReasoning?.(text);
    }
  }
  const toolCalls = Array.isArray(message.tool_calls) ? message.tool_calls : null;
  if (toolCalls) {
    for (const call of toolCalls) {
      addToolCall(state, call);
      callbacks.onToolCallDelta?.(call);
    }
  }
  if (choice?.finish_reason) state.finishReason = choice.finish_reason;
}

function applyStreamChunk(state, chunk, callbacks) {
  if (!chunk || typeof chunk !== 'object') return;
  if (chunk.error) {
    const message = typeof chunk.error === 'string' ? chunk.error : chunk.error.message || 'provider stream error';
    const error = errorWithStatus(message, 502);
    error.partial = {
      content: state.content,
      reasoning: state.reasoning,
      finishReason: state.finishReason,
      usage: state.usage,
    };
    throw error;
  }
  if (chunk.usage) state.usage = chunk.usage;
  const choice = Array.isArray(chunk.choices) ? chunk.choices[0] : null;
  if (!choice) return;
  if (choice.finish_reason) state.finishReason = choice.finish_reason;
  const delta = choice.delta;
  const message = choice.message;
  if (delta) {
    const content = delta.content;
    if (content !== undefined && content !== null) {
      const text = textFromContent(content);
      if (text) {
        state.content += text;
        callbacks.onDelta?.(text);
      }
    }
    if (delta.reasoning_content !== undefined || delta.reasoning !== undefined) {
      const text = textFromContent(delta.reasoning_content ?? delta.reasoning);
      if (text) {
        state.reasoning += text;
        callbacks.onReasoning?.(text);
      }
    }
    if (Array.isArray(delta.tool_calls)) {
      for (const call of delta.tool_calls) {
        addToolCall(state, call);
        callbacks.onToolCallDelta?.(call);
      }
    }
  } else if (message) {
    applyMessage(state, message, choice, callbacks);
  } else if (message === undefined && Array.isArray(choice.message?.tool_calls)) {
    for (const call of choice.message.tool_calls) {
      addToolCall(state, call);
      callbacks.onToolCallDelta?.(call);
    }
  }
}

export function requestJson({ url, method = 'GET', headers = {}, body = null, signal, timeoutMs = 30000 }) {
  return new Promise((resolve, reject) => {
    let parsed;
    try {
      parsed = new URL(url);
    } catch {
      reject(errorWithStatus('invalid provider URL', 400));
      return;
    }
    if (!/^https?:$/.test(parsed.protocol)) {
      reject(errorWithStatus('provider URL must be http or https', 400));
      return;
    }
    if (signal?.aborted) {
      reject(abortError());
      return;
    }

    const payload = body === null ? null : Buffer.from(JSON.stringify(body));
    const options = {
      method,
      headers: {
        ...headers,
        ...(payload ? { 'Content-Type': 'application/json', 'Content-Length': payload.length } : {}),
      },
    };

    let settled = false;
    let timer = null;
    let req = null;
    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', abortHandler);
    };
    const settle = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value);
    };
    const abortHandler = () => {
      if (req) req.destroy(abortError());
    };

    try {
      req = chooseModule(parsed).request(parsed, options, (res) => {
        const chunks = [];
        let size = 0;
        res.on('data', (chunk) => {
          size += chunk.length;
          if (size > 20 * 1024 * 1024) {
            req.destroy(errorWithStatus('provider response too large', 502));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if (res.statusCode < 200 || res.statusCode >= 300) {
            settle(errorWithStatus(extractError(text), res.statusCode));
            return;
          }
          try {
            settle(null, { status: res.statusCode, headers: res.headers, body: text ? JSON.parse(text) : null });
          } catch {
            settle(errorWithStatus('provider returned invalid JSON', 502));
          }
        });
        res.on('error', (error) => settle(error));
      });
    } catch (error) {
      settle(error);
      return;
    }

    req.on('error', (error) => {
      if (error.name === 'AbortError' || signal?.aborted) settle(abortError());
      else settle(error);
    });
    req.on('timeout', () => req.destroy(errorWithStatus('provider request timed out', 504)));
    req.setTimeout(timeoutMs);
    timer = setTimeout(() => {
      if (req) req.destroy(errorWithStatus('provider request timed out', 504));
    }, timeoutMs);
    signal?.addEventListener('abort', abortHandler, { once: true });
    if (payload) req.write(payload);
    req.end();
  });
}

export async function listModels(provider, options = {}) {
  if ((provider.api || 'openai-completions') !== 'openai-completions') {
    throw errorWithStatus(`unsupported provider protocol: ${provider.api}`, 400);
  }
  const base = normalizeBase(provider);
  const url = `${base}/models`;
  const { body } = await requestJson({
    url,
    method: 'GET',
    headers: buildHeaders(provider, { Accept: 'application/json' }),
    signal: options.signal,
    timeoutMs: options.timeoutMs || 30000,
  });
  let list = null;
  if (Array.isArray(body)) list = body;
  else if (Array.isArray(body?.data)) list = body.data;
  else if (Array.isArray(body?.models)) list = body.models;
  if (!list) throw errorWithStatus('provider /models returned an unexpected shape', 502);
  return [...new Set(list.map((item) => {
    if (typeof item === 'string') return item;
    return String(item?.id || item?.name || '').trim();
  }).filter(Boolean))];
}

export async function streamChat({
  provider,
  model,
  messages,
  tools,
  signal,
  timeoutMs = 600000,
  onDelta,
  onReasoning,
  onToolCallDelta,
}) {
  if ((provider.api || 'openai-completions') !== 'openai-completions') {
    throw errorWithStatus(`unsupported provider protocol: ${provider.api}`, 400);
  }
  if (!model) throw errorWithStatus('model is required', 400);
  const base = normalizeBase(provider);
  const url = new URL(`${base}/chat/completions`);
  const body = {
    model,
    messages,
    stream: true,
  };
  if (provider.max_tokens) body.max_tokens = Number(provider.max_tokens);
  if (Array.isArray(tools) && tools.length > 0) {
    body.tools = tools;
    body.tool_choice = 'auto';
  }

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(abortError());
      return;
    }
    const payload = Buffer.from(JSON.stringify(body));
    const headers = buildHeaders(provider, {
      'Content-Type': 'application/json',
      'Content-Length': payload.length,
      Accept: 'text/event-stream, application/json',
    });

    const state = {
      content: '',
      reasoning: '',
      finishReason: null,
      usage: null,
      toolCalls: new Map(),
    };
    let settled = false;
    let timer = null;
    let req = null;

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      signal?.removeEventListener('abort', abortHandler);
    };
    const settle = (error, value) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (error) reject(error);
      else resolve(value);
    };
    const partial = () => ({
      content: state.content,
      reasoning: state.reasoning,
      finishReason: state.finishReason,
      usage: state.usage,
    });
    const abortHandler = () => {
      const error = abortError(partial());
      if (req) req.destroy(error);
      settle(error);
    };
    const callbacks = { onDelta, onReasoning, onToolCallDelta };
    const result = () => ({
      content: state.content,
      reasoning: state.reasoning,
      toolCalls: finalizeToolCalls(state),
      finishReason: state.finishReason,
      usage: state.usage,
    });

    try {
      req = chooseModule(url).request(url, { method: 'POST', headers }, (res) => {
        const contentType = String(res.headers['content-type'] || '').toLowerCase();
        if (res.statusCode < 200 || res.statusCode >= 300) {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => settle(errorWithStatus(extractError(Buffer.concat(chunks).toString('utf8')), res.statusCode)));
          res.on('error', (error) => settle(error));
          return;
        }

        if (!contentType.includes('text/event-stream')) {
          const chunks = [];
          res.on('data', (chunk) => chunks.push(chunk));
          res.on('end', () => {
            const text = Buffer.concat(chunks).toString('utf8');
            let data;
            try {
              data = JSON.parse(text);
            } catch {
              settle(errorWithStatus('provider returned invalid JSON', 502));
              return;
            }
            if (data?.error) {
              const message = typeof data.error === 'string' ? data.error : data.error.message || 'provider error';
              settle(errorWithStatus(message, 502));
              return;
            }
            if (data?.usage) state.usage = data.usage;
            const choice = Array.isArray(data?.choices) ? data.choices[0] : null;
            if (!choice) {
              settle(errorWithStatus('provider returned no choices', 502));
              return;
            }
            applyMessage(state, choice.message || { content: choice.text || '' }, choice, callbacks);
            settle(null, result());
          });
          res.on('error', (error) => settle(error));
          return;
        }

        const decoder = new TextDecoder('utf-8');
        let buffer = '';
        let eventData = '';
        const dispatchEvent = () => {
          if (!eventData) return;
          const raw = eventData;
          eventData = '';
          const trimmed = raw.trim();
          if (!trimmed) return;
          if (trimmed === '[DONE]') return;
          try {
            applyStreamChunk(state, JSON.parse(trimmed), callbacks);
          } catch (error) {
            if (error && (error.statusCode || error.name === 'AbortError')) throw error;
          }
        };
        const consumeLine = (line) => {
          const clean = line.replace(/\r$/, '');
          if (clean === '') {
            dispatchEvent();
          } else if (clean.startsWith(':')) {
            // heartbeat / comment
          } else if (clean.startsWith('data:')) {
            const value = clean.slice(5).trimStart();
            eventData += (eventData ? '\n' : '') + value;
          } else if (clean.startsWith('event:') || clean.startsWith('id:') || clean.startsWith('retry:')) {
            // metadata
          } else {
            eventData += (eventData ? '\n' : '') + clean;
          }
        };

        res.on('data', (chunk) => {
          try {
            buffer += decoder.decode(chunk, { stream: true });
            let idx;
            while ((idx = buffer.indexOf('\n')) >= 0) {
              const line = buffer.slice(0, idx);
              buffer = buffer.slice(idx + 1);
              consumeLine(line);
            }
          } catch (error) {
            settle(error instanceof Error ? error : new Error(String(error)));
            req.destroy();
          }
        });
        res.on('end', () => {
          try {
            buffer += decoder.decode();
            if (buffer) {
              for (const line of buffer.split(/\r?\n/)) consumeLine(line);
            }
            dispatchEvent();
            settle(null, result());
          } catch (error) {
            settle(error instanceof Error ? error : new Error(String(error)));
          }
        });
        res.on('error', (error) => settle(error));
        res.on('aborted', () => settle(abortError(partial())));
      });
    } catch (error) {
      settle(error);
      return;
    }

    req.on('error', (error) => {
      if (error.name === 'AbortError' || signal?.aborted) settle(error.name === 'AbortError' ? error : abortError(partial()));
      else settle(error);
    });
    req.on('timeout', () => req.destroy(errorWithStatus('provider response timed out', 504)));
    req.setTimeout(timeoutMs);
    timer = setTimeout(() => req.destroy(errorWithStatus('provider response timed out', 504)), timeoutMs);
    signal?.addEventListener('abort', abortHandler, { once: true });
    req.write(payload);
    req.end();
  });
}
