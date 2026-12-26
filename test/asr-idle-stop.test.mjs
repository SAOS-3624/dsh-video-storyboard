/**
 * asr-idle-stop.test.mjs — 我们拉起的本机 ASR，**不管从哪条出口离开管线都要按 idleMs 退出**（#109）。
 *
 * 用一个真的子进程当 ASR（`manage.start` 拉起、支持 `/health` 与 `/shutdown`），
 * 看它有没有收到 `/shutdown`，而不是去断言"源码里有没有调 scheduleStop"。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';

import { __resetLifecycle } from '../src/storyboard/asr-lifecycle.js';
import { forgetSegments } from '../src/storyboard/locate.js';
import { runStoryboard } from '../src/storyboard/pipeline.js';
import { DEFAULT_FFMPEG } from '../src/storyboard/probe.js';
import { execute as locate } from '../src/tools/locate.js';

const run = promisify(execFile);
let hasFfmpeg = false;
try { await run(DEFAULT_FFMPEG, ['-version']); hasFfmpeg = true; } catch { /* 无 ffmpeg 就跳过 */ }
const skip = hasFfmpeg ? false : 'ffmpeg not on PATH';

// 环境变量优先于 asr.json，本机设过的话会把请求引到别处去
for (const k of ['DSH_ASR_BASE_URL', 'DSH_ASR_KEY', 'DSH_ASR_KEY_ENV', 'DSH_ASR_MODEL', 'DSH_ASR_ENABLED']) {
  delete process.env[k];
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const IDLE_MS = 200;
/** 长片的转写会被假服务扣住，直到测试放行；短片（2 秒 ≈ 64 KB）立刻返回 */
const HOLD_BYTES = 150_000;
/** 出图流程要走到底，但只取一帧：这里测的是收尾，别拿解码去抢别的测试的 CPU */
const LIGHT = { encode: false, maxFrames: 1, sceneDetector: 'hsv' };

const FAKE_ASR = `
import { createServer } from 'node:http';
import { appendFileSync } from 'node:fs';
const [port, log] = process.argv.slice(2);
const held = [];
setTimeout(() => process.exit(0), 60_000);          // 测试失败时也别留下孤儿进程
createServer(async (req, res) => {
  let size = 0;
  for await (const chunk of req) size += chunk.length;
  const send = (body) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(body));
  };
  if (req.method === 'POST') appendFileSync(log, req.url + '\\n');
  if (req.url === '/shutdown') {
    send({});
    setTimeout(() => process.exit(0), 20);
  } else if (req.url === '/release') {
    for (const answer of held.splice(0)) answer();
    send({});
  } else if (req.url === '/v1/audio/transcriptions') {
    const answer = () => send({ segments: [{ start: 0, end: 1.5, text: '记忆管理局的人来了' }] });
    if (size > ${HOLD_BYTES}) held.push(answer); else answer();
  } else {
    send({ status: 'ok' });
  }
}).listen(Number(port), '127.0.0.1');
`;

const freePort = () => new Promise((resolve, reject) => {
  const probe = createServer().once('error', reject).listen(0, '127.0.0.1', () => {
    const { port } = probe.address();
    probe.close(() => resolve(port));
  });
});

/** 一套隔离的 DSH_HOME + 缓存目录 + 由 `manage.start` 拉起的假 ASR */
async function managedAsr(t) {
  const dir = await mkdtemp(join(tmpdir(), 'asr-idle-'));
  process.env.DSH_HOME = dir;
  process.env.DSH_VIDEO_CACHE_DIR = join(dir, 'cache');
  const root = `http://127.0.0.1:${await freePort()}`;
  const script = join(dir, 'fake-asr.mjs');
  const log = join(dir, 'requests.log');
  await writeFile(script, FAKE_ASR);

  const post = (path) => fetch(root + path, { method: 'POST' }).catch(() => {});
  t.after(async () => {
    __resetLifecycle();
    forgetSegments();
    await post('/shutdown');
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });

  const seen = () => (existsSync(log) ? readFileSync(log, 'utf8').split('\n') : []);
  const asr = {
    post,
    count: (path) => seen().filter((x) => x === path).length,
    configure: (idleMs) => writeFile(join(dir, 'asr.json'), JSON.stringify({
      baseUrl: `${root}/v1/audio/transcriptions`,
      manage: { start: [process.execPath, script, new URL(root).port, log], idleMs, waitMs: 20_000 },
    })),
    async waitFor(path, ms = 5_000) {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(25)) {
        if (asr.count(path) > 0) return true;
      }
      return false;
    },
    async clip(seconds) {
      const out = join(dir, `clip-${seconds}.mp4`);
      await run(DEFAULT_FFMPEG, ['-hide_banner', '-v', 'error', '-y',
        '-f', 'lavfi', '-i', `testsrc2=s=160x90:r=10:d=${seconds}`,
        '-f', 'lavfi', '-i', `sine=frequency=440:duration=${seconds}`,
        '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac', out]);
      return out;
    },
  };
  await asr.configure(IDLE_MS);
  return asr;
}

test('video_locate 拉起的 ASR 会按 idleMs 退出（#109）', { skip }, async (t) => {
  const asr = await managedAsr(t);
  const { text } = await locate({}, { input: await asr.clip(2), query: '记忆管理局' });
  assert.match(text, /记忆管理局的人来了/, '定位结果本身要正常');
  assert.ok(await asr.waitFor('/shutdown'), '工具返回后没有安排停止，服务会一直占着内存');
});

for (const mode of ['textOnly', 'planOnly']) {
  test(`${mode} 取消了上一次安排的停止，就要重新安排`, { skip }, async (t) => {
    const asr = await managedAsr(t);
    const input = await asr.clip(2);
    // 完整跑一次：停止安排在一分钟后。第二次把 idleMs 改短 —— 等得到 /shutdown 就说明重新安排过
    await asr.configure(60_000);
    await runStoryboard({ input, ...LIGHT });
    assert.equal(asr.count('/v1/audio/transcriptions'), 1, '前提：服务是第一次拉起来的');
    await asr.configure(IDLE_MS);
    await runStoryboard({ input, ...LIGHT, [mode]: true });
    assert.ok(await asr.waitFor('/shutdown'), 'keepAlive() 撤掉了定时器，却没有人再装回去');
  });
}

test('扫描抛错时 ASR 还在启动：拉起来之后照样要停', { skip }, async (t) => {
  const asr = await managedAsr(t);
  const input = await asr.clip(2);
  // ffprobe 正常、ffmpeg 不存在：扫描立刻失败，而这时服务还没 ready
  await assert.rejects(runStoryboard({ input, textOnly: true, ffmpegPath: join(input, 'no-such-ffmpeg') }));
  assert.ok(await asr.waitFor('/shutdown', 10_000), '出错退出也不能把服务留在后台');
});

test('另一次运行还在转写时不能停，等最后一次结束再算 idleMs', { skip }, async (t) => {
  const asr = await managedAsr(t);
  const [long, short] = [await asr.clip(8), await asr.clip(2)];
  const slow = runStoryboard({ input: long, ...LIGHT });
  assert.ok(await asr.waitFor('/v1/audio/transcriptions', 20_000), '前提：长片已经在转写');

  await locate({}, { input: short, query: '记忆管理局' });
  await sleep(IDLE_MS * 4);
  assert.equal(asr.count('/shutdown'), 0, '长片还在转写，服务被短片的 video_locate 关掉了');

  await asr.post('/release');
  assert.equal((await slow).transcript.source, 'asr', '长片的台词不能丢');
  assert.ok(await asr.waitFor('/shutdown'), '最后一次结束后要停');
});
