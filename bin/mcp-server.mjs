#!/usr/bin/env node
/**
 * mcp-server.mjs — `dsh-video-storyboard` 的 stdio MCP Server 入口。
 *
 * 用于 Antigravity 插件（见根目录 `plugin.json` + `mcp_config.json`）或任意
 * 支持 stdio MCP 的客户端。stdout 仅用于输出 JSON-RPC 帧，日志统一转到 stderr。
 */

import { serveStdio } from '../src/mcp/server.js';

// 防御性重定向：避免依赖链中任何意外的 console.log 污染 MCP stdout 流
console.log = (...args) => console.error(...args);

await serveStdio();
