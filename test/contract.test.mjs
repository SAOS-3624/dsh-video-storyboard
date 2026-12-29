/**
 * contract.test.mjs — 用**宿主真实的** defineTool / validateArgs 校验工具定义。
 *
 * 为什么要这一步：单测里的桩件永远可能"复刻错"。而 schema 用了宿主不认的
 * 关键字时，不是"工具不好用"，而是 `ctx.tools.register()` 在 apply() 期间抛错
 * —— 整棵插件树连带应用一起起不来（dsh-video-lens 0.3.1 就这么崩过）。
 *
 * 找不到宿主包时自动 skip（CI 里没有本地 DSH 安装是正常的）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  helpToolSpec, locateToolSpec, probeToolSpec, storyboardToolSpec, subtitlesToolSpec,
  unloadToolSpec,
  validateToolArgs, validateZoomArgs, zoomToolSpec,
} from '../src/tool-spec.js';

const HOST_TOOLS = join(homedir(), '.dsh/profiles/node_modules/@deepseek-ai/dsh-tools/lib/index.js');
const CANDIDATES = [
  process.env.DSH_TOOLS_PATH,
  HOST_TOOLS,
  '/usr/local/lib/node_modules/@deepseek-ai/dsh-tools/lib/index.js',
].filter(Boolean);

let host;
let hostPath;
for (const candidate of CANDIDATES) {
  if (!existsSync(candidate)) continue;
  try {
    host = await import(pathToFileURL(candidate).href);
    hostPath = candidate;
    break;
  } catch {
    /* 换个候选 */
  }
}

test('contract: 宿主 defineTool 接受本工具的 schema', async (t) => {
  if (!host) return t.skip('host @deepseek-ai/dsh-tools not found');
  t.diagnostic(`host: ${hostPath}`);

  const spec = storyboardToolSpec();
  const tool = host.defineTool({ ...spec, execute: async () => ({ images: [], text: '' }) });

  assert.equal(tool.name, 'video_storyboard');
  assert.equal(tool.description.length > 100, true, 'description 应给模型足够上下文');
  assert.ok(tool.parameters?.properties?.input, '编译后的 JSON Schema 必须有 input 属性');
  assert.equal(tool.parameters.properties.input.type, 'string');
  assert.deepEqual(tool.parameters.required, ['input']);
  assert.ok(tool.output?.schema, '输出 schema 必须存在');
});

test('contract: 宿主 validateArgs 认这份参数（合法通过、缺参报错）', async (t) => {
  if (!host) return t.skip('host @deepseek-ai/dsh-tools not found');
  const spec = storyboardToolSpec();

  assert.deepEqual(host.validateArgs(spec.parameters, { input: 'D:/a.mp4' }), []);
  assert.deepEqual(
    host.validateArgs(spec.parameters, { input: 'D:/a.mp4', from: 10, to: 20, cells: 9 }),
    [],
  );
  assert.ok(host.validateArgs(spec.parameters, {}).length > 0, '缺 input 应报错');
  assert.ok(host.validateArgs(spec.parameters, { input: 123 }).length > 0, '类型错应报错');
  assert.ok(
    host.validateArgs(spec.parameters, { input: 'a', pick: 'blurry' }).length > 0,
    'enum 外的值应报错',
  );
  // `tierMap` 故意不声明 8 个子属性（省 480 字符常驻 JSON），所以这里钉住两件事：
  // 正常的映射必须过，非对象必须在这里就被挡；键/值的 1..8 由 validateToolArgs 兜。
  assert.deepEqual(host.validateArgs(spec.parameters, { input: 'a', tierMap: { 1: 3, 5: 4 } }), []);
  assert.ok(
    host.validateArgs(spec.parameters, { input: 'a', tierMap: 'nope' }).length > 0,
    'tierMap 不是对象时应报错',
  );
  assert.ok(validateToolArgs({ input: 'a', tierMap: { 9: 3 } }).length > 0, 'tier 越界要由 execute 挡住');
  assert.ok(validateToolArgs({ input: 'a', tierMap: { 1: 'x' } }).length > 0, '值不是整数也要挡住');
});

test('contract: 渲染产出 image + text 两种内容块', async (t) => {
  if (!host) return t.skip('host @deepseek-ai/dsh-tools not found');
  const spec = storyboardToolSpec();
  const blocks = spec.output.render({ input: 'x' }, { images: [{ attachmentId: 'a' }], text: 'hi' });
  assert.equal(blocks.length, 2);
  assert.equal(blocks[0].type, 'image');
  assert.equal(blocks[1].type, 'text');
  assert.equal(blocks[1].text, 'hi');
});

test('contract: video_zoom 的 schema 同样过宿主 defineTool', async (t) => {
  if (!host) return t.skip('host @deepseek-ai/dsh-tools not found');
  const spec = zoomToolSpec();
  const tool = host.defineTool({ ...spec, execute: async () => ({ images: [], text: '' }) });
  assert.equal(tool.name, 'video_zoom');
  // from/to 只有在没有 cellId 时才必需：schema 必须放行 { input, cellId }，
  // 否则视频格寻址在宿主参数校验阶段就死了。
  assert.deepEqual(tool.parameters.required.sort(), ['input']);
  assert.deepEqual(host.validateArgs(spec.parameters, { input: 'a.mp4', cellId: 8 }), []);
  assert.deepEqual(host.validateArgs(spec.parameters, { input: 'a.mp4', from: 10, to: 20 }), []);
  assert.deepEqual(host.validateArgs(spec.parameters, { input: 'a.mp4' }), [],
    'schema 层放行；缺窗口由 validateZoomArgs 报更明确的错');
  assert.ok(validateZoomArgs({ input: 'a.mp4' }).length > 0, '缺 from/to 且无 cellId，本地必须挡住');
  // 这两个参数以前只在 handler 里被读取、没有进 schema，宿主传不进来。
  assert.equal(spec.parameters.transcriptFile.type, 'string');
  assert.deepEqual(spec.parameters.detail.enum, ['low', 'med', 'high']);
  assert.deepEqual(host.validateArgs(spec.parameters, {
    input: 'a.mp4', cellId: 1, transcriptFile: 'subs.srt', detail: 'high',
  }), []);
  assert.deepEqual(validateZoomArgs({
    input: 'a.mp4', cellId: 1, transcriptFile: 'subs.srt', detail: 'high',
  }), []);
  assert.ok(validateZoomArgs({ input: 'a.mp4', cellId: 1, transcriptFile: '' }).length > 0);
  assert.ok(validateZoomArgs({ input: 'a.mp4', cellId: 1, detail: 'ultra' }).length > 0);
  // 这两个也是 board.js 会读、schema 以前没有的（审计扫出来的）
  assert.equal(spec.parameters.ocr.type, 'boolean');
  assert.equal(spec.parameters.scanHeight.type, 'integer');
  assert.deepEqual(host.validateArgs(spec.parameters, { input: 'a.mp4', from: 0, to: 5, ocr: false, scanHeight: 720 }), []);
  assert.ok(validateZoomArgs({ input: 'a.mp4', from: 0, to: 5, scanHeight: 40 }).length > 0);
  // 宿主 schema 没有数值上限，maxFrames:300 会被放行 —— 这正是本地校验必须存在的理由
  assert.deepEqual(host.validateArgs(spec.parameters, { input: 'a', from: 1, to: 2, maxFrames: 300 }), []);
  assert.ok(validateZoomArgs({ input: 'a', from: 1, to: 2, maxFrames: 300 }).length > 0, '本地必须挡住');
});

test('contract: video_locate 暴露 cookies / allowAnonymous', async (t) => {
  if (!host) return t.skip('host @deepseek-ai/dsh-tools not found');
  const spec = locateToolSpec();
  const tool = host.defineTool({ ...spec, execute: async () => ({ text: '' }) });
  assert.equal(tool.name, 'video_locate');
  assert.equal(spec.parameters.cookies.type, 'string');
  assert.equal(spec.parameters.allowAnonymous.type, 'boolean');
  assert.deepEqual(
    host.validateArgs(spec.parameters, {
      input: 'a.mp4', query: 'x', cookies: 'c.txt', allowAnonymous: true,
    }),
    [],
  );
});

test('contract: video_probe 的 schema 同样过宿主 defineTool', async (t) => {
  if (!host) return t.skip('host @deepseek-ai/dsh-tools not found');
  const spec = probeToolSpec();
  const tool = host.defineTool({ ...spec, execute: async () => ({ text: '' }) });
  assert.equal(tool.name, 'video_probe');
  assert.deepEqual(tool.parameters.required, ['input']);
  assert.deepEqual(host.validateArgs(spec.parameters, { input: 'a.mp4' }), []);
  assert.ok(host.validateArgs(spec.parameters, {}).length > 0);
  // 只返回文本，不该有 image 块
  const blocks = spec.output.render({ input: 'a' }, { text: 'hi' });
  assert.equal(blocks.length, 1);
  assert.equal(blocks[0].type, 'text');
});

test('本地兜底校验：越界参数被自己挡住（schema 子集不支持 min/max）', () => {
  assert.deepEqual(validateToolArgs({ input: 'a.mp4' }), []);
  assert.ok(validateToolArgs({}).length > 0);
  assert.ok(validateToolArgs({ input: 'a', maxFrames: 9999 }).length > 0 === false, '9999 还是合法上限内');
  assert.deepEqual(validateToolArgs({ input: 'a', maxFrames: 0 }), [], '0 = 不封顶，合法');
  assert.ok(validateToolArgs({ input: 'a', maxFrames: -1 }).length > 0);
  assert.ok(validateToolArgs({ input: 'a', maxFrames: 20_000 }).length > 0);
  assert.ok(validateToolArgs({ input: 'a', from: 10, to: 5 }).length > 0);
  assert.ok(validateToolArgs({ input: 'a', strategy: 'turbo' }).length > 0);
  assert.ok(validateToolArgs({ input: 'a', budget: 1_700_000 }).length > 0, '超过 1300x1300 的预算要挡住');
  assert.deepEqual(validateToolArgs({ input: 'a', budget: 1_200_000 }), [], '1.2M 现在是合法的（1300 边以内）');
});

test('本地兜底校验：帧数上限与档位策略都在允许集合里', () => {
  assert.deepEqual(validateToolArgs({ input: 'a', maxFrames: 96 }), []);
  assert.deepEqual(validateToolArgs({ input: 'a', maxFrames: 10_000 }), [], '10000 是上限');
  assert.ok(validateToolArgs({ input: 'a', maxFrames: 10_001 }).length > 0, '10001 要挡住');
  for (const s of ['quality', 'balanced', 'saver', 'frugal']) {
    assert.deepEqual(validateToolArgs({ input: 'a', strategy: s }), []);
  }
});


test('本地兜底校验：zoom 要求 from/to 且区间有效', () => {
  assert.deepEqual(validateZoomArgs({ input: 'a', from: 0, to: 5 }), []);
  assert.ok(validateZoomArgs({ input: 'a' }).length > 0);
  assert.ok(validateZoomArgs({ input: 'a', from: 5, to: 5 }).length > 0);
  assert.ok(validateZoomArgs({ input: 'a', from: -1, to: 5 }).length > 0);
  assert.ok(validateZoomArgs({ input: 'a', from: 0, to: 5, maxFrames: 300 }).length > 0);
});

test('contract: 常驻文案有预算（七个工具的 description + 参数说明每轮都要重发）', () => {
  // 2026-11-06 把"为什么/多少 token/实测数字"搬进 video_help 之后：五个工具的常驻文案
  // 6306 → 5770，加上 video_help 自己 274 一共 6044。这条预算防它长回去 ——
  // 真要写，写进 src/storyboard/help.js（按需取，零常驻）。
  // 0.10.0 加 video_unload（#114 手动卸载旧图）常驻文案约 300 字符，预算相应放到 6700。
  const sizeOf = (s) => (s.description ?? '').length
    + Object.values(s.parameters ?? {}).reduce((n, v) => n + (v?.description?.length ?? 0), 0);
  const specs = [
    storyboardToolSpec(), zoomToolSpec(), probeToolSpec(), locateToolSpec(),
    subtitlesToolSpec(), unloadToolSpec(), helpToolSpec(),
  ];
  const total = specs.reduce((n, s) => n + sizeOf(s), 0);
  assert.ok(total <= 6700, `七个工具的常驻文案合计 ${total} 字符，超了预算 6700 —— 请搬进 help.js`);
  for (const s of specs) {
    assert.ok(sizeOf(s) <= 2400, `${s.name} 的常驻文案 ${sizeOf(s)} 字符，超了单个工具预算 2400`);
  }
});
