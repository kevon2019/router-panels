import http from 'node:http';

const port = Number(process.env.MOCK_PORT || 19001);

function writeEvent(res, value) {
  res.write(`data: ${typeof value === 'string' ? value : JSON.stringify(value)}\n\n`);
}

function respondWithTool(res, name, args) {
  writeEvent(res, {
    choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
  });
  writeEvent(res, {
    choices: [{
      index: 0,
      delta: {
        tool_calls: [{
          index: 0,
          id: `call_${Date.now()}`,
          type: 'function',
          function: { name, arguments: JSON.stringify(args) },
        }],
      },
      finish_reason: null,
    }],
  });
  writeEvent(res, { choices: [{ index: 0, delta: {}, finish_reason: 'tool_calls' }] });
  writeEvent(res, '[DONE]');
  res.end();
}

function respondWithText(res, text) {
  writeEvent(res, {
    choices: [{ index: 0, delta: { role: 'assistant', content: '' }, finish_reason: null }],
  });
  for (const part of String(text).match(/[\s\S]{1,12}/g) || []) {
    writeEvent(res, { choices: [{ index: 0, delta: { content: part }, finish_reason: null }] });
  }
  writeEvent(res, { choices: [{ index: 0, delta: {}, finish_reason: 'stop' }] });
  writeEvent(res, { choices: [], usage: { prompt_tokens: 10, completion_tokens: 4, total_tokens: 14 } });
  writeEvent(res, '[DONE]');
  res.end();
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  if (req.method === 'GET' && url.pathname === '/v1/models') {
    const body = JSON.stringify({ object: 'list', data: [{ id: 'mock-1', object: 'model' }] });
    res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
    return;
  }
  if (req.method === 'POST' && url.pathname === '/v1/chat/completions') {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    let body;
    try {
      body = JSON.parse(raw);
    } catch {
      res.writeHead(400, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: { message: 'invalid JSON' } }));
      return;
    }
    const messages = Array.isArray(body.messages) ? body.messages : [];
    const hasToolResult = messages.some((message) => message.role === 'tool');
    const lastUser = [...messages].reverse().find((message) => message.role === 'user');
    const text = String(lastUser?.content || '');
    if (!body.stream) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        choices: [{ message: { role: 'assistant', content: `Mock 非流式回复：${text}` }, finish_reason: 'stop' }],
        usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 },
      }));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });
    if (!hasToolResult) {
      const trigger = /CALL_([A-Z_]+)/.exec(text)?.[1];
      if (trigger === 'LIST' || trigger === 'TOOL') return respondWithTool(res, 'list_files', {});
      if (trigger === 'READ') return respondWithTool(res, 'read_file', { path: 'test.txt' });
      if (trigger === 'WRITE') return respondWithTool(res, 'write_file', { path: 'test.txt', content: 'hello from mock' });
      if (trigger === 'DELETE') return respondWithTool(res, 'delete_file', { path: 'test.txt' });
      if (trigger === 'SEARCH') return respondWithTool(res, 'web_search', { query: 'OpenWrt' });
      if (trigger === 'FETCH') return respondWithTool(res, 'web_fetch', { url: 'https://example.com/' });
      if (trigger === 'MCP_ECHO') {
        const mcpTool = (body.tools || []).find((tool) => String(tool.function?.name || '').includes('echo'));
        if (mcpTool) return respondWithTool(res, mcpTool.function.name, { text: 'hello mcp' });
        return respondWithText(res, '没有可用的 MCP echo 工具。');
      }
    }
    respondWithText(res, hasToolResult ? 'Mock：已收到工具结果。' : `Mock 回复：${text}`);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'application/json' });
  res.end(JSON.stringify({ error: { message: 'not found' } }));
});

server.listen(port, '127.0.0.1', () => {
  console.log(`mock provider listening on 127.0.0.1:${port}`);
});
