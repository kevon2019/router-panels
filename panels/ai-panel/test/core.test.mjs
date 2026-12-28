import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { Store } from '../lib/db.js';
import { createBuiltinTools } from '../lib/tools.js';
import { isPrivateAddress, fetchUrl } from '../lib/web.js';
import { buildContext, estimateTokens } from '../lib/agent.js';
import { listModels, streamChat } from '../lib/provider-client.js';
import { McpClient } from '../lib/mcp.js';

const ROOT = '/mnt/data/ai-panel';
const NODE = '/mnt/data/ai-panel/runtime/node';

function tempWorkspace() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ai-panel-ws-'));
  fs.mkdirSync(path.join(dir, 'workspace'), { recursive: true });
  return dir;
}

function findTool(tools, name) {
  const tool = tools.find((item) => item.name === name);
  assert.ok(tool, `missing tool ${name}`);
  return tool;
}

async function waitForOutput(child, pattern, timeoutMs = 8000) {
  let output = '';
  child.stdout.on('data', (chunk) => {
    output += chunk.toString();
  });
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (pattern.test(output)) return;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  throw new Error(`child did not produce ${pattern}: ${output.slice(0, 500)}`);
}

test('private address detection', () => {
  assert.equal(isPrivateAddress('127.0.0.1'), true);
  assert.equal(isPrivateAddress('10.1.2.3'), true);
  assert.equal(isPrivateAddress('172.16.1.1'), true);
  assert.equal(isPrivateAddress('192.168.1.1'), true);
  assert.equal(isPrivateAddress('169.254.1.1'), true);
  assert.equal(isPrivateAddress('::1'), true);
  assert.equal(isPrivateAddress('fc00::1'), true);
  assert.equal(isPrivateAddress('::ffff:127.0.0.1'), true);
  assert.equal(isPrivateAddress('8.8.8.8'), false);
  assert.equal(isPrivateAddress('198.19.0.1'), false);
});

test('web fetch blocks loopback and private hosts', async () => {
  await assert.rejects(() => fetchUrl('http://127.0.0.1:7865/healthz'), /blocked private\/loopback/);
  await assert.rejects(() => fetchUrl('http://[::1]:7865/healthz'), /blocked private\/loopback/);
});

test('file tools stay inside the workspace', async () => {
  const home = tempWorkspace();
  const config = {
    workspaceDir: path.join(home, 'workspace'),
    web: { allowPrivate: false, maxChars: 20000 },
    toolTimeoutMs: 10000,
  };
  const tools = createBuiltinTools(config);
  const ctx = { signal: new AbortController().signal, config };
  const write = findTool(tools, 'write_file');
  const read = findTool(tools, 'read_file');
  const list = findTool(tools, 'list_files');
  const remove = findTool(tools, 'delete_file');

  const written = await write.execute({ path: 'dir/a.txt', content: 'hello' }, ctx);
  assert.equal(written.path, 'dir/a.txt');
  assert.equal(written.bytes, 5);

  const loaded = await read.execute({ path: 'dir/a.txt' }, ctx);
  assert.equal(loaded.content, 'hello');

  const listed = await list.execute({ path: 'dir' }, ctx);
  assert.equal(listed.entries[0].name, 'a.txt');

  await assert.rejects(() => read.execute({ path: '../outside.txt' }, ctx), /工作区/);
  await assert.rejects(() => write.execute({ path: '../outside.txt', content: 'x' }, ctx), /工作区/);

  const outside = path.join(home, 'outside.txt');
  fs.writeFileSync(outside, 'secret');
  fs.symlinkSync(outside, path.join(config.workspaceDir, 'link.txt'));
  await assert.rejects(() => read.execute({ path: 'link.txt' }, ctx), /符号链接/);

  const deleted = await remove.execute({ path: 'dir/a.txt' }, ctx);
  assert.equal(deleted.deleted, true);
  fs.rmSync(home, { recursive: true, force: true });
});

test('context builder trims whole older turns', () => {
  const messages = [];
  for (let i = 0; i < 12; i += 1) {
    messages.push({ role: 'user', content: `user message ${i} ${'x'.repeat(300)}` });
    messages.push({ role: 'assistant', content: `assistant message ${i} ${'y'.repeat(300)}` });
  }
  const context = buildContext({
    config: { defaultContextWindow: 128000, defaultMaxTokens: 4096 },
    session: { system_prompt: '' },
    messages,
    provider: { context_window: 3000, max_tokens: 100 },
    tools: [],
  });
  assert.equal(context.trimmed, true);
  assert.equal(context.messages[0].role, 'user');
  assert.ok(context.messages.length > 0);
  assert.ok(context.estimatedTokens < 3000);
});

test('store keeps API keys and clears sessions when a provider is deleted', () => {
  const home = tempWorkspace();
  const store = new Store(path.join(home, 'panel.db'));
  const provider = store.createProvider({
    name: 'P',
    base_url: 'https://example.com/v1',
    api_key: 'secret',
    models: ['m1'],
    headers: {},
    context_window: 4096,
    max_tokens: 512,
  });
  assert.equal(provider.api_key, 'secret');
  const updated = store.updateProvider(provider.id, { name: 'P2' });
  assert.equal(updated.api_key, 'secret');
  const session = store.createSession({ provider_id: provider.id, model: 'm1', system_prompt: '', tools_enabled: 1 });
  store.addMessage(session.id, { role: 'user', content: 'hi' });
  assert.equal(store.listMessages(session.id)[0].content, 'hi');
  store.deleteProvider(provider.id);
  assert.equal(store.getSession(session.id).provider_id, null);
  store.close();
  fs.rmSync(home, { recursive: true, force: true });
});

test('provider client streams text and tool calls from the mock provider', async () => {
  const port = 19011;
  const child = spawn(NODE, ['--jitless', '--max-old-space-size=32', path.join(ROOT, 'test', 'mock-provider.mjs')], {
    cwd: ROOT,
    env: { ...process.env, MOCK_PORT: String(port) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  try {
    await waitForOutput(child, /listening/);
    const provider = {
      base_url: `http://127.0.0.1:${port}/v1`,
      api_key: 'k',
      api: 'openai-completions',
      max_tokens: 128,
    };
    assert.deepEqual(await listModels(provider), ['mock-1']);

    let text = '';
    const normal = await streamChat({
      provider,
      model: 'mock-1',
      messages: [{ role: 'user', content: 'hello' }],
      tools: [],
      timeoutMs: 10000,
      onDelta: (chunk) => { text += chunk; },
    });
    assert.match(normal.content, /Mock 回复：hello/);
    assert.equal(normal.toolCalls.length, 0);
    assert.match(text, /Mock 回复：hello/);

    const toolResult = await streamChat({
      provider,
      model: 'mock-1',
      messages: [{ role: 'user', content: 'CALL_LIST' }],
      tools: [],
      timeoutMs: 10000,
    });
    assert.equal(toolResult.toolCalls.length, 1);
    assert.equal(toolResult.toolCalls[0].function.name, 'list_files');
  } finally {
    child.kill('SIGTERM');
    await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 1500))]);
  }
});

test('MCP client connects to the demo server and calls a tool', async (t) => {
  const client = new McpClient({
    server: {
      id: 'demo',
      name: 'demo',
      command: NODE,
      args: ['--jitless', '--max-old-space-size=32', path.join(ROOT, 'examples', 'mcp-demo.mjs')],
      env: {},
      cwd: ROOT,
      enabled: true,
    },
    config: { home: ROOT, toolTimeoutMs: 10000 },
    logger: () => {},
  });
  t.after(async () => {
    await client.stop().catch(() => {});
  });
  await client.start();
  assert.deepEqual(client.tools.map((tool) => tool.name).sort(), ['echo', 'server_time']);
  const result = await client.callTool('echo', { text: 'hello mcp' });
  assert.equal(result, 'hello mcp');
});

test('router diagnostic tools are read-only and parse procd service list', async () => {
  const home = tempWorkspace();
  const config = {
    workspaceDir: path.join(home, 'workspace'),
    web: { allowPrivate: false, maxChars: 20000 },
    toolTimeoutMs: 15000,
  };
  const tools = createBuiltinTools(config);
  const names = tools.map((tool) => tool.name).filter((name) => name.startsWith('router_')).sort();
  assert.deepEqual(names, [
    'router_logs',
    'router_network',
    'router_processes',
    'router_services',
    'router_status',
  ]);
  const serviceTool = findTool(tools, 'router_services');
  const result = await serviceTool.execute({ name: 'ai-panel' }, { config });
  assert.equal(result.read_only, true);
  assert.equal(result.error, null);
  assert.ok(result.services.some((service) => service.name === 'ai-panel'));
  assert.equal(result.services.find((service) => service.name === 'ai-panel').running, true);
});

test('token estimator handles unicode', () => {
  assert.ok(estimateTokens('你好世界') >= 4);
});
