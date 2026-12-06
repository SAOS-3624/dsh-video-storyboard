/**
 * direct-url.test.mjs — 直链记录的字段归一。
 *
 * `fetch.js` 的 frameSource 用 `uri`、`resolveDirectUrl` 用 `url`，而 `pipeline.js` 只读 `.uri`。
 * 不归一的话"重新解析成功"的直链会被静默丢掉：高清 zoom 退回本地低清，
 * 输出与扫描档 zoom 逐字节相同，清单却仍写 reads 1080p。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { frameSourceFromDirect } from '../src/storyboard/direct-url.js';

test('frameSourceFromDirect: resolveDirectUrl 的 url 归一成管线认识的 uri', () => {
  const direct = {
    url: 'https://cdn.example/v.mp4?deadline=1',
    height: 1080,
    userAgent: 'UA/1.0',
    referer: 'https://example/',
    expiresAt: 1_700_000_000_000,
  };
  assert.deepEqual(frameSourceFromDirect(direct), {
    uri: 'https://cdn.example/v.mp4?deadline=1',
    userAgent: 'UA/1.0',
    referer: 'https://example/',
    height: 1080,
    expiresAt: 1_700_000_000_000,
  });
});

test('frameSourceFromDirect: 已经是 frameSource 形状时保留 uri（缓存命中那条路）', () => {
  assert.deepEqual(
    frameSourceFromDirect({ uri: 'https://cdn.example/v.mp4', userAgent: 'UA' }),
    { uri: 'https://cdn.example/v.mp4', userAgent: 'UA', referer: undefined, height: undefined, expiresAt: undefined },
  );
});

test('frameSourceFromDirect: null 与没有地址的输入都返回 null', () => {
  assert.equal(frameSourceFromDirect(null), null);
  assert.equal(frameSourceFromDirect(undefined), null);
  assert.equal(frameSourceFromDirect({}), null);
  assert.equal(frameSourceFromDirect({ height: 1080 }), null);
});
