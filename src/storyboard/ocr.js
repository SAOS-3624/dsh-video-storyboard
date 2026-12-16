/**
 * ocr.js — 用画面上的硬字幕校正语音转写。
 *
 * 为什么需要：ASR 会听错专有名词（实测「像差」→「相差」、「也要忘记吗」→「他也忘记」），
 * 而画面里烧进去的字幕是**确定的文本**。两者对不上时，画面更可信。
 *
 * 为什么不是"让模型自己看图"：模型看到的格子是 331×184，实测同一句字幕在那一档会掉字
 * （"也要忘记吗" → "也要记"），而且它只看得到 9–20 帧，覆盖不了全片。OCR 是在原分辨率上做的。
 *
 * 为什么走 Python：中文 OCR 的现成实现（rapidocr）在 Python 侧。用一次 subprocess 换 JSON，
 * 比在 Node 里重造一套现实得多。**没装就跳过**，不报错、不影响出图。
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { findPython } from './python.js';

const HERE = dirname(fileURLToPath(import.meta.url));

/**
 * 桥接脚本在 **`src/ocr_bridge.py`**，本文件在 `src/storyboard/` 下 —— 少上溯一层，
 * 每一次调用都会 ENOENT（issue #39：从装上到现在没有一次成功过）。
 *
 * 这条路径是本包**唯一**引用 bridge 的地方，所以下面那条测试断言它是存在的。
 */
export const OCR_BRIDGE = join(HERE, '..', 'ocr_bridge.py');

/** 单次最多校正多少条 —— 每条要解一次 ffmpeg、跑一次 OCR，太多就不划算了 */
export const OCR_MAX_ITEMS = 16;

/**
 * 从 `~/.dsh/video.json` 读 OCR 配置。
 *
 * 为什么读文件而不是只认环境变量：桌面版 DSH 的进程环境由启动器决定，
 * `setx` 设的变量宿主读不到（同 asr.json / tts.json 的理由）。
 *
 * ```json
 * // ~/.dsh/video.json
 * { "ocr": { "python": "D:/ocr-local/.venv/Scripts/python.exe" } }
 * ```
 *
 * 插件**不带** OCR 引擎：模型有 250MB+，还绑一个 Python 环境，塞进 npm 包只会让人多下一坨
 * 用不上的东西。这里只负责"找到你自己装的那份"，跟 ffmpeg / yt-dlp 一个待遇。
 */
function videoConfig(env = process.env) {
  const home = env.DSH_HOME || join(env.USERPROFILE || env.HOME || homedir(), '.dsh');
  try {
    const cfg = JSON.parse(readFileSync(join(home, 'video.json'), 'utf8'));
    return { ocr: cfg?.ocr, python: cfg?.ocr?.python ?? cfg?.python };
  } catch {
    return {}; // 没有配置文件是正常情况，继续走下面的候选链
  }
}

/**
 * 找一台能 import OCR 引擎的 python。
 *
 * 两个模块名都试：`rapidocr`（3.x，Python 3.8+，现在 PyPI 上的主线）和
 * `rapidocr_onnxruntime`（1.x，**只到 Python 3.12**，3.13 上装不上）。
 * 顺序不能反 —— 新包在旧环境里也能装，旧包在新环境里装不了。
 *
 * 早期版本在这里硬编码了开发机的 `.venv` 路径 —— 跟着包发出去，别人的机器上永远找不到，
 * 于是"OCR 校正"对所有人都是静默跳过。现在统一走 python.js 的候选链 + 实际 import 验证。
 */
/** 已经确认能 import 的那个模块名。锁住它，免得每轮都先去试一遍不存在的那个。 */
let resolvedModule = null;

export async function ocrPython({ config, env = process.env } = {}) {
  const cfg = config ?? videoConfig(env);
  if (resolvedModule) return findPython(resolvedModule, { config: cfg, env });
  const fresh = await findPython('rapidocr', { config: cfg, env });
  if (fresh) {
    resolvedModule = 'rapidocr';
    return fresh;
  }
  const legacy = await findPython('rapidocr_onnxruntime', { config: cfg, env });
  if (legacy) resolvedModule = 'rapidocr_onnxruntime';
  return legacy;
}

/**
 * 桥接脚本的参数表：`<mode> <images...>`，可选地在**末尾**追加 `--lang <语言>`。
 *
 * 顺序很要紧：`subs` 模式的首参是"探针张数"（一个数字），桥接脚本靠 `imgs[0].isdigit()`
 * 分辨它。开关一律用 `--` 前缀被摘掉，所以放末尾既不影响首参，也不依赖位置解析。
 * 单独抽出来是为了能单测（agent 侧不需要真的起一个 python）。
 */
export function bridgeArgs({ mode, images, lang = null }) {
  const argv = [mode, ...images];
  if (lang) argv.push('--lang', String(lang));
  return argv;
}

/**
 * 跑一次桥接脚本。**失败必须说出原因**，不能一律返回 null。
 *
 * issue #39 的教训：原来 `if (err) return resolve(null)` 把"脚本不存在 / 超时 / Python 崩溃"
 * 三种完全不同的故障压成同一个 `null`，调用方再把它报成 `detect-failed` ——
 * 于是"Python 根本没打开那个文件"看起来像"字幕带检测失败"，藏了一整个版本都没人发现。
 *
 * @returns {Promise<{ok:true, data:object} | {ok:false, kind:string, message:string}>}
 */
function runBridge({ python, mode, images, lang = null, timeoutMs = 120_000 }) {
  const bridge = OCR_BRIDGE;
  if (!existsSync(bridge)) {
    return Promise.resolve({
      ok: false,
      kind: 'bridge-missing',
      message: `ocr_bridge.py not found at ${bridge}`,
    });
  }
  return new Promise((resolve) => {
    execFile(python, [bridge, ...bridgeArgs({ mode, images, lang })], {
      timeout: timeoutMs,
      maxBuffer: 8 * 1024 * 1024,
      windowsHide: true,
      env: { ...process.env, PYTHONIOENCODING: 'utf-8', PYTHONUTF8: '1' },
    },
      (err, stdout, stderr) => {
        if (err) {
          const kind = err.killed || err.signal || err.code === 'ETIMEDOUT'
            ? 'bridge-timeout'
            : err.code === 'ENOENT'
              ? 'interpreter-missing'
              : 'bridge-crashed';
          const message = `${err.message ?? err}${stderr ? ` | ${String(stderr).trim().slice(0, 300)}` : ''}`;
          if (process.env.DSH_OCR_DEBUG) console.error('[ocr-bridge]', mode, kind, message);
          return resolve({ ok: false, kind, message });
        }
        let parsed;
        try {
          parsed = JSON.parse(String(stdout ?? '').trim() || '{}');
        } catch {
          if (process.env.DSH_OCR_DEBUG) {
            console.error('[ocr-bridge]', mode, 'bridge-bad-json', String(stdout ?? '').slice(0, 300));
          }
          return resolve({
            ok: false,
            kind: 'bridge-bad-json',
            message: `not JSON: ${String(stdout ?? '').trim().slice(0, 200)}`,
          });
        }
        if (!parsed?.ok) {
          // Python 侧自己报的错（没装 rapidocr、参数不对）：原样带出去，别再造一个错误码
          return resolve({
            ok: false,
            kind: 'bridge-error',
            message: String(parsed?.error ?? 'bridge returned ok:false').slice(0, 300),
          });
        }
        return resolve({ ok: true, data: parsed });
      });
  });
}

/**
 * 用 2–3 帧全图检测，找出字幕带（y 的归一化区间）。检测是最贵的一步，只跑这一次。
 *
 * 返回两条带，用途不同：
 *   · `band`     —— 单行钳制后的带子。`subs` 链路（OCR 校正）用它裁图，因为 read 模式
 *                   默认输入是一条单行文本，两行混在一起会读成乱码。
 *   · `bandFull` —— 整簇范围，双语两行都保留。`video_subtitles` 的可视条带用它。
 * 老版本只有 `band`，于是"给眼睛看的条带"被单行钳制砍掉了另一半字幕。
 *
 * `lang`（ASR 配置里的语言）只在 band 需要选一行时起作用：双语帧里中文行/英文行宽度常常
 * 只差几个百分点，不给提示就按最宽那行选，可能选到另一种语言。
 *
 * @returns {Promise<{ok:true, band:number[], bandFull:number[], detected:boolean, boxes:object[]} |
 *                   {ok:false, kind:string, message:string}>}
 */
export async function detectSubtitleBand({ python, frames, lang = null }) {
  if (!python) return { ok: false, kind: 'no-python', message: 'no python with rapidocr' };
  if (!frames?.length) return { ok: false, kind: 'no-frames', message: 'no probe frames' };
  const res = await runBridge({ python, mode: 'detect', images: frames.slice(0, 3), lang });
  if (!res.ok) return res;
  if (!res.data?.band) {
    return { ok: false, kind: 'no-band', message: 'detect returned no band' };
  }
  return {
    ok: true,
    band: res.data.band,
    // 老桥接脚本没有 bandFull：回落到 band，调用方不需要判断版本
    bandFull: res.data.bandFull ?? res.data.band,
    detected: Boolean(res.data.detected),
    boxes: res.data.boxes ?? [],
  };
}

/**
 * 已知字幕带后只做识别（比全图检测快约 12 倍）
 * @returns {Promise<{ok:true, items:object[]} | {ok:false, kind:string, message:string}>}
 */
export async function readBand({ python, images }) {
  if (!python) return { ok: false, kind: 'no-python', message: 'no python with rapidocr' };
  if (!images?.length) return { ok: false, kind: 'no-images', message: 'no band images' };
  const res = await runBridge({ python, mode: 'read', images });
  if (!res.ok) return res;
  const items = res.data?.items;
  if (!items) return { ok: false, kind: 'no-items', message: 'read returned no items' };
  return { ok: true, items };
}

/**
 * **一次调用做完 detect + read**：探针帧定字幕带，再按这条带子裁图识别。
 *
 * 为什么值得单独一条路：起一次 Python 要重新加载三个 onnx 模型（≈1.5 s），
 * 而老链路是两次调用（detect 一次、read 一次）。合并后整条 OCR 从 ~5.0 s 到 ~3.4 s，
 * 而且裁图也交给 Python（Node 侧少起 N 次 ffmpeg）。
 *
 * @param {{python:string, probes:string[], targets:string[], lang?:string}} o
 * @returns {Promise<{ok:true, detected:boolean, band:number[], items:object[]} | {ok:false, kind:string, message:string}>}
 */
export async function detectAndRead({ python, probes, targets = [], lang = null }) {
  if (!python) return { ok: false, kind: 'no-python', message: 'no python with rapidocr' };
  if (!probes?.length) return { ok: false, kind: 'no-frames', message: 'no probe frames' };
  const res = await runBridge({
    python, mode: 'subs', images: [String(probes.length), ...probes, ...targets], lang,
  });
  if (!res.ok) return res;
  if (!res.data?.band) return { ok: false, kind: 'no-band', message: 'detect returned no band' };
  return {
    ok: true,
    detected: Boolean(res.data.detected),
    band: res.data.band,
    bandFull: res.data.bandFull ?? res.data.band,
    boxes: res.data.boxes ?? [],
    items: res.data.items ?? [],
  };
}

/**
 * 文本相似度：用「公共子序列长度 / 较长者长度」做粗判。
 * 不用编辑距离的绝对值 —— 两句 20 字的台词差 2 个字和两句 8 字的台词差 2 个字，含义完全不同。
 */
export function similarity(a, b) {
  const s1 = String(a ?? '').replace(/[\s，。、！？；：""''（）()]/g, '');
  const s2 = String(b ?? '').replace(/[\s，。、！？；""''（）()]/g, '');
  if (!s1 && !s2) return 1;
  if (!s1 || !s2) return 0;
  const m = s1.length;
  const n = s2.length;
  let prev = new Array(n + 1).fill(0);
  for (let i = 1; i <= m; i += 1) {
    const cur = new Array(n + 1).fill(0);
    for (let j = 1; j <= n; j += 1) {
      cur[j] = s1[i - 1] === s2[j - 1] ? prev[j - 1] + 1 : Math.max(prev[j], cur[j - 1]);
    }
    prev = cur;
  }
  return prev[n] / Math.max(m, n);
}

/**
 * 决定"要不要用 OCR 文本替换 ASR 文本"。
 *
 * 规则刻意保守：只有**三条同时成立**才替换，否则保留 ASR 并记一笔"存疑"。
 *   1. OCR 置信度 ≥ 0.65（低置信的 OCR 比 ASR 还不可信；代码是 0.65，注释以前写成 0.75）
 *   2. 两边长度差不超过 30%（差太多说明截到别的字幕了）
 *   3. 相似度在 0.2–0.9 之间
 *      —— <0.2：完全是两句话，可能帧没对上；>0.9：本来就一致，没必要动
 */
export function shouldReplace({ asr, ocr, conf }) {
  const clean = (x) => String(x ?? '').replace(/[\s，。、！？；：""''（）()…—]/g, '');
  const A = clean(asr);
  const B = clean(ocr);
  if (B.length < 2) return { replace: false, reason: 'empty-ocr' };
  if (!(conf >= 0.65)) return { replace: false, reason: 'low-conf' };
  if (A.length === 0) return { replace: true, reason: 'asr-empty', text: String(ocr).trim() };

  // 一条字幕带里常常同时留着上下两句（上一句还没消失），所以先把 OCR 切成分句，
  // 再挑"和这句 ASR 最吻合的那一块"——拿整条去比长度，永远会被判成"长度差太多"。
  const pieces = String(ocr).split(/[，。、！？；,;!?\n]/).map((x) => clean(x)).filter((x) => x.length >= 2);
  const candidates = pieces.length > 0 ? pieces : [B];

  // ASR 按停顿切段，常常包含好几个分句（60–100 字）；硬字幕一次只显示一句（10–20 字）。
  // 拿整段 ASR 去和一行 OCR 比，cover 天生被 ASR 长度稀释，长度判据也会误伤。
  // 所以在**分句级别**找最吻合的一对，再只替换命中的那一句。
  const clauses = splitClauses(asr);
  const units = clauses.length > 0
    ? clauses
    : [{ start: 0, end: String(asr ?? '').length, text: String(asr ?? '') }];
  let best = null;
  for (const clause of units) {
    const clauseClean = clean(clause.text);
    if (clauseClean.length === 0) continue;
    for (const piece of candidates) {
      const cover = lcsLength(clauseClean, piece) / clauseClean.length;
      const gap = Math.abs(clauseClean.length - piece.length) / Math.max(clauseClean.length, piece.length);
      if (!best || cover > best.cover + 1e-9
        || (Math.abs(cover - best.cover) <= 1e-9 && gap < best.gap - 1e-9)) {
        best = { cover, gap, clause, clauseClean, piece };
      }
    }
  }
  if (!best) return { replace: false, reason: 'unrelated', cover: 0 };
  const { cover } = best;

  // 顺序很重要：先问“是不是同一句”，再问“长度像不像”。
  // 否则 cover=0.08 的完全无关文本会先被报成 length-gap，把“帧没对上”误读成“只差长度”。
  // ASR 是 OCR 的子序列且 OCR 不更长（通常只差标点）才是真一致；
  // 如果 OCR 更长，可能是 ASR 漏了字（例如“错字”→“错别字”），不能直接判 agree。
  if (cover > 0.98 && best.piece.length <= best.clauseClean.length) {
    return { replace: false, reason: 'agree' };
  }
  // **长度完全相同、只差一个字** → 不换。
  // 这一档分不清是"ASR 同音字错"还是"OCR 形近字错"，而两种代价不对称：
  // 不换最多留着 ASR 的已知错字，换了则可能亲手把对的字改错。
  // 真实事故：OCR 把"这是一句…"读成"这是一旬…"（13 字对 13 字，cover 0.92），旧逻辑照换，
  // 于是一条本来完全正确的台词被"校正"成了错字。
  // 只认长度完全相同：ASR 漏一个字的场景（10 字 vs 11 字，cover 1.0）照旧要换。
  if (cover >= 0.88 && best.piece.length === best.clauseClean.length) {
    return { replace: false, reason: 'agree-near', cover: +cover.toFixed(2) };
  }
  // 多分句时只替换其中一句，命中门槛要比单句更保守，降低“抽错帧还改了一句”的风险。
  const minCover = units.length > 1 ? 0.7 : 0.6;
  if (cover < minCover) return { replace: false, reason: 'unrelated', cover: +cover.toFixed(2) };
  if (best.gap > 0.5) return { replace: false, reason: 'length-gap', cover: +cover.toFixed(2) };

  // 多出来的字如果明显多于这一分句，说明带子把相邻那句也截进来了 —— 按匹配区间剪掉两头
  const match = lcsMatch(best.clauseClean, best.piece);
  // 剪到匹配区间，两侧各放宽 1 个字：ASR 常常漏掉句尾的语气词（吗/了/啊），
  // 但再宽就会把相邻那句的头一个字带进来。
  const replacement = best.piece.length - best.clauseClean.length > 2
    ? best.piece.slice(Math.max(0, match.lo - 1), Math.min(best.piece.length, match.hi + 2))
    : best.piece;

  // 单句保持旧行为（text 只给 OCR 文本）；多句只替换命中的那一句，其余 ASR 原样保留。
  if (units.length <= 1) {
    return { replace: true, reason: 'ocr-covers-asr', cover: +cover.toFixed(2), text: replacement };
  }
  const original = String(asr ?? '');
  const text = original.slice(0, best.clause.start) + replacement + original.slice(best.clause.end);
  if (text === original) return { replace: false, reason: 'agree' };
  return { replace: true, reason: 'ocr-covers-asr', cover: +cover.toFixed(2), text };
}

/** 按标点切分 ASR 分句，保留它在原文里的位置（替换时不能动其他句子）。 */
function splitClauses(text) {
  const source = String(text ?? '');
  const out = [];
  const re = /[^，。、！？；：,;!?\n]+/g;
  let m;
  while ((m = re.exec(source)) !== null) {
    const raw = m[0];
    if (raw.trim()) out.push({ text: raw, start: m.index, end: m.index + raw.length });
  }
  return out;
}

/** 最长公共子序列长度（按字符） */
function lcsLength(a, b) {
  return lcsMatch(a, b).length;
}

/**
 * 最长公共子序列 + 它在 b 里覆盖的区间。
 * 区间用来把"顺带截进来的上一句/下一句"剪掉：字幕带上常常同时有两条字幕。
 */
function lcsMatch(a, b) {
  const m = a.length;
  const n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = 1; i <= m; i += 1) {
    for (let j = 1; j <= n; j += 1) {
      dp[i][j] = a[i - 1] === b[j - 1] ? dp[i - 1][j - 1] + 1 : Math.max(dp[i - 1][j], dp[i][j - 1]);
    }
  }
  let i = m; let j = n; let lo = Infinity; let hi = -1;
  while (i > 0 && j > 0) {
    if (a[i - 1] === b[j - 1]) {
      lo = Math.min(lo, j - 1);
      hi = Math.max(hi, j - 1);
      i -= 1; j -= 1;
    } else if (dp[i - 1][j] >= dp[i][j - 1]) i -= 1;
    else j -= 1;
  }
  return { length: dp[m][n], lo: hi >= 0 ? lo : 0, hi: hi >= 0 ? hi : n - 1 };
}
