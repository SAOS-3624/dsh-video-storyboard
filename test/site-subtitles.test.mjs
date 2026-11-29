/**
 * site-subtitles.test.mjs — 站点字幕"是不是这条片子的"（issue #99）。
 *
 * 背景：B 站 ai-zh 轨有竞态，会返回**别的视频**的字幕，而清单里写着
 * `transcript-model="site-cc:ai-zh"`，看起来完全正常 —— 模型于是照着别人的台词讲这条片子。
 * 静默的错误数据比"没有字幕"危险得多：后者让人去配 ASR，前者只让人抄错。
 *
 * 判据只有时长（137 秒的片子不可能有 421 秒的字幕）。**不做内容匹配**：片名与台词
 * 本来可以毫无字面关系，误伤比漏判更糟。已知边界是抓不到"短但无关"那一档，见文件末尾。
 */

import test from 'node:test';
import assert from 'node:assert/strict';

import { siteSubtitlesBelong } from '../src/storyboard/transcript-pass.js';

/** 造一段字幕：n 条，最后一条止于 lastTo */
const segs = (n, lastTo) => Array.from({ length: n }, (_, i) => ({
  from: (lastTo / n) * i,
  to: (lastTo / n) * (i + 1),
  text: `s${i}`,
}));

test('issue #99 的真实样本：137 秒的片子拿到止于 421 秒的字幕 → 拒绝', () => {
  const v = siteSubtitlesBelong(segs(229, 421), 137);
  assert.equal(v.ok, false);
  assert.equal(v.judged, true);
  assert.equal(v.lastTo, 421);
  assert.ok(v.ratio > 3 && v.ratio < 3.1);
});

test('对照样本：265 秒的片子拿到止于 247.9 秒的字幕 → 正常采用', () => {
  const v = siteSubtitlesBelong(segs(123, 247.9), 265);
  assert.equal(v.ok, true);
  assert.equal(v.judged, true);
});

test('容限边界：1.2x 放行（片尾容忍），1.31x 拒绝，正好 1.3x 放行', () => {
  assert.equal(siteSubtitlesBelong(segs(10, 72), 60).ok, true);        // 1.20x
  assert.equal(siteSubtitlesBelong(segs(10, 131), 100).ok, false);     // 1.31x
  assert.equal(siteSubtitlesBelong(segs(10, 130), 100).ok, true);      // 1.30x（<= 放行）
});

test('时长未知 / 空字幕 → 不判断，一律放行（宁可放行也不做无根据的拒绝）', () => {
  assert.deepEqual(
    { ok: siteSubtitlesBelong(segs(5, 99), 0).ok, judged: siteSubtitlesBelong(segs(5, 99), 0).judged },
    { ok: true, judged: false },
  );
  assert.equal(siteSubtitlesBelong(segs(5, 99), undefined).judged, false);
  assert.equal(siteSubtitlesBelong([], 137).judged, false);
  assert.equal(siteSubtitlesBelong(null, 137).judged, false);
});

test('字段坏掉不会把判据算成 NaN：缺 to / 字符串 to 都按"没有时间"处理', () => {
  // 一条都没有合法 to → 不判断（不是"ratio=NaN → 拒绝"）
  assert.equal(siteSubtitlesBelong([{ from: 0 }, { to: 'x' }], 100).judged, false);
  // 有一部分合法 → 用合法的最大值
  assert.equal(siteSubtitlesBelong([{ to: '500' }, { to: 3 }], 100).ok, false);
});

test('已知边界：短但无关的那一档抓不到（把它写下来，别让后来的人以为这闸是全的）', () => {
  // 报告人第二次拿到的是 20 条 / 51 秒的完全无关内容，短于本片 137 秒 —— 时长判据放行。
  // 这一条**故意**断言为 ok：不是 bug，是判据的已知上限。
  const v = siteSubtitlesBelong(segs(20, 51), 137);
  assert.equal(v.ok, true, '时长比本片短不是拒的理由 —— 片尾没台词也会这样');
  assert.equal(v.judged, true);
  // #99 追评之后：至少**不再静默** —— 覆盖率 0.37 会被标成 suspect，清单里会说"可能不完整"
  assert.equal(v.suspect, true);
  assert.deepEqual(v.soft, ['short-coverage']);
});

/**
 * #99 追评（2026-11-27）：0.8.1 的闸只挡"明显更长"，够不着另外两类。
 * 报告人给了稳定复现的样本 A 和一组密度实测，这里按那批数写成用例。
 */
test('#99 追评样本 A：683 秒只有 5 条（平均 136.6 秒一条）→ 判为坏数据', () => {
  // BV1Dp9LBcE2a，4/4 复现一致：97.9-100.1 / 201.4-202.9 / 526.7-529.3 / 529.3-532.1 / 565.6-566.9
  const segs5 = [
    { from: 97.9, to: 100.1 }, { from: 201.4, to: 202.9 },
    { from: 526.7, to: 529.3 }, { from: 529.3, to: 532.1 },
    { from: 565.6, to: 566.9 },
  ];
  const v = siteSubtitlesBelong(segs5, 683);
  assert.equal(v.ok, false);
  assert.equal(v.wrong, true);
  assert.ok(v.reasons.includes('too-sparse'));
  // 只看时长会放行（0.83x），这正是它够不着的那一档
  assert.ok(v.ratio < 1 && v.ratio > 0.8);
});

test('密度判据的余量：正常样本 2–4 秒一条全部放行', () => {
  // 报告人实测的四支：200/667、171/435、123/265 都正常；1243/667 这种更密当然也正常
  for (const [n, dur] of [[200, 667], [171, 435], [123, 265], [400, 300]]) {
    const v = siteSubtitlesBelong(segs(n, dur - 3), dur);
    assert.equal(v.wrong, false, `${n} 条 / ${dur}s 不该被判坏`);
    assert.equal(v.suspect, false, `${n} 条 / ${dur}s 不该被标可疑`);
  }
});

test('短片段不用密度下界：60 秒里只有 5 句是正常的', () => {
  const v = siteSubtitlesBelong(segs(5, 55), 60);
  assert.equal(v.wrong, false);
  assert.deepEqual(v.reasons, []);
});

test('覆盖率不足只标可疑、不硬拒（片头说话、正片无对白是真会发生的）', () => {
  const v = siteSubtitlesBelong(segs(30, 60), 400);
  assert.equal(v.ok, true, '覆盖低不等于不是本片');
  assert.equal(v.suspect, true);
  assert.ok(v.soft.includes('short-coverage'));
});

test('明确写下来的盲区：1.13x 且密度正常的那份错字幕，判据抓不到', () => {
  // #99 追评样本 B 第 4 次：365 条 / 止于 756.6s / 本片 667s —— 两个判据的缝里
  const v = siteSubtitlesBelong(segs(365, 756.6), 667);
  assert.equal(v.wrong, false);
  assert.equal(v.suspect, false);
  assert.equal(v.ok, true, '这是判据的已知上限，不是回归；要抓它只能靠"两次取回不一致"或站点侧修');
});
