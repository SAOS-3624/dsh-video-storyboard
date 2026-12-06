/**
 * board.test.mjs — 几个入口的参数只在一处定义。
 *
 * 这条测试守的是"功能漂移"：storyboard 有 detail、别人没有，就是各自手写默认值的后果。
 * 现在只要 boardOptions 的每种 kind 都正确，各入口自然一致。
 *
 * `kind: 'watch'` 这一档留在本包里，因为 `dsh-watch-together` 就是调它来拿默认值的 ——
 * 那边不再重复一遍这些数字，改这里就等于改那边。所以这里要盯着它。
 *
 * 2026-11-01：cells/sheets/need/maxPerSheet/adaptive 全部删除，换成
 * **maxFrames（帧数上限）+ strategy（升降档）+ budget（画布像素，<=640k）** 三个旋钮。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import {
  DEFAULT_BUDGET, MAX_BUDGET, boardGeometry, boardOptions, charsForDetail, DETAIL_CHARS, ocrFor,
} from '../src/storyboard/board.js';
import { IMAGE_UPSCALE_AREA } from '../src/storyboard/tiers.js';

test('board: 全片概览的默认值', () => {
  const o = boardOptions({ input: 'a.mp4' }, { kind: 'board' });
  assert.equal(o.maxFrames, 0, '0 = 不封顶：帧数由切点决定');
  // 2026-11-01 起默认 **auto**：把选档收回工具，不让模型照着枚举里第一个名字猜（full 就是这么被选的）
  assert.equal(o.strategy, 'auto', '默认自动选档（可关，见下一条）');
  assert.equal(o.detail, 'med');
  assert.equal(o.ocr, false);
  // 默认预算 360k = 16:9 的 800×450（≈218 token）。
  // **默认输出与 0.6.1 之前逐像素相同** —— 以前写 640k 但被单边 800 卡成 360k，现在直接说实话。
  assert.equal(o.budget, DEFAULT_BUDGET);
  assert.equal(DEFAULT_BUDGET, 360_000);
  assert.equal(MAX_BUDGET, 1300 * 1300, '上限跟官方的缩放目标对齐（1300×1300）');
  assert.equal(o.maxCanvasSide, 1300, '单边上限跟官方缩放目标一致；默认画布仍是 800×450');
  assert.equal(o.fetchOptions.scanHeight, 720, '最大格子 800×450，720p 已是 2.5 倍超采样');
  assert.equal(o.fetchOptions.zoomHeight, undefined, 'board 不需要高清直链');
  assert.equal(o.cells, undefined, 'cells 这个旋钮已经不存在了');
});

test('auto 可以关掉：DSH_STORYBOARD_AUTO=0 时退回 compact（行为可复现）', () => {
  const prev = process.env.DSH_STORYBOARD_AUTO;
  try {
    process.env.DSH_STORYBOARD_AUTO = '0';
    assert.equal(boardOptions({ input: 'a.mp4' }, { kind: 'board' }).strategy, 'compact');
    // 点名 auto 时仍然生效 —— 关掉的是"默认值"，不是这个选项
    assert.equal(boardOptions({ input: 'a.mp4', strategy: 'auto' }, { kind: 'board' }).strategy, 'auto');
    process.env.DSH_STORYBOARD_AUTO = '1';
    assert.equal(boardOptions({ input: 'a.mp4' }, { kind: 'board' }).strategy, 'auto');
  } finally {
    if (prev === undefined) delete process.env.DSH_STORYBOARD_AUTO;
    else process.env.DSH_STORYBOARD_AUTO = prev;
  }
});

test('auto 关掉后，未知 strategy 仍然退回 compact', () => {
  const prev = process.env.DSH_STORYBOARD_AUTO;
  try {
    process.env.DSH_STORYBOARD_AUTO = '0';
    assert.equal(boardOptions({ input: 'a.mp4', strategy: 'turbo' }, { kind: 'board' }).strategy, 'compact');
  } finally {
    if (prev === undefined) delete process.env.DSH_STORYBOARD_AUTO;
    else process.env.DSH_STORYBOARD_AUTO = prev;
  }
});

test('zoom: 少帧大图、quality 策略、带回高清清晰度', () => {
  const o = boardOptions({ input: 'a.mp4', from: 12, to: 15 }, { kind: 'zoom' });
  assert.equal(o.from, 12);
  assert.equal(o.to, 15);
  assert.equal(o.maxFrames, 9, 'zoom 默认 9 帧 = 3×3 满格');
  assert.equal(o.strategy, 'full');
  // 实际档位由 uniformTier:'auto' 覆盖成 ceil(sqrt(n))，保证一张图铺满 √n×√n
  assert.equal(o.uniformTier, 'auto');
  assert.equal(o.minFrames, 4, '长镜头窗口至少等分到 4 帧');
  assert.equal(o.fetchOptions.zoomHeight, 1080);
  assert.equal(o.fetchOptions.scanHeight, 360, 'zoom 仍要本地低清兜底');
});

test('watch: 5 帧、均衡策略', () => {
  const o = boardOptions({ input: 'a.mp4', from: 120, to: 240 }, { kind: 'watch' });
  assert.equal(o.maxFrames, 5);
  assert.equal(o.strategy, 'compact', '0.6.0 起默认是紧凑档');
});

test('detail 是同一个刻度：60 / 120 / 400，未知档位退回 med', () => {
  assert.deepEqual({ ...DETAIL_CHARS }, { low: 60, med: 120, high: 400 });
  assert.equal(charsForDetail('low'), 60);
  assert.equal(charsForDetail('high'), 400);
  assert.equal(charsForDetail('nonsense'), 120);
});

test('ocr 的开启规则只有一条：detail=high 才默认开', () => {
  assert.equal(ocrFor({}, 'med'), false);
  assert.equal(ocrFor({}, 'high'), true);
  assert.equal(ocrFor({ ocr: false }, 'high'), false, '显式关掉要生效');
  assert.equal(ocrFor({ ocr: true }, 'low'), true, '显式打开也要生效');
});

test('watch 现在也吃 detail / ocr（以前这两个参数只存在于 storyboard）', () => {
  const o = boardOptions({ input: 'a.mp4', detail: 'high' }, { kind: 'watch' });
  assert.equal(o.detail, 'high');
  assert.equal(o.ocr, true, 'detail=high 自动开硬字幕校正');
});

test('board 独有的参数不会漏到别的入口', () => {
  const args = { input: 'a.mp4', hotwords: '菠萝', textOnly: true };
  const b = boardOptions(args, { kind: 'board' });
  assert.equal(b.hotwords, '菠萝');
  assert.equal(b.textOnly, true);
  const w = boardOptions(args, { kind: 'watch' });
  // 热词是转写参数，陪看也要（它同样跑 ASR）；textOnly 只属于 board 的分页机制
  assert.equal(w.hotwords, '菠萝');
  assert.equal(w.textOnly, undefined);
});

test('board: 陪看那一档的默认值（dsh-watch-together 依赖它）', () => {
  const w = boardOptions({}, { kind: 'watch' });
  assert.equal(w.maxFrames, 5, '陪看每段默认 5 帧');
  // 显式给了 maxFrames 就用给的
  assert.equal(boardOptions({ maxFrames: 9 }, { kind: 'watch' }).maxFrames, 9);
  assert.equal(boardOptions({ maxFrames: 0 }, { kind: 'watch' }).maxFrames, 5, '0 等于没给');
});

test('budget 被夹在 64k..1.69M：超过 1300x1300 的请求不再是"更大更清楚"', () => {
  assert.equal(boardOptions({ input: 'a.mp4', budget: 9_999_999 }, { kind: 'board' }).budget, MAX_BUDGET);
  // 下界抬到"地板"：小于 544² 计费时按 544² 收，画小一分钱不省，只会更糊
  assert.equal(boardOptions({ input: 'a.mp4', budget: 1000 }, { kind: 'board' }).budget, IMAGE_UPSCALE_AREA);
  assert.equal(boardGeometry({}).budget, 360_000, '默认 360k（≈233 token，与旧输出逐像素相同）');
});

test('budget 落进地板档：抬到 544² 并把"原来的值"记下来（清单要说明，不能偷偷改）', () => {
  const under = boardOptions({ input: 'a.mp4', budget: 120_000 }, { kind: 'board' });
  assert.equal(under.budget, IMAGE_UPSCALE_AREA, '低于地板 → 抬到地板');
  assert.equal(under.budgetFloorRaisedFrom, 120_000, '原值要留着，清单要写出来');
  // 默认预算在地板之上，不该被标成"抬过"
  assert.equal(boardOptions({ input: 'a.mp4' }, { kind: 'board' }).budgetFloorRaisedFrom, undefined);
  // 地板档也要给 720p 抓帧（否则抬了画布却拿 480p，等于白抬）
  assert.equal(under.fetchOptions.scanHeight, 720);
});

test('未知 strategy 退回默认，不抛（工具参数是模型填的，容错优先）', () => {
  // 默认值现在是 auto（可被 DSH_STORYBOARD_AUTO 关掉），所以这里只断言"不抛且是合法值"
  const o = boardOptions({ input: 'a.mp4', strategy: 'turbo' }, { kind: 'board' });
  assert.ok(['auto', 'compact'].includes(o.strategy), `未知值应退回默认，实得 ${o.strategy}`);
  // 旧名在 board 层就归一化（frugal → compact）
  assert.equal(boardOptions({ input: 'a.mp4', strategy: 'frugal' }, { kind: 'board' }).strategy, 'compact');
});

/**
 * `quality` 是工具契约里写死的参数（low/medium/high = 360/720/1080），
 * 但 0.8.4 之前**只有 `scanHeight` 被真正读** —— 模型按文档传 `quality:"high"`，
 * 下载高度一点没变，清单里也一个字不提。这条把映射钉住，顺便钉住优先级。
 */
test('quality：按 kind 映射到下载高度，scanHeight 仍然优先', () => {
  const board = (q) => boardOptions({ input: 'a.mp4', quality: q }, { kind: 'board' }).fetchOptions;
  assert.equal(board('low').scanHeight, 360);
  assert.equal(board('medium').scanHeight, 720);
  assert.equal(board('high').scanHeight, 1080);
  // 不传时仍按画布算（默认 720），别被映射表顺手改掉
  assert.equal(board(undefined).scanHeight, 720);
  // 精确值 > 档位名
  assert.equal(boardOptions({ input: 'a.mp4', quality: 'low', scanHeight: 900 },
    { kind: 'board' }).fetchOptions.scanHeight, 900);

  // zoom 的档位是"特写高度"：两个高度一起跟着走（文档写的就是 480/720/1080）
  const zoom = (q) => boardOptions({ input: 'a.mp4', quality: q }, { kind: 'zoom' }).fetchOptions;
  assert.equal(zoom('low').scanHeight, 480);
  assert.equal(zoom('low').zoomHeight, 480);
  assert.equal(zoom('high').zoomHeight, 1080);
  assert.equal(zoom(undefined).zoomHeight, 1080, '不传还是原来的 1080');
  // 非法值不炸，也不偷偷降级（和未知 strategy 一个口径）
  assert.equal(board('ultra').scanHeight, 720);
});

/**
 * 配置里写错算法名时，`readSceneConfig` 会生成一句 note —— 以前 board 只往下传归一后的
 * `mode`，这句 note 被丢掉，用户看到的就是"改了个名字，什么都没发生"。
 */
test('sceneDetector 认不出：note 要透传给 pipeline（否则静默降级）', async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import('node:fs');
  const { tmpdir } = await import('node:os');
  const { join } = await import('node:path');
  const home = mkdtempSync(join(tmpdir(), 'dsh-board-scene-'));
  mkdirSync(home, { recursive: true });
  writeFileSync(join(home, 'video.json'), JSON.stringify({ sceneDetector: 'canny' }));

  const prev = process.env.DSH_HOME;
  process.env.DSH_HOME = home;
  try {
    const o = boardOptions({ input: 'a.mp4' }, { kind: 'board' });
    assert.match(o.sceneNote, /canny/, '要写明用户写的那个名字');
    assert.match(o.sceneNote, /lnn/, '也要写明这次实际用的算法');
    assert.equal(o.sceneDetector, 'liquid', '内部名仍是 liquid（lnn 只是入口别名）');
  } finally {
    if (prev === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = prev;
  }
});
