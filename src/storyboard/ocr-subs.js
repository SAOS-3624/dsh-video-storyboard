/**
 * ocr-subs.js — 用画面硬字幕**校正 ASR 文本**（只在 detail=high 时开）。
 *
 * 从 pipeline.js 拆出来的。它是唯一一条"读像素来改文字"的路径，
 * 失败方式（没装 rapidocr / 检测不到字幕带 / 相似度不够）和转写本身完全不同，
 * 混在编排里既难查也难单独关。
 *
 * 硬约束：三条都成立才替换（置信度够 / 长度差不多 / 相似度在 0.2–0.9）。
 * 剩下的一律保留 ASR 原文 —— 宁可留一个已知的错字，也不要引入一个来源不明的句子。
 */

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

import { detectAndRead, OCR_MAX_ITEMS, ocrPython, shouldReplace } from './ocr.js';
import { resolveAsrConfig } from './asr.js';

const runFile = promisify(execFile);

/**
 * 用画面硬字幕校正 ASR。流程刻意分两步，因为检测是最贵的一环：
 *   ① 抽 2–3 张**原分辨率**帧做一次全图检测，定出字幕带   （≈3 s）
 *   ② 对若干条台词，只裁那一条带子做识别（不做检测）      （≈0.26 s/条）
 *
 * 只有三条都成立才替换（见 shouldReplace）：OCR 置信度够、长度差不多、相似度落在 0.2–0.9。
 * 剩下的情况一律保留 ASR 原文 —— 宁可留一个已知的错字，也不要引入一个来源不明的句子。
 */
export function planOcrSamples(segments, { winStart = 0, winDur = Infinity, max = OCR_MAX_ITEMS } = {}) {
  const list = Array.isArray(segments) ? segments : [];
  const n = Math.min(Math.max(0, Math.round(Number(max) || 0)), list.length);
  if (n === 0) return [];
  const step = list.length / n;
  const limit = Number.isFinite(winDur) ? Math.max(0, winStart + winDur) : Infinity;
  const samples = [];
  for (let i = 0; i < n; i += 1) {
    const idx = Math.floor(i * step);
    const from = Number(list[idx]?.from);
    const to = Number(list[idx]?.to);
    if (!Number.isFinite(from) || !Number.isFinite(to)) continue;
    const mid = (from + to) / 2;
    // 转录段的 from/to 已经是**整条视频的绝对时间**；这里不能再加 winStart，
    // 否则窗口从 261.5s 开始时会把 269.6s 的帧 seek 到 531.1s（#45）。
    samples.push({ idx, at: Math.min(Math.max(0, mid), limit) });
  }
  return samples;
}

export function applyOcrSamples(segments, samples, items) {
  const out = segments.map((x) => ({ ...x }));
  const changes = [];
  for (const [k, sample] of samples.entries()) {
    const seg = segments[sample.idx];
    const ocrText = (items[k]?.text ?? '').replace(/\s+/g, '');
    const verdict = shouldReplace({ asr: seg.text, ocr: ocrText, conf: items[k]?.conf ?? 0 });
    if (process.env.DSH_OCR_DEBUG) {
      console.error('[ocr]', seg.from.toFixed(1), JSON.stringify(seg.text), '| ocr:', JSON.stringify(ocrText),
        '| conf', items[k]?.conf, '|', verdict.reason, verdict.cover ?? '');
    }
    if (verdict.replace) {
      const fixedText = verdict.text ?? ocrText;
      changes.push({ from: seg.from, was: seg.text, now: fixedText, cover: verdict.cover });
      out[sample.idx] = { ...seg, text: fixedText };
    }
  }
  return { segments: out, changes };
}

export async function correctByOnScreenSubs({
  input, winStart, winDur, ffmpegPath, segments, remoteFrame, sourceCopyHeight = null,
}) {
  // 直链是另一套取帧路径（带 header），第一版不做 —— 明确说"跳过"，而不是悄悄不生效
  if (remoteFrame?.uri) return { status: 'skipped', reason: 'remote-frame-source' };
  const python = await ocrPython();
  if (!python) return { status: 'skipped', reason: 'no-python-with-rapidocr' };

  const dir = await mkdtemp(join(tmpdir(), 'dsh-ocr-'));
  try {
    const grab = async (at, outName, crop) => {
      const out = join(dir, outName);
      const args = ['-hide_banner', '-v', 'error', '-y', '-ss', String(Math.max(0, at)), '-i', input,
        '-frames:v', '1', '-q:v', '2'];
      if (crop) args.push('-vf', crop);
      args.push(out);
      await runFile(ffmpegPath, args);
      return out;
    };

    // ① 定字幕带：取窗口内均匀分布的 3 个时刻
    const probes = await Promise.all([0.2, 0.5, 0.8].map((r, i) => grab(
      winStart + winDur * r, `probe${i}.jpg`, null,
    )));
    // ② 均匀抽样若干条台词（不取全部，成本与收益不成正比）——**抽全图**，
    //    裁字幕带交给桥接脚本（它已经算出了 band，Node 侧不必再起 N 次 ffmpeg 裁图）
    const samples = planOcrSamples(segments, { winStart, winDur });
    const frames = [];
    for (const [k, sample] of samples.entries()) {
      frames.push(await grab(sample.at, `band${k}.jpg`, null));
    }

    // 一次 Python 调用做完 detect + read（省一次模型加载 ≈1.5s）
    //
    // `lang` 用 ASR 配置里的语言：双语硬字幕（中日/中英）两行宽度常常只差几个百分点，
    // band 钳制要选一行时，不给提示就会按"最宽"选 —— 选到另一种语言，单行识别读出来的
    // 是外语，`shouldReplace` 直接判 unrelated，等于这条校正白跑。语言本来就是用户配好的。
    const lang = resolveAsrConfig().language;
    const res = await detectAndRead({ python, probes, targets: frames, lang });
    // 失败原因要原样传出去：`detect-failed` 曾经同时代表"脚本不存在""超时""检测真失败"，
    // 于是"ocr_bridge.py 路径拼错"藏了一整个版本（#39）。
    if (!res.ok) return { status: 'failed', reason: res.kind, detail: res.message };
    // **没检测到字幕就不认**。桥接脚本在"一个候选都没有"时会给一个中下区域的兜底 band
    // （[0.42,0.68]），旧代码照单全收，于是对着画面中央读了几条 OCR 出来 ——
    // 实测一支没硬字幕的片子白花了 2.6s detect + 3×0.8s read，最后一条也没换。
    // `detected=false` 就是"这片子没有硬字幕"，直接说出来，别猜。
    if (!res.detected) {
      return { status: 'skipped', reason: 'no-subtitle-band', checked: samples.length };
    }
    const [y0, y1] = res.band;
    const items = res.items;

    const applied = applyOcrSamples(segments, samples, items);
    return {
      status: 'applied',
      fixed: applied.changes.length,
      checked: samples.length,
      band: { y0: +y0.toFixed(3), y1: +y1.toFixed(3), detected: res.detected },
      // URL 模式下跑的是下载的扫描副本：字幕本身就糊，校正的可信度低于本地高清文件。
      // 这个事实必须传到清单，否则读起来像"原片台词已核对"。
      ...(sourceCopyHeight
        ? { basedOn: 'low-res-copy', copyHeight: sourceCopyHeight }
        : { basedOn: 'source' }),
      changes: applied.changes.slice(0, 5),
      segments: applied.segments,
    };
  } finally {
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
}
