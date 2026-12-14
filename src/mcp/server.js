/**
 * mcp/server.js — 零依赖 stdio MCP Server（JSON-RPC 2.0）。
 *
 * 把本包现有的全部 `video_*` 工具直接暴露给任何支持 MCP 的宿主（如 Antigravity、
 * Claude Desktop、Cursor 等），不引入第三方 SDK，也不改动 DSH 主入口。
 *
 * 协议约定：
 *  - stdio 传输按换行分隔的 JSON-RPC 2.0 消息（兼容 LF / CRLF）；
 *  - stdout 严格保留给协议帧，一切日志走 stderr；
 *  - 图片通过轻量 `ctx.attachments.saveImage()` 适配器转为 MCP 标准
 *    `{ type: 'image', data: <base64>, mimeType }` 内容块，与 `text` 一起返回。
 */

import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { defineToolCompat } from '../define-tool.js';
import { storyboardTools } from '../storyboard/register.js';

const DEFAULT_PROTOCOL_VERSION = '2024-11-05';
const PKG_PATH = join(dirname(fileURLToPath(import.meta.url)), '..', '..', 'package.json');

function readPackageInfo() {
  try {
    const pkg = JSON.parse(readFileSync(PKG_PATH, 'utf8'));
    return {
      name: typeof pkg.name === 'string' && pkg.name ? pkg.name : 'dsh-video-storyboard',
      version: typeof pkg.version === 'string' && pkg.version ? pkg.version : '0.0.0',
    };
  } catch {
    return { name: 'dsh-video-storyboard', version: '0.0.0' };
  }
}

/**
 * 为 MCP 宿主构造极简 `ctx`：只实现 `attachments.saveImage` 和 `logger`。
 * 其余 DSH 专属服务（`speechToText` / `webServer` / `sessionController`）缺失时，
 * 工具链会自动降级或跳过。
 */
export function createMcpHostContext({ logger } = {}) {
  const log = logger ?? {
    info: (msg) => process.stderr.write(`[dsh-video-storyboard] ${msg}\n`),
    warn: (msg) => process.stderr.write(`[dsh-video-storyboard] WARN ${msg}\n`),
    error: (msg) => process.stderr.write(`[dsh-video-storyboard] ERROR ${msg}\n`),
  };

  const attachments = {
    async saveImage({ data, mediaType = 'image/png', name = 'image.png' }) {
      const buf = Buffer.isBuffer(data) ? data : Buffer.from(data);
      return {
        data: buf.toString('base64'),
        mimeType: mediaType || 'image/png',
        name,
      };
    },
  };

  const services = { attachments, logger: log };
  return {
    attachments,
    logger: log,
    get(serviceName) {
      return services[serviceName] ?? null;
    },
  };
}

/**
 * 将 DSH 工具 `output.render()` 返回的内容块转换成 MCP `CallToolResult.content`。
 * @param {Array<object>} blocks
 * @returns {Array<object>}
 */
export function toMcpContent(blocks) {
  if (!Array.isArray(blocks)) return [];
  const out = [];
  for (const block of blocks) {
    if (!block || typeof block !== 'object') continue;
    if (block.type === 'text') {
      out.push({ type: 'text', text: String(block.text ?? '') });
    } else if (block.type === 'image' && block.attachment?.data) {
      out.push({
        type: 'image',
        data: block.attachment.data,
        mimeType: block.attachment.mimeType || 'image/png',
      });
    }
  }
  return out;
}

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id, result };
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id, error: { code, message } };
}

/**
 * 创建可独立单测的 MCP 协议处理器。
 * @param {{ tools?: object[], serverInfo?: { name: string, version: string }, logger?: object }} [options]
 */
export function createMcpServer(options = {}) {
  const ctx = createMcpHostContext({ logger: options.logger });
  const tools = options.tools ?? storyboardTools(defineToolCompat, ctx);
  const byName = new Map(tools.map((t) => [t.name, t]));
  const serverInfo = options.serverInfo ?? readPackageInfo();

  async function handleMessage(msg) {
    if (!msg || typeof msg !== 'object' || Array.isArray(msg)) {
      return jsonRpcError(null, -32600, 'Invalid Request');
    }

    const hasId = Object.prototype.hasOwnProperty.call(msg, 'id') && msg.id !== undefined;
    const { id, method, params } = msg;

    // 通知消息（没有 id）按 JSON-RPC 2.0 规范绝不回包
    if (!hasId) return null;

    if (typeof method !== 'string' || !method) {
      return jsonRpcError(id, -32600, 'Invalid Request: missing method');
    }

    if (method === 'initialize') {
      const requested = typeof params?.protocolVersion === 'string' && params.protocolVersion
        ? params.protocolVersion
        : DEFAULT_PROTOCOL_VERSION;
      return jsonRpcResult(id, {
        protocolVersion: requested,
        capabilities: {
          tools: { listChanged: false },
        },
        serverInfo,
      });
    }

    if (method === 'ping') {
      return jsonRpcResult(id, {});
    }

    if (method === 'tools/list') {
      return jsonRpcResult(id, {
        tools: tools.map((t) => ({
          name: t.name,
          description: t.description ?? '',
          inputSchema: t.parameters ?? { type: 'object', properties: {} },
        })),
      });
    }

    if (method === 'tools/call') {
      const name = params?.name;
      if (typeof name !== 'string' || !name) {
        return jsonRpcError(id, -32602, 'Invalid params: missing tool name');
      }
      const tool = byName.get(name);
      if (!tool) {
        return jsonRpcError(id, -32602, `Unknown tool: ${name}`);
      }
      const args = params?.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? params.arguments
        : {};
      try {
        const value = await tool.execute(args);
        const blocks = tool.output.render(args, value);
        return jsonRpcResult(id, { content: toMcpContent(blocks) });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        return jsonRpcResult(id, {
          content: [{ type: 'text', text: message }],
          isError: true,
        });
      }
    }

    return jsonRpcError(id, -32601, `Method not found: ${method}`);
  }

  return { handleMessage, tools, serverInfo };
}

/**
 * 在给定的可读/可写流上启动换行分隔的 stdio MCP 服务。
 * @param {{ input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream, tools?: object[], serverInfo?: object, logger?: object }} [options]
 * @returns {Promise<void>}
 */
export function serveStdio(options = {}) {
  const input = options.input ?? process.stdin;
  const output = options.output ?? process.stdout;
  const server = createMcpServer(options);

  let buffer = '';
  const pending = new Set();

  const writeFrame = (frame) => {
    if (frame !== null && frame !== undefined) {
      output.write(`${JSON.stringify(frame)}\n`);
    }
  };

  const dispatchLine = (rawLine) => {
    const line = rawLine.trim();
    if (!line) return;

    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      writeFrame(jsonRpcError(null, -32700, 'Parse error'));
      return;
    }

    const task = Promise.resolve()
      .then(() => server.handleMessage(msg))
      .then((res) => writeFrame(res))
      .catch((err) => {
        const id = msg && typeof msg === 'object' && 'id' in msg ? msg.id : null;
        if (id !== undefined) {
          writeFrame(jsonRpcError(id, -32603, err instanceof Error ? err.message : String(err)));
        }
      })
      .finally(() => pending.delete(task));

    pending.add(task);
  };

  return new Promise((resolve, reject) => {
    input.setEncoding?.('utf8');

    input.on('data', (chunk) => {
      buffer += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      let nl;
      while ((nl = buffer.indexOf('\n')) !== -1) {
        const line = buffer.slice(0, nl);
        buffer = buffer.slice(nl + 1);
        dispatchLine(line);
      }
    });

    input.on('end', () => {
      if (buffer.trim()) {
        dispatchLine(buffer);
        buffer = '';
      }
      Promise.allSettled([...pending]).then(() => resolve());
    });

    input.on('error', reject);
  });
}
