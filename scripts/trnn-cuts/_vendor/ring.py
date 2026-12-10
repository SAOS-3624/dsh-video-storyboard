#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""ring.py —— **记忆环**（独立模块）。

    m_t = A[:, :2k] · Pm · m_{t-1}  +  A[:, 2k:] · (Wx · x_t)  +  b

它只回答一个问题：**状态怎么随时间走**。它不知道读出、不知道计算支路、不知道任务，
所以"换个环"（换低通、换正交参数化、换成别的线性递推、换成流式）只需要换这一个对象，
不用碰模型别的地方。

## 为什么是"纯线性 + 正交 × 固定低通"

  - 正交 ⇒ `‖A‖ = 1`，状态不放大也不衰减 ⇒ 长程记忆不掉；
  - 固定低通 `Pm` ⇒ 保留哪些频点是**先验**，不学 ⇒ 环本身没有"注意力"也没有门；
  - 纯线性 ⇒ **可逆**：`A⁻¹` 一步倒回去，连牛顿迭代都不用。

## 三个接口

  - `plan()`   一次 forward 只解一次 `A`，返回 `RingPlan`（含 `Wh` 与驱动矩阵）；
  - `scan(xs)` 整段闭式扫描（等价变换，误差 ~1e-6，比逐步快 4~10 倍）；
  - `step(h, x)` 单步（流式 / 逐帧用）。

参数**不归这个对象所有**：`P` / `Pm` / `Wx` / `b` 仍然注册在模型上（`state_dict` 的键不变），
这里只持有引用 + 全部数学。这样"解耦"和"不破坏已有权重"两件事同时成立。
"""
from __future__ import annotations

from dataclasses import dataclass
from typing import Callable

import torch

from fast_scan import linear_scan


@dataclass
class RingPlan:
    """一次 forward 的"已解好"的环：`A` 只解一次，`Wh`/驱动矩阵都从它派生。"""

    A: torch.Tensor          # (K,K) 正交
    Wh: torch.Tensor         # (K,K) 状态转移 = A[:, :2k] @ Pm
    W: torch.Tensor          # (d,K) 输入驱动 = Wx.weight.T @ A[:, 2k:].T
    b: torch.Tensor          # (K,)
    k: int

    def drive(self, x: torch.Tensor) -> torch.Tensor:
        """`(B,T,d)` → `(B,T,K)`，每帧的驱动（bias 已加好）。"""
        return x @ self.W + self.b

    def scan(self, xs: torch.Tensor) -> torch.Tensor:
        """整段状态（闭式扫描）。"""
        return linear_scan(self.Wh, xs)

    def step(self, h: torch.Tensor, x_t: torch.Tensor) -> torch.Tensor:
        """单步：`h` `(B,K)`、`x_t` `(B,d)` → 新 `h`。流式推理用这个。"""
        return h @ self.Wh.T + x_t @ self.W + self.b

    def export(self) -> dict:
        """部署导出：JS 侧只需要这三个矩阵（`A`/`Pm`/`Wx` 已经乘好）。"""
        return {"Wh": self.Wh.tolist(), "Wx": self.W.T.tolist(), "b": self.b.tolist()}


def recon_r2(Pm: torch.Tensor, v: torch.Tensor) -> torch.Tensor:
    """**还原得像不像**：`1 − ‖v−v̂‖² / Var(v)`，`v̂ = Pmᵀ(Pm Pmᵀ)⁺Pm v`（补零逆变换）。

    为什么需要这个而不是「保留了多少能量」（2026-12-09 实测）：

        「3.0 + 0.3·噪声」这种带平均值的数据，跳过 0 号频点时：
            保留能量 = 0.4%   **R² = −115**（完全没还原）
        含 0 号频点：
            保留能量 = 99.4%  **R² = +0.22**

    两者能差一个数量级 —— **能量高不代表像**。能量会被大分量（比如整条数据的平均值）
    主导，而「像不像」看的是整体方差解释了多少。

    Args:
        Pm: `(2k, K)` 取点矩阵（`dft_lowpass` 的输出）
        v:  `(..., K)` 原始数据
    """
    G = Pm @ Pm.T
    # Pm Pmᵀ 不是单位阵（含 DC 时有一个 0 对角元）⇒ 用伪逆
    Pinv = Pm.T @ torch.linalg.pinv(G)
    vhat = (v @ Pm.T) @ Pinv.T
    err = ((v - vhat) ** 2).sum(-1)
    var = v.var(-1, unbiased=False) * v.shape[-1]
    return 1.0 - err / var.clamp_min(1e-30)


class MemoryRing:
    """记忆环。参数由外部持有（见模块头），这里只有数学。

    ⚠️ **只存模块引用，不存张量引用**：`nn.Module.to()/.cuda()/.double()` 会**换掉**
    buffer/parameter 的对象（`self._buffers[k] = fn(buf)`），构造时抓下来的引用会变成
    旧设备/旧精度的死张量。所以每次 `plan()` 现取。
    """

    def __init__(self, owner, k: int, n2: int,
                 A_fn: Callable[[], torch.Tensor], free_h: bool = False):
        self.owner = owner
        self.k, self.n2 = int(k), int(n2)
        self._A = A_fn
        self.free_h = bool(free_h)

    @property
    def K(self) -> int:
        return int(self.owner.H)

    def plan(self) -> RingPlan:
        A = self._A()
        Wx, b = self.owner.Wx, self.owner.b
        if self.free_h:                       # 自由 H：整块 A 都给状态（调试/对照用）
            # 这条支路不用低通投影。原来无条件先取 `Pm_t()`，free_h 时白算一次
            # （pick="learned" 还要跑 cos/sin + QR），结果却被丢掉。
            return RingPlan(A=A, Wh=A, W=Wx.weight.T, b=b, k=self.k)
        Pm = self.owner.Pm_t()
        Wh = A[:, : 2 * self.k] @ Pm
        W = Wx.weight.T @ A[:, 2 * self.k:].T
        return RingPlan(A=A, Wh=Wh, W=W, b=b, k=self.k)

    # ---- 便捷入口（内部都会走 plan）----
    def scan(self, x: torch.Tensor) -> torch.Tensor:
        p = self.plan()
        return p.scan(p.drive(x))

    def step(self, h: torch.Tensor, x_t: torch.Tensor) -> torch.Tensor:
        return self.plan().step(h, x_t)
