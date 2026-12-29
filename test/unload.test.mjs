/**
 * unload.test.mjs — `video_unload` 手动卸载工具（#114）。
 *
 * 验证：只写本插件出的图的 image/offload 事件（用户截图不动）、keep 语义、
 * 拿得到会话上下文、以及各种失败都变成可读文本而不是把工具调用炸穿。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execute } from '../src/tools/unload.js';
import { unloadToolSpec } from '../src/storyboard/tool-spec.js';

const own = (id, bytes = 1024) => ({
  type: 'image',
  attachment: { attachmentId: `sha256:own-${id}`, bytes, name: `storyboard-${id}.png` },
});
const shot = (id, bytes = 2048) => ({
  type: 'image',
  attachment: { attachmentId: `sha256:shot-${id}`, bytes, name: 'screenshot.png' },
});
const msg = (seq, content) => ({
  type: 'user/message', seq, surfaceOp: 'append',
  data: { message: { role: 'user', content } },
});

function fakeSession(events) {
  const appended = [];
  return {
    appended,
    session: {
      snapshotEvents: () => events,
      append: (type, data) => { appended.push({ type, data }); },
    },
  };
}

test('unload 工具 spec：名字/参数/output 基本形状', () => {
  const spec = unloadToolSpec();
  assert.equal(spec.name, 'video_unload');
  assert.deepEqual(Object.keys(spec.parameters), ['keep']);
  assert.equal(spec.output.schema.properties.text.type, 'string');
});

test('有会话：只卸载插件自己的旧图，用户截图不动，默认 keep=0 全卸', async () => {
  const events = [
    msg(1, [own(1)]),
    msg(2, [shot(1)]),
    msg(3, [shot(2), own(2)]),
  ];
  const { session, appended } = fakeSession(events);
  const out = await execute({ get: () => null }, {}, { agent: { session } });
  assert.equal(appended.length, 1);
  assert.equal(appended[0].type, 'image/offload');
  assert.deepEqual(appended[0].data.targets, [
    { seq: 1, imageIndexes: [0] },
    { seq: 3, imageIndexes: [1] },
  ]);
  assert.match(out.text, /Unloaded 2 older storyboard image/);
  assert.match(out.text, /User-uploaded screenshots were not touched/);
});

test('keep=1：保留最新一张插件图，其余卸载', async () => {
  const events = [msg(1, [own(1)]), msg(2, [own(2)]), msg(3, [own(3)])];
  const { session, appended } = fakeSession(events);
  const out = await execute({ get: () => null }, { keep: 1 }, { agent: { session } });
  assert.deepEqual(appended[0].data.targets, [
    { seq: 1, imageIndexes: [0] },
    { seq: 2, imageIndexes: [0] },
  ]);
  assert.match(out.text, /Unloaded 2 older storyboard image\(s\); kept the newest 1/);
});

test('没有会话上下文：返回可读文字，不抛', async () => {
  const out = await execute({}, {});
  assert.match(out.text, /No active session/);
});

test('会话里没有插件图：明确说 Nothing to unload，不写空事件', async () => {
  const { session, appended } = fakeSession([msg(1, [shot(1)])]);
  const out = await execute({}, {}, { agent: { session } });
  assert.equal(appended.length, 0);
  assert.match(out.text, /No storyboard images/);
});

test('keep 已经覆盖全部：不写事件，说明原因', async () => {
  const { session, appended } = fakeSession([msg(1, [own(1)]), msg(2, [own(2)])]);
  const out = await execute({}, { keep: 5 }, { agent: { session } });
  assert.equal(appended.length, 0);
  assert.match(out.text, /Nothing to unload/);
  assert.match(out.text, /keep=5/);
});

test('keep 越界：抛 invalid arguments', async () => {
  await assert.rejects(() => execute({}, { keep: -1 }, {}), /keep must be an integer 0-100/);
  await assert.rejects(() => execute({}, { keep: 101 }, {}), /keep must be an integer 0-100/);
  await assert.rejects(() => execute({}, { keep: 1.5 }, {}), /keep must be an integer 0-100/);
});

test('snapshotEvents 抛错 / 返回非数组：变成可读文字', async () => {
  const throwing = { snapshotEvents: () => { throw new Error('boom'); }, append: () => {} };
  const a = await execute({}, {}, { agent: { session: throwing } });
  assert.match(a.text, /Could not read this session/);
  const weird = { snapshotEvents: () => null, append: () => {} };
  const b = await execute({}, {}, { agent: { session: weird } });
  assert.match(b.text, /does not expose the session event log/);
});

test('applyOffload 失败（append 抛错）：返回失败说明，不炸穿', async () => {
  const session = {
    snapshotEvents: () => [msg(1, [own(1)])],
    append: () => { throw new Error('target seq is not a current surface node'); },
  };
  const out = await execute({}, {}, { agent: { session } });
  assert.match(out.text, /Could not unload images: target seq is not a current surface node/);
});
