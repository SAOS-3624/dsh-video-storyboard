import test from 'node:test';
import assert from 'node:assert/strict';

import {
  displayAspect, endEdge, normalizeRotation, parseCropdetect, parseRational, parseSar,
  uprightSize,
} from '../src/storyboard/probe.js';

test('parseRational: 常见帧率字符串', () => {
  assert.equal(parseRational('25/1'), 25);
  assert.ok(Math.abs(parseRational('30000/1001') - 29.97) < 0.01);
  assert.equal(parseRational('60'), 60);
  assert.equal(parseRational('0/1'), null);
  assert.equal(parseRational(''), null);
  assert.equal(parseRational(undefined), null);
});

test('normalizeRotation: 归一化到 (-180, 180]', () => {
  assert.equal(normalizeRotation(90), 90);
  assert.equal(normalizeRotation(-90), -90);
  assert.equal(normalizeRotation(270), -90);
  assert.equal(normalizeRotation(180), 180);
  assert.equal(normalizeRotation(-180), 180);
  assert.equal(normalizeRotation(undefined), 0);
});

test('uprightSize: 旋转 90/270 时交换宽高', () => {
  assert.deepEqual(uprightSize(1920, 1080, 0), { width: 1920, height: 1080 });
  assert.deepEqual(uprightSize(1920, 1080, 90), { width: 1080, height: 1920 });
  assert.deepEqual(uprightSize(1920, 1080, -90), { width: 1080, height: 1920 });
  assert.deepEqual(uprightSize(1920, 1080, 180), { width: 1920, height: 1080 });
});

test('endEdge: 帧率越高避让越小，且永远大于 0', () => {
  assert.ok(endEdge(25) > 0 && endEdge(25) < 0.05);
  assert.ok(endEdge(60) < endEdge(25));
  assert.ok(endEdge(0) > 0, 'fps 缺失时也要有兜底');
});

/* ---------------------------------------------------------------- 像素宽高比 */

test('displayAspect: 方像素时等于编码比例', () => {
  assert.ok(Math.abs(displayAspect(1920, 1080, 1) - 16 / 9) < 1e-9);
});

test('displayAspect: 非方像素按 SAR 折算（1440×1080 + 4:3 = 16:9 显示）', () => {
  assert.ok(Math.abs(displayAspect(1440, 1080, 4 / 3) - 16 / 9) < 1e-3);
});

test('displayAspect: 转 90° 后取倒数（竖拍不该被当成横的）', () => {
  assert.ok(Math.abs(displayAspect(1920, 1080, 1, 90) - 9 / 16) < 1e-9);
  assert.ok(Math.abs(displayAspect(1920, 1080, 1, 270) - 9 / 16) < 1e-9);
});

test('parseSar: 0:1 与缺失都按方像素处理', () => {
  assert.equal(parseSar('0:1'), 1);
  assert.equal(parseSar(undefined), 1);
  assert.equal(parseSar('4:3'), 4 / 3);
});

/* ---------------------------------------------------------------- 黑边检测（8.0） */

test('parseCropdetect: 取最后一条，不是第一条', () => {
  // cropdetect 前几帧常常还没稳定（全画幅 / 0:0:0:0），取第一条会把黑边当内容
  const err = [
    'crop=0:0:0:0',
    'crop=1280:720:0:0',
    'crop=404:720:438:0',
  ].join('\n');
  assert.deepEqual(parseCropdetect(err), { x: 438, y: 0, w: 404, h: 720 });
});

test('parseCropdetect: 没有 crop 行 / 尺寸为 0 都返回 null', () => {
  assert.equal(parseCropdetect(''), null);
  assert.equal(parseCropdetect(undefined), null);
  assert.equal(parseCropdetect('crop=0:720:0:0'), null);
});

/* ---------------------------------------------------------------- 远程探测的 HTTP 头 */

/**
 * 高清 zoom 要在**远程流**上探尺寸和净画幅。B 站 CDN 对空 UA 直接 403，
 * 所以探测和取帧必须带同一组头 —— `httpInputArgs` 抽出来单放一个模块就是为了这个。
 *
 * 这里的服务器只在 UA 对上时才给数据（且实现 Range，ffprobe 要 seek）。
 */
import { createServer } from 'node:http';
import { createReadStream } from 'node:fs';
import { stat, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { detectContentBox, probeVideo, DEFAULT_FFMPEG } from '../src/storyboard/probe.js';
import { httpInputArgs } from '../src/storyboard/http-input.js';

const runCmd = promisify(execFile);
let ffmpegOk = false;
try { await runCmd(DEFAULT_FFMPEG, ['-version']); ffmpegOk = true; } catch { /* 无 ffmpeg */ }

test('httpInputArgs: 只有 http(s) 且给了头才产生参数，且顺序固定在 -i 之前', () => {
  assert.deepEqual(httpInputArgs('/local/file.mp4', { userAgent: 'x' }), []);
  assert.deepEqual(httpInputArgs('https://a/b.mp4', null), []);
  assert.deepEqual(httpInputArgs('https://a/b.mp4', { userAgent: 'UA', referer: 'R' }),
    ['-user_agent', 'UA', '-referer', 'R']);
  assert.deepEqual(httpInputArgs('https://a/b.mp4', { referer: 'R' }), ['-referer', 'R']);
});

test('远程探测：探测与净画幅检测都会带上 UA（服务器不认就 403）', async (t) => {
  if (!ffmpegOk) return t.skip('ffmpeg not available');
  const dir = await mkdtemp(join(tmpdir(), 'dsh-probe-http-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'hd.mp4');
  await runCmd(DEFAULT_FFMPEG, [
    '-hide_banner', '-v', 'error', '-y', '-f', 'lavfi',
    '-i', 'color=c=white:s=640x360:r=10:d=2',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', file,
  ]);

  const needUa = 'dsh-zoom-probe-test';
  const server = createServer(async (req, res) => {
    if (req.headers['user-agent'] !== needUa) {
      res.writeHead(403).end('forbidden');
      return;
    }
    const size = (await stat(file)).size;
    const range = req.headers.range;
    if (range) {
      const [startRaw, endRaw] = range.replace(/bytes=/, '').split('-');
      const start = Number(startRaw) || 0;
      const end = endRaw ? Number(endRaw) : size - 1;
      res.writeHead(206, {
        'Content-Type': 'video/mp4',
        'Content-Range': `bytes ${start}-${end}/${size}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': end - start + 1,
      });
      createReadStream(file, { start, end }).pipe(res);
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'video/mp4', 'Accept-Ranges': 'bytes', 'Content-Length': size,
    });
    createReadStream(file).pipe(res);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  t.after(() => new Promise((resolve) => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}/hd.mp4`;

  await assert.rejects(
    () => probeVideo(url, { timeoutMs: 5000 }),
    '不带 UA 的探测应被服务器 403 拒掉',
  );

  const info = await probeVideo(url, { http: { userAgent: needUa }, timeoutMs: 8000 });
  assert.equal(info.width, 640);
  assert.equal(info.height, 360);

  const box = await detectContentBox({
    input: url, width: 640, height: 360, duration: 2,
    http: { userAgent: needUa }, timeoutMs: 8000,
  });
  assert.ok(box, '带 UA 的净画幅检测应能跑通');
  assert.ok(box.w >= 600 && box.h >= 330, `全白画面应接近全画幅，实得 ${box.w}x${box.h}`);
});
