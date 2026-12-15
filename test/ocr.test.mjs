/**
 * ocr.test.mjs — 硬字幕校正的判定规则。
 *
 * 这些断言来自实测：ASR 出「他也忘记。」，画面字幕是「你连，也要忘记吗」。
 * 规则必须**接受**这一条，同时**拒绝**幻灯片文字、低置信度、长度差太多的那些。
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  OCR_BRIDGE, OCR_MAX_ITEMS, bridgeArgs, detectSubtitleBand, ocrPython, readBand, shouldReplace, similarity,
} from '../src/storyboard/ocr.js';
import { applyOcrSamples, planOcrSamples } from '../src/storyboard/ocr-subs.js';
import { DEFAULT_BAND, pickDetectedBand, resolveBand } from '../src/storyboard/subtitle-strip.js';

test('similarity: 忽略标点，按字符算', () => {
  assert.equal(similarity('你好，世界', '你好世界'), 1);
  assert.ok(similarity('他也忘记', '你连也要忘记吗') > 0.3);
  assert.equal(similarity('', 'abc'), 0);
});

test('planOcrSamples: 取转录段的绝对中点，不再叠加 winStart（#45）', () => {
  const samples = planOcrSamples([{ from: 269.1, to: 270.1, text: '一句' }], {
    winStart: 261.5, winDur: 82.5,
  });
  assert.equal(samples.length, 1);
  assert.equal(samples[0].idx, 0);
  // 旧实现是 winStart + (from + to) / 2 = 531.1，直接 seek 到片尾之外。
  assert.ok(Math.abs(samples[0].at - 269.6) < 1e-9, `at=${samples[0].at}`);
});

test('planOcrSamples: 越出窗口的中点夹到窗口边界', () => {
  const samples = planOcrSamples([{ from: 340, to: 350, text: '越界' }], {
    winStart: 261.5, winDur: 82.5,
  });
  assert.equal(samples.length, 1);
  assert.equal(samples[0].at, 344);
});

test('applyOcrSamples: 替换写回被抽样的那一条，不误伤别的 segment', () => {
  const segments = [
    { from: 269.1, to: 270.1, text: '他也忘记。' },
    { from: 300.0, to: 301.0, text: '他也忘记。' },
  ];
  const { segments: out, changes } = applyOcrSamples(
    segments,
    [{ idx: 1, at: 300.5 }],
    [{ text: '你连，也要忘记吗', conf: 0.72 }],
  );
  assert.equal(out[0].text, '他也忘记。', '第 0 条没被抽样，不能改');
  assert.match(out[1].text, /也要忘记/);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].from, 300.0);
});

test('shouldReplace: 接受"ASR 漏字、OCR 完整"的那一类', () => {
  const v = shouldReplace({ asr: '他也忘记。', ocr: '你连，也要忘记吗', conf: 0.72 });
  assert.equal(v.replace, true, JSON.stringify(v));
  assert.ok(v.cover >= 0.6);
});

test('shouldReplace: 字幕带上夹着上一句时，只取对得上的那一块', () => {
  const v = shouldReplace({ asr: '他也忘记。', ocr: '你连，也要忘记吗所以', conf: 0.72 });
  assert.equal(v.replace, true);
  assert.match(v.text, /也要忘记/);
  assert.doesNotMatch(v.text, /所以/, '不该把下一句的尾巴带进来');
});

test('shouldReplace: 幻灯片/UI 文字不认', () => {
  const v = shouldReplace({ asr: '这个插件会先把整段视频扫一遍', ocr: '第二步拼接图板', conf: 0.8 });
  assert.equal(v.replace, false);
  assert.equal(v.reason, 'unrelated');
});

test('shouldReplace: 低置信度不认（宁可留 ASR 的已知错字）', () => {
  assert.equal(shouldReplace({ asr: '他也忘记', ocr: '也要忘记吗', conf: 0.4 }).reason, 'low-conf');
});

test('shouldReplace: 两边本来就一致就不动', () => {
  assert.equal(shouldReplace({ asr: '他说我们要走了', ocr: '他说我们要走了', conf: 0.9 }).reason, 'agree');
});

test('shouldReplace: 空 OCR 不动', () => {
  assert.equal(shouldReplace({ asr: '随便一句', ocr: '', conf: 0.9 }).reason, 'empty-ocr');
});

test('预算与解释器发现是显式常量，不靠猜', async () => {
  assert.ok(OCR_MAX_ITEMS > 0 && OCR_MAX_ITEMS <= 32);
  // 现在是异步的：要真去试 `import rapidocr_onnxruntime`，不能靠路径猜
  const py = await ocrPython({ env: {} });
  assert.ok(py === null || typeof py === 'string', `unexpected: ${JSON.stringify(py)}`);
});

/**
 * #39 的护栏：桥接脚本的路径少上溯一层时，从装上到现在每一次调用都是 ENOENT，
 * 而调用方把它报成 `detect-failed`，谁也看不出来。这条断言让那种回归当场变红。
 */
test('ocr_bridge.py 的路径是真的存在的（#39 的回归护栏）', () => {
  assert.ok(existsSync(OCR_BRIDGE), `ocr_bridge.py not found: ${OCR_BRIDGE}`);
  assert.match(OCR_BRIDGE.replace(/\\/g, '/'), /\/src\/ocr_bridge\.py$/,
    '桥接脚本必须在 src/ 下，不是 src/storyboard/ 下');
});

test('失败必须说出原因，不能一律 null（#39）', async () => {
  const noPy = await detectSubtitleBand({ python: null, frames: ['x.jpg'] });
  assert.deepEqual(noPy.ok, false);
  assert.equal(noPy.kind, 'no-python');

  const noFrames = await detectSubtitleBand({ python: 'python', frames: [] });
  assert.equal(noFrames.kind, 'no-frames');

  const noItems = await readBand({ python: null, images: ['x.jpg'] });
  assert.equal(noItems.kind, 'no-python');
});

test('解释器不存在 → interpreter-missing，而不是"检测失败"', async () => {
  const r = await detectSubtitleBand({
    python: 'definitely-not-a-python-interpreter-xyz', frames: ['x.jpg'],
  });
  assert.equal(r.ok, false);
  assert.equal(r.kind, 'interpreter-missing', JSON.stringify(r));
  assert.ok(r.message, '要带上原因');
});

test('shouldReplace: 长 ASR 段按分句匹配，只替换命中的那一句（#46）', () => {
  const asr = '第一句话完全正确。第二句话里有一个错字。第三句话也正确。';
  const v = shouldReplace({ asr, ocr: '第二句话里有一个错别字', conf: 0.9 });
  assert.equal(v.replace, true, JSON.stringify(v));
  assert.match(v.text, /第一句话完全正确/);
  assert.match(v.text, /第二句话里有一个错别字/);
  assert.match(v.text, /第三句话也正确/);
});

test('shouldReplace: ASR 是 OCR 的子序列但漏了字，仍然要替换', () => {
  const v = shouldReplace({ asr: '第二句话里有一个错字', ocr: '第二句话里有一个错别字', conf: 0.9 });
  assert.equal(v.replace, true, JSON.stringify(v));
  assert.match(v.text, /错别字/);
});

test('shouldReplace: cover 很低的无关文本先报 unrelated，不再误报 length-gap', () => {
  const v = shouldReplace({
    asr: '第一句话完全正确。第二句话里有一个错字。第三句话也正确。',
    ocr: '一固之以后扭头就走了',
    conf: 0.827,
  });
  assert.equal(v.replace, false);
  assert.equal(v.reason, 'unrelated', JSON.stringify(v));
});

test('shouldReplace: 长度相同只差一个字 → agree-near，不动（OCR 形近字会污染台词）', () => {
  // 真实事故：OCR 把"这是一句测试用的硬字幕文字"读成"这是一旬…"（13 字对 13 字，cover 0.92），
  // 旧逻辑把它当"OCR 纠正 ASR"照换，结果把一条完全正确的台词改错了。
  const v = shouldReplace({
    asr: '这是一句测试用的硬字幕文字', ocr: '这是一旬测试用的硬字幕文字', conf: 0.98,
  });
  assert.equal(v.replace, false, JSON.stringify(v));
  assert.equal(v.reason, 'agree-near');
});

test('shouldReplace: 长度不同就不适用 agree-near（ASR 漏字照旧要换）', () => {
  const v = shouldReplace({ asr: '他也忘记', ocr: '他也忘记了吗', conf: 0.9 });
  assert.notEqual(v.reason, 'agree-near', JSON.stringify(v));
});

/*
 * 字幕带判据 —— 四道闸的回归护栏。
 *
 * 判据在 `src/ocr_bridge.py`，顺序固定：admit_boxes（准入）→ pick_boxes（择优）→
 * cluster_boxes（选簇）→ band_from_boxes（定带）。judge() 把它们串起来，detect() 与
 * subs() 都必须走 judge()：0.9.0 的硬字幕校正主链路是 subs()，只改 detect() 等于没修。
 *
 * 这里钉住下面几件事（都是踩过的）：
 *
 *   1. 两个入口共用一份判据（源码 + 运行时字节码双护栏）；
 *   2. 录屏四框（UI 文本占宽 38–54%）不再把 band 拉成 74% 高；
 *   3. 影视两框（真字幕只有 26.4% / 30.4% 宽）仍然 detected:true ——
 *      把门槛全局抬到 45% 会让 ocr-subs.js 直接 skipped:'no-subtitle-band'；
 *   4. **位置先于宽度**：顶部 86% 宽的推广横幅 + 底部双语字幕 → 必须选底部（band[0] > 0.85）；
 *   5. **双语按语言选行**：lang=zh 盖中文行、lang=en 盖英文行、没给 lang 取最宽行；
 *   6. **选簇看宽度不看高度顺序**：下半屏的窄 UI 行在字幕上方时，选字幕那一簇；
 *   7. **bandFull 保留整簇**（给 video_subtitles 的可视条带），band 只留一行（给 read）。
 */

const REPO_ROOT = dirname(dirname(fileURLToPath(import.meta.url)));

/** 找到能跑纯判据的 python（不需要 rapidocr：judge 是纯函数）。 */
function findPython() {
  const candidates = [process.env.DSH_OCR_PYTHON, 'python', 'python3', 'py'].filter(Boolean);
  for (const py of candidates) {
    try {
      execFileSync(py, ['-c', 'import sys'], { stdio: 'ignore', timeout: 30000 });
      return py;
    } catch { /* 换下一个 */ }
  }
  return null;
}

const PYTHON = findPython();
const NO_PY = PYTHON ? false : '没有可用的 python 解释器（判据本身不依赖 rapidocr）';

/**
 * 录屏域 768×480：真字幕 78% 宽，UI 文本 41.7% / 38% / 54%，且散在上方。
 * 旧判据把四条缝成 y=238–409（band 高 74%），read 模式读到的是乱码。
 */
const SCREEN_BOXES = [
  { y0: 238, y1: 273, w: 601, h: 35, conf: 1.0, text: '真字幕（占宽 78%）' },
  { y0: 314, y1: 346, w: 320, h: 32, conf: 0.98, text: 'DeepSeek-V4.1-Flash 1017 Lo（UI 41.7%）' },
  { y0: 382, y1: 408, w: 292, h: 26, conf: 0.98, text: '78.5K tok 缓存命中 92%（UI 38%）' },
  { y0: 383, y1: 409, w: 415, h: 26, conf: 0.98, text: '状态栏浮层（UI 54%）' },
];

/**
 * 影视域 1280×720 双语字幕帧：中文行 338px = 26.4% 宽、y=627.6–682.3；
 * 英文行 389px = 30.4% 宽、y=676–720（宽度/位置取自上游 CHANGELOG 的标定值）。
 * **英文行更宽**，所以"没给 lang 时按最宽行选"会选英文 —— 这正是 Q2 要修的那一类误判。
 */
const FILM_BOXES = [
  { y0: 627.6, y1: 682.3, w: 338, h: 54.7, conf: 1.0, text: '这 一 句 是 中 文 台 词' },
  { y0: 676.0, y1: 720.0, w: 389, h: 44.0, conf: 0.99, text: 'This line is the English subtitle' },
];

/**
 * 顶部平台推广横幅（86% 宽、8.3% 高、中心 cy≈8%）+ 底部双语字幕。
 * 横幅**比任何真字幕都宽**，所以"只要有宽候选就优先宽候选"的旧写法会跳到横幅上，
 * band 变成 [0.03, 0.13] —— 字幕整条被排除。
 */
const BANNER_BOXES = [
  { y0: 27, y1: 87, w: 1101, h: 60, conf: 1.0, text: '会员购 限时 5 折 立即抢购' },
  ...FILM_BOXES,
];

/**
 * 只有顶部横幅、下半屏什么都没有的帧（顶部字幕 / 纯横幅片）。
 * 这种帧**必须**还能退回上半屏 —— 位置约束不能变成"下半屏没有就放弃"。
 */
const TOP_ONLY_BOXES = [BANNER_BOXES[0]];

/**
 * 下半屏：字幕上方还挂着一行窄的状态栏文字（20.8% 宽），两者都不到 45%，
 * 所以 pick_boxes 会同时留下两条，只能靠"选包含最宽行的簇"纠正。
 */
const CLUSTER_BOXES = [
  { y0: 350, y1: 372, w: 200, h: 22, conf: 0.99, text: '状态栏：剩余 12 分钟' },
  { y0: 430, y1: 465, w: 330, h: 35, conf: 0.99, text: '这就是画面里那句真字幕' },
];

/**
 * 零高度候选：det 有时会把双行字幕框成一条线，缩放后 h 也可能归零。
 * pad 若跟着 `带高×0.25` 一起归零，band 高度就是 0 —— `read` 读到空图，
 * ffmpeg `crop=ih*0` 直接报错，两条链路都会静默失败。
 */
const FLAT_BOXES = [
  { y0: 300.0, y1: 300.0, w: 400.0, h: 0.0, conf: 0.9, text: '零高度的一行' },
];

/**
 * 在真 python 里跑 ocr_bridge 的判据：判据的真身只有一份，别在 JS 里再抄一遍。
 * 一次进程把所有 fixture 都算完（每次起 python 约 100ms，分十次跑会让整套测试慢一个量级）。
 */
function judgeFixtures() {
  const script = [
    'import json, sys',
    `sys.path.insert(0, ${JSON.stringify(join(REPO_ROOT, 'src'))})`,
    'import ocr_bridge as ob',
    'f = json.loads(sys.argv[1])',
    'def slim(r):',
    '    return {"band": r["band"], "bandFull": r["bandFull"], "detected": r["detected"],',
    '            "wide": r["wide"], "n": len(r["boxes"])}',
    'def pc(argv):',
    '    o, rest = ob.parse_cli(argv)',
    '    return {"opts": o, "rest": rest}',
    'out = {',
    '  "screen": slim(ob.judge(f["screen"], 768, 480)),',
    '  "film_no_lang": slim(ob.judge(f["film"], 1280, 720)),',
    '  "film_zh": slim(ob.judge(f["film"], 1280, 720, "zh")),',
    '  "film_en": slim(ob.judge(f["film"], 1280, 720, "en")),',
    '  "banner_no_lang": slim(ob.judge(f["banner"], 1280, 720)),',
    '  "banner_zh": slim(ob.judge(f["banner"], 1280, 720, "zh")),',
    '  "top_only": slim(ob.judge(f["top_only"], 1280, 720)),',
    '  "cluster": slim(ob.judge(f["cluster"], 768, 480)),',
    '  "flat": slim(ob.judge(f["flat"], 1280, 720)),',
    '  "empty": slim(ob.judge([], 1280, 720)),',
    '  "lang_wants_cjk": [ob.lang_wants_cjk("zh"), ob.lang_wants_cjk("zh-CN"),',
    '                     ob.lang_wants_cjk("ja_JP"), ob.lang_wants_cjk("ko"),',
    '                     ob.lang_wants_cjk("en"), ob.lang_wants_cjk("")],',
    '  "text_matches_lang": [ob.text_matches_lang("中文台词", "zh"),',
    '                        ob.text_matches_lang("English line", "zh"),',
    '                        ob.text_matches_lang("English line", "en"),',
    '                        ob.text_matches_lang("中文台词", "en")],',
    '  "cli": {',
    '    "subs": pc(["3", "p0.jpg", "p1.jpg", "p2.jpg", "--lang", "zh"]),',
    '    "detect_loose": pc(["--loose", "a.jpg", "--lang=ja"]),',
    '    "plain": pc(["a.jpg", "b.jpg"]),',
    '  },',
    '  "detect_calls_judge": "judge" in ob.detect.__code__.co_names,',
    '  "subs_calls_judge": "judge" in ob.subs.__code__.co_names,',
    '  "detect_has_loose": "loose" in ob.detect.__code__.co_varnames,',
    '  "detect_has_lang": "lang" in ob.detect.__code__.co_varnames,',
    '  "subs_has_lang": "lang" in ob.subs.__code__.co_varnames,',
    '}',
    'print(json.dumps(out))',
  ].join('\n');
  const payload = JSON.stringify({
    screen: SCREEN_BOXES, film: FILM_BOXES, banner: BANNER_BOXES, cluster: CLUSTER_BOXES,
    top_only: TOP_ONLY_BOXES,
    flat: FLAT_BOXES,
  });
  const stdout = execFileSync(PYTHON, ['-c', script, payload], { encoding: 'utf8', timeout: 120000 });
  return JSON.parse(stdout);
}

let judged = null;
/** 只跑一次 python，后面每条断言共用结果。 */
function judgedFixtures() {
  if (!judged) judged = judgeFixtures();
  return judged;
}

/** 取 ocr_bridge.py 里某个顶层函数的源码块（到下一个顶层 def / __main__ 结束）。 */
function bridgeFunctionBody(source, name) {
  const start = source.indexOf(`\ndef ${name}(`);
  assert.ok(start >= 0, `ocr_bridge.py 里找不到 def ${name}(`);
  const rest = source.slice(start + 1);
  const next = rest.search(/\n(def |if __name__)/);
  return next < 0 ? rest : rest.slice(0, next);
}

/**
 * 同一 fixture 真的**穿过两个入口**：把 `_load/_make/_scan` 换成桩，
 * 让 `detect()` 与 `subs()` 各自跑一遍，比它们吐出来的 band。
 * 这样"两条链路共用一份判据"就是行为层的断言，而不只是源码长得像。
 */
function bandViaEntryPoints() {
  const script = [
    'import contextlib, io, json, sys',
    `sys.path.insert(0, ${JSON.stringify(join(REPO_ROOT, 'src'))})`,
    'import ocr_bridge as ob',
    'f = json.loads(sys.argv[1])',
    'boxes = f["screen"]',
    'ob._load = lambda: (object, "fake")',
    'ob._make = lambda *a, **k: object()',
    'ob._scan = lambda paths, ocr, engine: (boxes, 768, 480)',
    'out = []',
    'for call in (lambda: ob.detect(["x.jpg"]), lambda: ob.subs(1, ["x.jpg"])):',
    '    buf = io.StringIO()',
    '    with contextlib.redirect_stdout(buf):',
    '        call()',
    '    r = json.loads(buf.getvalue())',
    '    out.append({"band": r["band"], "bandFull": r["bandFull"], "detected": r["detected"]})',
    'print(json.dumps(out))',
  ].join('\n');
  const stdout = execFileSync(PYTHON, ['-c', script, JSON.stringify({ screen: SCREEN_BOXES })],
    { encoding: 'utf8', timeout: 120000 });
  return JSON.parse(stdout);
}

test('ocr_bridge: 判据只有一份实现，detect() 与 subs() 都走 judge()', () => {
  const source = readFileSync(OCR_BRIDGE, 'utf8');
  // a) 两个入口都调同一个判据函数（只改 detect() = 主链路没修，这条会变红）
  assert.match(bridgeFunctionBody(source, 'detect'), /\bjudge\(/,
    'detect() 必须调 judge()：它是 video_subtitles 那条链路的入口');
  assert.match(bridgeFunctionBody(source, 'subs'), /\bjudge\(/,
    'subs() 必须调 judge()：0.9.0 的硬字幕校正主链路走这里');
  // b) 判据的形状：门槛是**模块级常量**，四道闸各引用自己那一个。
  //    这里断言"常量被引用"，而不是"禁止某个字面量"——后者每调一次标定值就要改测试，
  //    反而挡住了正常的参数调整。真正的护栏是上面那条 judge() 的调用关系。
  for (const name of ['W_MIN', 'W_WIDE', 'H_MAX', 'CONF_MIN', 'LOWER_CY']) {
    assert.match(source, new RegExp(`^${name} = [0-9.]+`, 'm'), `${name} 必须是模块级常量`);
  }
  const admit = bridgeFunctionBody(source, 'admit_boxes');
  assert.match(admit, /\bW_MIN\b/, '准入宽度门槛必须引用 W_MIN');
  assert.match(admit, /\bH_MAX\b/, '准入高度上限必须引用 H_MAX');
  assert.match(admit, /\bLOWER_CY\b/, '「下半屏」判据必须引用 LOWER_CY');
  assert.match(bridgeFunctionBody(source, 'pick_boxes'), /\bW_WIDE\b/, '择优门槛必须引用 W_WIDE');
  const band = bridgeFunctionBody(source, 'band_from_boxes');
  assert.match(band, /\bpad_band\(/, 'pad 必须走 pad_band()（收紧 + 不越进相邻行）');
  assert.match(band, /\bpick_line\(/, 'band 只能留一行时必须走 pick_line()（按 lang 选行）');
  assert.match(bridgeFunctionBody(source, 'judge'), /\bband_from_boxes\(/,
    'judge() 必须收敛到 band_from_boxes()');
});

test('ocr_bridge: judge() 的运行时证据 —— 两个入口都真的引用到它', { skip: NO_PY }, () => {
  const r = judgedFixtures();
  assert.equal(r.detect_calls_judge, true, 'detect() 的字节码里没有 judge');
  assert.equal(r.subs_calls_judge, true, 'subs() 的字节码里没有 judge');
  assert.equal(r.detect_has_loose, true, 'detect(paths, loose=False) 的 loose 形参要保留');
  assert.equal(r.detect_has_lang, true, 'detect() 必须收 lang（双语选行要用）');
  assert.equal(r.subs_has_lang, true, 'subs() 必须收 lang（主链路也要按语言选行）');
});

test('ocr_bridge: --lang / --loose 的解析不会抢走 subs 的探针张数', { skip: NO_PY }, () => {
  const { cli } = judgedFixtures();
  // subs：首参 "3" 必须还在 rest 的第一位（模式分发靠 imgs[0].isdigit()）
  assert.equal(cli.subs.opts.lang, 'zh');
  assert.deepEqual(cli.subs.rest, ['3', 'p0.jpg', 'p1.jpg', 'p2.jpg'], JSON.stringify(cli.subs.rest));
  // detect：--loose 开关 + --lang=ja 的等号写法
  assert.equal(cli.detect_loose.opts.loose, true);
  assert.equal(cli.detect_loose.opts.lang, 'ja');
  assert.deepEqual(cli.detect_loose.rest, ['a.jpg']);
  // 没有任何开关时原样返回
  assert.deepEqual(cli.plain.rest, ['a.jpg', 'b.jpg']);
  assert.equal(cli.plain.opts.lang, null);
});

test('ocr_bridge: 语言判据（zh/ja/ko → CJK，其他 → 拉丁字母）', { skip: NO_PY }, () => {
  const r = judgedFixtures();
  assert.deepEqual(r.lang_wants_cjk, [true, true, true, true, false, false],
    'zh/zh-CN/ja_JP/ko 认 CJK；en 与空串不认');
  assert.deepEqual(r.text_matches_lang, [true, false, true, false],
    '文字匹配要是"含 CJK"或"含拉丁字母"，不是看 box 的别的字段');
});

test('ocr_bridge: 录屏四框（UI 文本 38–54%）不再把 band 拉成 74%', { skip: NO_PY }, () => {
  const { screen } = judgedFixtures();
  const bandH = (screen.band[1] - screen.band[0]) * 480;
  assert.equal(screen.detected, true);
  assert.equal(screen.wide, true, '有 78% 宽的候选 → 应该走「宽候选优先」分支');
  assert.ok(bandH <= 35 * 1.6 + 1e-6, `band 高 ${bandH.toFixed(1)}px 超过 1.6×行高(35px)`);
  assert.ok(bandH < 0.3 * 480, `band 高 ${bandH.toFixed(1)}px 仍在把 UI 缝进来`);
  // 真字幕那一条（y=238–273）的归一化区间
  assert.ok(screen.band[0] > 0.4 && screen.band[1] < 0.7, `band=${JSON.stringify(screen.band)}`);
});

test('ocr_bridge: 影视两框（真字幕仅 26.4%/30.4% 宽）仍然 detected=true', { skip: NO_PY }, () => {
  const { film_no_lang: film } = judgedFixtures();
  assert.equal(film.detected, true,
    '全局把宽度门槛抬到 45% 会让这条变 false → ocr-subs 静默 skipped:no-subtitle-band');
  assert.equal(film.wide, false, '26.4%/30.4% 都不到 45%，不该走宽候选分支');
  assert.ok(film.band[0] > 0.85, `band=${JSON.stringify(film.band)} 要盖住底部字幕`);
  assert.ok(film.band[1] <= 1 && film.band[1] > film.band[0]);
});

test('ocr_bridge: 顶部 86% 宽横幅 + 底部双语 → 选底部，不跳到横幅上（位置先于宽度）', { skip: NO_PY }, () => {
  const r = judgedFixtures();
  for (const [name, f] of [['无 lang', r.banner_no_lang], ['lang=zh', r.banner_zh]]) {
    assert.equal(f.detected, true, `${name}: 应检测到（底部有真字幕）`);
    assert.equal(f.wide, false,
      `${name}: 顶部横幅再宽也不算「宽候选优先」——那条优先只对下半屏生效`);
    assert.ok(f.band[0] > 0.85,
      `${name}: band=${JSON.stringify(f.band)} 落到了横幅上（应 >0.85，即底部字幕）`);
  }
  // 对照：空候选必须如实说"没检测到"，不能给个 band 让调用方当真
  assert.equal(r.empty.detected, false, '空候选必须 detected:false，交给调用方兜底');
  assert.equal(r.empty.band, null, '没检测到就不要编 band');
  // 对照：下半屏一条候选都没有时，上半屏必须还能用（顶部字幕片不能因此完全失效）
  assert.equal(r.top_only.detected, true, '只有顶部横幅/顶部字幕时也要能检测到');
  assert.equal(r.top_only.wide, true, '下半屏空 → 上半屏的宽候选生效');
  assert.ok(r.top_only.band[0] < 0.2,
    `band=${JSON.stringify(r.top_only.band)} 应该落在顶部（27–87px）`);
});

test('ocr_bridge: 双语按 lang 选行（zh → 中文行，en → 英文行，无 lang → 最宽行）', { skip: NO_PY }, () => {
  const r = judgedFixtures();
  // 中文行 y=627.6–682.3（顶 0.8717），英文行 y=676–720（顶 0.9389）；**英文更宽**
  const zhTop = 627.6 / 720;
  const enTop = 676 / 720;
  assert.ok(r.film_zh.band[0] < zhTop,
    `lang=zh 的 band=${JSON.stringify(r.film_zh.band)} 没有盖住中文行（顶 ${zhTop.toFixed(4)}）`);
  assert.ok(r.film_zh.band[0] < enTop - 0.02,
    `lang=zh 的 band 起点 ${r.film_zh.band[0].toFixed(4)} 贴着英文行（${enTop.toFixed(4)}），选错行了`);
  assert.ok(r.film_en.band[0] > zhTop + 0.03,
    `lang=en 的 band=${JSON.stringify(r.film_en.band)} 应该只盖英文行（顶 ${enTop.toFixed(4)}）`);
  assert.ok(r.film_en.band[0] <= enTop,
    `lang=en 的 band 起点 ${r.film_en.band[0].toFixed(4)} 不该低于英文行顶 ${enTop.toFixed(4)} 太多`);
  // 没给 lang：回落到"最宽那一行" = 英文行（与历史行为一致）
  assert.deepEqual(r.film_no_lang.band, r.film_en.band,
    `无 lang 应回落最宽行：${JSON.stringify(r.film_no_lang.band)} vs ${JSON.stringify(r.film_en.band)}`);
});

test('ocr_bridge: 下半屏窄 UI 行在字幕上方时，选「包含最宽行」的那一簇', { skip: NO_PY }, () => {
  const { cluster } = judgedFixtures();
  assert.equal(cluster.detected, true);
  // 字幕 y=430–465（0.896–0.969）；状态栏 y=350–372（0.729–0.775）
  assert.ok(cluster.band[0] > 372 / 480,
    `band=${JSON.stringify(cluster.band)} 选到了状态栏那一簇（旧代码只留最上面一簇）`);
  assert.ok(cluster.band[0] <= 430 / 480 && cluster.band[1] >= 465 / 480 - 1e-6,
    `band=${JSON.stringify(cluster.band)} 没有完整盖住字幕（430–465）`);
});

test('ocr_bridge: bandFull 保留整簇（双语两行），band 只留一行', { skip: NO_PY }, () => {
  const { film_no_lang: film, film_zh: zh } = judgedFixtures();
  const zhTop = 627.6 / 720;
  assert.ok(film.bandFull[0] < zhTop && film.bandFull[1] >= 1 - 1e-6,
    `bandFull=${JSON.stringify(film.bandFull)} 要盖住双语两行`);
  const fullH = film.bandFull[1] - film.bandFull[0];
  const lineH = film.band[1] - film.band[0];
  assert.ok(lineH < fullH - 0.02,
    `band=${JSON.stringify(film.band)} 应该只留一行（bandFull 高 ${fullH.toFixed(3)}）`);
  assert.equal(zh.bandFull[0], film.bandFull[0], 'bandFull 与语言无关：两行都留着');
  assert.equal(zh.bandFull[1], film.bandFull[1], 'bandFull 与语言无关：下沿也一致');
  assert.ok(zh.band[1] < film.bandFull[1],
    `band=${JSON.stringify(zh.band)} 才按 lang 选行（bandFull 下沿 ${film.bandFull[1]}）`);
});

test('ocr_bridge: 同一 fixture 经 detect() 与 subs() 得到同一个 band', { skip: NO_PY }, () => {
  const [viaDetect, viaSubs] = bandViaEntryPoints();
  assert.deepEqual(viaDetect, viaSubs,
    `detect=${JSON.stringify(viaDetect)} / subs=${JSON.stringify(viaSubs)}`);
  assert.equal(viaDetect.detected, true);
  assert.equal(viaSubs.detected, true);
  // 同一条真字幕（y=238–273）：band 必须落在画面中下部，而不是被 UI 拉成 74%
  assert.ok(viaDetect.band[0] > 0.4 && viaDetect.band[1] < 0.7,
    `band=${JSON.stringify(viaDetect.band)}`);
  assert.ok(Array.isArray(viaDetect.bandFull), '两个入口都要吐 bandFull（老脚本缺它就回落 band）');
});

/*
 * Node 侧的字幕带语义（`video_subtitles` 那条链路）。
 *
 * 桥接脚本"没找到字幕也返回一个兜底 band"（[0.42,0.68]，detected:false）。老代码只看
 * `hit.ok`，于是兜底值被标成 `source:'detected'` —— 报出来像"检测成功"，实际裁的是画面中央。
 * 这里钉住三件事：兜底不算检测到、条带优先用 bandFull、language 真的传给桥接脚本。
 */

test('bridgeArgs: --lang 追加在图片之后，不破坏 subs 的探针张数', () => {
  assert.deepEqual(bridgeArgs({ mode: 'subs', images: ['3', 'p0.jpg', 'p1.jpg'], lang: 'zh' }),
    ['subs', '3', 'p0.jpg', 'p1.jpg', '--lang', 'zh']);
  assert.deepEqual(bridgeArgs({ mode: 'detect', images: ['a.jpg'], lang: 'en-US' }),
    ['detect', 'a.jpg', '--lang', 'en-US']);
  // 没给 lang 就一个字都不加：行为必须与 0.9.0 完全一致
  assert.deepEqual(bridgeArgs({ mode: 'detect', images: ['a.jpg'] }), ['detect', 'a.jpg']);
  assert.deepEqual(bridgeArgs({ mode: 'detect', images: ['a.jpg'], lang: '' }), ['detect', 'a.jpg']);
});

test('pickDetectedBand: detected=false 的兜底 band 不算「检测到」', () => {
  // 桥接脚本的兜底：ok:true 但 detected:false —— 老代码会把这条当 detected
  assert.equal(pickDetectedBand({
    ok: true, detected: false, band: [0.42, 0.68], bandFull: [0.42, 0.68],
  }), null, '兜底 band 不能标 source:detected');
  assert.equal(pickDetectedBand({ ok: false, kind: 'no-band' }), null);
  assert.equal(pickDetectedBand(null), null);

  // 真检测到：优先 bandFull（整簇、双语两行都在）
  assert.deepEqual(
    pickDetectedBand({ ok: true, detected: true, band: [0.93, 1], bandFull: [0.86, 1] }),
    { band: [0.86, 1], source: 'detected' },
  );
  // 老桥接脚本没有 bandFull：回落到 band，不能变成"没检测到"
  assert.deepEqual(
    pickDetectedBand({ ok: true, detected: true, band: [0.93, 1] }),
    { band: [0.93, 1], source: 'detected' },
  );
});

test('resolveBand: 检测不到 → DEFAULT_BAND + source=default-bottom（不再冒充 detected）', async () => {
  const r = await resolveBand({
    input: 'x.mp4', ffmpegPath: 'ffmpeg', from: 0, to: 10, workDir: '.',
    probeFrames: ['p0.jpg', 'p1.jpg', 'p2.jpg'],
    findPython: async () => 'fake-python',
    detect: async () => ({ ok: true, detected: false, band: [0.42, 0.68], bandFull: [0.42, 0.68] }),
  });
  assert.equal(r.source, 'default-bottom', JSON.stringify(r));
  assert.deepEqual(r.band, DEFAULT_BAND);

  // 真检测到：用 bandFull，并如实标 detected
  const hit = await resolveBand({
    input: 'x.mp4', ffmpegPath: 'ffmpeg', from: 0, to: 10, workDir: '.',
    probeFrames: ['p0.jpg'],
    findPython: async () => 'fake-python',
    detect: async () => ({ ok: true, detected: true, band: [0.93, 1], bandFull: [0.86, 1] }),
  });
  assert.deepEqual(hit, { band: [0.86, 1], source: 'detected' });

  // 显式 band：连 python 都不该找
  const explicit = await resolveBand({
    input: 'x.mp4', ffmpegPath: 'ffmpeg', from: 0, to: 10, workDir: '.', override: [0.1, 0.2],
    findPython: async () => { throw new Error('不该调用'); },
  });
  assert.deepEqual(explicit, { band: [0.1, 0.2], source: 'explicit' });
});

/*
 * F8：零高度 / 极扁候选不能让 band 高度归零。
 * `read` 走 use_det=False，0 高度的带子等于空图；ffmpeg 的 `crop=ih*0` 直接报错。
 */
test('ocr_bridge: 零高度候选也要给出 >0 高的 band（pad 有下限、带子有最小高度）', { skip: NO_PY }, () => {
  const { flat } = judgedFixtures();
  assert.equal(flat.detected, true, '零高度不是"没有字幕"：它仍然是一条候选');
  const hpx = (flat.band[1] - flat.band[0]) * 720;
  assert.ok(hpx > 0, `band=${JSON.stringify(flat.band)} 高度为 0 —— read 会读空图、ffmpeg crop 会报错`);
  assert.ok(hpx >= 1.5, `band 只有 ${hpx.toFixed(2)}px，太小（保底 2px 左右）`);
});
