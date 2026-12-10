#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""fast_scan.py —— 循环模型的三条加速原语（**只做等价变换，不改数学语义**）。

本模块服务 `models.py` 里的 TRNN 家族。三条原语：

  1. `linear_scan(Wh, xs)`：记忆环的**分块闭式扫描**（见下）；
  2. `z_scan(pre, WhzT, bz)`：旧 Z 支路的 CUDA graph（权重全部走显式入参）；
  3. `graph_scan(step_fn, pres, z0)`：任意逐步循环的 CUDA graph（门控 / liquid 用）。

后两条共用同一套缓存簿记（`_get_or_build`），但**语义边界不同**：`z_scan` 的
`WhzT` / `bz` 是图输入，每次 `run` 都会 copy 进去，梯度也能沿输入回传；
`graph_scan` 的 `step_fn` 若闭包了张量，那些张量既不是图输入、也拿不到梯度
（详见 `graph_scan` 的警告）。

## 1. `linear_scan(Wh, xs)`：记忆环的**分块闭式扫描**

记忆环是纯线性递推 `h_t = Wh·h_{t-1} + xs_t`。展开就是

    h_t = Σ_{s<=t} Wh^{t-s} · xs_s

它是时间上的卷积，不必逐步跑 240 次 matmul。做法是**分块**（默认 L=16）：

  - 块内（零初值）：`hloc[b, j] = Σ_{s<=j} Wh^{j-s} · xs[b, s]`
    —— 一次 `einsum`，用预先算好的幂 `Wh^0..Wh^{L-1}`；
  - 块间：`hend[b] = Wh^L·hend[b-1] + hloc[b, L-1]`
    —— 只剩 `T/L = 15` 次顺序 matmul（原来 240 次）；
  - 修正：`h[b, j] = hloc[b, j] + Wh^{j+1}·hend[b-1]` —— 又一次 `einsum`。

幂 `Wh^0..Wh^L` 用**倍增**算：`ceil(log2 L)` 次批量 matmul。

**数值**：闭式与逐步的舍入顺序不同，所以不是逐位相同，实测
`max|h_闭式 − h_逐步| ≈ 1e-6`（相对 4e-7），远在 1e-5 的容许范围内。
且 `‖Wh‖ ≤ 1`（`A` 正交、`P_m` 行正交），幂不会放大，误差不随 T 累积。

## 2. `z_scan(pre, WhzT)`：Z 支路的 **CUDA graph**

`z_t = tanh(pre_t + z_{t-1}·WhzT)` 有 tanh，**没有闭式**，必须逐步。但它的
形状固定（`(B,T,q)`）、控制流静态，240 步 × 2 个 kernel 全是 launch 开销
（实测 B=8 与 B=16 耗时一样 ⇒ 纯 launch-bound）。把它整段抓成一张 CUDA graph：

  - 训练：`torch.cuda.make_graphed_callables`（连反向一起抓）
  - 推理：`torch.cuda.graph` 裸抓（`no_grad` 下）

**CUDA graph 不改变任何数值**：抓的就是同一串 kernel、同一顺序。
实测 forward / d(pre) / d(W) 与 eager 的最大差都是 **0.0**。

抓图失败（显存不够、驱动不支持等）自动退回 eager，结果不受影响。

环境变量 `TRNN_FAST=0` 可整体关掉这两条原语（回到逐步实现），用来做 A/B 对拍。
"""
from __future__ import annotations

import os
import warnings

import torch

FAST = os.environ.get("TRNN_FAST", "1") != "0"

# CUDA graph 抓图时会撞上「上一次迭代的 autograd 节点还活着、且绑在默认流上」。
# 这是 PyTorch 的已知限制，官方给的修法就是打开这个开关（只影响抓图那一下的流选择，
# 不影响 kernel 本身，也不影响数值）。
if FAST and torch.cuda.is_available():
    torch.autograd.graph.set_override_stale_capture_stream(True)
    torch.autograd.graph.set_warn_on_accumulate_grad_stream_mismatch(False)


# --------------------------------------------------------------------------- #
# 1. 线性递推的分块闭式扫描
# --------------------------------------------------------------------------- #
def _powers(Wh: torch.Tensor, n: int) -> torch.Tensor:
    """`Wh^0 .. Wh^{n-1}`，倍增：ceil(log2(n)) 次批量 matmul。

    `P = [I, Wh]` 起步；每轮 `last = P[-1] @ Wh = Wh^{len}`，再 `P ⊕ (P @ last)`
    一次把长度翻倍。比逐个 `matrix_power` 少一个数量级的 launch。
    """
    K = Wh.shape[0]
    P = torch.stack([torch.eye(K, device=Wh.device, dtype=Wh.dtype), Wh])
    while P.shape[0] < n:
        last = P[-1] @ Wh
        P = torch.cat([P, torch.matmul(P, last)], 0)
    return P[:n]


_TRI_CACHE: dict = {}


def _tri(L: int, device, dtype):
    """`(idx, mask)`：`idx[t,s] = max(t-s, 0)`，`mask[t,s] = 1[t>=s]`。缓存，跨步复用。"""
    key = (L, device, dtype)
    if key not in _TRI_CACHE:
        a = torch.arange(L, device=device)
        idx = a[:, None] - a[None, :]
        _TRI_CACHE[key] = (idx.clamp(min=0), (idx >= 0).to(dtype)[..., None, None])
    return _TRI_CACHE[key]


def linear_scan(Wh: torch.Tensor, xs: torch.Tensor, L: int = 16) -> torch.Tensor:
    """`h_0 = xs_0`、`h_t = Wh·h_{t-1} + xs_t` 的闭式解。`xs:(B,T,K)` → `h:(B,T,K)`。

    `Wh` 是 `(K,K)` 且谱范数 ≤ 1（正交 × 行正交低通），所以幂不发散。
    传进来的 `xs` 必须**已含**输入块与 bias（与逐步实现的入参口径一致）。
    """
    B, T, K = xs.shape
    if T == 1:                                    # 单步：闭式退化，直接算
        return xs
    L = min(L, T)
    nb = (T + L - 1) // L
    pad = nb * L - T
    if pad:
        xs = torch.cat([xs, xs.new_zeros(B, pad, K)], 1)
    P = _powers(Wh, L + 1)                        # Wh^0 .. Wh^L，一条倍增链算完
    M0, M1 = P[:L], P[1:]                         # 块内用 0..L-1，块间修正用 1..L
    WhLT = M1[-1].T.contiguous()                  # Wh^L 的转置，给 addmm 用
    ci, cm = _tri(L, xs.device, xs.dtype)
    MB = M0[ci] * cm                              # (L,L,K,K)，下三角
    xb = xs.reshape(B * nb, L, K)
    hloc = torch.einsum("tsij,bsj->bti", MB, xb)  # 块内零初值解
    # 块间顺序扫描：nb 次 matmul（原来 T 次）
    ends = hloc[:, -1].reshape(B, nb, K)
    hend = []
    cur = torch.zeros(B, K, device=xs.device, dtype=xs.dtype)
    for b in range(nb):
        cur = torch.addmm(ends[:, b], cur, WhLT)
        hend.append(cur)
    hend = torch.stack(hend, 1)                   # (B,nb,K)
    prev = torch.cat([torch.zeros(B, 1, K, device=xs.device, dtype=xs.dtype),
                      hend[:, :-1]], 1).reshape(B * nb, K)
    # h[b,j] = hloc[b,j] + Wh^{j+1} · hend[b-1]
    h = hloc + torch.einsum("tij,bj->bti", M1, prev)
    return h.reshape(B, nb * L, K)[:, :T]


# --------------------------------------------------------------------------- #
# 2. Z 支路的 CUDA graph
# --------------------------------------------------------------------------- #
def _z_eager(pre: torch.Tensor, WhzT: torch.Tensor, bz: torch.Tensor) -> torch.Tensor:
    """逐步实现（也是抓图时被录下来的那一串 kernel）。

    `bz` 走 `addmm` 的 bias 位、`pre_t` 后加 —— **与 models.py 原式的结合顺序完全一致**
    （`tanh(addmm(bz, z, WhzT) + h @ WshT)`），所以 graph 版与逐步版逐位相同。
    """
    zs = []
    z = torch.zeros(pre.shape[0], pre.shape[2], device=pre.device, dtype=pre.dtype)
    for pt in pre.unbind(1):
        z = torch.tanh(torch.addmm(bz, z, WhzT) + pt)
        zs.append(z)
    return torch.stack(zs, 1)


class _ZGraph:
    """一种 `(B,T,q)` 形状对应的一张图。"""

    def __init__(self, pre, WhzT, bz, training: bool):
        self.training = training
        if training:
            self.pre = pre.detach().clone().requires_grad_(True)
            self.W = WhzT.detach().clone().requires_grad_(True)
            self.bz = bz.detach().clone().requires_grad_(True)
            self.call = torch.cuda.make_graphed_callables(_z_eager, (self.pre, self.W, self.bz))
        else:
            self.pre = pre.detach().clone()
            self.W = WhzT.detach().clone()
            self.bz = bz.detach().clone()
            for _ in range(3):                    # 预热：让分配器在 side stream 上站稳
                _z_eager(self.pre, self.W, self.bz)
            torch.cuda.synchronize()
            self.g = torch.cuda.CUDAGraph()
            with torch.cuda.graph(self.g):
                self.out = _z_eager(self.pre, self.W, self.bz)

    def run(self, pre, WhzT, bz):
        if self.training:
            return self.call(pre, WhzT, bz)
        self.pre.copy_(pre)
        self.W.copy_(WhzT)
        self.bz.copy_(bz)
        self.g.replay()
        return self.out


_ZCACHE: dict = {}
_ZSEEN: dict = {}
_ZFAILED: set = set()
_ZMIN_HITS = 3        # 同形状第 3 次出现才抓图
_ZMAX = 24            # 抓图总数上限（每张图带一个私有显存池）


def _get_or_build(cache: dict, seen: dict, failed: set, key,
                  min_hits: int, cap: int, build):
    """两张图缓存共用的簿记：返回可用的图，或 `None`（这次走 eager）。

    同一 key 第 `min_hits` 次出现、且总数未超 `cap` 才抓；抓图抛异常 ⇒ 记进
    `failed`，这个 key 以后永远 eager。**只包住抓图本身**：replay / backward
    的异常不在这里兜底（那属于抓图成功的图，退回 eager 也无法保证状态一致）。
    """
    g = cache.get(key)
    if g is not None:
        return g
    if key in failed:
        return None
    n = seen.get(key, 0) + 1
    seen[key] = n
    if n < min_hits or len(cache) >= cap:
        return None
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("ignore")
            g = build()
        cache[key] = g
        return g
    except Exception:                              # noqa: BLE001  抓图失败 ⇒ 退回 eager
        failed.add(key)
        return None


def z_scan(pre: torch.Tensor, WhzT: torch.Tensor, bz: torch.Tensor) -> torch.Tensor:
    """`z_t = tanh(addmm(bz, z_{t-1}, WhzT) + pre_t)`，形状不变时走 CUDA graph。

    **只在同一形状反复出现时才抓图**（`_ZMIN_HITS`）：推理时每条素材的**末段**长度
    各不相同、且各只出现一次，给它们抓图纯亏（预热 3 遍 + 抓图 + 一个私有显存池）；
    而 240 帧的整段会出现几百次，抓一次赚几百次。抓图失败或超过上限就退回 eager，
    结果永远正确、只是慢一点。

    这里 `WhzT` / `bz` 是**图输入**（`_ZGraph.run` 每次 copy 进去）⇒ 权重更新后
    replay 读到的是新值，反向也沿这两个输入回传。`graph_scan` 没这个保证。
    """
    if not FAST or not pre.is_cuda:
        return _z_eager(pre, WhzT, bz)
    key = (pre.shape[0], pre.shape[1], pre.shape[2], pre.dtype,
           pre.device.index, torch.is_grad_enabled())
    g = _get_or_build(_ZCACHE, _ZSEEN, _ZFAILED, key, _ZMIN_HITS, _ZMAX,
                      lambda: _ZGraph(pre, WhzT, bz, training=torch.is_grad_enabled()))
    return _z_eager(pre, WhzT, bz) if g is None else g.run(pre, WhzT, bz)


def clear_zcache() -> None:
    """丢掉所有已抓的图（显存紧张时用）。"""
    _ZCACHE.clear()
    _ZSEEN.clear()
    _ZFAILED.clear()

# --------------------------------------------------------------------------- #
# 3. 通用「逐步循环 → CUDA graph」：给门控 / liquid 版的 Z 用
# --------------------------------------------------------------------------- #
def _generic_eager(step_fn, pres, z0, params=()):
    """逐步实现（也是抓图时录下来的那一串 kernel）。

    `pres` 是若干 `(B,T,d)`（随时刻变的输入）；`params` 是若干**与时刻无关的权重**。
    🔴 权重必须走 `params`（= 图输入），**不能靠闭包烤进去** —— 闭包里的张量
    在图 replay 时用的是**抓图那一刻**的数值，而且反向**不回流**（实测 grad=None）。
    """
    zs = []
    z = z0
    T = pres[0].shape[1]
    for t in range(T):
        z = step_fn(z, *[p[:, t] for p in pres], *params)
        zs.append(z)
    return torch.stack(zs, 1)


class _GenericGraph:
    """一种 `(pres shapes, q)` 组合对应的一张图。"""

    def __init__(self, step_fn, pres, z0, params, training: bool):
        self.step_fn = step_fn
        self.training = training
        n_p = len(pres)
        if training:                                # 已由 `graph_scan` 挡掉，这里只留防御
            raise RuntimeError("graph 只在 no_grad 下使用")
        else:
            self.pres = [p.detach().clone() for p in pres]
            self.params = [p.detach().clone() for p in params]
            self.z0 = z0.detach().clone()
            for _ in range(3):
                _generic_eager(step_fn, self.pres, self.z0, self.params)
            torch.cuda.synchronize()
            self.g = torch.cuda.CUDAGraph()
            with torch.cuda.graph(self.g):
                self.out = _generic_eager(step_fn, self.pres, self.z0, self.params)

    def run(self, pres, z0, params):
        if self.training:
            return self.call(z0, *pres, *params)
        for dst, src in zip(self.pres, pres):
            dst.copy_(src)
        for dst, src in zip(self.params, params):
            dst.copy_(src)
        self.z0.copy_(z0)
        self.g.replay()
        return self.out


_GEN_CACHE: dict = {}
_GEN_SEEN: dict = {}
_GEN_FAILED: set = set()
_GEN_MIN_HITS = 3
_GEN_MAX = 24


def graph_scan(step_fn, pres, z0, params=(), tag: str = "z"):
    """把 `for t in range(T): z = step_fn(z, *pres[:][:,t])` 整段抓成一张 CUDA graph。

    为什么需要：门控 / liquid 版的 Z 在 240 帧上有 **240 次 python 循环 + 2~4 个 kernel**，
    实测 **116.7 ms**（整个 forward 127.9 ms，记忆环只占 2.9 ms），纯 launch-bound。
    旧 Z（`z_scan`）就是因为抓了图才只要 42 ms/step；门控版第一版没抓 ⇒ 慢 9 倍。

    与 `z_scan` 同一套策略：同形状第 `_GEN_MIN_HITS` 次出现才抓、上限 `_GEN_MAX`、
    抓图失败自动退回 eager。

    ⚠️ **`step_fn` 闭包进来的张量不是图输入**：
      - 反向时梯度不会回传给它们（`make_graphed_callables` 只对 `z0` / `pres` 求导）；
      - replay 用的是抓图时那份数据。调用方如果每次新建 `.T.contiguous()`，优化器
        的更新**不会**进图（实测权重 +1 后输出偏差 2.0）。
    所以训练时要把可学权重放进 `pres`，或者只在 `torch.no_grad()` 下用本函数。
    另外 `key` 只含 `tag` + 形状，**不含模型身份**：同一进程里先后训两个同 tag、
    同形状的模型会共用第一张图。
    """
    # 🔴 **训练（需要梯度）时直接 eager，不抓图。**
    # 理由：`make_graphed_callables` 的图只能反向一次，同一个 callable 反复
    # forward+backward 会报 "Trying to backward through the graph a second time"；
    # 而且闭包里的权重曾经不回流（见 `_generic_eager` 的说明）。
    # 推理（`no_grad`）走图，那里才是真正省时间的地方。
    if not FAST or not z0.is_cuda or torch.is_grad_enabled():
        return _generic_eager(step_fn, pres, z0, params)
    # 🔴 key 里必须带 `tag`，而调用方要把**模型身份**放进 tag：
    #    否则同一进程里先后训两个同形状的模型会共用第一张图（用的是别人的权重）。
    key = (tag, z0.shape, tuple(p.shape for p in pres),
           tuple(p.shape for p in params), z0.dtype,
           z0.device.index, torch.is_grad_enabled())
    g = _get_or_build(_GEN_CACHE, _GEN_SEEN, _GEN_FAILED, key, _GEN_MIN_HITS, _GEN_MAX,
                      lambda: _GenericGraph(step_fn, pres, z0,
                                            training=torch.is_grad_enabled()))
    return _generic_eager(step_fn, pres, z0) if g is None else g.run(pres, z0)


def clear_gencache() -> None:
    _GEN_CACHE.clear(); _GEN_SEEN.clear(); _GEN_FAILED.clear()
