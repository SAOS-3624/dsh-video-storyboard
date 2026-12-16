"""OCR 桥：给 Node 侧调用，负责"找字幕带 + 只识别"。

为什么要单独一个 Python 脚本：OCR 生态（rapidocr / PaddleOCR）都在 Python 侧，
而插件是 Node。走一次 subprocess 换 JSON，比在 Node 里重造一套中文 OCR 现实得多。

两个模式：
  detect  全图检测 2–3 帧，找出"字幕带"（宽、居中、置信度够的文字行的 y 区间）
  read    已知字幕带，只跑识别（不做检测）—— 实测 3108 ms/帧 → 261 ms/帧

输出一律是 JSON，失败也返回 {"ok": false, "error": ...}，不抛栈给 Node。

## 两个包，两套 API（这是最容易踩的一脚）

  rapidocr              3.x   Python >=3.8    engine(img, use_det=False) → RapidOCROutput / TextRecOutput
  rapidocr_onnxruntime  1.x   Python <3.13    engine(img) → (list, elapse)

1.x 在 Python 3.13 上**根本装不上**（requires_python 写死 <3.13），所以新机器只能用 3.x，
而 3.x 的构造参数只剩 `config_path` / `params`，`RapidOCR(use_det=False)` 会直接 TypeError。
两边的返回形状也不一样，下面 `_rows()` 把它们压成同一种。
"""

import json
import os
import re
import sys
import tempfile

# 同 watch_smtc.py：Windows 默认 cp936，中文会变乱码
try:
    sys.stdout.reconfigure(encoding="utf-8")
except Exception:                       # noqa: BLE001
    pass


def _fail(msg):
    print(json.dumps({"ok": False, "error": str(msg)}, ensure_ascii=False))
    sys.exit(0)


def _load():
    """返回 (RapidOCR, 包名)。新包优先 —— 它是唯一还支持 Python 3.13 的那个。"""
    try:
        from rapidocr import RapidOCR
        return RapidOCR, "rapidocr"
    except Exception:                   # noqa: BLE001
        pass
    try:
        from rapidocr_onnxruntime import RapidOCR
        return RapidOCR, "rapidocr-onnxruntime"
    except Exception as e:              # noqa: BLE001
        _fail(f"no OCR engine installed (need `pip install rapidocr onnxruntime`): {e}")


def _box(b):
    """统一成 [[x,y]*4]；numpy 数组先降到 list。拿不到就 None。"""
    if b is None:
        return None
    if hasattr(b, "tolist"):
        b = b.tolist()
    try:
        return [[float(p[0]), float(p[1])] for p in b]
    except Exception:                   # noqa: BLE001
        return None


def _rows(res):
    """把各版本的返回值压成 [(box|None, text, conf), ...]。

    3.8+：RapidOCROutput / TextRecOutput，字段是 .txts / .scores / .boxes
    1.x ：engine() 返回 (result, elapse)，result 是 [[box, text, conf], ...]
    """
    if isinstance(res, tuple):          # 1.x 的 (result, elapse)
        res = res[0] if len(res) == 2 else res

    txts = getattr(res, "txts", None)
    if txts is None:
        out = []
        for item in res or []:
            if isinstance(item, (list, tuple)) and len(item) >= 3:
                out.append((_box(item[0]), str(item[1]), float(item[2])))
        return out

    scores = getattr(res, "scores", None)
    boxes = getattr(res, "boxes", None)
    out = []
    for i, t in enumerate(txts):
        conf = float(scores[i]) if scores is not None and i < len(scores) else 0.0
        box = _box(boxes[i]) if boxes is not None and i < len(boxes) else None
        out.append((box, str(t), conf))
    return out


def _make(RapidOCR, engine_name, read_only=False):
    """read_only 只是少算一步检测；3.x 用 per-call 参数，1.x 只能走构造参数。"""
    if read_only and engine_name == "rapidocr-onnxruntime":
        try:
            return RapidOCR(use_det=False, use_cls=False, use_rec=True)
        except Exception:               # noqa: BLE001
            return RapidOCR()
    return RapidOCR()


def _run(ocr, engine_name, path, read_only=False):
    if read_only and engine_name == "rapidocr":
        return ocr(path, use_det=False, use_cls=False)
    return ocr(path)


# ---------------------------------------------------------------- 字幕带判据
#
# **判据只有这一份实现**：`detect()` 与 `subs()` 都必须调 `judge()`。
# 0.9.0 起硬字幕校正的主链路是 `subs()`（pipeline → ocr-subs.js → bridge subs），
# `detect()` 只服务 `video_subtitles` 的字幕条带裁图 —— 只改一处 = 另一条链路照旧坏。
#
# 判据的实测依据（1280×720 同一支片的三类帧；768×480 的桌面录屏另列）：
#
#   双语字幕帧   中文 w=26.4% h=7.6% cy=91% conf=1.00
#                英文 w=30.4% h=6.2% cy=97% conf=0.99
#   画面大字帧   w=18–28% h=31–83% cy=40–84% conf=0.6–1.0
#   顶部横幅帧   w=86%   h=8.3% cy=8%   conf≈1.0    （平台推广横幅）
#   桌面录屏帧   真字幕 w=78%；UI 文本 w=38–54%，散在字幕上方几十到上百像素外
#
# 三条结论：
#   · 宽度准入门槛**不能**抬到 35% 以上（那是照着"平台推广横幅"定的）：真字幕只有
#     26–30%，一抬就全砍，band 直接落回兜底 —— #39 报告人看到的 [0,1] 就是这个来源。
#   · 真正能分开字幕和画面元素的是**高度**：字幕是扁的一条（6–8%），画面大字 31–83%。
#   · 位置是第三道闸，而且**先于宽度**：字幕默认在下半屏。录屏域靠"宽候选优先"排掉 UI，
#     但这条优先只对**下半屏**的宽候选生效 —— 否则"顶部横幅 86% + 底部双语 26%/30%"
#     这种帧会跳到横幅上（`wide_lower or wide` 的写法正是这么错的）。
#
# 四道闸的顺序固定：admit_boxes → pick_boxes → cluster_boxes → band_from_boxes，由
# judge() 串起来。read 模式（单行识别）的实测数据在 band_from_boxes 的注释里。

W_MIN = 0.18          # 准入宽度门槛：影视域真字幕 w=26.4% / 30.4% 必须能过
W_WIDE = 0.45         # 「宽候选」**择优**门槛（不是准入门槛，见 pick_boxes）
H_MAX = 0.15          # 单行高度上限：字幕 6–8%，大字 31–83%
CONF_MIN = 0.55       # 置信度下限
LOWER_CY = 0.5        # 「下半屏」= 行中心 y ≥ 画面高度的一半
PAD_MIN_PX = 1.5      # pad 下限：零高度候选不能让 pad 也归零
BAND_MIN_PX = 2.0     # 带子最小高度：0 高度的 band 会让 read 读空图、ffmpeg crop 报错
FALLBACK_BAND = [0.42, 0.68]   # 一条候选都没有时的兜底（调用方自己决定信不信）
LOOSE_CONF_MIN = 0.30          # 宽松模式：只滤 OCR 自己都不确定的
LOOSE_MIN_PX = 4.0             # 宽松模式：宽或高小于这个数 = 分隔线/边框误检


def rows_to_boxes(rows):
    """`_rows()` 的原始输出 → 归一化 box 列表（拿不到四边形坐标的行直接丢）。"""
    out = []
    for box, txt, conf in rows:
        if not box:
            continue
        xs = [pt[0] for pt in box]
        ys = [pt[1] for pt in box]
        out.append({
            "y0": min(ys), "y1": max(ys),
            "w": max(xs) - min(xs), "h": max(ys) - min(ys),
            "text": txt, "conf": round(conf, 3),
        })
    return out


def _scan(paths, ocr, engine_name):
    """逐帧 OCR → (归一化 box 列表, width, height)。宽/高按**各自那一帧**归一。"""
    from PIL import Image
    boxes, width, height = [], None, None
    for p in paths:
        im = Image.open(p)
        width, height = im.size
        boxes.extend(rows_to_boxes(_rows(_run(ocr, engine_name, p))))
    return boxes, width, height


def admit_boxes(boxes, width, height):
    """准入判据 → (every, lower)。lower = 中心落在画面下半屏的那几条。"""
    every, lower = [], []
    for b in boxes:
        if b["w"] / width < W_MIN or b["conf"] < CONF_MIN:
            continue
        if b["h"] / height > H_MAX:
            continue
        every.append(b)
        if (b["y0"] + b["y1"]) / 2 / height >= LOWER_CY:
            lower.append(b)
    return every, lower


def pick_boxes(every, lower, width):
    """按宽度**有条件**择优 → (候选池, 是否走了宽候选)。

    门槛永远不全局抬到 0.45：影视/PV 域真字幕只有 26–30% 宽，抬了 detect() 就返回空
    → `ocr-subs.js` 直接 skipped:'no-subtitle-band'，比"band 拉成 74%"更隐蔽。
    所以是两段式，而且**位置先于宽度**：
      1. 下半屏有 ≥45% 的宽候选（桌面录屏域：真字幕 78%，UI 文本 38–54%）→ 只在这些里挑，
         再交给聚类 + band 高度上限收口，UI 浮层自然被排掉；
      2. 下半屏没有宽候选、但有窄候选（影视/PV 域）→ 用下半屏的全部候选。
         **不能**因为顶部有一条 86% 宽的推广横幅就跳上去；
      3. 下半屏一条候选都没有（顶部字幕 / 只有横幅）→ 才允许用上半屏的候选，保持旧行为。
    """
    wide_lower = [b for b in lower if b["w"] / width >= W_WIDE]
    if wide_lower:
        return wide_lower, True
    if lower:
        return lower, False
    wide = [b for b in every if b["w"] / width >= W_WIDE]
    return (wide or every), bool(wide)


def cluster_boxes(boxes):
    """按 y 切簇（相邻间隙 ≤1.5 倍行高才并簇），返回**包含最宽行**的那一簇。

    真字幕要么单行、要么两行紧贴；隔着几十上百像素的必然是界面元素/状态栏。
    更早的逻辑直接取 min(y0)..max(y1)，会把字幕和 110px 外的浮层缝成一条 74% 高的带子。

    为什么不是"第一簇"（最靠上）：下半屏常常在字幕**上方**还挂着一行窄的 UI 文字（状态栏、
    进度提示），它和字幕隔着几十像素，本来就是两簇；"只留第一簇"会稳定地选成那行 UI。
    字幕是候选里最宽的一条，所以"包含最宽行的簇"才是字幕簇；宽度并列时取更靠下的那簇。
    """
    ordered = sorted(boxes, key=lambda b: b["y0"])
    clusters = [[ordered[0]]]
    for b in ordered[1:]:
        prev = clusters[-1][-1]
        gap = b["y0"] - prev["y1"]
        line_h = max(1.0, prev["y1"] - prev["y0"])
        if gap <= line_h * 1.5:
            clusters[-1].append(b)
        else:
            clusters.append([b])
    best, best_key = clusters[0], (-1.0, -1.0)
    for c in clusters:
        key = (max(b["w"] for b in c), max(b["y1"] for b in c))
        if key > best_key:
            best, best_key = c, key
    return best


_CJK_RE = re.compile(
    r"[\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff66-\uff9f]")
_LATIN_RE = re.compile(r"[A-Za-z]")
_CJK_LANGS = ("zh", "ja", "ko")


def lang_wants_cjk(lang):
    """zh/ja/ko（含 zh-CN、ja_JP 这类带地区的写法）→ 认 CJK 字符；其他语言 → 认拉丁字母。"""
    primary = str(lang or "").strip().lower().replace("_", "-").split("-", 1)[0]
    return primary in _CJK_LANGS


def text_matches_lang(text, lang):
    """这行文字像不像目标语言：CJK 语言看有没有汉字/假名/谚文，其他语言看有没有拉丁字母。"""
    if not lang:
        return False
    return bool(_CJK_RE.search(text)) if lang_wants_cjk(lang) else bool(_LATIN_RE.search(text))


def pick_line(boxes, lang=None):
    """band 只能留一行时选哪一行。

    有 lang → 优先选**文字**匹配目标语言的行：双语帧里中文行/英文行的宽度常常只差几个
    百分点，按宽度选会选错语言，单行识别读到的是另一种文字，`shouldReplace` 直接判 unrelated。
    多行都匹配取最宽的；没给 lang、或一行都不匹配 → 最宽的那行（并列取先出现的）。
    """
    if lang:
        matched = [b for b in boxes if text_matches_lang(b.get("text", ""), lang)]
        if matched:
            return max(matched, key=lambda b: b["w"])
    return max(boxes, key=lambda b: b["w"])


def pad_band(y0, y1, height, above=None, below=None):
    """[y0, y1] → 归一化 band：pad = min(8, 带高×0.25)，但**不越进相邻行**。

    旧 pad 是 `(y1-y0)*0.6+8`：171px 的带子被撑出 110px（band 74% 高）。收紧到 min(8, 25%)
    之后还剩一处漏：钳制只留一行时，上下 8px 的 pad 会把相邻那一行的字形边缘一起裁进带子，
    `read` 模式（use_det=False，假定输入是一行）看到的就是两种文字混在一起。所以朝相邻行的
    那一侧最多只补到与该行的边界（above = 上一行的 y1，below = 下一行的 y0；重叠时补 0）。

    **两条保底**（零高度候选是真会出现的：偏色/双行被 det 框成一条线、缩放后 h 归零）：
      · pad 有下限 `PAD_MIN_PX`：`min(8, 0×0.25) = 0` 会让 band 高度为 0；
      · 结果带子至少 `BAND_MIN_PX` 高：0 高度的带子交给 `read` 是空图，交给 ffmpeg
        `crop=ih*0` 直接报错 —— 两条链路都会静默失败，不如给 2px。
    """
    pad = min(8.0, max(PAD_MIN_PX, (y1 - y0) * 0.25))
    top = pad if above is None else min(pad, max(0.0, y0 - above))
    bottom = pad if below is None else min(pad, max(0.0, below - y1))
    lo = max(0.0, (y0 - top) / height)
    hi = min(1.0, (y1 + bottom) / height)
    if (hi - lo) * height < BAND_MIN_PX:
        hi = min(1.0, lo + BAND_MIN_PX / height)
        if (hi - lo) * height < BAND_MIN_PX:
            lo = max(0.0, hi - BAND_MIN_PX / height)
    return [lo, hi]


def band_from_boxes(boxes, height, lang=None):
    """候选 box → (band, bandFull)。

    bandFull：整簇范围（双语两行都留着），给 `video_subtitles` 的可视条带用 ——
    条带是给人看的，两行都该在。
    band：**单行钳制**后的带子，给 OCR 校正的 `read` 用。`read` 走 `use_det=False`，
    **假定输入是一条单行文本**。实测同一条 1280 宽放大后的带子：裁剪高 40–80px → conf 0.999，
    160px → 0.404（乱码），300px → 0（识别不出）。所以硬上限 = max(24, 1.5×单行高)；
    超限时按 `pick_line()` 选一行起算（没给 lang 就是最宽行），锚点下方还装得进上限的
    后续行一起带上 —— 单行识别已够判 shouldReplace。
    """
    y0 = min(b["y0"] for b in boxes)
    y1 = max(b["y1"] for b in boxes)
    line_h = max(b["y1"] - b["y0"] for b in boxes)
    max_h = max(24.0, line_h * 1.5)
    full = pad_band(y0, y1, height)
    if (y1 - y0) > max_h:
        ordered = sorted(boxes, key=lambda b: b["y0"])
        anchor = pick_line(ordered, lang)
        y0, y1 = anchor["y0"], anchor["y1"]
        for b in ordered:
            if b["y0"] >= y0 and b["y1"] <= y0 + max_h and b["y1"] > y1:
                y1 = b["y1"]
        # 落在带子里的行；簇里其余的行按中心在带子上/下算作相邻行，pad 不越过去
        inside = {id(b) for b in ordered if b["y0"] >= y0 - 1e-9 and b["y1"] <= y1 + 1e-9}
        cy = (y0 + y1) / 2
        above = max((b["y1"] for b in ordered
                     if id(b) not in inside and (b["y0"] + b["y1"]) / 2 < cy), default=None)
        below = min((b["y0"] for b in ordered
                     if id(b) not in inside and (b["y0"] + b["y1"]) / 2 > cy), default=None)
        return pad_band(y0, y1, height, above, below), full
    return full, full


def judge(boxes, width, height, lang=None):
    """**detect() 与 subs() 的唯一判据入口**（纯函数，不依赖 OCR，可离线单测）。

    入参 boxes 是 `rows_to_boxes()` 的归一化结果；`lang` 是 ASR 配置里的语言提示，
    只在 band 只能留一行时用来选行（见 pick_line）。返回
    `{band, bandFull, boxes, detected, dropped, wide}`；`band=None` 表示一条候选都没有，
    兜底交给调用方（detect 用 FALLBACK_BAND，subs 标 no-band 跳过）。
    """
    every, lower = admit_boxes(boxes, width, height)
    pool, wide = pick_boxes(every, lower, width)
    dropped = max(0, len(every) - len(lower)) if lower else 0
    if not pool:
        return {"band": None, "bandFull": None, "boxes": [], "detected": False,
                "dropped": dropped, "wide": False}
    pool = cluster_boxes(pool)
    band, band_full = band_from_boxes(pool, height, lang)
    return {
        "band": band,
        "bandFull": band_full,
        "boxes": pool[:12],
        "detected": True,
        "dropped": dropped,
        "wide": wide,
    }


def detect(paths, loose=False, lang=None):
    """全图检测 2–3 帧，找出「字幕带」（宽、居中、置信度够的扁文字行的 y 区间）。

    `lang`：ASR 配置里的语言提示，只在 band 只能留一行时用来选行（见 pick_line）。
    输出两条带：`band`（单行钳制，给 read 用）和 `bandFull`（整簇，给可视条带用）。

    loose=True：只滤「明显不是文字」的东西（置信度 <0.30、细条 <4px），返回帧里
    **所有**文字 —— 给"从画面里抽实体/链接"用（链接/仓库名都是小字块，宽度远不到
    45%，按字幕判据会被全过滤）。⚠️ **暂无调用方**（原先设想的 extract-entities 从未
    存在），目前只有 CLI 的 `--loose` 能手动触发。
    """
    RapidOCR, engine_name = _load()
    ocr = _make(RapidOCR, engine_name)

    # 阈值、实测依据与四道闸的顺序都在模块顶部的「字幕带判据」一节；这里只取 box、兜底、输出。
    boxes, width, height = _scan(paths, ocr, engine_name)
    if loose:
        # 宽松模式返回全部文字（不聚类、不裁成一条带），调用方只要文本
        loose_boxes = [b for b in boxes
                       if b["conf"] >= LOOSE_CONF_MIN and b["w"] >= LOOSE_MIN_PX
                       and b["h"] >= LOOSE_MIN_PX]
        print(json.dumps({
            "ok": True,
            "engine": engine_name,
            "size": [width, height],
            "loose": True,
            "boxes": loose_boxes[:200],
            "detected": bool(loose_boxes),
        }, ensure_ascii=False))
        return

    res = judge(boxes, width, height, lang)
    band = res["band"] or FALLBACK_BAND
    band_full = res["bandFull"] or FALLBACK_BAND
    print(json.dumps({
        "ok": True,
        "engine": engine_name,
        "size": [width, height],
        "band": [round(band[0], 4), round(band[1], 4)],
        # 整簇范围（双语两行都保留）：video_subtitles 的条带优先用它；OCR 校正不用
        "bandFull": [round(band_full[0], 4), round(band_full[1], 4)],
        "boxes": res["boxes"],
        "dropped": res["dropped"],
        "detected": res["detected"],
        "wide": res["wide"],
        "lang": lang,
    }, ensure_ascii=False))


def read(paths):
    RapidOCR, engine_name = _load()
    ocr = _make(RapidOCR, engine_name, read_only=True)

    out = []
    for p in paths:
        try:
            rows = _rows(_run(ocr, engine_name, p, read_only=True))
            texts = [t for _, t, _ in rows if t]
            confs = [c for _, t, c in rows if t]
            out.append({
                "text": " ".join(texts).strip(),
                "conf": round(sum(confs) / len(confs), 3) if confs else 0.0,
            })
        except Exception as e:          # noqa: BLE001
            out.append({"text": "", "conf": 0.0, "error": str(e)[:120]})
    print(json.dumps({"ok": True, "engine": engine_name, "items": out}, ensure_ascii=False))


def frames(paths):
    """**整帧完整 OCR（det+cls+rec）**，逐图返回该帧里所有文字拼起来的串。

    和 `read` 的区别：`read` 走 `use_det=False`，是把整张图当成一行来识别，
    只能用于**已经裁好的字幕带** —— 拿它读全帧永远返回空串（踩过：
    30 张游戏/讲座截图全空，一开始还以为是片子没字）。

    和 `detect` 的区别：`detect` 只返回"像字幕"的那几条 box，而且是**跨图混在一起**的，
    没法归到某一帧。这里每张图一条，用于离线统计"哪一秒有可读内容"。
    """
    RapidOCR, engine_name = _load()
    ocr = _make(RapidOCR, engine_name)
    out = []
    for p in paths:
        try:
            rows = _rows(_run(ocr, engine_name, p))
            texts = [t for _, t, _ in rows if t]
            confs = [c for _, t, c in rows if t]
            out.append({
                "text": " ".join(texts).strip(),
                "conf": round(sum(confs) / len(confs), 3) if confs else 0.0,
                "n": len(texts),
            })
        except Exception as e:          # noqa: BLE001
            out.append({"text": "", "conf": 0.0, "n": 0, "error": str(e)[:120]})
    print(json.dumps({"ok": True, "engine": engine_name, "items": out}, ensure_ascii=False))


def subs(probe_n, paths, lang=None):
    """一次进程做完 detect + read。

    为什么要合并：每次起 Python 都要重新加载三个 onnx 模型（≈1.5 s），
    而这条链路本来就是两次调用（先 3 张探针帧定字幕带，再识别 N 条）。
    合并后省掉一次加载，整条 OCR 从 ~5.0 s 降到 ~3.4 s。

    入参全是**全图**：前 `probe_n` 张只用来定字幕带，其余按这条带子
    **在这里裁**（Node 侧不必再起 N 次 ffmpeg 去裁，也不用把 band 传回去）。
    `lang` 透传给 judge()：双语帧只能留一行时按它选行。
    """
    RapidOCR, engine_name = _load()
    probes = paths[:probe_n]
    targets = paths[probe_n:]
    ocr = _make(RapidOCR, engine_name)

    # **判据与 detect() 共用同一份实现**（judge）：硬字幕校正的主链路走这里，
    # 只改 detect() = 主链路没修。
    boxes_in, width, height = _scan(probes, ocr, engine_name)
    res = judge(boxes_in, width, height, lang)
    band = res["band"] or FALLBACK_BAND
    band_full = res["bandFull"] or FALLBACK_BAND
    boxes = res["boxes"]
    detected = res["detected"]

    items = []
    if targets and detected:
        # 只有真要把目标条裁出来才需要 PIL；纯定带（没有 targets）不依赖它，
        # CI 的干净 python 也就能跑通 `subs` 的判据单测。
        from PIL import Image
        ocr_read = _make(RapidOCR, engine_name, read_only=True)
        for idx, p in enumerate(targets):
            try:
                im = Image.open(p).convert("RGB")
                w, h = im.size
                strip = im.crop((0, int(h * band[0]), w, int(h * band[1])))
                # 宽 1280：rapidocr 的识别模型在这个量级上最稳；源比它窄就放大，
                # 比它宽就缩小 —— 都是同一条带子，只是换了个尺度。
                if strip.width != 1280:
                    ratio = 1280 / strip.width
                    strip = strip.resize((1280, max(8, int(strip.height * ratio))),
                                        Image.LANCZOS)
                # **落成临时文件再识别**，不要传 ndarray：rapidocr 对 ndarray 按 BGR 理解
                # （cv2 约定），PIL 给的是 RGB —— 通道颠倒会吃掉字形边缘，实测把"句"读成"旬"，
                # 然后这条错字被当成"OCR 校正"写进台词。
                tmp = os.path.join(tempfile.gettempdir(), f"dsh-ocr-{os.getpid()}-{idx}.jpg")
                strip.save(tmp, quality=95)
                rows = _rows(_run(ocr_read, engine_name, tmp, read_only=True))
                try:
                    os.remove(tmp)
                except OSError:
                    pass
                texts = [t for _, t, _ in rows if t]
                confs = [c for _, t, c in rows if t]
                items.append({
                    "text": " ".join(texts).strip(),
                    "conf": round(sum(confs) / len(confs), 3) if confs else 0.0,
                })
            except Exception as e:      # noqa: BLE001
                items.append({"text": "", "conf": 0.0, "error": str(e)[:120]})
    elif targets:
        items = [{"text": "", "conf": 0.0, "skipped": "no-band"} for _ in targets]

    print(json.dumps({
        "ok": True, "engine": engine_name, "size": [width, height],
        "band": [round(band[0], 4), round(band[1], 4)],
        # 整簇范围：Node 侧只做 record（video_subtitles 不走 subs），仍然原样带出去
        "bandFull": [round(band_full[0], 4), round(band_full[1], 4)],
        "lang": lang,
        "detected": detected, "boxes": boxes, "items": items, "wide": res["wide"],
    }, ensure_ascii=False))


def parse_cli(argv):
    """把 `--loose` / `--lang zh` / `--lang=zh` 从 argv 里摘出来，剩下的才是图片路径。

    `subs` 的首参是探针张数（数字），不是开关，原样留在 rest 的第一位。
    Node 侧（ocr.js 的 bridgeArgs）把 `--lang` 放在最后；这里不依赖位置。
    """
    opts = {"loose": False, "lang": None}
    rest = []
    i = 0
    while i < len(argv):
        a = argv[i]
        if a == "--loose":
            opts["loose"] = True
        elif a == "--lang" and i + 1 < len(argv):
            opts["lang"] = argv[i + 1]
            i += 1
        elif a.startswith("--lang="):
            opts["lang"] = a.split("=", 1)[1]
        elif not a.startswith("--"):
            rest.append(a)
        i += 1
    return opts, rest


if __name__ == "__main__":
    if len(sys.argv) < 3:
        _fail("usage: ocr_bridge.py detect|read|frames|subs <image> [<image> ...]"
              "（detect 可加 --loose；detect/subs 可加 --lang zh）")
    mode = sys.argv[1]
    # `--loose` / `--lang zh` 是开关，不是图片路径：先摘掉，否则会被当成文件去 open。
    # 注意 subs 的首参是探针张数（数字），原样保留。
    opts, imgs = parse_cli(sys.argv[2:])
    if mode == "detect":
        detect(imgs, loose=opts["loose"], lang=opts["lang"])
    elif mode == "read":
        read(imgs)
    elif mode == "frames":
        frames(imgs)
    elif mode == "subs":
        # subs <probeCount> <img...>
        if not imgs or not imgs[0].isdigit():
            _fail("usage: ocr_bridge.py subs <probeCount> <image> [<image> ...]")
        subs(int(imgs[0]), imgs[1:], lang=opts["lang"])
    else:
        _fail(f"unknown mode: {mode}")
