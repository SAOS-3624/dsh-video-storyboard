#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""spec_model.py —— **手稿原样的 TRNN**：两条支路都 FFT + 取点，且取点/维度都可学。

## 与 `models.py` 里 `trnn` 的三处差别（都是往手稿靠）

| | `trnn`（上一轮） | `trnn_spec`（本文件） |
|---|---|---|
| **in 路** | `nn.Linear(d, 2n)` —— **没做 FFT** | **FFT + 取点**，与 m 路对称（手稿第一页） |
| **取点规则** | 固定低通（前 k 个频点） | **可学打分器 + top-M**（能量 / 可学 / 混合） |
| **降多少** | `n`、`k` 是硬编码超参 | **可学** `ρ`，实际保留 `M_eff = round(ρ·M_max)` |

`A`（正交方阵）、`2n+2k=K` 的维度闭环、"推理不读历史缓存"、"参数与 T 无关" 全部不动。

## in 路为什么需要滑窗

手稿第一页：`n⃗` 是 **N 维**外部输入，`将 n⃗ 视为 x 映射到 y 的函数，x⃗ 可选为
[1/N, 2/N, ..., N/N]^T`。而 `bench_seq` 的任务每帧只有 `d` 维（echo `d=2`、sine `d=1`、
逐帧稠密特征 `d=12`）—— **对 2 维向量做 FFT 没有语义**。

所以这里取**最近 `W` 帧拼成的窗口**作为 `n⃗`（长度 `N = W·d`），再 FFT。
这是因果的（只用过去），代价是模型要缓存 `W−1` 帧输入 —— **注意这与 m 路的
"状态缓存"不是一回事**：它是输入侧的固定长度滑窗，不随 T 增长，也不影响可逆性
（回溯时输入序列本来就要已知）。

`--in-win 1` 则退化成"直接对 d 维做 FFT"，只在 `d` 较大时有意义。

## 维度账

    out_dim_in + out_dim_m = K          ← 构造时定死，A 的形状永不变化
    M_eff_in  = round(ρ_in  · out_dim_in /2)     ← 可学
    M_eff_m   = round(ρ_m   · out_dim_m  /2)     ← 可学

未选中的槽位恒为 0（浪费但无害，`A` 的那些列只是被乘 0）。

## 侧信息（`score` 不是 `learned` 时）

`energy` / `hybrid` 档的取点依赖当帧信号 ⇒ 回溯时要查表。实测代价
`log2 C(|cand|, M)` = **4~15 bit/步**，可忽略。见 `trnn/spectral.py` 模块头 ①。
"""

from __future__ import annotations

import math
import os
import sys

import torch
import torch.nn as nn

sys.path.insert(0, os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))
from spectral import SpectralBranch                               # noqa: E402

from models import Readout, expm_to_A, random_skew                 # noqa: E402


class TRNN_Spec(nn.Module):
    """手稿原样：in 路与 m 路都 FFT + 可学取点，`A` 正交方阵，无激活。

    Args:
        d:        每帧输入维度
        H:        K（状态维），必须等于 `out_dim_in + out_dim_m`
        C:        输出类别数
        n2:       in 路槽位数（`2n`）。m 路自动拿 `H − n2`
        in_win:   in 路滑窗帧数 W。`N = W·d`，`W=1` ⇒ 直接对 d 维做 FFT
        score:    `energy` / `learned` / `hybrid`（传给两条支路）
        orth:     `expm`（能到本征值 −1）/ `cayley`
        out_hidden: 读出 MLP 隐层（0 = 纯线性，与其它档一致）
    """

    kind = "trnn_spec"

    def __init__(self, d: int, H: int, C: int, *, n2: int = 8, seed: int = 0,
                 in_win: int = 8, score: str = "learned", orth: str = "expm",
                 out_hidden: int = 0, zq: int = 0, rho_max_m: float = 0.5,
                 in_mode: str = "fft"):
        super().__init__()
        self.H, self.d, self.n2, self.in_win = int(H), int(d), int(n2), int(in_win)
        self.score, self.orth, self.in_mode = score, orth, in_mode
        if in_mode not in ("fft", "linear"):
            raise ValueError(f"in_mode 只能是 fft/linear，收到 {in_mode!r}")
        if H % 2:
            raise ValueError("K 必须是偶数")
        if n2 % 2 or n2 <= 0 or n2 >= H:
            raise ValueError(f"n2={n2} 必须是正偶数且 < K={H}")
        self.out_m = H - n2
        if self.out_m % 2:
            raise ValueError(f"K−2n={self.out_m} 必须是偶数")

        N = self.in_win * d
        if N % 2:
            N += 1                                  # FFT 长度取偶数
        self.N = N

        # ---- 两条支路：同构，都走 SpectralBranch ----
        # in 路两种模式（`probe/probe_in_fft.py` 实测）：
        #   `fft`    —— 手稿原样。对**采样信号**有收益（sine：M=1 就留 56.5%）；
        #               对 i.i.d. 随机数无收益（echo：只有 24.6%，谱是平的）。
        #   `linear` —— 上一轮的做法。逐帧向量（echo/parity 这类）该走这条。
        # **不是「用户想错了」，是这两类输入本质不同**：手稿第一页画的
        # 「n⃗ 视为 x 映射到 y 的函数，x 可选为 [1/N..N/N]」本身就假设输入是采样信号。
        self.br_in = (SpectralBranch(N, n2, score=score, name="in")
                      if in_mode == "fft" else None)
        if in_mode == "linear":
            self.Wx = nn.Linear(d, n2, bias=False)
        # 🔴 **m 路的 ρ 必须有上界**（`rho_max_m`）—— 这是「能量取点 × 正交不衰减」
        # 撞出来的洞，不是调参：
        #   `A` 正交 ⇒ 状态能量不衰减；`hybrid`/`energy` 打分**专挑能量最大的频点** ⇒
        #   状态里最肥的那部分永远被留下 ⇒ `‖h‖² = ‖M‖² + ‖I‖²` 每步只进不出 ⇒ 发散。
        #   实测 ρ_m=0.95（M_eff 27/28）时 ‖h‖ 0.86→15.85；ρ_m=0.5（14/28）时 1.08→5.83 收敛。
        # 上一轮 `trnn` 没炸，是因为它的 `P_m` **固定丢高频**，而 `A` 会把能量转到高频
        # 于是被丢掉了 —— 那是「低通」无意中提供的耗散口。能量取点把它弄丢了。
        # ⇒ ρ_m 的上界就是「必须留出多少耗散口」的旋钮，默认 0.5。
        self.rho_max_m = float(rho_max_m)
        self.br_m = SpectralBranch(H, self.out_m, score=score, name="m",
                                   rho_max=rho_max_m)
        with torch.no_grad():
            self.br_m.rho_raw.fill_(math.log(0.8 / 0.2))    # ⇒ ρ = 0.8·rho_max

        # ---- A：正交方阵（维度闭环靠 out_dim_in + out_dim_m = K）----
        self.P = nn.Parameter(random_skew(H, seed=seed))
        self.b = nn.Parameter(torch.zeros(H))

        # ---- 可选计算支路 Z（与 trnn_calc 同构，只读状态不回写）----
        self.zq = int(zq)
        if zq:
            self.Whz = nn.Linear(zq, zq, bias=False)
            self.Wsh = nn.Linear(H, zq, bias=True)
            self.out = Readout(H + zq, C, out_hidden)
        else:
            self.out = Readout(H, C, out_hidden)

    # ---- A ----
    def A_(self) -> torch.Tensor:
        W = self.P - self.P.T
        return torch.matrix_exp(W) if self.orth == "expm" else \
            torch.linalg.solve(torch.eye(self.H, dtype=W.dtype, device=W.device) + W,
                               torch.eye(self.H, dtype=W.dtype, device=W.device) - W)

    def rho_m(self) -> torch.Tensor:
        """m 路的预算 ρ，**带硬上界** `rho_max_m`（见 `__init__` 的说明）。"""
        return self.br_m.rho()

    # ---- in 路滑窗：(B,T,d) → (B,T,N)，前 W−1 帧左侧补零 ----
    def _windows(self, x: torch.Tensor) -> torch.Tensor:
        B, T, _ = x.shape
        if self.in_win == 1:
            w = x
        else:
            pad = torch.zeros(B, self.in_win - 1, self.d, device=x.device, dtype=x.dtype)
            w = torch.cat([pad, x], 1)                       # (B, T+W−1, d)
            w = w.unfold(1, self.in_win, 1)                  # (B, T, d, W)
            w = w.permute(0, 1, 3, 2).reshape(B, T, self.in_win * self.d)
        if w.shape[-1] < self.N:                             # 奇数长度补一位 0
            w = torch.nn.functional.pad(w, (0, self.N - w.shape[-1]))
        return w

    def forward(self, x: torch.Tensor, h0=None):
        B, T, _ = x.shape
        dev, dt = x.device, x.dtype
        h = torch.zeros(B, self.H, device=dev, dtype=dt) if h0 is None else h0
        A = self.A_()
        A1, A2 = A[:, : self.out_m], A[:, self.out_m:]        # (K,2k) / (K,2n)
        win = self._windows(x)                                # (B,T,N)
        hs, zs = [], []
        z = torch.zeros(B, self.zq, device=dev, dtype=dt) if self.zq else None
        for t in range(T):
            I = (self.br_in.encode(win[:, t]) if self.br_in is not None
                 else self.Wx(x[:, t]))                       # (B, 2n)
            M = self.br_m.encode(h)                            # (B, 2k)
            s = torch.cat([M, I], -1)                          # (B, K)
            h = s @ A.T + self.b
            if self.zq:
                z = torch.tanh(torch.addmm(self.Wsh(h), z, self.Whz.weight.T))
                zs.append(z)
            hs.append(h)
        hs = torch.stack(hs, 1)
        if self.zq:
            return self.out(torch.cat([hs, torch.stack(zs, 1)], -1)), hs
        return self.out(hs), hs

    # ---- 诊断 ----
    @torch.no_grad()
    def spec_stats(self, x: torch.Tensor) -> dict:
        """两条支路学到了什么：保留几个频点、选了哪些、留了多少能量。

        ⚠️ m 路的 `keep` 必须用**跑起来之后**的 `h` 取样。`h=0` 时分母为 0，`keep`
        恒为 0 —— 那是读数假象，不是「m 路什么都没留」（实测随机 `h` 的 keep 是 0.93）。
        """
        win = self._windows(x)
        # 先跑几步让 h 离开 0，再取样
        h = torch.zeros(x.shape[0], self.H, device=x.device, dtype=x.dtype)
        A = self.A_()
        for t in range(min(8, win.shape[1])):
            I = (self.br_in.encode(win[:, t]) if self.br_in is not None
                 else self.Wx(x[:, t]))
            s = torch.cat([self.br_m.encode(h), I], -1)
            h = s @ A.T + self.b
        return {
            "in_mode": self.in_mode,
            "in_M_eff": (self.br_in.budget()[1] if self.br_in is not None else 0),
            "in_M_max": (self.br_in.M_max if self.br_in is not None else 0),
            "m_M_eff": self.br_m.budget()[1], "m_M_max": self.br_m.M_max,
            "in_rho": (round(float(self.br_in.rho()), 4) if self.br_in is not None else 0.0),
            "m_rho": round(float(self.br_m.rho()), 4),
            "in_keep": (round(float(self.br_in.keep_ratio(win[:, -1]).mean()), 4)
                        if self.br_in is not None else 1.0),
            "m_keep": round(float(self.br_m.keep_ratio(h).mean()), 4),
            "in_S0": (self.br_in.selected(win[:, -1])[0].tolist()
                      if self.br_in is not None else []),
            "m_S0": self.br_m.selected(h)[0].tolist(),
            "in_beta": (round(float(torch.exp(self.br_in.log_beta)), 4)
                        if self.br_in is not None else 0.0),
            "m_beta": round(float(torch.exp(self.br_m.log_beta)), 4),
            "h_norm": round(float(h.norm(dim=-1).mean()), 4),
        }

    def n_params(self) -> int:
        return sum(p.numel() for p in self.parameters())
