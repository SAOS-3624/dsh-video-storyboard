/**
 * mcp.test.mjs — stdio MCP Server 与 Antigravity 插件清单测试。
 *
 * 不依赖 ffmpeg、不联网、不引入外部包，验证：
 *  1. JSON-RPC 2.0 握手、心跳、通知静默、错误码；
 *  2. `tools/list` 暴露全部 9 个 `video_*` 工具且 schema 合法；
 *  3. `tools/call` 文本返回、图片附件转 MCP image block、异常转 isError；
 *  4. `serveStdio` 分块流与真实子进程 `bin/mcp-server.mjs` 冒烟；
 *  5. Antigravity 插件文件（`plugin.json` / `mcp_config.json` / `SKILL.md`）一致性。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

import { createMcpHostContext, createMcpServer, serveStdio, toMcpContent } from '../src/mcp/server.js';

const ROOT = join(fileURLToPath(new URL('.', import.meta.url)), '..');

const EXPECTED_TOOLS = [
  'video_storyboard',
  'video_zoom',
  'video_probe',
  'video_locate',
  'video_subtitles',
  'video_index',
  'video_danmaku',
  'video_unload',
  'video_help',
];

test('MCP: initialize / notifications / ping / 未知方法', async () => {
  const server = createMcpServer();

  const init = await server.handleMessage({
    jsonrpc: '2.0',
    id: 1,
    method: 'initialize',
    params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } },
  });
  assert.equal(init.jsonrpc, '2.0');
  assert.equal(init.id, 1);
  assert.equal(init.result.protocolVersion, '2025-03-26');
  assert.deepEqual(init.result.capabilities, { tools: { listChanged: false } });
  assert.equal(init.result.serverInfo.name, 'dsh-video-storyboard');

  // 通知无 id，绝不回包
  const notif = await server.handleMessage({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(notif, null);

  const pong = await server.handleMessage({ jsonrpc: '2.0', id: 2, method: 'ping' });
  assert.deepEqual(pong.result, {});

  const unknown = await server.handleMessage({ jsonrpc: '2.0', id: 3, method: 'resources/list' });
  assert.equal(unknown.error.code, -32601);
});

test('MCP: tools/list 暴露全部 9 个工具且 inputSchema 合法', async () => {
  const server = createMcpServer();
  const res = await server.handleMessage({ jsonrpc: '2.0', id: 10, method: 'tools/list' });
  const names = res.result.tools.map((t) => t.name);
  assert.deepEqual(names, EXPECTED_TOOLS);

  for (const tool of res.result.tools) {
    assert.ok(typeof tool.description === 'string' && tool.description.length > 0, `${tool.name} 缺少 description`);
    assert.equal(tool.inputSchema.type, 'object', `${tool.name} inputSchema.type 应为 object`);
    assert.ok(tool.inputSchema.properties && typeof tool.inputSchema.properties === 'object');
  }
});

test('MCP: tools/call 调用 video_help 返回文本块', async () => {
  const server = createMcpServer();
  const res = await server.handleMessage({
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'video_help', arguments: { topic: 'cost' } },
  });
  assert.equal(res.result.isError, undefined);
  assert.equal(res.result.content.length, 1);
  assert.equal(res.result.content[0].type, 'text');
  assert.ok(res.result.content[0].text.length > 20);
});

test('MCP: tools/call 将图片附件转为 MCP image content block', async () => {
  const ctx = createMcpHostContext();
  const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
  const fakeTool = {
    name: 'fake_image_tool',
    description: 'returns one image and text',
    parameters: { type: 'object', properties: {} },
    async execute() {
      const ref = await ctx.get('attachments').saveImage({
        data: pngBytes,
        mediaType: 'image/png',
        name: 'sheet-1.png',
      });
      return { images: [ref], text: 'cell 1 (r1c1)' };
    },
    output: {
      render(_args, value) {
        return [
          ...value.images.map((attachment) => ({ type: 'image', attachment })),
          { type: 'text', text: value.text },
        ];
      },
    },
  };

  const server = createMcpServer({ tools: [fakeTool] });
  const res = await server.handleMessage({
    jsonrpc: '2.0',
    id: 12,
    method: 'tools/call',
    params: { name: 'fake_image_tool', arguments: {} },
  });

  assert.deepEqual(res.result.content, [
    { type: 'image', data: pngBytes.toString('base64'), mimeType: 'image/png' },
    { type: 'text', text: 'cell 1 (r1c1)' },
  ]);
  assert.deepEqual(toMcpContent(null), []);
});

test('MCP: tools/call 未知工具返回 -32602，执行异常返回 isError: true', async () => {
  const failingTool = {
    name: 'boom',
    description: 'throws',
    parameters: { type: 'object', properties: {} },
    async execute() {
      throw new Error('ffmpeg not found');
    },
    output: { render: () => [] },
  };
  const server = createMcpServer({ tools: [failingTool] });

  const missing = await server.handleMessage({
    jsonrpc: '2.0',
    id: 13,
    method: 'tools/call',
    params: { name: 'no_such_tool', arguments: {} },
  });
  assert.equal(missing.error.code, -32602);

  const failed = await server.handleMessage({
    jsonrpc: '2.0',
    id: 14,
    method: 'tools/call',
    params: { name: 'boom', arguments: {} },
  });
  assert.equal(failed.result.isError, true);
  assert.equal(failed.result.content[0].text, 'ffmpeg not found');
});

test('MCP: serveStdio 正确处理分块、CRLF、通知与坏 JSON', async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let rawOut = '';
  output.on('data', (chunk) => { rawOut += chunk.toString('utf8'); });

  const done = serveStdio({ input, output });

  // 拆成两块写入 + CRLF + 通知 + 坏 JSON
  input.write('{"jsonrpc":"2.0","id":1,"me');
  input.write('thod":"ping"}\r\n');
  input.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  input.write('{bad json\n');
  input.end();

  await done;

  const frames = rawOut.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(frames.length, 2);
  const pingRes = frames.find((f) => f.id === 1);
  const parseErr = frames.find((f) => f.error?.code === -32700);
  assert.deepEqual(pingRes?.result, {});
  assert.equal(parseErr?.id, null);
});

test('MCP: 子进程冒烟 bin/mcp-server.mjs（initialize + tools/list + video_help）', async () => {
  const child = spawn(process.execPath, [join(ROOT, 'bin', 'mcp-server.mjs')], {
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
  child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });

  const requests = [
    { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05' } },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list' },
    { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'video_help', arguments: { topic: 'strategy' } } },
  ];
  for (const r of requests) child.stdin.write(`${JSON.stringify(r)}\n`);
  child.stdin.end();

  const exitCode = await new Promise((resolve, reject) => {
    child.on('error', reject);
    child.on('close', resolve);
  });

  assert.equal(exitCode, 0, `子进程异常退出，stderr=${stderr}`);
  const frames = stdout.trim().split('\n').map((line) => JSON.parse(line));
  assert.equal(frames.length, 3);
  assert.equal(frames[0].id, 1);
  assert.equal(frames[1].id, 2);
  assert.equal(frames[1].result.tools.length, EXPECTED_TOOLS.length);
  assert.equal(frames[2].id, 3);
  assert.equal(frames[2].result.content[0].type, 'text');
});

test('Antigravity 插件清单与配置文件一致性', () => {
  const pkg = JSON.parse(readFileSync(join(ROOT, 'package.json'), 'utf8'));
  const plugin = JSON.parse(readFileSync(join(ROOT, 'plugin.json'), 'utf8'));
  const mcpConfig = JSON.parse(readFileSync(join(ROOT, 'mcp_config.json'), 'utf8'));

  const ALLOWED_KEYS = new Set([
    'name', 'displayName', 'version', 'description', 'logo',
    'suggestedPrompts', 'author', 'homepage', 'repository', 'disabled',
  ]);
  for (const key of Object.keys(plugin)) {
    assert.ok(ALLOWED_KEYS.has(key), `plugin.json 包含未知顶层字段: ${key}`);
  }
  assert.equal(plugin.name, pkg.name);
  assert.equal(plugin.version, pkg.version, 'plugin.json 的 version 必须与 package.json 一致');
  assert.ok(Array.isArray(plugin.suggestedPrompts) && plugin.suggestedPrompts.length <= 3);

  const serverCfg = mcpConfig.mcpServers?.['video-storyboard'];
  assert.ok(serverCfg, 'mcp_config.json 缺少 video-storyboard 服务定义');
  assert.equal(serverCfg.command, 'node');
  assert.deepEqual(serverCfg.args, ['${PLUGIN_ROOT}/bin/mcp-server.mjs']);
  assert.ok(existsSync(join(ROOT, 'bin', 'mcp-server.mjs')));

  const skillPath = join(ROOT, 'skills', 'video-storyboard', 'SKILL.md');
  assert.ok(existsSync(skillPath), '缺少 skills/video-storyboard/SKILL.md');
  const skill = readFileSync(skillPath, 'utf8');
  assert.match(skill, /^---\r?\nname:\s*video-storyboard\r?\n/);
});
