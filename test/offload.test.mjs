/**
 * offload.test.mjs — 「把老图省略掉」判断正确性（storyboard 版）。
 *
 * `src/storyboard/offload.js` 和 `dsh-see-now/src/offload.js` 是同一份逻辑的两份拷贝
 * （两个包独立发版，不能互相 import）。**这个测试文件也是镜像的** ——
 * 改一边的判断规则时，两边的用例都要跟着改，否则迟早有一天两边行为不一致。
 *
 * 重点盯三件事：
 *   1. 「涨到触发线才动手」：`planOffloadWithTrigger` 如果一超留底数就触发，
 *      每出一张图都会改一次历史，前缀缓存每轮全废 —— 而这个**不会报任何错**；
 *   2. 「只动插件自己的图」：用户手传的截图既不计数也不省略，且同一消息里的图片索引
 *      仍按宿主 depth-first 编号算（不能跳过用户图跳着数）；
 *   3. 张数 / 字节两维上限与触发线（#114，对齐 DSH 0.4 的 50 张 / 20 MiB 图片预算）。
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
  planOffload, planOffloadWithTrigger, applyOffload, rememberOwnedImages, isOwnedImage,
} from '../src/storyboard/offload.js';

/** 插件自己出的图（默认用 storyboard 命名；bytes 默认 1 KiB）。 */
const img = (id, bytes = 1024, name = `storyboard-${id}.png`) => ({
  type: 'image',
  attachment: { attachmentId: `sha256:${String(id).padStart(64, '0')}`, bytes, name },
});

/** 用户自己贴的截图 / 图片：没有插件命名、也没被记进 ownedIds。 */
const userImg = (id, bytes = 1024, name = 'my-screenshot.png') => ({
  type: 'image',
  attachment: { attachmentId: `sha256:user${String(id).padStart(60, '0')}`, bytes, name },
});

/** 造一条 user/message；内容可以是编号（当插件图）或现成的块；`surfaceOp` 传 'append' 或 replace 对象 */
const msg = (seq, images, surfaceOp = 'append') => ({
  type: 'user/message',
  seq,
  data: { message: { role: 'user', content: images.map((v) => (typeof v === 'number' ? img(v) : v)) } },
  surfaceOp,
});

/** 造 N 张、每条消息一张的连续历史 */
const chain = (n) => Array.from({ length: n }, (_, i) => msg(i + 1, [i + 1]));

// ---------------------------------------------------------------- planOffload（留几张）

test('保留最近 N 张：前面的被省略，后面的不动', () => {
  const plan = planOffload([msg(1, [1]), msg(2, [2]), msg(3, [3]), msg(4, [4])], { keep: 2 });
  assert.equal(plan.total, 4);
  assert.equal(plan.offloading, 2);
  assert.equal(plan.kept, 2);
  assert.deepEqual(plan.targets, [
    { seq: 1, imageIndexes: [0] },
    { seq: 2, imageIndexes: [0] },
  ]);
});

test('一条消息里多张图：按 seq 分组，index 递增', () => {
  const plan = planOffload([msg(1, [1, 2, 3]), msg(2, [4, 5])], { keep: 1 });
  assert.deepEqual(plan.targets, [
    { seq: 1, imageIndexes: [0, 1, 2] },
    { seq: 2, imageIndexes: [0] },
  ]);
  assert.equal(plan.kept, 1);
});

test('keep 大于总数：一张都不省', () => {
  const plan = planOffload([msg(1, [1]), msg(2, [2])], { keep: 100 });
  assert.equal(plan.offloading, 0);
  assert.deepEqual(plan.targets, []);
});

test('keep=0：能省的全省', () => {
  const plan = planOffload([msg(1, [1, 2]), msg(2, [3])], { keep: 0 });
  assert.equal(plan.offloading, 3);
  assert.equal(plan.kept, 0);
});

test('已经省略过的跳过，不会重复标记', () => {
  const events = [
    msg(1, [1]),
    msg(2, [2]),
    { type: 'image/offload', seq: 3, data: { targets: [{ seq: 1, imageIndexes: [0] }] } },
  ];
  const plan = planOffload(events, { keep: 1 });
  assert.equal(plan.total, 1); // seq1 已省，只剩 seq2
  assert.equal(plan.offloading, 0);
});

test('被 replace 遮蔽的图不算进历史', () => {
  const events = [
    msg(1, [1]),
    msg(2, [2]),
    msg(3, [], { op: 'replace', startSeq: 1, endSeq: 1 }),
    msg(4, [3]),
  ];
  const plan = planOffload(events, { keep: 1 });
  assert.equal(plan.total, 2);
  assert.deepEqual(plan.targets, [{ seq: 2, imageIndexes: [0] }]);
});

test('tool/result 里的图也算（宿主允许这两种载体）', () => {
  const events = [
    { type: 'tool/result', seq: 1, data: { message: { role: 'tool', content: [img(1)] } }, surfaceOp: 'append' },
    msg(2, [2]),
  ];
  assert.deepEqual(planOffload(events, { keep: 1 }).targets, [{ seq: 1, imageIndexes: [0] }]);
});

test('非 surface 事件（compaction/*、turn/*）直接忽略', () => {
  const events = [
    { type: 'compaction/start', seq: 1, data: {} },
    msg(2, [1]),
    { type: 'turn/start', seq: 3, data: {} },
  ];
  const plan = planOffload(events, { keep: 0 });
  assert.equal(plan.total, 1);
  assert.deepEqual(plan.targets, [{ seq: 2, imageIndexes: [0] }]);
});

test('字节统计：省掉的 / 留着的分别算', () => {
  const MB = 1024 * 1024;
  const events = [
    { ...msg(1, []), data: { message: { role: 'user', content: [img(1, 50 * MB)] } } },
    { ...msg(2, []), data: { message: { role: 'user', content: [img(2, 30 * MB)] } } },
  ];
  const plan = planOffload(events, { keep: 1 });
  assert.equal(plan.totalBytes, 80 * MB);
  assert.equal(plan.offloadingBytes, 50 * MB);
  assert.equal(plan.keptBytes, 30 * MB);
});

// ---------------------------------------------------------------- 只动插件自己的图（#114）

test('用户截图永远不动：不计数、不省略，插件图只省自己的', () => {
  const events = [
    msg(1, [1]),
    msg(2, [userImg(9)]),
    msg(3, [2]),
    msg(4, [userImg(8, 2048, 'photo.jpg'), 3]),
  ];
  const plan = planOffload(events, { keep: 1 });
  assert.equal(plan.total, 3, '只数三张插件图，不把用户的两张算进去');
  assert.equal(plan.kept, 1);
  assert.deepEqual(plan.targets, [
    { seq: 1, imageIndexes: [0] },
    { seq: 3, imageIndexes: [0] },
  ]);
});

test('同一条消息里混着用户截图：imageIndexes 仍按全部图片的 depth-first 编号', () => {
  // [用户截图(0), 插件图(1), 用户截图(2), 插件图(3)]，只省插件图 → 索引 1 和 3
  const events = [msg(1, [userImg(1), img(2), userImg(3), img(4)])];
  const plan = planOffload(events, { keep: 0 });
  assert.equal(plan.total, 2);
  assert.deepEqual(plan.targets, [{ seq: 1, imageIndexes: [1, 3] }]);
});

test('没有名字的用户图片（name 缺失）也不动', () => {
  const noName = { type: 'image', attachment: { attachmentId: 'sha256:noname', bytes: 10 } };
  const plan = planOffload([msg(1, [noName, img(1)])], { keep: 0 });
  assert.deepEqual(plan.targets, [{ seq: 1, imageIndexes: [1] }]);
});

test('其他插件命名空间 / 不认识的名字不算本插件的图', () => {
  const other = img(7, 1024, 'see-now-123.png');
  const events = [msg(1, [other, img(1)])];
  const plan = planOffload(events, { keep: 0 });
  assert.deepEqual(plan.targets, [{ seq: 1, imageIndexes: [1] }]);
  assert.equal(isOwnedImage(img(1)), true);
  assert.equal(isOwnedImage(other), false);
});

test('三种本插件出图命名都认：storyboard / subtitle-strip / index', () => {
  const events = [
    msg(1, [img(1, 100, 'storyboard-1.png')]),
    msg(2, [img(2, 100, 'subtitle-strip.jpg')]),
    msg(3, [img(3, 100, 'index-BV1xx411c7mD-p1-2.jpg')]),
  ];
  const plan = planOffload(events, { keep: 0 });
  assert.equal(plan.offloading, 3);
});

test('同进程刚交付的图按 attachmentId 记住 —— 名字不在命名空间里也认', () => {
  const odd = {
    type: 'image',
    attachment: { attachmentId: 'sha256:remembered-owned-id', bytes: 100, name: 'whatever.png' },
  };
  assert.equal(isOwnedImage(odd), false);
  rememberOwnedImages([{ attachmentId: 'sha256:remembered-owned-id' }]);
  assert.equal(isOwnedImage(odd), true);
  const plan = planOffload([msg(1, [odd])], { keep: 0 });
  assert.deepEqual(plan.targets, [{ seq: 1, imageIndexes: [0] }]);
});

test('onlyOwned:false 时才退回旧口径（全部图片都算）', () => {
  const events = [msg(1, [userImg(1), img(2)])];
  const plan = planOffload(events, { keep: 0, onlyOwned: false });
  assert.equal(plan.total, 2);
});

// ---------------------------------------------------------------- 字节上限 / 字节触发（#114）

test('keepBytes：按字节收紧保留段，但永远保留最新 1 张', () => {
  const MB = 1024 * 1024;
  const events = [
    { ...msg(1, []), data: { message: { role: 'user', content: [img(1, 5 * MB)] } } },
    { ...msg(2, []), data: { message: { role: 'user', content: [img(2, 4 * MB)] } } },
    { ...msg(3, []), data: { message: { role: 'user', content: [img(3, 3 * MB)] } } },
  ];
  // 张数上限 3 张都能留，但字节上限 8 MB → 从最新往回留 3 MB + 4 MB = 7 MB，省掉最老的 5 MB
  const plan = planOffload(events, { keep: 3, keepBytes: 8 * MB });
  assert.equal(plan.offloading, 1);
  assert.equal(plan.kept, 2);
  assert.equal(plan.keptBytes, 7 * MB);
  assert.deepEqual(plan.targets, [{ seq: 1, imageIndexes: [0] }]);
});

test('keepBytes 小于单张图：仍保留最新 1 张，不会把刚交付的图自己省掉', () => {
  const MB = 1024 * 1024;
  const events = [msg(1, [img(1, 1 * MB)]), msg(2, [img(2, 20 * MB)])];
  const plan = planOffload(events, { keep: 8, keepBytes: 8 * MB });
  assert.equal(plan.kept, 1);
  assert.deepEqual(plan.targets, [{ seq: 1, imageIndexes: [0] }]);
});

test('keepBytes=0 表示字节维不限（只按张数）', () => {
  const MB = 1024 * 1024;
  const events = [msg(1, [img(1, 50 * MB)]), msg(2, [img(2, 50 * MB)])];
  const plan = planOffload(events, { keep: 2, keepBytes: 0 });
  assert.equal(plan.offloading, 0);
  assert.equal(plan.kept, 2);
});

test('字节触发：张数没到线但总字节到线也动手，按 keep/keepBytes 省', () => {
  const MB = 1024 * 1024;
  const events = [
    msg(1, [img(1, 5 * MB)]),
    msg(2, [img(2, 4 * MB)]),
    msg(3, [img(3, 3 * MB)]),
  ];
  // 张数触发关闭（trigger=0），字节触发 10 MB，留 2 张 / 8 MB → 省掉最老 5 MB
  const r = planOffloadWithTrigger(events, { trigger: 0, keep: 2, triggerBytes: 10 * MB, keepBytes: 8 * MB });
  assert.equal(r.triggered, true);
  assert.equal(r.byBytes, true);
  assert.equal(r.byCount, false);
  assert.equal(r.plan.offloading, 1);
  assert.equal(r.plan.kept, 2);
});

test('字节没到触发线（9 MB < 10 MB）不动手', () => {
  const MB = 1024 * 1024;
  const events = [msg(1, [img(1, 5 * MB)]), msg(2, [img(2, 4 * MB)])];
  const r = planOffloadWithTrigger(events, { trigger: 0, keep: 1, triggerBytes: 10 * MB, keepBytes: 8 * MB });
  assert.equal(r.triggered, false);
});

test('用户截图不把字节触发线推到：只算插件自己的字节', () => {
  const MB = 1024 * 1024;
  const events = [
    msg(1, [userImg(1, 100 * MB)]),
    msg(2, [img(2, 1 * MB)]),
    msg(3, [img(3, 1 * MB)]),
  ];
  const r = planOffloadWithTrigger(events, { trigger: 0, keep: 1, triggerBytes: 10 * MB, keepBytes: 8 * MB });
  assert.equal(r.triggered, false);
});

// ---------------------------------------------------------------- 触发线 / 留底

test('默认策略（20 张 / 8 张）：19 张不动手，20 张 → 省 12 留 8（#114）', () => {
  assert.equal(planOffloadWithTrigger(chain(19), { trigger: 20, keep: 8 }).triggered, false);
  const r = planOffloadWithTrigger(chain(20), { trigger: 20, keep: 8 });
  assert.equal(r.triggered, true);
  assert.equal(r.byCount, true);
  assert.equal(r.plan.offloading, 12);
  assert.equal(r.plan.kept, 8);
});

test('触发线以下不动手：299 张 / 触发 300 留 100 → 不触发', () => {
  const r = planOffloadWithTrigger(chain(299), { trigger: 300, keep: 100 });
  assert.equal(r.triggered, false);
});

test('刚超留底数（101 张）也不动手 —— 这是"别每次都重算"的核心', () => {
  for (const n of [100, 101, 150, 299]) {
    assert.equal(planOffloadWithTrigger(chain(n), { trigger: 300, keep: 100 }).triggered, false, `n=${n}`);
  }
});

test('涨到触发线才动手，一次省到留底：300 张 → 省 200 留 100', () => {
  const r = planOffloadWithTrigger(chain(300), { trigger: 300, keep: 100 });
  assert.equal(r.triggered, true);
  assert.equal(r.plan.offloading, 200);
  assert.equal(r.plan.kept, 100);
});

test('省完之后再攒 200 张才触发下一次（不会每张都触发）', () => {
  // 先造一次"已省略到只剩 100 张"的历史：100 张原样 + 一条把前 200 张省掉的记录
  const events = [
    ...chain(300),
    { type: 'image/offload', seq: 301, data: { targets: chain(300).slice(0, 200).map((m) => ({ seq: m.seq, imageIndexes: [0] })) } },
  ];
  // 现在 total = 100，再加 199 张仍不触发
  for (let extra = 0; extra <= 199; extra += 1) {
    const more = [...events, ...Array.from({ length: extra }, (_, i) => msg(400 + i, [400 + i]))];
    assert.equal(planOffloadWithTrigger(more, { trigger: 300, keep: 100 }).triggered, false, `extra=${extra}`);
  }
  // 加到 200 张（total = 300）才触发
  const full = [...events, ...Array.from({ length: 200 }, (_, i) => msg(400 + i, [400 + i]))];
  const r = planOffloadWithTrigger(full, { trigger: 300, keep: 100 });
  assert.equal(r.triggered, true);
  assert.equal(r.plan.offloading, 200);
});

test('trigger=0 且 triggerBytes=0：整个关掉，永不触发', () => {
  assert.equal(planOffloadWithTrigger(chain(5000), { trigger: 0, keep: 100 }).triggered, false);
  assert.equal(planOffloadWithTrigger(chain(5000), { trigger: 0, keep: 8, triggerBytes: 0, keepBytes: 8 * 1024 * 1024 }).triggered, false);
});

test('keep >= trigger：不触发（配置已在写入时夹住，这里兜一次）', () => {
  assert.equal(planOffloadWithTrigger(chain(500), { trigger: 100, keep: 100 }).triggered, false);
  assert.equal(planOffloadWithTrigger(chain(500), { trigger: 100, keep: 300 }).triggered, false);
});

test('keepBytes >= triggerBytes：字节维不触发（配置已拒绝，这里兜一次）', () => {
  const MB = 1024 * 1024;
  const events = chain(5).map((m, i) => msg(i + 1, [img(i + 1, 5 * MB)]));
  const r = planOffloadWithTrigger(events, { trigger: 0, keep: 1, triggerBytes: 10 * MB, keepBytes: 10 * MB });
  assert.equal(r.triggered, false);
});

// ---------------------------------------------------------------- applyOffload

test('applyOffload 没有 targets 时什么都不做（不写空事件）', async () => {
  const appended = [];
  const r = await applyOffload({ append: (t, d) => appended.push([t, d]) }, [], null);
  assert.equal(r.ok, true);
  assert.equal(appended.length, 0);
});

test('applyOffload 把事件写进去，并 flush', async () => {
  const appended = [];
  let flushed = 0;
  const r = await applyOffload(
    { append: (t, d) => appended.push([t, d]) },
    [{ seq: 1, imageIndexes: [0] }],
    { flush: async () => { flushed += 1; } },
  );
  assert.equal(r.ok, true);
  assert.deepEqual(appended, [['image/offload', { targets: [{ seq: 1, imageIndexes: [0] }] }]]);
  assert.equal(flushed, 1);
});

test('applyOffload 的 append 抛错要变成 ok:false，不能炸穿调用方', async () => {
  const r = await applyOffload(
    { append: () => { throw new Error('target seq is not a current surface node'); } },
    [{ seq: 1, imageIndexes: [0] }],
    null,
  );
  assert.equal(r.ok, false);
  assert.match(r.reason, /surface node/);
});

test('flush 失败不算失败：事件已经在内存里了', async () => {
  const r = await applyOffload(
    { append: () => {} },
    [{ seq: 1, imageIndexes: [0] }],
    { flush: async () => { throw new Error('disk full'); } },
  );
  assert.equal(r.ok, true);
});
