/**
 * trnn-golden.test.mjs —— **JS 前向 vs torch 前向**的逐帧对拍。
 *
 * 为什么必须有：`trnn.js` 和 `train_export.py` 是两份实现（JS 要零依赖、torch 要训练），
 * 两份必然漂，而"训练时好、上线崩"在评测上看不出来。所以每次改任一边都要跑这个。
 *
 * ## 为什么同时测两份 fixture
 *
 *   `test/fixtures/trnn-golden.json`  **入库**，CI 用；小模型（K=32 / q=16 / 隐层 16），
 *                                      JS 前向是维度无关的，覆盖同一批代码路径。
 *   `bench/.../golden*.json`           **不进 git**（`bench/` 不进包），线上维度；
 *                                      本地有就跑，没有就跳过。
 *
 * 覆盖三件事：双向+窗口、单向流式（`createTrnnStream`）、双向权重必须被流式接口拒绝。
 *
 * 跑法：node --test test/trnn-golden.test.mjs
 * 重新生成 fixture：cd bench/eval/train/trnn && python make_golden.py
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { createTrnnStream, forwardTrnn, loadTrnnModel } from '../src/storyboard/trnn.js';

const TOL = 1e-6;
const SMALL = fileURLToPath(new URL('./fixtures/trnn-golden.json', import.meta.url));
const BIG = fileURLToPath(new URL('../bench/eval/train/trnn/golden.json', import.meta.url));
const BIG_STREAM = fileURLToPath(new URL('../bench/eval/train/trnn/golden_stream.json', import.meta.url));

function worst(a, b, n) {
  let w = 0;
  let at = -1;
  for (let i = 0; i < n; i += 1) {
    const d = Math.abs(a[i] - b[i]);
    if (d > w) { w = d; at = i; }
  }
  return { w, at };
}

function checkBidir(doc, label) {
  const md = loadTrnnModel(doc.model, label);
  assert.equal(md.bidir, true, `${label}: 这份 fixture 应当是双向`);
  const { cut } = forwardTrnn(md, Float64Array.from(doc.X), doc.n);
  const { w, at } = worst(cut, doc.probs ?? doc.bidir, doc.n);
  assert.ok(w <= TOL, `${label} 双向+窗口：第 ${at} 帧差 ${w.toExponential(3)}`);
}

function checkStream(doc, label) {
  const md = loadTrnnModel(doc.modelStream ?? doc.model, label);
  assert.equal(md.bidir, false, `${label}: 流式那份必须是 bidir:false`);
  const stream = createTrnnStream(md);
  const X = Float64Array.from(doc.X);
  const got = new Float64Array(doc.n);
  for (let t = 0; t < doc.n; t += 1) {
    got[t] = stream.step(X.subarray(t * md.dim, (t + 1) * md.dim));
  }
  const want = doc.stream ?? doc.probs;
  const { w, at } = worst(got, want, doc.n);
  assert.ok(w <= TOL, `${label} 单向流式：第 ${at} 帧差 ${w.toExponential(3)}`);
}

test('trnn 前向与 torch 一致（入库 fixture，小模型）', () => {
  const doc = JSON.parse(readFileSync(SMALL, 'utf8'));
  checkBidir(doc, 'small');
  checkStream(doc, 'small');
});

test('双向权重必须被流式接口拒绝', () => {
  const doc = JSON.parse(readFileSync(SMALL, 'utf8'));
  const md = loadTrnnModel(doc.model, 'small');
  assert.throws(() => createTrnnStream(md), /bidir:false/);
});

test('trnn 前向与 torch 一致（线上维度，bench 里有才跑）', { skip: !existsSync(BIG) }, () => {
  checkBidir(JSON.parse(readFileSync(BIG, 'utf8')), 'big');
  if (existsSync(BIG_STREAM)) checkStream(JSON.parse(readFileSync(BIG_STREAM, 'utf8')), 'big');
});
