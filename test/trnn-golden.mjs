/**
 * trnn-golden.mjs —— **JS 前向 vs torch 前向**的逐帧对拍（两份 fixture）。
 *
 * 为什么必须有：`trnn.js` 和 `train_export.py` 是两份实现（JS 要零依赖、torch 要训练），
 * 两份必然漂，而"训练时好、上线崩"在评测上看不出来。所以每次改任一边都要跑这个。
 *
 *   golden.json        双向 + 窗口（线上默认）   → `forwardTrnn`
 *   golden_stream.json 单向 + 状态连续（实时用） → `createTrnnStream` 逐帧喂
 *
 * 跑法：
 *   1) 生成 fixture：cd bench/eval/train/trnn && python make_golden.py
 *   2) 对拍：        node test/trnn-golden.mjs
 */
import { readFileSync } from 'node:fs';
import { createTrnnStream, forwardTrnn, loadTrnnModel } from '../src/storyboard/trnn.js';

const TOL = 1e-6;
let failed = false;

function check(name, got, want, n) {
  let worst = 0;
  let at = -1;
  for (let i = 0; i < n; i += 1) {
    const d = Math.abs(got[i] - want[i]);
    if (d > worst) { worst = d; at = i; }
  }
  const ok = worst <= TOL;
  console.log(`${ok ? '✅' : '❌'} ${name}：${n} 帧，最大偏差 ${worst.toExponential(3)}（第 ${at} 帧）`);
  if (!ok) failed = true;
}

// ---- 1) 双向 + 窗口 ----
{
  const j = JSON.parse(readFileSync(new URL('../bench/eval/train/trnn/golden.json', import.meta.url), 'utf8'));
  const md = loadTrnnModel(j.model, 'golden');
  const { cut } = forwardTrnn(md, Float64Array.from(j.X), j.n);
  check('双向+窗口 forwardTrnn', cut, j.probs, j.n);
}

// ---- 2) 单向 + 流式 ----
{
  const j = JSON.parse(readFileSync(new URL('../bench/eval/train/trnn/golden_stream.json', import.meta.url), 'utf8'));
  const md = loadTrnnModel(j.model, 'golden-stream');
  if (md.bidir) {
    console.error('❌ 流式 fixture 的权重应当是 bidir:false');
    process.exit(1);
  }
  const stream = createTrnnStream(md);
  const X = Float64Array.from(j.X);
  const got = new Float64Array(j.n);
  for (let t = 0; t < j.n; t += 1) {
    got[t] = stream.step(X.subarray(t * md.dim, (t + 1) * md.dim));
  }
  check('单向流式 createTrnnStream', got, j.probs, j.n);

  // 双向权重必须拒绝流式（否则读出维度会用错，而且不报错）
  const bi = loadTrnnModel(
    JSON.parse(readFileSync(new URL('../bench/eval/train/trnn/golden.json', import.meta.url), 'utf8')).model,
    'golden',
  );
  try {
    createTrnnStream(bi);
    console.error('❌ 双向权重竟然没被流式接口拒绝');
    process.exit(1);
  } catch {
    console.log('✅ 双向权重被流式接口拒绝（符合预期）');
  }
}

if (failed) {
  console.error('❌ JS 与 torch 前向不一致 —— 先查这个，别看分数');
  process.exit(1);
}
console.log('✅ 全部一致（< 1e-6）');
