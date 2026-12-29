/**
 * subtitles.js — 直接从站点拿字幕轨（C站的 CC），不去猜、也不本地转写。
 *
 * 为什么需要：C站视频的字幕是**单独的轨道**，下载下来的 mp4 里通常没有，
 * 所以 `extractSubtitleTrack`（读容器内嵌流）对它永远是 null，于是白白退回 ASR。
 * 而字幕轨是作者自己写的准确文本，比 ASR 好得多：不烧 CPU、不错字、还带准确时间码。
 *
 * 坑：C站字幕**要登录**。没登录时 yt-dlp 只给 danmaku，并且明确警告
 * "Subtitles are only available when logged in"。所以这里要把"没有字幕"和
 * "有字幕但要登录"分开——前者换 ASR 就行，后者得让用户补 cookies。
 */

import { execFile } from 'node:child_process';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { discoverYtdlp } from './ytdlp.js';
import { assertFetchableUrlResolved } from './url.js';
import { configuredPort, writeBrowserCookiesFile } from './browser-time.js';
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { parseSrt } from './asr.js';

/** 优先中文字幕，其次英文；C站常见的就是这几个 id */
const LANGS = ['zh-Hans', 'zh-CN', 'zh', 'ai-zh', 'en', 'en-US'];

const run = (bin, args, opts) => new Promise((resolve) => {
  execFile(bin, args, opts, (err, stdout, stderr) => resolve({
    ok: !err, stdout: String(stdout ?? ''), stderr: String(stderr ?? ''), err,
  }));
});

/** 没显式给 cookies 时，从 ~/.dsh/video.json 里读（和端口配置同一个文件） */
function configuredCookies(env = process.env) {
  const home = env.DSH_HOME || join(env.USERPROFILE || env.HOME || homedir(), '.dsh');
  try {
    const cfg = JSON.parse(readFileSync(join(home, 'video.json'), 'utf8'));
    if (typeof cfg?.cookies === 'string' && existsSync(cfg.cookies)) return cfg.cookies;
  } catch { /* 没配就算了 */ }
  return null;
}

/** 同一支视频只试一次：**成功和"确实没字幕"才记**，环境类失败会重试（见 `memoizable`） */
const memo = new Map();

/**
 * @param {object} o
 * @param {string} o.url
 * @param {string|null} [o.cookies]
 * @param {number} [o.timeoutMs]
 * @param {string[]} [o.langs]
 * @param {boolean} [o.refresh] **绕开 memo 重新取一次**（issue #99 追评：坏字幕绑在具体那条
 *   `auth_key` URL 上，而 `player/v2` 每次都发新 URL —— 重试必须真的再跑一遍 yt-dlp，
 *   否则拿回来的还是缓存里那个错的）
 * @returns {Promise<{ok:true, segments:Array, lang:string, file:string}
 *   | {ok:false, reason:'no-ytdlp'|'needs-login'|'no-subs'|'failed', detail?:string}>}
 */
export async function fetchRemoteSubtitles({
  url, cookies = null, timeoutMs = 90_000, langs = LANGS, refresh = false,
} = {}) {
  if (!url) return { ok: false, reason: 'failed', detail: 'no url' };

  /**
   * **发请求之前先过守卫**（AploSec 2026-12-03 报告）。
   *
   * `fetchRemoteSubtitles` 是个导出的函数，调用方不一定是 `resolveInput` ——
   * 以前它把 URL 原样丢给 yt-dlp，于是 `http://127.0.0.1:PORT/` 这种链接在这里
   * 变成一次**盲 SSRF**，哪怕 `assertFetchableUrl` 明确会拒。守卫必须在**每个**
   * 真正 spawn 的地方，不能只在编排层。
   */
  try {
    await assertFetchableUrlResolved(url);
  } catch (err) {
    return { ok: false, reason: 'refused', detail: String(err?.message ?? err).slice(0, 300) };
  }

  const jar = cookies ?? configuredCookies();
  const key = `${url}|${jar ? 'ck' : 'anon'}`;
  if (!refresh && memo.has(key)) return memo.get(key);

  let result = await fetchOnce({ url, cookies: jar, timeoutMs, langs });

  // **自愈**：cookie 文件过期 / 根本没配时，直接从带端口的浏览器里读一份。
  // 用户只需要在浏览器里登录一次，不用找扩展、不用导文件。
  if (!result.ok && result.reason === 'needs-login') {
    const port = configuredPort();
    if (port) {
      const fromBrowser = await writeBrowserCookiesFile({ port });
      if (fromBrowser) {
        const retry = await fetchOnce({ url, cookies: fromBrowser, timeoutMs, langs });
        if (retry.ok) result = { ...retry, cookiesFrom: 'browser' };
        else result = { ...retry, cookiesFrom: 'browser' };
      }
    }
  }

  /**
   * 缓存的是"**这条 URL 的结论**"，不是"这台机器此刻的状况"。
   *
   * - 成功进缓存：省掉下一次 5 秒的 yt-dlp；
   * - `no-subs` 进缓存：这确实是"这条片子没有站点字幕"，不会因为用户操作而变；
   * - `needs-login` **不进**：用户可能下一秒就去登录（原有逻辑）；
   * - `no-ytdlp` / `failed` **也不进**（issue #86）：前者是没装工具，后者是
   *   "跑了但写临时文件失败"这类瞬时环境问题 —— 用户修好之后，同一 URL 在同一个
   *   进程里永远不重试，表现就是"改了也没用"。
   */
  if (memoizable(result)) memo.set(key, result);
  return result;
}

/**
 * 这条结论值不值得进 memo（纯函数，单测直接咬）。
 *
 * 判据是"**结论会不会因为用户修环境而变**"：会变的一律不缓存。
 */
export function memoizable(result) {
  return Boolean(result?.ok) || result?.reason === 'no-subs';
}

async function fetchOnce({ url, cookies, timeoutMs, langs }) {
  let tool;
  try {
    tool = await discoverYtdlp({});
  } catch {
    return { ok: false, reason: 'no-ytdlp' };
  }

  const dir = await mkdtemp(join(tmpdir(), 'dsh-subs-'));
  try {
    const args = [
      '--skip-download', '--write-subs', '--write-auto-subs',
      '--sub-format', 'srt', '--sub-langs', langs.join(','),
      '--convert-subs', 'srt', '--ignore-errors',
      '-o', join(dir, '%(id)s.%(ext)s'),
      ...(cookies && existsSync(cookies) ? ['--cookies', cookies] : []),
      url,
    ];
    const { stdout, stderr } = await run(tool.bin, [...(tool.prefix ?? []), ...args],
      { timeout: timeoutMs, maxBuffer: 8 << 20 });

    const combined = `${stdout}\n${stderr}`;
    // 有字幕但要登录：这是最容易被误判成"没有字幕"的一种
    if (/subtitles are only available when logged in/i.test(combined)) {
      return { ok: false, reason: 'needs-login' };
    }

    const files = (await readdir(dir)).filter((f) => f.endsWith('.srt'));
    if (files.length === 0) return { ok: false, reason: 'no-subs' };

    // 多个语言时按 LANGS 顺序优先
    const rank = (f) => {
      const i = langs.findIndex((l) => f.includes(`.${l}.`));
      return i === -1 ? langs.length : i;
    };
    files.sort((a, b) => rank(a) - rank(b));
    const file = join(dir, files[0]);
    const segments = parseSrt(await readFile(file, 'utf8'));
    if (segments.length === 0) return { ok: false, reason: 'no-subs' };
    return { ok: true, segments, lang: files[0].split('.').slice(-2)[0], file };
  } catch (e) {
    return { ok: false, reason: 'failed', detail: String(e?.message ?? e).slice(0, 120) };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}

/**
 * 验证 C站 cookie 到底有没有登录。
 *
 * 为什么需要：`needs-login` 有两种可能——「cookie 没配」和「cookie 配了但过期了」。
 * 光看 yt-dlp 的警告分不出来，而这两种对用户是完全不同的动作（去配 / 去重新导出）。
 * 直接问 C站自己的 nav 接口最干脆：`code: -101` 就是没登录。
 */
export async function checkBiliLogin({ cookies = null, timeoutMs = 15_000 } = {}) {
  const jarPath = cookies ?? configuredCookies();
  if (!jarPath) return { ok: false, reason: 'no-cookies-file' };

  let jar;
  try {
    jar = await readFile(jarPath, 'utf8');
  } catch {
    return { ok: false, reason: 'cookies-unreadable', path: jarPath };
  }
  const keep = new Set(['SESSDATA', 'bili_jct', 'DedeUserID', 'buvid3']);
  const pairs = [];
  for (const rawLine of jar.split(/\r?\n/)) {
    if (!rawLine) continue;
    // 浏览器导出的 Netscape cookies.txt 会把 HttpOnly 的 cookie 写成 `#HttpOnly_` 前缀；
    // B 站的 SESSDATA 正是 HttpOnly —— 把它当注释跳过会永远报 no-sessdata。
    const line = rawLine.startsWith('#HttpOnly_') ? rawLine.slice('#HttpOnly_'.length) : rawLine;
    if (line.startsWith('#')) continue;
    const f = line.split('\t');
    if (f.length >= 7 && keep.has(f[5])) pairs.push(`${f[5]}=${f[6]}`);
  }
  if (!pairs.some((p) => p.startsWith('SESSDATA='))) {
    return { ok: false, reason: 'no-sessdata', path: jarPath };
  }

  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), timeoutMs);
  try {
    const res = await fetch('https://api.bilibili.com/x/web-interface/nav', {
      headers: {
        Cookie: pairs.join('; '),
        'User-Agent': 'Mozilla/5.0',
        Referer: 'https://www.bilibili.com/',
      },
      signal: ac.signal,
    });
    const body = await res.json();
    const d = body?.data ?? {};
    return {
      ok: Boolean(d.isLogin),
      reason: d.isLogin ? 'logged-in' : 'not-logged-in',
      code: body?.code,
      uname: d.uname ?? null,
      vip: d.vipStatus === 1,
      path: jarPath,
    };
  } catch (e) {
    return { ok: false, reason: 'request-failed', detail: String(e?.message ?? e).slice(0, 100) };
  } finally {
    clearTimeout(timer);
  }
}
