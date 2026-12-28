import readline from 'node:readline';

const tools = [
  {
    name: 'echo',
    description: 'Echo the provided text back to the caller.',
    inputSchema: {
      type: 'object',
      properties: {
        text: { type: 'string', description: 'Text to echo' },
      },
      required: ['text'],
      additionalProperties: false,
    },
  },
  {
    name: 'server_time',
    description: 'Return the current time of the MCP demo server.',
    inputSchema: {
      type: 'object',
      properties: {},
      additionalProperties: false,
    },
  },
];

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

function reply(id, result) {
  send({ jsonrpc: '2.0', id, result });
}

function replyError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } });
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let message;
  try {
    message = JSON.parse(trimmed);
  } catch {
    return;
  }
  if (message.method === undefined) return;
  if (message.id === undefined) {
    // Notification (for example notifications/initialized).
    return;
  }
  try {
    if (message.method === 'initialize') {
      reply(message.id, {
        protocolVersion: '2025-06-18',
        capabilities: { tools: {} },
        serverInfo: { name: 'ai-panel-mcp-demo', version: '0.1.0' },
      });
      return;
    }
    if (message.method === 'ping') {
      reply(message.id, {});
      return;
    }
    if (message.method === 'tools/list') {
      reply(message.id, { tools });
      return;
    }
    if (message.method === 'tools/call') {
      const name = message.params?.name;
      const args = message.params?.arguments || {};
      if (name === 'echo') {
        reply(message.id, { content: [{ type: 'text', text: String(args.text ?? '') }] });
        return;
      }
      if (name === 'server_time') {
        reply(message.id, { content: [{ type: 'text', text: new Date().toISOString() }] });
        return;
      }
      replyError(message.id, -32602, `unknown tool: ${name}`);
      return;
    }
    replyError(message.id, -32601, `method not supported: ${message.method}`);
  } catch (error) {
    replyError(message.id, -32603, error.message);
  }
});
