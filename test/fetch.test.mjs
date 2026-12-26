import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync as fsExistsSync } from 'node:fs';
import { mkdtemp, mkdir, readdir, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { assertFetchableUrl, assertFetchableUrlResolved, isHttpUrl, isPrivateAddress, normalizeUrl } from '../src/storyboard/url.js';
import { discoverYtdlp, explainYtdlpError, formatSelector, loadVideoConfig, resolveAuth, summariseInfo, unwrapSingle } from '../src/storyboard/ytdlp.js';
import { audioEvidence, fetchMedia } from '../src/storyboard/fetch.js';
import { freeBytes, holdMediaDir, isMediaDirActive, mediaDir, mediaKey, mediaMaxBytes, pruneMedia } from '../src/storyboard/media-store.js';
import { DEFAULT_FFMPEG, probeVideo } from '../src/storyboard/probe.js';
import { pickVideoFormat, resolveDirectUrl, __clearDirectCache } from '../src/storyboard/direct-url.js';

/* ---------------------------------------------------------------- 链接判别 */

test('isHttpUrl: 只认 http(s)，裸路径与 file:// 都不算', () => {
  assert.equal(isHttpUrl('https://www.bilibili.com/video/BV1xx'), true);
  assert.equal(isHttpUrl('http://example.com/a.mp4'), true);
  assert.equal(isHttpUrl('D:/videos/a.mp4'), false);
  assert.equal(isHttpUrl('C:\\videos\\a.mp4'), false);
  assert.equal(isHttpUrl('file:///c:/a.mp4'), false);
  assert.equal(isHttpUrl(undefined), false);
});

test('assertFetchableUrl: 拒绝内网与回环（防 SSRF）', () => {
  for (const bad of [
    'http://127.0.0.1/a', 'http://localhost/a', 'http://10.0.0.5/a',
    'http://192.168.1.1/a', 'http://172.16.0.1/a', 'http://169.254.169.254/latest/meta-data',
  ]) {
    assert.throws(() => assertFetchableUrl(bad), /private\/loopback|only http/, bad);
  }
  assert.equal(assertFetchableUrl('https://www.bilibili.com/video/BV1xx'), 'https://www.bilibili.com/video/BV1xx');
});

/**
 * AploSec 2026-12-03 报告的三种绕过（v6 映射、链路本地、尾随点）。
 * 这条测试的意义不是"再验一遍正则"，而是**把已知绕过钉死在用例里** ——
 * 以后谁改守卫，先得让这几行继续绿。
 */
test('assertFetchableUrl: 已知绕过（IPv4 映射 / fe80 / 尾随点 / 单标签名）必须继续拒', () => {
  for (const bad of [
    'http://[::ffff:127.0.0.1]:8080/mapped',
    'http://[::ffff:169.254.169.254]/',
    'http://[fe80::1]:8080/',
    'http://localhost.:8080/dot',
    'http://LOCALHOST:8080/',
    'http://[::1]/', 'http://[::]/', 'http://0.0.0.0/',
    'http://100.64.1.1/', 'http://[fd00::1]/', 'http://nas/', 'http://printer.local/',
  ]) {
    assert.throws(() => assertFetchableUrl(bad), /private\/loopback/, bad);
  }
  // 公网 v4/v6 不能被误伤
  for (const good of ['http://8.8.8.8/a', 'https://[2606:4700:4700::1111]/a']) {
    assert.equal(assertFetchableUrl(good), good);
  }
});

test('assertFetchableUrlResolved: 域名解析到内网也要拒（字面量看不出）', async () => {
  const lookup = async () => [{ address: '10.1.2.3', family: 4 }];
  await assert.rejects(
    () => assertFetchableUrlResolved('http://innocent.example.com/a', { lookup }),
    /resolves to a private host/,
  );
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  assert.equal(await assertFetchableUrlResolved('http://ok.example.com/a', { lookup: publicLookup }),
    'http://ok.example.com/a');
  // 解析不了 ⇒ 不编假错，交给下游报原始错误
  const brokenLookup = async () => { throw Object.assign(new Error('nope'), { code: 'ENOTFOUND' }); };
  assert.equal(await assertFetchableUrlResolved('http://gone.example.com/a', { lookup: brokenLookup }),
    'http://gone.example.com/a');
});

test('assertFetchableUrlResolved: fake-ip 环境可显式放行解析层，字面量私网仍拒', async () => {
  // Clash/Mihomo 等把任意域名解析到 198.18/15 的 fake-ip；默认必须继续拒。
  const fakeLookup = async () => [{ address: '198.18.0.221', family: 4 }];
  await assert.rejects(
    () => assertFetchableUrlResolved('http://video.example.com/a', { lookup: fakeLookup }),
    /resolves to a private host/,
  );
  const env = { DSH_VIDEO_ALLOW_PRIVATE_HOSTS: '1' };
  assert.equal(
    await assertFetchableUrlResolved('http://video.example.com/a', { lookup: fakeLookup, env }),
    'http://video.example.com/a',
  );
  // 开关只跳过解析层，字面量 127/10/169.254 不能被它放进来。
  await assert.rejects(
    () => assertFetchableUrlResolved('http://127.0.0.1/a', { lookup: fakeLookup, env }),
    /private\/loopback/,
  );
});

/**
 * `dns.lookup` 回来的 AAAA 原文是**带点**的（`::ffff:127.0.0.1`），不是 WHATWG 归一后的
 * `::ffff:7f00:1`。展开 `::` 时点分尾必须落在**最后两组** —— 放前面就解析成
 * `0:0:0:0:0:7f00:1:ffff`，映射判据（`g[5]===0xffff`）认不出，回环从**解析层**漏过去。
 */
test('assertFetchableUrlResolved: 解析层点到点分的 IPv4 映射要拒（AAAA 原文来自 dns.lookup）', async () => {
  for (const address of ['::ffff:127.0.0.1', '::ffff:169.254.169.254', '::ffff:10.0.0.1']) {
    const lookup = async () => [{ address, family: 6 }];
    await assert.rejects(
      () => assertFetchableUrlResolved('http://innocent.example.com/a', { lookup }),
      /resolves to a private host/,
      address,
    );
  }
  // 同一段映射地址的公网版本不能误伤
  const lookup = async () => [{ address: '::ffff:93.184.216.34', family: 6 }];
  assert.equal(await assertFetchableUrlResolved('http://ok.example.com/a', { lookup }),
    'http://ok.example.com/a');
});

test('isPrivateAddress: NAT64 / 6to4 里嵌的内网 v4 也算内网', () => {
  // 64:ff9b::/96、2002::/16 只在内嵌 v4 是内网时拒，避免误伤正常公网 v6
  for (const bad of ['64:ff9b::7f00:1', '64:ff9b::a9fe:a9fe', '2002:7f00:1::1', '2002:a00:1::1']) {
    assert.equal(isPrivateAddress(bad), true, bad);
  }
  for (const good of ['64:ff9b::5db8:d822', '2002:5db8:d822::1', '2606:4700:4700::1111']) {
    assert.equal(isPrivateAddress(good), false, good);
  }
  // 非法写法不猜：返回 false，交给上游按"不是 IP"处理
  for (const junk of ['::ffff:999.0.0.1', '1:2:3::4::5', 'gggg::1']) {
    assert.equal(isPrivateAddress(junk), false, junk);
  }
});

test('normalizeUrl: 去掉站外跟踪参数，但保留分P', () => {
  const a = normalizeUrl('https://www.bilibili.com/video/BV1xx?spm_id_from=333.999&vd_source=abc&p=2');
  assert.ok(!a.includes('spm_id_from'));
  assert.ok(!a.includes('vd_source'));
  assert.ok(a.includes('p=2'), '分P 必须保留，否则不同 P 会撞同一个缓存键');
});

test('normalizeUrl: 同一链接的两种写法得到同一个键', () => {
  const a = normalizeUrl('https://www.bilibili.com/video/BV1xx?spm_id_from=1');
  const b = normalizeUrl('https://WWW.bilibili.com/video/BV1xx');
  assert.equal(mediaKey(a, 360), mediaKey(b, 360));
});

test('mediaKey: 清晰度不同 → 键不同', () => {
  const u = 'https://example.com/v';
  assert.notEqual(mediaKey(u, 360), mediaKey(u, 1080));
});

/* ---------------------------------------------------------------- 格式选择 */

test('formatSelector: C站是 DASH，必须 bv*+ba 而不是 b', () => {
  // 渐进式单文件优先（快、不用合流），拿不到再退 DASH
  assert.equal(formatSelector(360), 'b[height<=360][acodec!=none]/bv*[height<=360]+ba/b[height<=360][acodec!=none]/bv*+ba/b');
  assert.equal(formatSelector(1080, { withAudio: false }), 'b[height<=1080]/bv*[height<=1080]/bv*/b');
  assert.equal(formatSelector(0), 'bv*+ba/b[acodec!=none]/b');
});

test('formatSelector: 末尾必须留无筛选兜底（竖屏 height 是长边，会一个都匹配不到）', () => {
  // 9:16 视频在 yt-dlp 里是 360x640 / 480x852：height<=480 匹配不到任何格式
  assert.ok(formatSelector(480).endsWith('/bv*+ba/b'));
  assert.ok(formatSelector(480).startsWith('b[height<=480][acodec!=none]'), '先试渐进式，但必须带音轨');
  assert.ok(formatSelector(480, { withAudio: false }).endsWith('/bv*/b'));
});

test('summariseInfo: 只统计有画面的轨道，高度去重升序', () => {
  const s = summariseInfo({
    title: 't', duration: 90.5,
    formats: [
      { vcodec: 'none', acodec: 'mp4a', height: null },
      { vcodec: 'avc1', height: 720 },
      { vcodec: 'avc1', height: 360 },
      { vcodec: 'avc1', height: 720 },
      { vcodec: 'avc1', height: 1080 },
    ],
  });
  assert.deepEqual(s.heights, [360, 720, 1080]);
  assert.equal(s.maxHeight, 1080);
  assert.equal(s.title, 't');
  assert.equal(s.duration, 90.5);
});

test('summariseInfo: 没有任何画面轨道时 maxHeight 为 null，不臆造', () => {
  const s = summariseInfo({ formats: [{ vcodec: 'none', acodec: 'mp4a' }] });
  assert.deepEqual(s.heights, []);
  assert.equal(s.maxHeight, null);
});

test('unwrapSingle: 播放列表取第一个条目，空列表明确报错', () => {
  assert.deepEqual(unwrapSingle({ _type: 'playlist', entries: [{ id: 'a' }] }, 'u'), { id: 'a' });
  assert.deepEqual(unwrapSingle({ id: 'b' }, 'u'), { id: 'b' });
  assert.throws(() => unwrapSingle({ _type: 'playlist', entries: [] }, 'u'), /no playable entry/);
});

/* ---------------------------------------------------------------- 认证 */

test('resolveAuth: 没 cookie 不阻断，返回 anonymous + 一条告警', async () => {
  // 早期版本在这里直接抛错。实测反例：BV1BK411Q7ys 匿名就有 1080p，硬拦只会
  // 让模型白跑好几轮排查。现在改成"先探再判断"。
  const auth = await resolveAuth({ env: { DSH_HOME: tmpdir() }, config: {} });
  assert.equal(auth.kind, 'anonymous');
  assert.equal(auth.cookiesPath, null);
  assert.match(auth.warning, /not guaranteed/);
  assert.match(auth.warning, /video\.json/);
});

test('resolveAuth: allowAnonymous 表示"我知道是匿名，别提醒我"', async () => {
  const auth = await resolveAuth({ env: {}, config: {}, allowAnonymous: true });
  assert.equal(auth.kind, 'anonymous');
  assert.equal(auth.warning, null, '显式认了匿名就不该再唠叨');
});

test('resolveAuth: 指向不存在的 cookie 文件时直接报错，不悄悄转匿名', async () => {
  await assert.rejects(() => resolveAuth({ cookies: join(tmpdir(), 'no-such-cookies.txt'), env: {}, config: {} }),
    /cookies file not found/);
});

test('loadVideoConfig: 读不到时返回空对象，不抛错', async () => {
  const config = await loadVideoConfig({ env: { DSH_HOME: join(tmpdir(), 'definitely-no-dsh-home') } });
  assert.deepEqual(config, {});
});

test('resolveAuth: ~/.dsh/video.json 里的 cookies 会被用上（桌面版读不到 setx 变量）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cfg-'));
  try {
    const cookies = join(root, 'ck.txt');
    await writeFile(cookies, '# Netscape\n', 'utf8');
    await writeFile(join(root, 'video.json'), JSON.stringify({ cookies }), 'utf8');
    const auth = await resolveAuth({ env: { DSH_HOME: root } });
    assert.equal(auth.kind, 'cookies');
    assert.equal(auth.cookiesPath, cookies);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('resolveAuth: 环境变量优先于配置文件', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-cfg2-'));
  try {
    const fromFile = join(root, 'a.txt');
    const fromEnv = join(root, 'b.txt');
    await writeFile(fromFile, '# Netscape\n', 'utf8');
    await writeFile(fromEnv, '# Netscape\n', 'utf8');
    await writeFile(join(root, 'video.json'), JSON.stringify({ cookies: fromFile }), 'utf8');
    const auth = await resolveAuth({ env: { DSH_HOME: root, DSH_VIDEO_COOKIES: fromEnv } });
    assert.equal(auth.cookiesPath, fromEnv);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- 错误翻译 */

test('explainYtdlpError: 四种常见失败各自给出可执行的结论', () => {
  assert.match(explainYtdlpError('ERROR: Failed to decrypt with DPAPI'), /App-Bound/);
  assert.match(explainYtdlpError('ERROR: Sign in to confirm you are not a bot'), /SESSDATA may also have expired/);
  assert.match(explainYtdlpError('ERROR: HTTP Error 412: Precondition Failed'), /rate-limited/);
  assert.match(explainYtdlpError('ERROR: Requested format is not available'), /DASH tracks/);
});

test('explainYtdlpError: 认不出的错误保留最后三行，不吞', () => {
  const msg = explainYtdlpError('line1\nline2\nline3\nline4', 3);
  assert.match(msg, /exited 3/);
  assert.match(msg, /line4/);
});

/* ---------------------------------------------------------------- 端到端（假 yt-dlp） */

const FAKE_SOURCE = `
import { mkdirSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
const args = process.argv.slice(2);
if (process.env.FAKE_ARGS_FILE) writeFileSync(process.env.FAKE_ARGS_FILE, JSON.stringify(args));
if (args.includes('--version')) { console.log('9999.01.01'); process.exit(0); }
if (process.env.FAKE_FAIL === '1') {
  console.error('ERROR: Sign in to confirm you are not a bot');
  process.exit(1);
}
if (args.includes('-J')) {
  console.log(JSON.stringify({
    title: 'fake video', duration: 60,
    filesize_approx: 1024 * 1024,
    formats: [
      { vcodec: 'none', acodec: 'mp4a', url: 'https://cdn/audio.m4a' },
      { vcodec: 'avc1', height: 360, tbr: 300, url: 'https://cdn/v360.mp4', http_headers: { Referer: 'https://www.bilibili.com/' } },
      { vcodec: 'avc1', height: 720, tbr: 900, url: 'https://cdn/v720.mp4' },
      { vcodec: 'avc1', height: 1080, tbr: 1500, url: 'https://cdn/v1080.mp4?deadline=1793121239' },
    ],
  }));
  process.exit(0);
}
const outAt = args.indexOf('-o');
if (outAt !== -1) {
  const real = args[outAt + 1].replace('%(ext)s', process.env.FAKE_EXT || 'mp4');
  mkdirSync(dirname(real), { recursive: true });
  writeFileSync(real, Buffer.alloc(2048, 7));
}
console.log('[download] 100%');
`;

async function makeHarness() {
  // 直链缓存是模块级的，测试之间必须隔离 —— 否则上一条用例记住的 URL 会被下一条命中
  __clearDirectCache();
  const root = await mkdtemp(join(tmpdir(), 'dsh-fetch-'));
  const fake = join(root, 'fake-ytdlp.mjs');
  await writeFile(fake, FAKE_SOURCE, 'utf8');
  const media = join(root, 'media');
  const cookies = join(root, 'cookies.txt');
  await writeFile(cookies, '# Netscape HTTP Cookie File\n.bilibili.com\tTRUE\t/\tFALSE\t1\tSESSDATA\tx\n', 'utf8');
  const ytdlp = { bin: process.execPath, prefix: [fake] };
  // DSH_HOME 指向临时目录：否则 resolveAuth 会去读真实的 ~/.dsh/video.json，
  // 让测试结果依赖这台机器上配了什么
  const env = { DSH_VIDEO_MEDIA_DIR: media, DSH_VIDEO_MEDIA_MAX_MB: '300', DSH_HOME: root };
  return { root, media, cookies, ytdlp, env, fake, cleanup: () => rm(root, { recursive: true, force: true }) };
}

test('fetchMedia: 解析 → 下载 → 第二次命中缓存', async () => {
  const h = await makeHarness();
  try {
    const first = await fetchMedia('https://www.bilibili.com/video/BV1xx', {
      ytdlp: h.ytdlp, env: h.env, cookies: h.cookies,
    });
    assert.equal(first.source.cached, false);
    assert.equal(first.source.maxAvailable, 1080);
    assert.deepEqual(first.source.availableHeights, [360, 720, 1080]);
    assert.equal(first.source.auth, 'cookies');
    assert.equal(first.source.scanActual, 360);
    assert.equal(first.source.zoomTarget, 1080);
    assert.equal(first.source.degraded, undefined, '能拿到 1080 就不该标降级');
    assert.equal((await stat(first.path)).size, 2048);

    const second = await fetchMedia('https://www.bilibili.com/video/BV1xx', {
      ytdlp: h.ytdlp, env: h.env, cookies: h.cookies,
    });
    assert.equal(second.source.cached, true, '同一条链接第二次必须命中，否则下游缓存全部失效');
    assert.equal(second.path, first.path, '路径必须稳定');
    // meta.json 是“这条链接能拿到什么”的唯一副本：命中时读不到它，
    // maxAvailable/zoomTarget 会凭空消失，下游会把 1080p 源当成未知档。
    assert.equal(second.source.maxAvailable, 1080, '缓存命中必须保留 meta 里的最高档');
    assert.deepEqual(second.source.availableHeights, [360, 720, 1080], '缓存命中必须保留可选清晰度');
    assert.equal(second.source.zoomTarget, 1080, '缓存命中必须保留 zoom 目标档');
  } finally {
    await h.cleanup();
  }
});

test('fetchMedia: 把 ffmpeg 路径传给 yt-dlp 用于 DASH 合流', async () => {
  const h = await makeHarness();
  const argsFile = join(h.root, 'args.json');
  const prev = process.env.FAKE_ARGS_FILE;
  process.env.FAKE_ARGS_FILE = argsFile;
  try {
    const ffmpegPath = join(h.root, process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg');
    await fetchMedia('https://www.bilibili.com/video/BV1dash-ffmpeg', {
      ytdlp: h.ytdlp, env: h.env, cookies: h.cookies, scanHeight: 360, ffmpegPath,
    });
    const args = JSON.parse(await readFile(argsFile, 'utf8'));
    const at = args.indexOf('--ffmpeg-location');
    assert.ok(at >= 0, '必须把 ffmpeg 位置传给 yt-dlp，否则 DASH 合流会静默失败');
    assert.equal(args[at + 1], ffmpegPath);
  } finally {
    if (prev === undefined) delete process.env.FAKE_ARGS_FILE; else process.env.FAKE_ARGS_FILE = prev;
    await h.cleanup();
  }
});

test('fetchMedia: DASH 产出 video.f100022.mp4 时收敛到 video.mp4', async () => {
  const h = await makeHarness();
  const prev = process.env.FAKE_EXT;
  process.env.FAKE_EXT = 'f100022.mp4';
  try {
    const r = await fetchMedia('https://www.bilibili.com/video/BV1dash', {
      ytdlp: h.ytdlp, env: h.env, cookies: h.cookies, scanHeight: 360,
    });
    assert.equal(r.path.endsWith('video.mp4'), true, '最终路径必须是稳定的 video.mp4');
    assert.equal((await stat(r.path)).size, 2048);
    assert.equal(r.source.bytes, 2048);
    assert.ok(!(await readdir(h.media, { recursive: true })).some((n) => String(n).includes('f100022')));
  } finally {
    if (prev === undefined) delete process.env.FAKE_EXT; else process.env.FAKE_EXT = prev;
    await h.cleanup();
  }
});

test('fetchMedia: 只有音频轨时报清楚的错，不把 m4a 改名成 video.mp4', async () => {
  const h = await makeHarness();
  const prev = process.env.FAKE_EXT;
  process.env.FAKE_EXT = 'm4a';
  try {
    await assert.rejects(
      () => fetchMedia('https://www.bilibili.com/video/BV1audio', {
        ytdlp: h.ytdlp, env: h.env, cookies: h.cookies, scanHeight: 360,
      }),
      /audio only.*video\.m4a/s,
    );
    // 缓存目录里不能留下一个假的 video.mp4
    const left = await readdir(h.media, { recursive: true }).catch(() => []);
    assert.equal(left.some((n) => String(n).endsWith('video.mp4')), false);
  } finally {
    if (prev === undefined) delete process.env.FAKE_EXT; else process.env.FAKE_EXT = prev;
    await h.cleanup();
  }
});

test('fetchMedia: 源最高只有 720 时，标 source-max-720p 而不是假装成功', async () => {
  const h = await makeHarness();
  try {
    const fake720 = join(h.root, 'fake720.mjs');
    await writeFile(fake720, FAKE_SOURCE.replace(
      /\{ vcodec: 'avc1', height: 1080[^}]*\},?\s*/,
      '',
    ), 'utf8');
    const { source } = await fetchMedia('https://example.com/v', {
      ytdlp: { bin: process.execPath, prefix: [fake720] }, env: h.env, cookies: h.cookies, zoomHeight: 1080,
    });
    assert.equal(source.maxAvailable, 720);
    assert.equal(source.zoomTarget, 720);
    assert.deepEqual(source.degraded, ['source-max-720p']);
  } finally {
    await h.cleanup();
  }
});

test('fetchMedia: yt-dlp 失败时清理半成品目录，不留空壳', async () => {
  const h = await makeHarness();
  try {
    const failing = join(h.root, 'fail.mjs');
    await writeFile(failing, FAKE_SOURCE, 'utf8');
    const prev = process.env.FAKE_FAIL;
    process.env.FAKE_FAIL = '1';
    try {
      await assert.rejects(
        () => fetchMedia('https://example.com/v', {
          ytdlp: { bin: process.execPath, prefix: [failing] }, env: h.env, cookies: h.cookies,
        }),
        /SESSDATA may also have expired/,
      );
    } finally {
      if (prev === undefined) delete process.env.FAKE_FAIL; else process.env.FAKE_FAIL = prev;
    }
    const left = await readdir(h.media).catch(() => []);
    assert.deepEqual(left, [], '失败后不该留下半个视频目录');
  } finally {
    await h.cleanup();
  }
});

test('fetchMedia: 非 http 链接直接拒绝', async () => {
  await assert.rejects(() => fetchMedia('D:/a.mp4', {}), /only http\(s\) links/);
});

/* ---------------------------------------------------------------- 直链 */

test('resolveDirectUrl: 只要画面、按上限取最高档、解析 deadline', async () => {
  const h = await makeHarness();
  try {
    const direct = await resolveDirectUrl('https://example.com/v', {
      ytdlp: h.ytdlp, env: h.env, cookies: h.cookies, height: 1080,
    });
    assert.equal(direct.url, 'https://cdn/v1080.mp4?deadline=1793121239');
    assert.equal(direct.height, 1080);
    assert.equal(direct.expiresAt, 1793121239 * 1000);
    assert.ok(direct.userAgent.includes('Mozilla'), '不带 UA 会被 CDN 403');
  } finally {
    await h.cleanup();
  }
});

test('resolveDirectUrl: 上限 720 时不会越级拿 1080', async () => {
  const h = await makeHarness();
  try {
    const direct = await resolveDirectUrl('https://example.com/v', {
      ytdlp: h.ytdlp, env: h.env, cookies: h.cookies, height: 720,
    });
    assert.equal(direct.height, 720);
    assert.equal(direct.url, 'https://cdn/v720.mp4');
  } finally {
    await h.cleanup();
  }
});

/* ---------------------------------------------------------------- 缓存淘汰 */

test('pruneMedia: 超限时按 mtime 从旧删，且整个目录一起删', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-prune-'));
  try {
    const dir = join(root, 'media');
    const old = join(dir, 'old');
    const fresh = join(dir, 'fresh');
    await mkdir(old, { recursive: true });
    await mkdir(fresh, { recursive: true });
    await writeFile(join(old, 'video.mp4'), Buffer.alloc(1024, 1));
    await writeFile(join(old, 'extra.bin'), Buffer.alloc(1024, 1));
    await writeFile(join(fresh, 'video.mp4'), Buffer.alloc(1024, 2));

    const past = new Date(Date.now() - 86_400_000);
    await utimes(join(old, 'video.mp4'), past, past);
    await utimes(join(old, 'extra.bin'), past, past);

    // 上限 1.5KB：两个目录共 3KB，必须删掉最旧的那个
    const result = await pruneMedia({ dir, maxBytes: 1536 });
    assert.equal(result.removed, 1);
    const left = await readdir(dir);
    assert.deepEqual(left, ['fresh'], '旧目录应被整个删掉，不能只删里面的文件');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pruneMedia: 上限够用时一个都不删', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-prune2-'));
  try {
    const dir = join(root, 'media');
    await mkdir(join(dir, 'a'), { recursive: true });
    await writeFile(join(dir, 'a', 'video.mp4'), Buffer.alloc(100, 1));
    const result = await pruneMedia({ dir, maxBytes: 1024 * 1024 });
    assert.equal(result.removed, 0);
    assert.deepEqual(await readdir(dir), ['a']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pruneMedia: 单个目录本身就超上限时，不能把它自己删掉（#81）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-prune3-'));
  try {
    const dir = join(root, 'media');
    const only = join(dir, 'key');
    await mkdir(only, { recursive: true });
    // 长片的 720p 副本：2KB，上限只有 1KB
    await writeFile(join(only, 'video.mp4'), Buffer.alloc(2048, 3));
    const result = await pruneMedia({ dir, maxBytes: 1024 });
    assert.equal(result.removed, 0, '这一轮正在用的目录必须留着');
    assert.deepEqual(await readdir(dir), ['key'], '刚下好的片子不能被自己的清理逻辑删掉');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pruneMedia: exclude 指定的目录连统计都不算', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-prune4-'));
  try {
    const dir = join(root, 'media');
    const current = join(dir, 'current');
    const older = join(dir, 'older');
    await mkdir(current, { recursive: true });
    await mkdir(older, { recursive: true });
    await writeFile(join(current, 'video.mp4'), Buffer.alloc(1024, 4));
    await writeFile(join(older, 'video.mp4'), Buffer.alloc(1024, 5));
    // current 反而是更旧的那个：没有 exclude 时它会被删
    const past = new Date(Date.now() - 86_400_000);
    await utimes(join(current, 'video.mp4'), past, past);

    const result = await pruneMedia({ dir, maxBytes: 512, exclude: current });
    assert.equal(result.removed, 1);
    assert.deepEqual((await readdir(dir)).sort(), ['current'], '正在用的那个必须活着');
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('pruneMedia: holdMediaDir 标了在用的旧目录跳过，引用归零后才能回收（#111）', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-prune5-'));
  try {
    const dir = join(root, 'media');
    const busy = join(dir, 'busy');
    const fresh = join(dir, 'fresh');
    await mkdir(busy, { recursive: true });
    await mkdir(fresh, { recursive: true });
    await writeFile(join(busy, 'video.mp4.part'), Buffer.alloc(1024, 6));
    await writeFile(join(fresh, 'video.mp4'), Buffer.alloc(1024, 7));
    const past = new Date(Date.now() - 86_400_000);
    await utimes(join(busy, 'video.mp4.part'), past, past);

    const releaseA = holdMediaDir(busy);
    const releaseB = holdMediaDir(busy); // 同一目录两个使用者：引用计数 = 2
    assert.equal(isMediaDirActive(busy), true);
    assert.equal((await pruneMedia({ dir, maxBytes: 1 })).removed, 0, '在用的目录不能被删');
    assert.deepEqual((await readdir(dir)).sort(), ['busy', 'fresh']);

    releaseA();
    releaseA(); // 幂等：重复释放不能把另一个使用者的引用也减掉
    assert.equal(isMediaDirActive(busy), true, '还剩一个使用者在用');
    assert.equal((await pruneMedia({ dir, maxBytes: 1 })).removed, 0);

    releaseB();
    assert.equal(isMediaDirActive(busy), false);
    assert.equal((await pruneMedia({ dir, maxBytes: 1 })).removed, 1, '没人用了就能按 LRU 回收');
    assert.deepEqual(await readdir(dir), ['fresh']);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('fetchMedia: 并发任务触发清理时不能删掉正在写的 .part（#111 复现）', async () => {
  const h = await makeHarness();
  try {
    const stop = new Error('end of simulated download');
    let seen = null;
    let partPath = null;
    const run = async (_, args) => {
      if (args.includes('-J')) {
        return { code: 0, stdout: JSON.stringify({ formats: [{ height: 360, vcodec: 'v' }] }) };
      }
      partPath = args[args.indexOf('-o') + 1].replace('%(ext)s', 'mp4.part');
      await writeFile(partPath, 'downloading');
      // 另一个任务已经下完并触发清理：它只排除自己那个目录
      const other = join(h.media, 'other-task');
      await mkdir(other, { recursive: true });
      await writeFile(join(other, 'video.mp4'), 'finished');
      const past = new Date(Date.now() - 86_400_000);
      await utimes(partPath, past, past); // A 比 B 旧：没有在用的保护时会被当成旧缓存删掉
      const pruned = await pruneMedia({ dir: h.media, maxBytes: 1, exclude: other });
      seen = { removed: pruned.removed, partExists: fsExistsSync(partPath) };
      throw stop;
    };
    await assert.rejects(
      () => fetchMedia('https://93.184.216.34/synthetic', { env: h.env, run, ytdlp: {}, allowAnonymous: true }),
      (error) => error === stop,
    );
    assert.deepEqual(seen, { removed: 0, partExists: true }, '正在下载的 .part 必须留着才能续传');
    assert.equal(isMediaDirActive(dirname(partPath)), false, 'fetchMedia 退出后要释放占用');
  } finally {
    await h.cleanup();
  }
});

test('freeBytes: 按媒体目录所在的盘算，目录还没建也找最近的祖先', async () => {
  const root = await mkdtemp(join(tmpdir(), 'dsh-free-'));
  try {
    const seen = [];
    const statfs = async (path) => {
      seen.push(path);
      return { bavail: 2, bsize: 1024 };
    };
    // 目标目录还不存在：应该退到已经存在的 root，而不是系统 tmpdir
    const bytes = await freeBytes(join(root, 'not-created', 'media'), { statfs });
    assert.equal(bytes, 2048);
    assert.deepEqual(seen, [root]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('mediaDir: 环境变量 > video.json > 默认 tmpdir', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-home-'));
  try {
    const env = { DSH_HOME: home };
    // 没有配置文件：落到系统临时目录（老行为不变）
    assert.equal(mediaDir(env), join(tmpdir(), 'dsh-video-storyboard', 'media'));
    // 桌面版读不到 setx 环境变量，配置只能走 ~/.dsh/video.json —— 这条必须生效，
    // 否则 #74/#75 修的"媒体目录换盘"在桌面版里根本走不到。
    await writeFile(join(home, 'video.json'),
      JSON.stringify({ mediaDir: 'D:/dsh-media', mediaMaxMb: 800 }));
    assert.equal(mediaDir(env), 'D:/dsh-media');
    // 环境变量仍然优先级最高
    assert.equal(mediaDir({ ...env, DSH_VIDEO_MEDIA_DIR: 'E:/from-env' }), 'E:/from-env');
    assert.equal(mediaMaxBytes(env), 800 * 1024 * 1024);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test('mediaDir: 配置文件坏了按默认走，不因为一个装饰性文件拒绝干活', async () => {
  const home = await mkdtemp(join(tmpdir(), 'dsh-home-'));
  try {
    await writeFile(join(home, 'video.json'), '{ 这不是 json');
    assert.equal(mediaDir({ DSH_HOME: home }), join(tmpdir(), 'dsh-video-storyboard', 'media'));
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

/* ---------------------------------------------------------------- 发现 */

test('discoverYtdlp: 全都没有时抛带安装指引的错', async () => {
  await assert.rejects(
    () => discoverYtdlp({ env: { PATH: join(tmpdir(), 'definitely-empty-dir') }, run: async () => { throw new Error('nope'); } }),
    (error) => {
      assert.equal(error.code, 'YTDLP_MISSING');
      assert.match(error.message, /pip install --user -U yt-dlp/);
      return true;
    },
  );
});

test('discoverYtdlp: 文件存在但跑不起来不算找到（警惕残缺安装）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-disc-'));
  try {
    const bin = join(dir, 'yt-dlp');
    await writeFile(bin, 'not really an executable', 'utf8');
    await assert.rejects(
      () => discoverYtdlp({ env: { DSH_YTDLP_PATH: bin, PATH: dir }, run: async () => { throw new Error('bad'); } }),
      /yt-dlp not found/,
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('fetchMedia: 匿名但源本来就有 1080p 时，不产生任何告警（DSH 踩过的假警报）', async () => {
  const h = await makeHarness();
  try {
    const { source } = await fetchMedia('https://www.bilibili.com/video/BV1xx', {
      ytdlp: h.ytdlp, env: h.env,           // 故意不给 cookies
    });
    assert.equal(source.auth, 'anonymous');
    assert.equal(source.maxAvailable, 1080);
    assert.equal(source.authWarning, undefined, '匿名够高清就一个字都不该多说');
    assert.equal(source.degraded, undefined);
  } finally {
    await h.cleanup();
  }
});

test('fetchMedia: 匿名且源只到 360p 时，既标 degraded 也说明是匿名所致', async () => {
  const h = await makeHarness();
  try {
    const fakeLow = join(h.root, 'fake-low.mjs');
    await writeFile(fakeLow, FAKE_SOURCE.replace(
      /\{ vcodec: 'avc1', height: (720|1080)[^}]*\},?\s*/g,
      '',
    ), 'utf8');
    const { source } = await fetchMedia('https://example.com/v', {
      ytdlp: { bin: process.execPath, prefix: [fakeLow] }, env: h.env,
    });
    assert.equal(source.maxAvailable, 360);
    assert.deepEqual(source.degraded, ['source-max-360p']);
    assert.match(source.authWarning, /anonymous/);
  } finally {
    await h.cleanup();
  }
});

test('pickVideoFormat: 竖屏按短边选，不会被 height 卡掉 1080x1920', () => {
  // issue #9：竖屏的 height 是长边，用 height<=1080 会把 1080x1920 排除、退到 480x852
  const formats = [
    { vcodec: 'h264', width: 360, height: 640, tbr: 500 },
    { vcodec: 'h264', width: 480, height: 852, tbr: 800 },
    { vcodec: 'h264', width: 720, height: 1280, tbr: 1800 },
    { vcodec: 'h264', width: 1080, height: 1920, tbr: 4000 },
  ];
  assert.equal(pickVideoFormat(formats, 1080).width, 1080, '应选到 1080x1920');
  assert.equal(pickVideoFormat(formats, 480).width, 480);
});

test('explainYtdlpError: 567 要说清是 C站风控，并给出两条出路', () => {
  const msg = explainYtdlpError('ERROR: unable to download video data: HTTP Error 567: ');
  assert.match(msg, /risk control/, '必须说清这不是插件的锅');
  assert.match(msg, /cookies/i, '给 cookies 这条路');
  assert.match(msg, /local path/i, '给本地文件这条路');
});

test('explainYtdlpError: 412 是限流，不是登录问题', () => {
  const msg = explainYtdlpError('ERROR: HTTP Error 412: Precondition Failed');
  assert.match(msg, /rate-limited/);
  assert.doesNotMatch(msg, /567/);
});

/* ---------------------------------------------------------------- 音轨缺失的判据（#43） */

test('audioEvidence: 旁边留着 video.<id>.m4a 就是合流没跑（不依赖 formats 里的 acodec）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-audio-'));
  try {
    await writeFile(join(dir, 'video.mp4'), Buffer.alloc(16));
    await writeFile(join(dir, 'video.f30280.m4a'), Buffer.alloc(16));
    const ev = await audioEvidence(dir, { localHasAudio: false });
    assert.equal(ev.audioMissing, true);
    assert.equal(ev.reason, 'unmerged-dash');
    assert.deepEqual(ev.companionAudio, ['video.f30280.m4a']);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('audioEvidence: 成品有声就闭嘴（残留音轨文件不算证据）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-audio-'));
  try {
    await writeFile(join(dir, 'video.mp4'), Buffer.alloc(16));
    await writeFile(join(dir, 'video.f30280.m4a'), Buffer.alloc(16));
    const ev = await audioEvidence(dir, { localHasAudio: true });
    assert.equal(ev.audioMissing, false);
    assert.equal(ev.reason, null);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('audioEvidence: 源站说有音轨但没留下文件 → silent-copy（该换 cookies/换源）', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-audio-'));
  try {
    await writeFile(join(dir, 'video.mp4'), Buffer.alloc(16));
    const ev = await audioEvidence(dir, { localHasAudio: false, sourceHasAudio: true });
    assert.equal(ev.audioMissing, true);
    assert.equal(ev.reason, 'silent-copy');
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('audioEvidence: 源本来没声音时不要报"丢音"', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'dsh-audio-'));
  try {
    await writeFile(join(dir, 'video.mp4'), Buffer.alloc(16));
    const ev = await audioEvidence(dir, { localHasAudio: false, sourceHasAudio: false });
    assert.equal(ev.audioMissing, false);
  } finally { await rm(dir, { recursive: true, force: true }); }
});

test('fetchMedia: 命中老缓存也要认出"音轨没合进去"（#43 的现象）', async () => {
  const h = await makeHarness();
  try {
    // 造一份"上个版本留下的坏缓存"：video.mp4 没声音 + 旁边一条 m4a + meta 里没有 audioMissing
    const url = 'https://www.bilibili.com/video/BV1stale';
    const dir = join(h.media, mediaKey(normalizeUrl(url), 360));
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'video.mp4'), Buffer.alloc(2048, 7));
    await writeFile(join(dir, 'video.f30280.m4a'), Buffer.alloc(2048, 7));
    await writeFile(join(dir, 'meta.json'), JSON.stringify({
      kind: 'url', url, bytes: 2048, scanHeight: 360, maxAvailable: 1080,
      availableHeights: [360, 720, 1080], zoomTarget: 1080, title: 'stale', duration: 60,
      auth: 'cookies', cached: false,
    }), 'utf8');

    const r = await fetchMedia(url, { ytdlp: h.ytdlp, env: h.env, cookies: h.cookies });
    assert.equal(r.source.cached, true, '文件在，应该走命中');
    assert.equal(r.source.audioMissing, true, '不能因为 meta 里没写就报成"这片子没声音"');
    assert.equal(r.source.audioMissingReason, 'unmerged-dash');
  } finally {
    await h.cleanup();
  }
});

/* ---------------------------------------------------------------- 自己合流补音轨（#43 根因） */

const hasFfmpeg = (() => {
  try { execFileSync(DEFAULT_FFMPEG, ['-version'], { stdio: 'ignore' }); return true; } catch { return false; }
})();

test('fetchMedia: yt-dlp 只留了视频轨时，用旁边的 m4a 自己合流补回来', { skip: !hasFfmpeg }, async () => {
  const h = await makeHarness();
  try {
    const url = 'https://www.bilibili.com/video/BV1split';
    const dir = join(h.media, mediaKey(normalizeUrl(url), 360));
    await mkdir(dir, { recursive: true });
    // 真的造一对"分离的 DASH 流"：一条纯画面的 mp4 + 一条纯音频的 m4a
    execFileSync(DEFAULT_FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'testsrc2=s=64x36:r=10:d=1',
      '-an', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', join(dir, 'video.mp4')]);
    execFileSync(DEFAULT_FFMPEG, ['-y', '-v', 'error', '-f', 'lavfi', '-i', 'sine=frequency=440:duration=1',
      '-c:a', 'aac', join(dir, 'video.f30280.m4a')]);
    await writeFile(join(dir, 'meta.json'), JSON.stringify({
      kind: 'url', url, bytes: 1, scanHeight: 360, maxAvailable: 1080,
      availableHeights: [360], zoomTarget: 360, title: 'split', duration: 1, auth: 'cookies', cached: false,
    }), 'utf8');

    const r = await fetchMedia(url, { ytdlp: h.ytdlp, env: h.env, cookies: h.cookies });
    assert.equal(r.source.cached, true);
    assert.equal(r.source.audioMerged, true, '应该自己合流补回来，而不是报"这片子没声音"');
    assert.equal(r.source.audioMissing, undefined);
    const after = await probeVideo(r.path);
    assert.equal(after.hasAudio, true, '补完之后成品必须有音轨');
    // 合完把变成孤儿的音轨文件清掉，避免下次又"看到 m4a 就以为没合上"
    assert.equal((await readdir(dir)).includes('video.f30280.m4a'), false);
  } finally {
    await h.cleanup();
  }
});

test('fetchMedia: reuseCached 复用同一链接的别的清晰度副本，为兜底文件重下是 503 的根因', async () => {
  const h = await makeHarness();
  try {
    const url = 'https://www.bilibili.com/video/BV1reuse';
    // 分镜口径存一份 720 —— 这正是"扫描副本已经在缓存里"的那种现场
    const board = await fetchMedia(url, {
      scanHeight: 720, ytdlp: h.ytdlp, env: h.env, cookies: h.cookies,
    });
    assert.equal(board.source.scanHeight, 720);

    // 一个**一定会失败**的 yt-dlp：只要网络被碰一下就 HTTP 503，和实报的现场一致
    const fail = join(h.root, 'fail-ytdlp.mjs');
    await writeFile(fail, [
      "console.error('ERROR: [download] Got error: HTTP Error 503: Service Unavailable');",
      'process.exit(1);',
    ].join('\n'), 'utf8');
    const failYtdlp = { bin: process.execPath, prefix: [fail] };

    // zoom 口径是 360，键必然对不上 720 的目录 —— 不开 reuseCached 就得重下（这里会 503）
    await assert.rejects(
      () => fetchMedia(url, { scanHeight: 360, ytdlp: failYtdlp, env: h.env, cookies: h.cookies }),
      /HTTP 503/,
      '不开 reuseCached 时必须照旧走网络（分镜的清晰度不能被悄悄换掉）',
    );

    const zoom = await fetchMedia(url, {
      scanHeight: 360, reuseCached: true, ytdlp: failYtdlp, env: h.env, cookies: h.cookies,
    });
    assert.equal(zoom.path, board.path, '要复用隔壁那份副本，路径必须和分镜那次完全一致');
    assert.equal(zoom.source.cached, true);
    assert.equal(zoom.source.scanHeight, 720, '清单要照实说本地副本是 720p，不能谎报 360');
    assert.equal(zoom.source.maxAvailable, 1080, 'meta 里的源信息要跟着一起带回来');

    // 一条从没缓存过的链接不享受这个待遇：没有副本就只能老实报错，不许静默降级
    await assert.rejects(
      () => fetchMedia('https://www.bilibili.com/video/BV1nobody', {
        scanHeight: 360, reuseCached: true, ytdlp: failYtdlp, env: h.env, cookies: h.cookies,
      }),
      /HTTP 503/,
    );
  } finally {
    await h.cleanup();
  }
});
