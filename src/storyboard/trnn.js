/**
 * trnn.js —— TRNN 切点模型的**推理前向**（纯 JS、零依赖、Node/浏览器通用）。
 *
 * ## 结构（训练侧在 `bench/eval/train/trnn/`）
 *
 * ```
 * 记忆环（纯线性、可逆）  h_t = Wh·h_{t-1} + Wx·x_t + b          K=64
 * 计算支路（可丢）        z_t = tanh(Whz·z_{t-1} + Wsh·h_t + bz)  q=32
 * 双向                    同一套 Wh/Wx 把窗口**倒序**再跑一遍（不需要新参数）
 * 读出                    [h;z;h_倒;z_倒] → Linear(192,64) → tanh → Linear(64,1) → σ
 * ```
 *
 * 窗口 `win` 帧一段、段间清状态 —— 与训练时一致，改这个数等于换模型语义。
 *
 * ## 与 `cfc.js` 的关系
 *
 * 出点解码仍然用 `cfc.js` 的 `pickTheta` / `decodeCuts`（同一套后处理才能比数字），
 * 只是倍率 `k` 与 `min_gap` 用模型文件里在**训练段**上标定的那组。
 *
 * 每帧约 29k MAC（他们的 native 是 331k），纯 JS 单线程 ~0.06 ms/帧。
 */

/**
 * @param {object} j `trnn-model.json` 解析后的对象
 * @param {string} path 真实路径（写日志用）
 */
export function loadTrnnModel(j, path = '') {
  if (j.format !== 'trnn-json-v1') throw new Error(`TRNN 模型格式不认识：${j.format}`);
  /** torch 导出的是嵌套数组（K 行 × K 列），这里摊平成行主序；已摊平的也照收。 */
  const flat = (a) => (Array.isArray(a) && Array.isArray(a[0]) ? a.flat() : a);
  const p = {};
  for (const [k, v] of Object.entries(j.params ?? {})) p[k] = flat(v);
  const need = ['Wh', 'Wx', 'b', 'Whz', 'Wsh', 'bz', 'fc1', 'fc1b', 'fc2', 'fc2b'];
  for (const k of need) {
    if (!Array.isArray(p[k])) throw new Error(`TRNN 模型缺参数 ${k}`);
  }
  const K = p.K, zq = p.zq, dim = p.dim;
  if (!(K > 0 && zq > 0 && dim > 0)) throw new Error('TRNN 模型 K/zq/dim 不合法');
  if (p.Wh.length !== K * K) throw new Error(`Wh 形状不对：${p.Wh.length} ≠ ${K}×${K}`);
  if (p.Wx.length !== K * dim) throw new Error(`Wx 形状不对：${p.Wx.length} ≠ ${K}×${dim}`);
  if (!Array.isArray(j.mean) || !Array.isArray(j.std)) {
    throw new Error('TRNN 模型里没有 mean/std —— 训练时必须带标准化');
  }
  if (j.mean.length !== dim || j.std.length !== dim) {
    throw new Error(`TRNN 模型维数对不上：mean ${j.mean.length} / dim ${dim}`);
  }
  const f64 = (a) => Float64Array.from(a);
  return {
    kind: 'trnn',
    path,
    K, zq, dim,
    win: Number(j.win) || 240,
    /** 双向开关。实时输入（未来不可见）时必须用 `bidir: false` 的权重。 */
    bidir: p.bidir !== false,
    theta: Number(j.theta) || 0.5,
    thetaK: Number(j.thetaK) || 1.0,
    minGap: Number(j.minGap) || 0.35,
    peakWin: Number(j.peakWin) || 3,
    mean: f64(j.mean),
    std: f64(j.std),
    dropped: new Set(j.dropped ?? []),
    featureVersion: j.featureVersion,
    Wh: f64(p.Wh), Wx: f64(p.Wx), b: f64(p.b),
    Whz: f64(p.Whz), Wsh: f64(p.Wsh), bz: f64(p.bz),
    fc1: f64(p.fc1), fc1b: f64(p.fc1b), fc2: f64(p.fc2), fc2b: f64(p.fc2b),
    /** 读出头隐层宽度（= fc1b 的长度） */
    H1: p.fc1b.length,
  };
}

/**
 * 单序列前向。`X` 是**已经标准化、dt/dropped 已置零**的 `n × dim` 行主序矩阵。
 *
 * @param {object} md `loadTrnnModel()` 的返回值
 * @param {Float32Array|Float64Array} X
 * @param {number} n 帧数
 * @returns {{cut: Float64Array}}
 */
export function forwardTrnn(md, X, n) {
  const { K, zq, dim, win, Wh, Wx, b, Whz, Wsh, bz, fc1, fc1b, fc2, fc2b, H1 } = md;
  const D = K + zq;                       // 单方向特征维
  const cut = new Float64Array(n);
  const fwd = new Float64Array(win * D);  // [h ; z] 逐帧
  const bwd = new Float64Array(win * D);
  const h = new Float64Array(K);
  const z = new Float64Array(zq);
  const tmp = new Float64Array(K);
  const zNew = new Float64Array(zq);
  const feat = new Float64Array(2 * D);
  const hid = new Float64Array(H1);

  const step = (t, h, z) => {
    // u = Wx·x_t + b
    const base = t * dim;
    for (let i = 0; i < K; i += 1) {
      let acc = b[i];
      const row = i * dim;
      for (let d = 0; d < dim; d += 1) acc += Wx[row + d] * X[base + d];
      tmp[i] = acc;
    }
    // h ← Wh·h + u（必须用上一步的 h，所以先算进 tmp 再覆盖）
    for (let i = 0; i < K; i += 1) {
      let acc = tmp[i];
      const row = i * K;
      for (let j = 0; j < K; j += 1) acc += Wh[row + j] * h[j];
      tmp[i] = acc;
    }
    for (let i = 0; i < K; i += 1) h[i] = tmp[i];
    // z ← tanh(Whz·z + Wsh·h + bz)
    // ⚠️ **必须先算进 zNew 再整体覆盖**：torch 那边是一次 `addmm`（并行，用的是上一步的 z）。
    // 原地更新会让第 i 个单元看到本步刚更新的 j<i —— 变成另一套串行递归，
    // 概率能差 1e-2，而且完全看不出哪里错（`cfc.js` 里同一个坑也踩过）。
    for (let i = 0; i < zq; i += 1) {
      let acc = bz[i];
      const rz = i * zq;
      for (let j = 0; j < zq; j += 1) acc += Whz[rz + j] * z[j];
      const rh = i * K;
      for (let j = 0; j < K; j += 1) acc += Wsh[rh + j] * h[j];
      zNew[i] = Math.tanh(acc);
    }
    z.set(zNew);
  };

  const D2 = md.bidir ? 2 * D : D;
  for (let s = 0; s < n; s += win) {
    const e = Math.min(n, s + win);
    h.fill(0); z.fill(0);
    for (let t = s; t < e; t += 1) {
      step(t, h, z);
      const o = (t - s) * D;
      fwd.set(h, o); fwd.set(z, o + K);
    }
    if (md.bidir) {                        // 实时模式（bidir:false）没有这一半圈
      h.fill(0); z.fill(0);
      for (let t = e - 1; t >= s; t -= 1) {
        step(t, h, z);
        const o = (t - s) * D;
        bwd.set(h, o); bwd.set(z, o + K);
      }
    }
    for (let t = s; t < e; t += 1) {
      const o = (t - s) * D;
      feat.set(fwd.subarray(o, o + D), 0);
      if (md.bidir) feat.set(bwd.subarray(o, o + D), D);
      // 读出：fc1 → tanh → fc2 → σ
      for (let i = 0; i < H1; i += 1) {
        let acc = fc1b[i];
        const row = i * D2;
        for (let j = 0; j < D2; j += 1) acc += fc1[row + j] * feat[j];
        hid[i] = Math.tanh(acc);
      }
      let v = fc2b[0];
      for (let i = 0; i < H1; i += 1) v += fc2[i] * hid[i];
      cut[t] = v >= 0 ? 1 / (1 + Math.exp(-v)) : Math.exp(v) / (1 + Math.exp(v));
    }
  }
  return { cut };
}

/**
 * **流式接口**：一帧一帧喂，状态跨帧连续携带（不按窗口清零）。
 *
 * 实时采集时未来不可见，所以**只支持 `bidir: false` 的权重** —— 双向那半圈要等整段
 * 采完才能算。给双向权重会直接 throw，别让它悄悄用错的读出维度跑。
 *
 * @param {object} md `loadTrnnModel()` 的返回值
 * @returns {{step:(x:Float64Array|number[])=>number, reset:()=>void}}
 */
export function createTrnnStream(md) {
  if (md.bidir) {
    throw new Error('实时流式需要 bidir:false 的权重（双向那半圈要等整段采完）');
  }
  const { K, zq, dim, Wh, Wx, b, Whz, Wsh, bz, fc1, fc1b, fc2, fc2b, H1 } = md;
  const D = K + zq;
  const h = new Float64Array(K);
  const z = new Float64Array(zq);
  const tmp = new Float64Array(K);
  const zNew = new Float64Array(zq);
  const feat = new Float64Array(D);
  const hid = new Float64Array(H1);

  return {
    reset() { h.fill(0); z.fill(0); },
    /** 喂一帧**已标准化**的特征，返回这一帧的切点概率。 */
    step(x) {
      for (let i = 0; i < K; i += 1) {
        let acc = b[i];
        const row = i * dim;
        for (let d = 0; d < dim; d += 1) acc += Wx[row + d] * x[d];
        tmp[i] = acc;
      }
      for (let i = 0; i < K; i += 1) {
        let acc = tmp[i];
        const row = i * K;
        for (let j = 0; j < K; j += 1) acc += Wh[row + j] * h[j];
        tmp[i] = acc;
      }
      h.set(tmp);
      for (let i = 0; i < zq; i += 1) {
        let acc = bz[i];
        const rz = i * zq;
        for (let j = 0; j < zq; j += 1) acc += Whz[rz + j] * z[j];
        const rh = i * K;
        for (let j = 0; j < K; j += 1) acc += Wsh[rh + j] * h[j];
        zNew[i] = Math.tanh(acc);
      }
      z.set(zNew);
      feat.set(h, 0); feat.set(z, K);
      for (let i = 0; i < H1; i += 1) {
        let acc = fc1b[i];
        const row = i * D;
        for (let j = 0; j < D; j += 1) acc += fc1[row + j] * feat[j];
        hid[i] = Math.tanh(acc);
      }
      let v = fc2b[0];
      for (let i = 0; i < H1; i += 1) v += fc2[i] * hid[i];
      return v >= 0 ? 1 / (1 + Math.exp(-v)) : Math.exp(v) / (1 + Math.exp(v));
    },
  };
}
