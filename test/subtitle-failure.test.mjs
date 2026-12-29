/**
 * subtitle-failed.test.mjs — 「抓站点字幕失败了」必须和「没配 ASR」分得开（issue #86）。
 *
 * 病：`subtitles.js` 的 `fetchOnce()` 会返回 `no-ytdlp` / `no-subs` / `failed` / `needs-login`，
 * 但只有 `needs-login` 会被单独提示。其余几种一路掉到 `transcript="no-key"`，
 * 而 `no-key` 的含义是"没配 ASR、压根没尝试" —— 用户看到它就去配 ASR，
 * 可实际要修的是 yt-dlp。
 *
 * 判定收在 `subtitleMissSource()`（纯函数）和 `memoizable()`（纯函数）里，
 * 这里直接把四种 reason 都咬一遍。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { subtitleMissSource } from '../src/storyboard/transcript-pass.js';
import { checkBiliLogin, memoizable } from '../src/storyboard/subtitles.js';

test('no-ytdlp：尝试过但工具不在 → subtitle-failed，不是 no-key', () => {
  const got = subtitleMissSource({ remote: { ok: false, reason: 'no-ytdlp' }, willTranscribe: false });
  assert.equal(got.source, 'subtitle-failed');
  assert.equal(got.reason, 'no-ytdlp');
});

test('failed：带 detail 一起透出去（stderr 末段是唯一线索）', () => {
  const got = subtitleMissSource({
    remote: { ok: false, reason: 'failed', detail: 'ENOSPC: no space left on device' },
    willTranscribe: false,
  });
  assert.equal(got.source, 'subtitle-failed');
  assert.equal(got.reason, 'failed');
  assert.match(got.detail, /ENOSPC/);
  assert.ok(got.detail.length <= 300, '清单里不该塞一坨 stderr');
});

test('no-subs：这条片子确实没有站点字幕 → 仍然是 no-key（别把结论说成故障）', () => {
  const got = subtitleMissSource({ remote: { ok: false, reason: 'no-subs' }, willTranscribe: false });
  assert.equal(got.source, 'no-key');
});

test('needs-login：由 subtitleNeedsLogin 单独提示，这里维持 no-key', () => {
  const got = subtitleMissSource({ remote: { ok: false, reason: 'needs-login' }, willTranscribe: false });
  assert.equal(got.source, 'no-key');
});

test('会跑 ASR 时不下结论（字幕没抓到只是背景信息）', () => {
  assert.equal(subtitleMissSource({ remote: { ok: false, reason: 'no-ytdlp' }, willTranscribe: true }), null);
  assert.equal(subtitleMissSource({ remote: null, willTranscribe: true }), null);
});

test('没有远程字幕这一步（本地文件 / 显式关掉）→ no-key', () => {
  assert.equal(subtitleMissSource({ remote: null, willTranscribe: false }).source, 'no-key');
  assert.equal(subtitleMissSource({}).source, 'no-key');
});

// ---- memo：只有"结论不会变"的才缓存 ----

test('checkBiliLogin：Netscape cookies.txt 的 #HttpOnly_ 前缀不能当注释跳过', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-cookies-'));
  const file = join(dir, 'cookies.txt');
  await writeFile(file, [
    '# Netscape HTTP Cookie File',
    '#HttpOnly_.bilibili.com\tTRUE\t/\tTRUE\t0\tSESSDATA\tsess-value',
    '.bilibili.com\tTRUE\t/\tFALSE\t0\tbili_jct\tjct-value',
  ].join('\n'), 'utf8');
  const realFetch = globalThis.fetch;
  let sentCookie = '';
  globalThis.fetch = async (_url, opts) => {
    sentCookie = opts?.headers?.Cookie ?? '';
    return { json: async () => ({ code: 0, data: { isLogin: true, uname: 'tester', vipStatus: 1 } }) };
  };
  try {
    const r = await checkBiliLogin({ cookies: file, timeoutMs: 1000 });
    assert.equal(r.ok, true);
    assert.equal(r.reason, 'logged-in');
    assert.equal(r.uname, 'tester');
    assert.match(sentCookie, /SESSDATA=sess-value/);
    assert.match(sentCookie, /bili_jct=jct-value/);
  } finally {
    globalThis.fetch = realFetch;
    await rm(dir, { recursive: true, force: true });
  }
});

test('memo：成功和"确实没字幕"记住，环境类失败不记', () => {
  assert.equal(memoizable({ ok: true, segments: [] }), true);
  assert.equal(memoizable({ ok: false, reason: 'no-subs' }), true, '这条片子没字幕是结论，不随环境变');

  assert.equal(memoizable({ ok: false, reason: 'no-ytdlp' }), false, '装上 yt-dlp 就该重试');
  assert.equal(memoizable({ ok: false, reason: 'failed' }), false, '临时目录写不进去是瞬时的');
  assert.equal(memoizable({ ok: false, reason: 'needs-login' }), false, '登录完就该重试');
  assert.equal(memoizable(null), false);
});
