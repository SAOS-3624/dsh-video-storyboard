#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""models.py —— 把 TRNN 写成一个**能直接和 RNN 对拍**的神经网络，外加三个基线。

## 一句话：TRNN 就是「W_h 被约束成 A∘P_m、且不带 tanh」的普通 RNN

把 TRNN 的两条支路展开：

    h_t = A · [ P_m h_{t-1} ;  P_in x_t ]          # 原式（K = 2k + 2n）
        = (A·P_m) h_{t-1} + (A·P_in) x_t           # 同一个式子，换个写法
        =       W_h h_{t-1} +     W_x x_t

**数学上逐位相等**，但这样写有三个好处：

1. 每步只有一次 `(B,K)@(K,K)`，和 vanilla RNN 的循环项**完全同构** ⇒ 控制变量对比时，
   唯一的差别就是「W_h 怎么来的」和「有没有激活」，不掺实现差异。
2. `W_h = A @ P_m` 是个 K×K 矩阵，可以算一次缓存（A 每次 forward 合成一次，代价可忽略）。
3. 于是对比变成一句人话：**「把循环矩阵锁成『正交旋转 × 固定低通』、再去掉 tanh」，值不值？**

## 五个变体（共用同一个读出）

| 名字 | 循环 | 循环矩阵 | 激活 | 想回答 |
|---|---|---|---|---|
| `rnn` | `tanh(Wx x + Wh h + b)` | 自由 | tanh | 基线 |
| `gru` / `lstm` | 门控 | 自由 | 门控 | 强基线 |
| `orth` | `tanh(Wx x + A h + b)` | **正交** | tanh | 「正交」本身值多少 |
| `trnn_tanh` | `tanh(Wx x + A P_m h + b)` | **正交×低通** | tanh | 「正交×低通」值多少 |
| `trnn` | `Wx x + A P_m h + b` | **正交×低通** | **无** | 再去掉激活值不值 |

`orth` 是把 TRNN 拆开的第一刀（正交但不低通），`trnn` vs `trnn_tanh` 是第二刀（要不要激活）。
**这两刀是这套实验的全部意义** —— 否则"TRNN 比 RNN 差"只是"线性模型比非线性模型差"。

## 关于 A：**只要求可逆，不要求正交**（2026-12-05 用户纠正）

原始需求只有一条：**A 可逆**（这样 `A⁻¹` 能把过去剥回来）。正交是上一个会话为了
"回溯不放大误差"自己加的手段 —— 因为正交 ⇒ `cond(A)≡1` ⇒ `‖A⁻¹‖=1`。

但它有代价，而且是实测出来的：**正交 A 的特征值全在单位圆上，一个都不衰减**，
所以模型学不到"遗忘"（`echo` k=32 上 `orth` 0.647 vs `trnn` 0.996 就是低通的功劳，
而 `rparity` 上 `orth` 0.51 vs `rnn` 1.00 是正交的代价）。见
`docs/TRNN-vs-RNN-实验-20261205.md` §4.3 / §5。

所以 A 改成 **`A = D · R`**：

    D = diag( exp(−λ·σ(s)) )   ← 每个方向一个衰减率，s 自由学
    R = 正交（Cayley 参数化）    ← 只负责"转"

- **可逆**：`det(A) = Π d_i · det(R)`，`d_i > 0` ⇒ 恒非零 ⇒ **A 永远可逆**，这就是原始要求。
- **衰减有硬上界**：`d_i ∈ [e^{−λ}, 1]` ⇒ `cond(A) ≤ e^λ`。
  于是 `‖A⁻¹‖ ≤ e^λ` —— 回溯误差最多放大 `e^λ` 倍，`λ` 就是"允许多少遗忘"的旋钮。
- **`λ = 0` 退化成纯正交**（`d ≡ 1`），逐位等于上一轮的 `trnn` / `orth`。

### D 的初值：**几何阶梯**，不是"全部等于 1"

第一版把 64 个 `d_i` 一律初始化成 0.788（λ=2），结果训练完还是 0.713~0.783 —— **谱没拉开**。
原因是 `log d = −λ·σ(s)` 在 `σ≈0` 附近梯度极小，模型推不动。

改成 **S4/HiPPO 那一族的做法：从一开就铺一条几何阶梯**

    d_i = exp( −λ · i/(K−1) ),   i = 0..K−1

⇒ K 个方向自带 K 个时间尺度，跨度正好 `λ`：λ=2 → 1~7 步、λ=4 → 1~55 步、λ=6 → 1~400 步。
于是 **`λ` 直接就是"这层状态能记多久"**，可以拿它做可验证的预测（见 `run_dr.py`）。
`dr_init=<float>` 可退回"全部相等"的旧初值做对照。

`λ` 扫三档：2 / 4 / 6（λ=0 就是纯正交，用旧 `trnn` 的结果当对照）。

## `trnn_iso`：**逐元素 + 单调单射**的非线性（2026-12-08，用户的方案）

用户手稿：`m_t --φ--> M'_t --> 输出`，`M'_t --FFT低通--> M_t` 回循环；
`φ` **逐元素**、**必须单射**（可逆的前提）、「一阶导恒正或恒负」。

实现（参数逐元素共享，只有 2~3 个）：

    φ(x) = α + a·x + b·s·tanh(x/s) + c·x²        s = 时间常数（弯曲尺度）
    α = R·tanh(d_raw)                  ← **零阶项**（手稿里的 α），|α| ≤ R，初值 0
    s = exp(clamp(log_s,−2,2)) ∈ [0.135, 7.4]  ← **时间常数**，初值 1（⇒ 退化成 tanh(x)）
    a = softplus(a_raw)                ∈ (0, ∞)      ← 导数有**正下界**的根
    b = a·0.25·tanh(b_raw)             ∈ (−a/4, a/4)，**初值严格 0**
    c = (a / 8R)·tanh(c_raw)           ← **硬夹住**：|c| ≤ a/(8R)

⇒ `φ'(x) = a + b·sech²(x/s) + 2c·x ≥ a − |b| − 2|c|·R ≥ a − a/4 − a/4 = a/2 > 0`
（只要 `|x| ≤ R`，默认 R=4）。

### 时间常数 s：写成 `b·s·tanh(x/s)`，**下界与 s 无关**

`d/dx [b·s·tanh(x/s)] = b·sech²(x/s)`，**s 在求导时被约掉了** ⇒ 导数下界仍是 `a/2`，
所以 s 可以随便学、不会破坏单射。s 的作用：**决定"在多大的 x 上开始弯"**。

第一版没有 s（等价 s=1），实测**加了 φ 和没加几乎一样**（echo 0.9953 vs 0.9948）。
原因很好懂：**状态经过低通投影后幅度只有 ~0.7，而 tanh 在 |x|<1 时几乎就是直线** ——
所以那个"非线性"从来没进过弯曲区，等于没加。**s 就是用来把它拉进弯曲区的旋钮。**

### 零阶项 α 为什么可以加、而且**必须**补

手稿写的是 `α + b·M + c·M² + d·M³`，**有 α**。第一版我漏了（只写了 `a·x + b·tanh + c·x²`）。
补它的理由和风险：

- **不影响单射**：平移不改导数，`φ'` 与 α 无关 ⇒ 单调、可逆都保住。
- **但会影响"稳不稳"**：α 是每轮都往状态里加的一个固定偏移，且它要经过低通投影再回循环。
  α 太大 ⇒ 状态整体挪出 `[-R, R]` ⇒ 导数下界失效 ⇒ 回溯放大。所以夹在 `|α| ≤ R`。
- **初值必须是 0**，否则"加了 α"会和"换了初始化"混在一起。

`α` 的作用是给单调函数一个**不对称的偏置**：`a·x + b·tanh(x)` 在 b≠0 时已不对称，
但 α 提供的是"平移"那种不对称 —— 让状态的工作点能离开 0 附近，去利用 tanh 某一侧的弯曲。

**b 为什么允许为负、而不写成 softplus**：`softplus(−8)≈3.4e-4`，初值就**不是**严格恒等
（实测 23 步累积出 1.4e-3 的偏差）；而把初值压到 −20 让梯度 2e-9 ⇒ b 永远学不动。
`b = a·0.25·tanh(b_raw)` 初值正好 **0**（⇒ φ(x)=x 严格成立），且 `∂b/∂b_raw = a/4 > 0` 能学。
代价是 b 可为负，所以 c 的夹子从 a/(4R) 收到 **a/(8R)**，下界仍是 a/2。

### 为什么要夹平方项

`c·x²` 的导数是 `2c·x`，在**负半轴是负的**。若 c 自由，`φ'` 会在 x→−∞ 时变负 ⇒
**单调性破 ⇒ 单射破 ⇒ 可逆破**。所以 c 不是自由参数，它的上界由 `a` 和定义域 R 决定。

### 为什么它比 tanh 好

tanh 在饱和区是**多对一**（3.1 与 3.2 映到几乎同一个数）⇒ 反推分不清 ⇒ **不可逆**。
`φ` 严格单调 ⇒ 反推唯一 ⇒ **整条链的可逆性保住**（`φ⁻¹` 用牛顿迭代，单调保证收敛）。

### 初值是恒等

`a_raw = log(e−1)`（⇒ a=1）、`b_raw = −8`（⇒ b≈3e-7）、`c_raw = 0` ⇒ **`φ(x) ≈ x`**，
所以 `trnn_iso` 在初始化时**逐位等于**同参数的纯线性模型（单测钉住），它是**纯增量**。

## 保留原架构到什么程度

- `P_m` **是固定的酉 DFT 低通矩阵**（取 k 个内部频点、re_im 展开成 2k 维、排除端点），
  **不学、不占参数** —— 这是"频域先验"的唯一残留。已数值验证 `P_m P_mᵀ = I` ⇒ ‖P_m‖=1
  ⇒ ‖W_h‖ ≤ 1 ⇒ 无激活也不会炸。
- `A` 是 K×K 正交阵，Cayley 参数化（`P → W=P−Pᵀ → A=(I+W)⁻¹(I−W)`），cond ≡ 1，只学上三角。
- `P_in`（`2n` 维输入编码）**改成可学习线性层**：通用任务的输入不是"沿某轴采样的信号"，
  对 d 维向量做 FFT 没有语义（逐帧特征不是采样信号，低通只会抹掉信息）。
  ⚠️ 这是对原架构**唯一的实质改动**。方向是**放宽**（原版 `2n` 是硬容量约束），
  所以它只会让 TRNN 更强，不会放水给基线。
- `2n + 2k = K` 的维度账照旧：`P_in` 出 2n、`P_m` 出 2k、拼起来正好 K。
"""
from __future__ import annotations

import math
from typing import Optional

import torch
import torch.nn as nn

from fast_scan import FAST as _FAST, linear_scan, z_scan
from ring import MemoryRing


# --------------------------------------------------------------------------- #
# P_m：固定的酉 DFT 低通（re_im 口径），与 cell.py 的 lowpass 逐位对应
# --------------------------------------------------------------------------- #
def dft_lowpass(K: int, k: int, exclude_endpoints: bool = True,
                scale: float = math.sqrt(2.0), include_dc: bool = True) -> torch.Tensor:
    """返回 **(2k, K)** 的实矩阵，作用 `R^K → R^{2k}`：`v ↦ [Re c_S ; Im c_S]`，c = rfft(v)/√K。

    ## `scale=√2` 是必须的（这是本轮挖出来的一个真问题）

    `cell.py` 的 `lowpass` 直接返回 `[Re c; Im c]`。但**实信号**的单边谱里，内部频点
    的 `|c|²` 在 Parseval 恒等式里要算**两份**，所以按 re_im 拼出来的向量，范数只有
    原信号的 `1/√2`。于是 `‖P_m‖ = 1/√2`、`‖W_h‖ ≤ 1/√2` —— **每一步都被固定衰减 30%，
    跟 K 无关**。实测（K=32/64/128、2n=4/8）：记忆半衰步数全是 **3 步**。

    把 `P_m` 乘 √2 之后，`P_m P_mᵀ = I`（在保留子空间上是等距），`‖W_h‖ = 1`，
    记忆半衰步数变成 **19 / 46 / 62 / 95**（K=32/64(2n=8)/64(2n=4)/128），
    **跟着 K/(2n) 走** —— 这才是"正交 ⇒ 不放大也不缩小，衰减只来自投影"本来的样子。

    ⇒ 默认 `scale=√2`（按设计意图）；`scale=1.0` 保留 `cell.py` 原口径，用来做那一列对照。

    ## `include_dc=True`（2026-12-09 修正，默认开）

    第一版写「跳过 0 与 K/2，否则 rank 掉、回溯锁死」。**实测这句话过度了**：

        | K=32, 2k=12 | rank | σ_min | 代价 |
        |---|---|---|---|
        | 跳过 0 号 | 12/12 | 1.0 | — |
        | 含 0 号   | **11/12** | 0（那两行里有一行恒 0） | **只掉 1** |

    `Im c_0 ≡ 0` ⇒ 那两行线性相关 ⇒ rank 少 1；但**那一列恒为 0 ⇒ `A` 的对应列只是被乘 0
    ⇒ 对 A 无害**。收益是巨大的：带直流/均值的数据，跳过 0 号**完全还原不出来**
    （实测 R² = **−115**），含进来变 **+0.22**。

    ⇒ 默认 `include_dc=True`。K/2（Nyquist）收益小，仍然跳过。
    - Re/Im 对 v 都是线性的 ⇒ 整个 lowpass 可以烘成一个实矩阵，**不是近似**。
    - 行是标准正交的（|f_b| 每元素 1/√K、K 个元素）⇒ `P_m P_mᵀ = I`、‖P_m‖ = 1。
    """
    rl = K // 2 + 1
    lo = 0 if include_dc else 1
    hi = (rl - 1) if exclude_endpoints else rl        # 默认跳过 K/2
    bins = list(range(lo, hi))[:k]
    if len(bins) != k:
        raise ValueError(f"K={K} 只有 {len(bins)} 个可用内部频点，要 {k} 个")
    n = torch.arange(K, dtype=torch.float64)
    rows = []
    for b in bins:
        # ⚠️ `scale=√2` 是补偿「内部频点在 Parseval 里算两份」的。
        # **0 号（DC）与 K/2 没有共轭配对、只算一份 ⇒ 不能乘 √2**，
        # 否则那一行范数变成 √2、`Pm Pmᵀ` 的那个对角元变成 2 ⇒ 直流方向被放大两倍。
        sc = 1.0 if (b == 0 or b == K // 2) else scale
        f = torch.exp(-2j * math.pi * b * n / K) / math.sqrt(K) * sc
        rows.append(f.real.float())
        rows.append(f.imag.float())
    P = torch.stack(rows, dim=0)                          # (2k, K)
    return P


def _fft_pick(d: int, n2: int, include_dc: bool = True) -> torch.Tensor:
    """输入那一路的谱取点矩阵 `(n2, d)`：`x (d) → [Re c_S ; Im c_S] (n2)`。

    ## 为什么要它（2026-12-10 用户指出的普适性问题）

    第一版结论「输入那一路做傅里叶变换没用」是**只看了 14 维特征**得出的。
    但 14 维是当前这个任务的偶然 —— 以后可能是语言模型的上百维嵌入、动捕通道、
    传感器阵列，**输入本身就是一段采样信号**，那时候取点才有意义。

    实测（`probe/probe_select_v2.py`，10 族 × 维度 16~256）：
    维度越高，谱取点的价值越大；L≥64 时结构族基本都能到上限 95% 以上。

    `d` 太小（放不下 `n2/2` 个频点）时退化成「补零到够用」，由调用方决定是否用 linear。
    """
    nb = n2 // 2
    lo = 0 if include_dc else 1
    hi = d // 2
    if hi - lo < nb:
        raise ValueError(f"d={d} 放不下 {nb} 个频点（可用 {max(0, hi - lo)} 个）")
    n = torch.arange(d, dtype=torch.float64)
    rows = []
    for j, b in enumerate(range(lo, lo + nb)):
        sc = 1.0 if (b == 0 or b == d // 2) else math.sqrt(2.0)
        f = torch.exp(-2j * math.pi * b * n / d) / math.sqrt(d) * sc
        rows.append(f.real.float())
        rows.append(f.imag.float())
    return torch.stack(rows, 0)[:n2]


# --------------------------------------------------------------------------- #
# 正交参数化：Cayley（与 constraints.py / torch_cell.py 同一套）
# --------------------------------------------------------------------------- #
def skew_to_A(P: torch.Tensor) -> torch.Tensor:
    W = P - P.T
    I = torch.eye(P.shape[0], dtype=P.dtype, device=P.device)
    return torch.linalg.solve(I + W, I - W)


def expm_to_A(P: torch.Tensor) -> torch.Tensor:
    """`A = expm(P − Pᵀ)`。也是正交（`expm` 把反对称映到 SO(n)`），但**能到达本征值 −1**。

    为什么需要这一档：README 硬事实 ② 写着「Cayley 覆盖不到本征值 −1」。
    而 running parity 需要的正是**一次翻转**（`h ← 1 − h`），对应本征值 −1。
    所以 `orth`（Cayley）在 parity 上只有 0.51 —— 这可能是**参数化**的锅，不是正交的锅。
    `matrix_exp` 能到 −1，于是可以保住"正交 ⇒ cond≡1 ⇒ 记忆"的同时做翻转。
    """
    W = P - P.T
    return torch.matrix_exp(W)


def random_skew(K: int, scale: float = 0.6, seed: int = 0) -> torch.Tensor:
    g = torch.Generator().manual_seed(seed)
    U = torch.randn(K, K, generator=g) * scale
    return torch.triu(U - U.T, diagonal=1)


# --------------------------------------------------------------------------- #
# 读出：**所有模型共用**，不许哪个多一层 MLP
# --------------------------------------------------------------------------- #
class Readout(nn.Module):
    """读出。`hidden=0` 是纯线性（之前所有实验都用它）；`hidden>0` 加一层 tanh + 线性。

    ⚠️ 之前 `trnn` 的 parity 是 0.502 —— **那是因为"线性循环 + 线性读出"整体就是线性映射**，
    parity（异或）不是线性可分的。这不等于"A 没存住信息"。要分开这两件事，必须给读出加非线性。
    """

    def __init__(self, H: int, C: int, hidden: int = 0):
        super().__init__()
        self.fc = (nn.Sequential(nn.Linear(H, hidden), nn.Tanh(), nn.Linear(hidden, C))
                   if hidden else nn.Linear(H, C))

    def forward(self, h: torch.Tensor) -> torch.Tensor:
        return self.fc(h)


# --------------------------------------------------------------------------- #
# 基线
# --------------------------------------------------------------------------- #
class VanillaRNN(nn.Module):
    kind = "rnn"

    def __init__(self, d: int, H: int, C: int, hidden: int = 0):
        super().__init__()
        self.H = H
        self.Wx = nn.Linear(d, H, bias=True)
        self.Wh = nn.Linear(H, H, bias=False)
        self.out = Readout(H, C, hidden)

    def forward(self, x, h0=None):
        B, T, _ = x.shape
        h = torch.zeros(B, self.H, device=x.device) if h0 is None else h0
        xs = self.Wx(x)                                  # (B,T,H)，含 bias
        WhT = self.Wh.weight.T.contiguous()
        hs = []
        for xt in xs.unbind(1):                          # list+stack 比 hs[:,t]= 快 2×
            h = torch.tanh(torch.addmm(xt, h, WhT))
            hs.append(h)
        hs = torch.stack(hs, 1)
        return self.out(hs), hs

    def n_params(self) -> int:
        return sum(p.numel() for p in self.parameters())


class GatedRNN(nn.Module):
    """GRU / LSTM，用 torch 内置（比自己手写稳，也是所有人认的强基线）。"""

    def __init__(self, d: int, H: int, C: int, kind: str = "gru", hidden: int = 0):
        super().__init__()
        self.kind, self.H = kind, H
        cls = nn.GRU if kind == "gru" else nn.LSTM
        self.rnn = cls(d, H, batch_first=True)
        self.out = Readout(H, C, hidden)

    def forward(self, x, h0=None):
        hs, _ = self.rnn(x)
        return self.out(hs), hs

    def n_params(self) -> int:
        return sum(p.numel() for p in self.parameters())


# --------------------------------------------------------------------------- #
# TRNN 家族
# --------------------------------------------------------------------------- #
class TRNNBase(nn.Module):
    """`h_t = act( W_x x_t + W_h h_{t-1} + b )`。

    `free_h=True`  ⇒ `W_h = A`（自由正交，= `orth`）
    `free_h=False` ⇒ `W_h = A[:, :2k] @ P_m`（TRNN 的约束）
    `act='none'`   ⇒ 线性核（TRNN 原样）
    """

    def __init__(self, d: int, H: int, C: int, *, n2: int = 8, free_h: bool = False,
                 act: str = "none", seed: int = 0, pm_scale: float = math.sqrt(2.0),
                 dr_lam: float = 0.0, dr_init: float | None = None,
                 orth_param: str = "cayley", gain: bool = False,
                 iso_sq: bool = True, iso_R: float = 4.0, out_hidden: int = 0,
                 out_periodic: int = 0, pick: str = "learned",
                 in_mode: str = "fft", include_dc: bool = True,
                 skew_param: bool = False):
        super().__init__()
        self.H, self.d, self.n2 = H, d, n2
        # ---- 取点规则（2026-12-10 用户拍板：默认学）----
        #   "lowpass" 旧行为：固定取前 k 个内部频点
        #   "learned" 新默认：**起点 f0 + 间隔 Δ 两个可学标量**，取 `f0 + i·Δ`
        # 依据（`probe/probe_select_v2.py`，10 族 × 5 维 × 512 样本）：
        #   固定低通 R² = 0.669、每族学一套 R² = 0.787（+11.9 点）、
        #   上限（每帧单挑）= 0.851 ⇒ 学一套能吃到上限的 90.4%，且不要侧信息。
        #   「等间隔参数化」≈「自由学」（0.793 vs 0.787）⇒ 用两个参数学就够。
        if pick not in ("lowpass", "learned"):
            raise ValueError(f"pick 只能是 lowpass/learned，收到 {pick!r}")
        if in_mode not in ("linear", "fft"):
            raise ValueError(f"in_mode 只能是 linear/fft，收到 {in_mode!r}")
        # 🔴 **d 太小时谱取点没有语义**（合成任务的 d 只有 1~2，放不下 n2/2 个频点）。
        # 这里**自动退回线性输入**，而不是报错 —— 否则默认 `in_mode="fft"` 会让
        # 所有 `d<4` 的任务（copy/adding/sine/parity/echo 全部）**构造即失败**。
        # 这也正是 `_fft_pick` 文档里写的设计意图（"通用任务用可学习线性输入"）。
        self.in_mode_requested = in_mode
        if in_mode == "fft" and d // 2 - (0 if include_dc else 1) < n2 // 2:
            in_mode = "linear"
        self.pick, self.in_mode, self.include_dc = pick, in_mode, bool(include_dc)
        self.free_h, self.act_name = free_h, act
        self.dr_lam = float(dr_lam)
        if orth_param not in ("cayley", "expm"):
            raise ValueError(orth_param)
        self.orth_param = orth_param
        # 可学标量增益：`h = tanh( g · (Wx x + W_h h) )`，g = exp(log_gain)，初值 g=1。
        # 为什么需要它：正交 ⇒ 不能放大 ⇒ tanh 永远进不了饱和区 ⇒ 做不出"双稳态锁存器"
        # （parity 要的就是锁存）。给一个自由增益，模型自己决定要不要放大。
        # g=1 时乘 1.0 是精确的 ⇒ 不影响任何旧模型的逐位结果。
        self.log_gain = nn.Parameter(torch.zeros(())) if gain else None
        # 逐元素单调单射 φ（见文件头「trnn_iso」一节）
        self.iso_sq, self.iso_R = bool(iso_sq), float(iso_R)
        if act == "iso":
            self.a_raw = nn.Parameter(torch.tensor(math.log(math.e - 1.0)))  # softplus→1
            self.b_raw = nn.Parameter(torch.zeros(()))                       # ⇒ b=0
            self.c_raw = nn.Parameter(torch.zeros(())) if iso_sq else None
            self.d_raw = nn.Parameter(torch.zeros(()))                  # 零阶 α，初值 0
            self.log_s = nn.Parameter(torch.zeros(()))                  # 时间常数 s，初值 1
        else:
            self.a_raw = self.b_raw = self.c_raw = self.d_raw = self.log_s = None
        if H % 2:
            raise ValueError("H（=K）必须是偶数：2n+2k=K 要分块")
        self.k = (H - n2) // 2
        if 2 * self.k + n2 != H:
            raise ValueError(f"2n+2k={n2 + 2 * self.k} != K={H}")
        _kmax = H // 2 if include_dc else H // 2 - 1
        if not (1 <= self.k <= _kmax):
            raise ValueError(f"k={self.k} 越界（要 ≤ {_kmax}）")

        self.register_buffer(
            "Pm", dft_lowpass(H, self.k, scale=pm_scale, include_dc=include_dc))  # (2k, K)
        # 可学取点：起点 f0 与间隔 Δ。**用小数频点**（`exp(-2πi·b·n/K)` 对实数 b 也成立）
        # 就不需要 round ⇒ 全可导；再用 QR 把行重新正交化，保住 `Pm Pmᵀ = I`
        # （这是 `‖W_h‖ = 1`、记忆不衰减的前提）。
        if pick == "learned":
            _lo = 0.0 if include_dc else 1.0
            self.pick_f0 = nn.Parameter(torch.tensor(float(_lo)))
            self.pick_d = nn.Parameter(torch.tensor(1.0))
        else:
            self.pick_f0 = self.pick_d = None
        # 输入那一路的谱取点矩阵（`in_mode="fft"`）。形状 (n2, d)：
        #   x_t (d 维) --取 n2/2 个频点--> [Re;Im] (n2 维)
        if in_mode == "fft":
            self.register_buffer("Pin", _fft_pick(d, n2, include_dc=include_dc))
        else:
            self.register_buffer("Pin", torch.zeros(0), persistent=False)
        # ---- A 的参数化：正交只用 P 的**反对称部分**（W = P − Pᵀ）⇒ P 的对称一半梯度恒为 0。
        # `skew_param=True` 只存上三角 H(H−1)/2 个（存一半的值、_W() 里乘 2，
        # 保证初值与一步 Adam 的 |ΔW| 都与旧写法逐位相同），省下 H(H+1)/2 个死参数。
        # 默认 False ⇒ **行为完全不变**；换参数化会改 state_dict（多 P_tri、P 变 buffer）。
        _P0 = random_skew(H, seed=seed)
        self.skew_param = bool(skew_param) and orth_param in ("cayley", "expm")
        if self.skew_param:
            _ii, _jj = torch.triu_indices(H, H, offset=1)
            self.register_buffer("_tri_i", _ii, persistent=False)
            self.register_buffer("_tri_j", _jj, persistent=False)
            self.P_tri = nn.Parameter(_P0[_ii, _jj].clone() * 0.5)
            self.register_buffer("P", _P0.clone())                  # 占位，旧键名仍可加载
        else:
            self.P = nn.Parameter(_P0)                              # Cayley / expm 参数（R 的）
            self.P_tri = None
        # D 的对数衰减参数。λ=0 时不建，保持"纯正交"逐位不变。
        # 默认初值 = **几何阶梯**（S4/HiPPO 那一族的做法）：d_i = exp(−λ·i/(K−1))，
        # 一开始就带上 K 个时间尺度，跨度恰好是 λ。全部相等的初值会被 σ 的饱和卡住（实测过）。
        if dr_lam > 0:
            if dr_init is None:
                p_ = (torch.arange(H, dtype=torch.float32) / (H - 1)).clamp(1e-3, 1 - 1e-3)
                s0 = torch.log(p_ / (1 - p_))                      # logit ⇒ σ(s0)=p_
            else:
                s0 = torch.full((H,), float(dr_init))
            self.s = nn.Parameter(s0)
        else:
            self.s = None
        self.Wx = nn.Linear(d, n2 if not free_h else H, bias=False)
        if in_mode == "fft" and not free_h:
            # 谱取点：直接把 `Wx.weight` 设成 DFT 取点矩阵并**冻住**
            # （键名不变 ⇒ 导出格式/旧 checkpoint 都不受影响）
            with torch.no_grad():
                self.Wx.weight.copy_(self.Pin)
            self.Wx.weight.requires_grad_(False)
        self.b = nn.Parameter(torch.zeros(H))
        self.out = Readout(H, C, out_hidden)
        # 记忆环单独成模块（`ring.py`）：换环只改这里，别处不用动。
        # 参数仍注册在模型上 ⇒ state_dict 的键不变，旧权重照常能加载。
        self.ring = MemoryRing(self, self.k, n2, self.A_, free_h=free_h)

    # ---- 逐元素单调单射 φ ----
    def _ab(self):
        a = torch.nn.functional.softplus(self.a_raw)
        b = a * 0.25 * torch.tanh(self.b_raw)         # ∈ (−a/4, a/4)，初值 0
        return a, b

    def _c(self, a: torch.Tensor):
        return ((a / (8.0 * self.iso_R)) * torch.tanh(self.c_raw)
                if self.c_raw is not None else None)  # |c| ≤ a/(8R)

    def _alpha(self):
        return self.iso_R * torch.tanh(self.d_raw)     # |α| ≤ R，初值 0

    def _s(self):
        return torch.exp(self.log_s.clamp(-2.0, 2.0))  # 时间常数，初值 1

    def _phi(self, x: torch.Tensor) -> torch.Tensor:
        a, b = self._ab()
        sc = self._s()
        y = self._alpha() + a * x + b * sc * torch.tanh(x / sc)
        c = self._c(a)
        if c is not None:
            y = y + c * (x * x)
        return y

    def _phi_grad(self, x: torch.Tensor) -> torch.Tensor:
        a, b = self._ab()
        g = a + b * (1.0 - torch.tanh(x / self._s()) ** 2)
        c = self._c(a)
        if c is not None:
            g = g + 2.0 * c * x
        return g

    @torch.no_grad()
    def phi_inv(self, y: torch.Tensor, iters: int = 25) -> torch.Tensor:
        """`φ⁻¹`：牛顿迭代。单调 ⇒ 收敛；这是"可逆"能被验证的那一半。"""
        x = y.clone()
        for _ in range(iters):
            x = x - (self._phi(x) - y) / self._phi_grad(x)
        return x

    def phi_stats(self) -> dict:
        if self.a_raw is None:            # act='none' ⇒ 没有 φ，别去摸它
            return {}
        with torch.no_grad():
            a, b = self._ab()
            a, b = float(a), float(b)
            cc = self._c(torch.tensor(a))
            c = float(cc) if cc is not None else 0.0
            g = self._phi_grad(torch.linspace(-self.iso_R, self.iso_R, 257,
                                              device=self.a_raw.device))
            return {"alpha": round(float(self._alpha()), 4),
                    "s": round(float(self._s()), 4),
                    "a": round(a, 4), "b": round(b, 4), "c": round(c, 5),
                    "grad_min": round(float(g.min()), 5),
                    "grad_max": round(float(g.max()), 4)}

    # ---- 循环矩阵 ----
    def _W(self) -> torch.Tensor:
        """`A` 参数化用的反对称矩阵 `W`。`skew_param` 时由上三角现搭（×2），否则 `P − Pᵀ`。"""
        if self.P_tri is None:
            return self.P - self.P.T
        W = torch.zeros(self.H, self.H, dtype=self.P_tri.dtype, device=self.P_tri.device)
        W = W.index_put((self._tri_i, self._tri_j), self.P_tri)
        return 2.0 * (W - W.T)

    def A_(self) -> torch.Tensor:
        """`A = D · R`（行缩放）。`λ=0` 时 `s is None` ⇒ 直接返回 R，与正交版逐位一致。"""
        W = self._W()
        if self.orth_param == "cayley":
            I = torch.eye(W.shape[0], dtype=W.dtype, device=W.device)
            R = torch.linalg.solve(I + W, I - W)
        else:
            R = torch.matrix_exp(W)
        if self.s is None:
            return R
        d = torch.exp(-self.dr_lam * torch.sigmoid(self.s))        # (K,) ∈ [e^−λ, 1]
        return d.unsqueeze(1) * R                                  # 第 i 行乘 d_i

    def Pm_t(self) -> torch.Tensor:
        """当前生效的取点矩阵 `(2k, K)`。`pick="lowpass"` 时就是那个固定 buffer。"""
        if self.pick == "lowpass":
            return self.Pm
        # 缓存：`cos/sin + QR` 每次 forward 重算要 ~3× 时间（实测 78s → 208s）。
        # 用参数的 `_version` 做键 —— 优化器 in-place 更新会推进它，所以不会读到旧值。
        key = (self.pick_f0._version, self.pick_d._version,
               self.pick_f0.device, self.pick_f0.dtype)
        if getattr(self, "_pm_key", None) == key and getattr(self, "_pm_val", None) is not None:
            return self._pm_val
        K, k = self.H, self.k
        hi = K // 2 - 1.0

        def ste_clamp(x, lo, hh):
            """值被夹住、**梯度恒过**。

            🔴 不能用裸 `clamp`：`f0` 初值 0.0 正好是下界、`Δ` 初值 1.0 也正好是下界，
            而 `clamp` 在边界上把梯度**归零** ⇒ 实测两个参数的 grad 精确为 0、
            而同层 `P` 有 grad 16，看起来像"梯度断了"，其实是初值贴着边界。
            """
            return x + (x.clamp(lo, hh) - x).detach()

        f0 = ste_clamp(self.pick_f0, 0.0, hi)
        d = ste_clamp(self.pick_d, 1.0, max(1.0, hi))
        bins = ste_clamp(f0 + d * torch.arange(k, dtype=f0.dtype, device=f0.device),
                         0.0, hi)
        n = torch.arange(K, dtype=f0.dtype, device=f0.device)
        # 小数频点的 DFT 行；DC 那一行不乘 √2（没有共轭配对）。
        # 🔴 **必须用实数 cos/sin，不要走复数 exp**：`torch.exp` 在复数上配
        #    `.to(complex64)` + `.real/.imag` 这条链，反向会**静默给出全零梯度**
        #    （实测 f0/Δ 的 grad 精确为 0，而同层的 P 有 grad 16 —— 排查了很久）。
        #    实数写法没有这个问题。
        # 一次算完所有频点：`ang (k,K) = bins[:,None] * w[None,:]`
        # 🔴 **不要按频点循环**：56 个小核逐个启动要 ~24 ms（纯 launch 开销），
        #    向量化后只剩 2 个核。这是 `Pm_t` 从 24 ms 掉到 <1 ms 的关键。
        w = (2.0 * math.pi / K) * n                       # (K,)
        ang = bins.unsqueeze(-1) * w.unsqueeze(0)         # (k, K)
        sc = torch.full((k,), math.sqrt(2.0), dtype=f0.dtype, device=f0.device)
        if self.include_dc:
            sc[0] = 1.0                                   # DC 没有共轭配对，不乘 √2
        sc = (sc / math.sqrt(K)).unsqueeze(-1)            # (k,1)
        c = torch.cos(ang) * sc                           # (k,K) Re
        s_ = -torch.sin(ang) * sc                         # (k,K) Im
        P = torch.stack([c, s_], dim=1).reshape(2 * k, K)   # 交错成 [Re0;Im0;Re1;Im1;…]
        # 重新正交化，保证 `Pm Pmᵀ = I`（`‖W_h‖ = 1` 的前提）。
        # ⚠️ 含 DC 时第 1 行（Im c_0）恒为 0 ⇒ 不能把这一行也丢进 QR，
        #    否则 QR 会给它配一个**任意方向**，等于凭空多出一个投影方向。
        #    做法：只对非零行做 QR，零行原样放回去。
        # 🔴 **不要在这里逐行判断"是不是零行"**：写成
        #    `[i for i in range(n) if float(P[i].abs().sum()) > 0]` 会对 GPU 做 **n 次同步**，
        #    实测把一次 `Pm_t` 拖到 **50.8 ms**（整步训练 58 → 150 ms，慢 2.6×）。
        #    哪一行恒零是**确定的**：含 DC 时第 1 行（Im c_0）恒 0 ⇒ 直接硬编码。
        keep = [i for i in range(P.shape[0]) if not (self.include_dc and i == 1)]
        Q, _ = torch.linalg.qr(P[keep].T)            # (K, len(keep))
        out = P.new_zeros(P.shape)
        out[keep] = Q.T
        out = out.contiguous()
        self._pm_key, self._pm_val = key, out
        return out

    def Wh(self) -> torch.Tensor:
        A = self.A_()
        if self.free_h:
            return A                                               # (K,K)
        return A[:, : 2 * self.k] @ self.Pm_t()                        # (K,K)

    @torch.no_grad()
    def spectrum(self) -> dict:
        """诊断：衰减谱 + 条件数 + 回溯放大率。**只观测，不进计算图。**"""
        A = self.A_()
        d = (torch.exp(-self.dr_lam * torch.sigmoid(self.s)) if self.s is not None
             else torch.ones(self.H, device=A.device))
        sv = torch.linalg.svdvals(A)
        return {"d_min": float(d.min()), "d_max": float(d.max()),
                "d_mean": float(d.mean()),
                "cond_A": float(sv.max() / sv.min()),
                "inv_gain": float(1.0 / sv.min()),          # ‖A⁻¹‖ = 回溯误差放大上界
                "orth_err": float((A @ A.T - torch.eye(self.H, device=A.device)).abs().max()),
                "gain": float(torch.exp(self.log_gain)) if self.log_gain is not None else 1.0}

    def forward(self, x, h0=None):
        B, T, _ = x.shape
        h = torch.zeros(B, self.H, device=x.device) if h0 is None else h0
        plan = self.ring.plan()                                 # 每次 forward 只解一次 A
        Wh = plan.Wh
        xs = plan.drive(x)                                      # (B,T,H)，bias 先加好
        tanh = self.act_name == "tanh"
        act_iso = self.act_name == "iso"
        g = torch.exp(self.log_gain) if self.log_gain is not None else None
        if _FAST and not tanh and not act_iso and g is None and h0 is None:
            # 纯线性核（trnn / trnn_expm / trnn_dr(act=none)）⇒ 分块闭式扫描
            hs = plan.scan(xs)
            return self.out(hs), hs
        WhT = Wh.T.contiguous()                              # 只有逐步路径用得到
        hs = []
        for xt in xs.unbind(1):                              # list+stack 比 hs[:,t]= 快 2×
            z = torch.addmm(xt, h, WhT)                      # xt + h @ WhT
            if g is not None:
                z = z * g
            if tanh:
                h = torch.tanh(z)
            elif act_iso:
                h = self._phi(z)
            else:
                h = z
            hs.append(h)
        hs = torch.stack(hs, 1)
        return self.out(hs), hs

    def n_params(self) -> int:
        return sum(p.numel() for p in self.parameters())


class TRNN(TRNNBase):
    """原样 TRNN：线性核 + 正交 A + 固定低通。"""
    kind = "trnn"

    def __init__(self, d, H, C, *, n2=8, seed=0, pm_scale=math.sqrt(2.0), out_hidden=0,
                 **kw):
        super().__init__(d, H, C, n2=n2, free_h=False, act="none", seed=seed,
                         pm_scale=pm_scale, out_hidden=out_hidden, **kw)


class TRNNTanh(TRNNBase):
    kind = "trnn_tanh"

    def __init__(self, d, H, C, *, n2=8, seed=0, pm_scale=math.sqrt(2.0), out_hidden=0):
        super().__init__(d, H, C, n2=n2, free_h=False, act="tanh", seed=seed,
                         pm_scale=pm_scale, out_hidden=out_hidden)


class TRNN_Gain(TRNNBase):
    """正交 × 低通 + tanh + **可学增益**。用来验证"正交做不了 parity 是因为不能放大"。"""
    kind = "trnn_gain"

    def __init__(self, d, H, C, *, n2=8, seed=0, pm_scale=math.sqrt(2.0), gain=True,
                 out_hidden=0, **kw):
        super().__init__(d, H, C, n2=n2, free_h=False, act="tanh", seed=seed,
                         pm_scale=pm_scale, gain=gain, out_hidden=out_hidden, **kw)


class OrthGain(TRNNBase):
    kind = "orth_gain"

    def __init__(self, d, H, C, *, n2=8, seed=0, pm_scale=math.sqrt(2.0), gain=True,
                 out_hidden=0, **kw):
        super().__init__(d, H, C, n2=n2, free_h=True, act="tanh", seed=seed,
                         pm_scale=pm_scale, gain=gain, out_hidden=out_hidden, **kw)


class TRNN_Expm(TRNNBase):
    """`A = expm(P−Pᵀ)`：**正交、cond≡1**，但参数化能覆盖本征值 −1（Cayley 到不了）。"""
    kind = "trnn_expm"

    def __init__(self, d, H, C, *, n2=8, seed=0, pm_scale=math.sqrt(2.0), act="none",
                 out_hidden=0):
        super().__init__(d, H, C, n2=n2, free_h=False, act=act, seed=seed,
                         pm_scale=pm_scale, orth_param="expm", out_hidden=out_hidden)


class TRNN_Iso(TRNNBase):
    """原架构 + **逐元素单调单射** φ（`a·x + b·tanh + c·x²`，A 用 expm）。"""
    kind = "trnn_iso"

    def __init__(self, d, H, C, *, n2=8, seed=0, pm_scale=math.sqrt(2.0),
                 iso_sq=False, iso_R=4.0, out_hidden=0):
        super().__init__(d, H, C, n2=n2, free_h=False, act="iso", seed=seed,
                         pm_scale=pm_scale, orth_param="expm",
                         iso_sq=iso_sq, iso_R=iso_R, out_hidden=out_hidden)


class TRNN_Iso2(TRNN_Iso):
    """同上，但**带平方项**（c 被夹在 a/(4R) 以内 ⇒ 导数仍有下界）。"""
    kind = "trnn_iso2"

    def __init__(self, d, H, C, *, n2=8, seed=0, pm_scale=math.sqrt(2.0), iso_R=4.0,
                 out_hidden=0):
        super().__init__(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale,
                         iso_sq=True, iso_R=iso_R, out_hidden=out_hidden)


class TRNN_DR(TRNNBase):
    """**A = D·R**：可逆，但允许学出衰减谱。`dr_lam` 是"允许多少遗忘"。"""
    kind = "trnn_dr"

    def __init__(self, d, H, C, *, n2=8, seed=0, pm_scale=math.sqrt(2.0),
                 dr_lam=2.0, dr_init=None, act="none", out_hidden=0):
        super().__init__(d, H, C, n2=n2, free_h=False, act=act, seed=seed,
                         pm_scale=pm_scale, dr_lam=dr_lam, dr_init=dr_init,
                         out_hidden=out_hidden)


class OrthRNN(TRNNBase):
    """消融：只留「正交」，去掉「低通投影」。用来分离 TRNN 的两半。"""
    kind = "orth"

    def __init__(self, d, H, C, *, n2=8, seed=0, pm_scale=math.sqrt(2.0), out_hidden=0):
        super().__init__(d, H, C, n2=n2, free_h=True, act="tanh", seed=seed,
                         pm_scale=pm_scale, out_hidden=out_hidden)


class TRNN_Dual(TRNNBase):
    """定稿 `trnn_iso` 的 M 通道**一行不改**，另开一条「计算通道 Z」（q×q 低秩 + tanh，只读输入）。

    结构（2026-12-08 用户方案，见 `docs/想法-把状态翻转融进低通-20261208.md` §5.5）：

        M 通道（可逆）：h_t = φ( A[:, :2k]·Pm·h_{t-1} + A[:, 2k:]·e_t + b )   与 trnn_iso 逐位同
        计算通道（可丢）：z_t = tanh( R_z·z_{t-1} + U·x_t )                     R_z = L Lᵀ，秩 ≤ z_rank
        单向耦合：      e_t = W_x·x_t + V·z_t                                Z 只当输入，不回写状态
        读出：          [h_t ; z_t]

    **为什么必须是 Z→I 单向**：Z 只由 (x, z) 驱动 ⇒ 它是 x 的因果函数 ⇒ 倒带时前向重算即可，
    Z 根本不需要逆（所以它多对一、低秩、tanh 饱和全都无所谓）。Z 一旦读状态，那部分不可逆就真的丢了。

    资源（K=64, q=8, 秩 4, d=2）：A 仍是 4096，Z 只加 q·r + d·q + q·2n = 32+16+16 = 64 个数/步，
    相对 4096 是 +1.6%；读出多 q×C 个参数。
    """

    kind = "trnn_dual"

    def __init__(self, d, H, C, *, n2=8, seed=0, pm_scale=math.sqrt(2.0), out_hidden=0,
                 z_q: int = 8, z_rank: int = 4, iso_sq=False, iso_R=4.0,
                 **kw):
        super().__init__(d, H, C, n2=n2, free_h=False, act="iso", seed=seed,
                         pm_scale=pm_scale, orth_param="expm", iso_sq=iso_sq,
                         iso_R=iso_R, out_hidden=out_hidden, **kw)
        self.z_q, self.z_rank = int(z_q), int(z_rank)
        self.Lz = nn.Parameter(torch.randn(self.z_q, self.z_rank, generator=None) * 0.5
                               / math.sqrt(self.z_rank))
        self.Uz = nn.Linear(d, self.z_q, bias=False)
        self.Vz = nn.Linear(self.z_q, n2, bias=False)
        self.z_gain = nn.Parameter(torch.zeros(()))            # exp(·) 初值 1
        self.out = Readout(H + self.z_q, C, out_hidden)         # 读出能看到两条通道

    def Rz(self) -> torch.Tensor:
        return self.Lz @ self.Lz.T                              # (q,q)，秩 ≤ z_rank

    def forward(self, x, h0=None):
        B, T, _ = x.shape
        h = torch.zeros(B, self.H, device=x.device) if h0 is None else h0
        z = torch.zeros(B, self.z_q, device=x.device)
        A = self.A_()
        Wh = A[:, : self.k * 2] @ self.Pm_t()
        WhT = Wh.T.contiguous()
        w_x = self.Wx.weight.T @ A[:, self.k * 2:].T            # (d,K)
        w_z = self.Vz.weight.T @ A[:, self.k * 2:].T            # (q,K)
        RzT = self.Rz().T.contiguous()
        g = torch.exp(self.z_gain)
        xs = x @ w_x + self.b
        ud = self.Uz(x)                                         # (B,T,q)
        hs = []
        for xt, ut in zip(xs.unbind(1), ud.unbind(1)):
            z = torch.tanh(g * (torch.addmm(ut, z, RzT)))        # 计算通道（可多对一）
            h = self._phi(torch.addmm(xt, h, WhT) + z @ w_z)     # 记忆通道（可逆）
            hs.append(torch.cat([h, z], -1))
        hs = torch.stack(hs, 1)
        return self.out(hs), hs


class TRNN_Calc(TRNNBase):
    """**记忆环就是手稿那条 A 环（纯线性，φ 已删）** + 一条独立的计算支路 Z。

        ┌ 记忆环（= 手稿，逐位可对照 `trnn_expm`）
        │   Ī_t      = W_x · in⃗_t                     (2n)
        │   M⃗_{t-1}  = P_m · m⃗_{t-1}                   (2k)
        │   m⃗_t      = A · [ M⃗_{t-1} ; Ī_t ]           (K)   A 正交满秩 ⇒ 精确可逆
        └ 计算支路 Z（A 不认识它，它也不回写 A）
            z⃗_t = tanh( W_hz·z⃗_{t-1} + W_sh·m⃗_t + b_z )     q 维，W_hz 自由 q×q

    **为什么给 Z 喂 `m⃗_t` 就等于喂「m_{t-1} 和 in」**：
        `m⃗_t = A·[M⃗_{t-1}; Ī_t]`，而 A 可逆 ⇒ `m⃗_t` 与 `[M⃗_{t-1}; Ī_t]` 是一一对应的同一份信息
        （只差一个固定线性变换，Z 的输入层会把这点差别吸收掉）。所以 Z 拿到了完整的记忆内容 +
        当前输入，**而且不用多做一次 Pm 乘法**（`m⃗_t` 本来就要算）。

    可逆性：记忆环只读 `in⃗`（不回读 Z），所以 Z 爱读什么读什么 —— 倒带记忆环不需要 Z。
    φ 已删（2026-12-08 用户拍板）：非线性归 Z，记忆环回到纯线性。
    """

    kind = "trnn_calc"

    def __init__(self, d, H, C, *, n2=8, seed=0, pm_scale=math.sqrt(2.0), out_hidden=0,
                 z_q: int = 16, iso_sq=False, iso_R=4.0, use_phi: bool = False,
                 bidir: bool = False, ring_mode: str = "trnn", **kw):
        super().__init__(d, H, C, n2=n2, free_h=False,
                         act=("iso" if use_phi else "none"), seed=seed,
                         pm_scale=pm_scale, orth_param="expm", iso_sq=iso_sq,
                         iso_R=iso_R, out_hidden=out_hidden, **kw)
        self.z_q = int(z_q)
        self.bidir = bool(bidir)
        # ---- 记忆环消融开关（2026-12-09）----
        #   "trnn"        手稿原样：W_h = A[:, :2k]·Pm（正交 × 固定取点）
        #   "no_rec"      去掉状态反馈：m_t = A[:, 2k:]·I_t + b（环只剩输入通路）
        #   "free_orth"   取点可学：Pm 换成可学行正交投影（同形状，测「固定取点」值不值）
        #   "free_linear" 去正交：W_h 直接是一个可学 K×K（测「正交」值不值）
        self.ring_mode = ring_mode
        if ring_mode == "free_orth":
            g = torch.Generator().manual_seed(seed + 991)
            Q, _ = torch.linalg.qr(torch.randn(H, H, generator=g))
            self.Pm_learn = nn.Parameter(Q[:, : self.k * 2].T.contiguous())
        if ring_mode == "free_linear":
            self.Wh_free = nn.Parameter(torch.eye(H) * 0.9)
        self.Whz = nn.Linear(self.z_q, self.z_q, bias=False)   # Z 自己的循环（与 VanillaRNN 同款初始化）
        self.Wsh = nn.Linear(H, self.z_q, bias=True)           # Z ← 记忆环状态（含 M_{t-1} 与 Ī_t）
        self.out = Readout((H + self.z_q) * (2 if self.bidir else 1), C, out_hidden)

    def ring_matrix(self, A=None) -> torch.Tensor:
        """`(K,K)` 状态转移矩阵 —— 消融就换这一个东西。"""
        A = self.A_() if A is None else A
        if self.ring_mode == "trnn":
            return A[:, : self.k * 2] @ self.Pm_t()
        if self.ring_mode == "no_rec":
            return torch.zeros_like(A)                  # 无状态反馈
        if self.ring_mode == "free_orth":
            return A[:, : self.k * 2] @ self.Pm_learn
        if self.ring_mode == "free_linear":
            return self.Wh_free
        raise ValueError(self.ring_mode)

    def _hid(self, v):
        """记忆环的激活：`act='none'` 时就是恒等（纯线性，可精确倒带）。"""
        return v if self.act_name == "none" else self._phi(v)

    def _pass(self, xs, A=None):
        """跑一遍（记忆环 + Z），返回逐时刻 [h ; z]。`xs` 已含 A 的输入块与 bias。

        `A` 可以由调用方传进来（`matrix_exp` 不便宜，`forward` 已经算过一次）。
        """
        if not (_FAST and self.act_name == "none"):
            return self._pass_ref(xs, A)
        # 快路径（见 fast_scan.py）：
        #   记忆环是纯线性 ⇒ 分块闭式扫描（240 次 matmul → 15 次 + 2 次 einsum）
        #   Z 有 tanh、没有闭式 ⇒ 整段抓成一张 CUDA graph（launch 开销归零）
        # 两者都只改"怎么算"，不改"算什么"。
        if A is None:
            A = self.A_()
        h = linear_scan(self.ring_matrix(A), xs)                    # (B,T,K)
        pre = h @ self.Wsh.weight.T.contiguous()                   # (B,T,q)，bias 留在 Z 循环里
        z = z_scan(pre, self.Whz.weight.T.contiguous(), self.Wsh.bias)
        return torch.cat([h, z], -1)

    def _pass_ref(self, xs, A=None):
        """逐步实现（`TRNN_FAST=0` 或 `use_phi=True` 时走这里）。"""
        B = xs.shape[0]
        h = torch.zeros(B, self.H, device=xs.device)
        z = torch.zeros(B, self.z_q, device=xs.device)
        if A is None:
            A = self.A_()
        WhT = self.ring_matrix(A).T.contiguous()
        WhzT = self.Whz.weight.T.contiguous()
        WshT = self.Wsh.weight.T.contiguous()
        bz = self.Wsh.bias
        hs = []
        for xt in xs.unbind(1):
            h = self._hid(torch.addmm(xt, h, WhT))             # 记忆环（线性、可逆）
            z = torch.tanh(torch.addmm(bz, z, WhzT) + h @ WshT)  # 计算支路：读状态 + 自己的 z
            hs.append(torch.cat([h, z], -1))
        return torch.stack(hs, 1)

    def forward(self, x, h0=None):
        A = self.A_()
        w_x = self.Wx.weight.T @ A[:, self.k * 2:].T
        xs = x @ w_x + self.b
        if not self.bidir:
            fwd = self._pass(xs, A)
            return self.out(fwd), fwd
        # **同一套 A 倒着再跑一遍** —— 记忆环可逆 ⇒ 零额外参数拿到"未来"上下文。
        # 两遍**合批**跑一次：每个样本互相独立（addmm / einsum 都是逐行的），
        # 所以与分开跑等价；但 Z 的 CUDA graph 每步只 replay 一次 ——
        # `make_graphed_callables` 的静态缓冲区不能被同一条计算图里的两个节点共用。
        B = xs.shape[0]
        both = self._pass(torch.cat([xs, torch.flip(xs, dims=[1])], 0), A)
        fwd, bwd = both[:B], torch.flip(both[B:], dims=[1])
        hs = torch.cat([fwd, bwd], -1)
        return self.out(hs), hs

    # ----------------------------------------------------------------------- #
    # 单步接口：解码时**只喂新 token**，环形与 Z 的状态自己带着走
    # ----------------------------------------------------------------------- #
    def init_state(self, B: int = 1, device=None):
        """`(h, z)` 的零初态。`h` 在环里，`z` 在计算支路里 —— 这两个就是全部"上下文"。"""
        device = device if device is not None else self.Pm.device
        return (torch.zeros(B, self.H, device=device),
                torch.zeros(B, self.z_q, device=device))

    def step(self, x, state=None, A=None):
        """`x:(B,d)` **原始输入**（还没过 `W_x`）→ `(logits (B,C), (h, z))`。

        与 `forward` 逐位等价（`bench_lm/test_decode.py` 验），但只算一步：
        解码变成 **O(1)/token**，不用把旧 token 再喂一遍。

        为什么原来做不到：`forward` 收 `h0` 但**没用它**（`_pass` 里从零起跑），
        所以模型此前是"无状态"的 —— 每个窗口都从零开始跑。
        """
        A = self.A_() if A is None else A
        if state is None:
            state = self.init_state(x.shape[0], x.device)
        h, z = state
        xs = x @ (self.Wx.weight.T @ A[:, self.k * 2:].T) + self.b
        h = self._hid(torch.addmm(xs, h, self.ring_matrix(A).T.contiguous()))
        z = torch.tanh(torch.addmm(self.Wsh.bias, z, self.Whz.weight.T.contiguous())
                       + h @ self.Wsh.weight.T.contiguous())
        return self.out(torch.cat([h, z], -1)), (h, z)


class TRNN_CalcG(TRNN_Calc):
    """同上，但计算支路加一个更新门（最小 GRU）：

        g_t = σ(W_gz·z_{t-1} + W_gh·m⃗_t)
        n_t = tanh(W_hz·z_{t-1} + W_sh·m⃗_t)
        z_t = (1−g_t)⊙z_{t-1} + g_t⊙n_t

    `g⊙n` 就是"乘法"：让状态能被输入**乘**掉（按位取反/锁存靠它）。记忆环仍然一字未改。
    """

    kind = "trnn_calc_g"

    def __init__(self, d, H, C, *, n2=8, seed=0, pm_scale=math.sqrt(2.0), out_hidden=0,
                 z_q: int = 16, iso_sq=False, iso_R=4.0):
        super().__init__(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale,
                         out_hidden=out_hidden, z_q=z_q, iso_sq=iso_sq, iso_R=iso_R)
        self.Wgz = nn.Linear(self.z_q, self.z_q, bias=False)
        self.Wgh = nn.Linear(H, self.z_q, bias=True)

    def forward(self, x, h0=None):
        B, T, _ = x.shape
        h = torch.zeros(B, self.H, device=x.device) if h0 is None else h0
        z = torch.zeros(B, self.z_q, device=x.device)
        plan = self.ring.plan()
        xs = plan.drive(x)
        WhT = plan.Wh.T.contiguous()
        WhzT = self.Whz.weight.T.contiguous()
        WgzT = self.Wgz.weight.T.contiguous()
        WshT = self.Wsh.weight.T.contiguous()
        WghT = self.Wgh.weight.T.contiguous()
        bz, bg = self.Wsh.bias, self.Wgh.bias
        hs = []
        for xt in xs.unbind(1):
            h = self._hid(torch.addmm(xt, h, WhT))
            g = torch.sigmoid(torch.addmm(bg, z, WgzT) + h @ WghT)
            n = torch.tanh(torch.addmm(bz, z, WhzT) + h @ WshT)
            z = (1.0 - g) * z + g * n
            hs.append(torch.cat([h, z], -1))
        return self.out(torch.stack(hs, 1)), torch.stack(hs, 1)


class TRNN_Calc64(TRNN_Calc):
    """同 `trnn_calc`，Z 取 q=64（=K）—— 看"计算量"这一维饱和没有。"""
    kind = "trnn_calc64"

    def __init__(self, d, H, C, *, n2=8, seed=0, pm_scale=math.sqrt(2.0), out_hidden=0,
                 iso_sq=False, iso_R=4.0):
        super().__init__(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale, out_hidden=out_hidden,
                         z_q=64, iso_sq=iso_sq, iso_R=iso_R)


class TRNN_Calc32(TRNN_Calc):
    """同 `trnn_calc`，只是 Z 宽一倍（q=32）—— 留给"计算量够不够"这一维做对照。"""
    kind = "trnn_calc32"

    def __init__(self, d, H, C, *, n2=8, seed=0, pm_scale=math.sqrt(2.0), out_hidden=0,
                 iso_sq=False, iso_R=4.0, bidir: bool = False, ring_mode: str = "trnn",
                 **kw):
        super().__init__(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale, out_hidden=out_hidden,
                         z_q=32, iso_sq=iso_sq, iso_R=iso_R, bidir=bidir,
                         ring_mode=ring_mode, **kw)


def _generic_z_loop(step, pres, z0, params=()):
    """逐步跑完 Z（eager）。`pres` 是 `(B,T,d)`，`params` 是与时刻无关的权重。"""
    zs = []
    z = z0
    for t in range(pres[0].shape[1]):
        z = step(z, *[p[:, t] for p in pres], *params)
        zs.append(z)
    return torch.stack(zs, 1)


def _liquid_step(z, tau, cand):
    """`z_t = a·z_{t-1} + (1−a)·cand`，`a = exp(−1/τ)`。（图抓取要求纯张量运算）

    `tau` 与 `cand` 都是**预先算好的整条序列**（`(B,T,q)`），循环里只剩逐点运算。
    """
    a = torch.exp(-1.0 / tau)
    return a * z + (1.0 - a) * cand


def _gate_step(z, gm, raw, WhzT, WgZT):
    """门控单步。`WhzT`/`WgZT` 是**图输入**（不是闭包常量）。

        g_t   = σ( W_g·[m_t ; z_{t-1}] )          ← `gm` 是 W_g 的 m 那一半
        cand  = tanh( W_hz·z_{t-1} + W_sh·m_t )   ← `raw` 是 W_sh·m_t（未 tanh）
        z_t   = (1−g_t)·z_{t-1} + g_t·cand

    🔴 第一版把 `WhzT` 当闭包常量、`cand` 直接传 `tanh(W_sh m)` —— **丢了 `W_hz·z` 那一项**，
    实测快路径与逐步参考路径差 **0.414**，而且 `Whz` 拿不到梯度。
    """
    g = torch.sigmoid(gm + z @ WgZT)
    cand = torch.tanh(raw + z @ WhzT)
    return (1.0 - g) * z + g * cand


class TRNN_CalcGate(TRNN_Calc):
    """记忆环**一行不改**，只把计算支路 Z 换成**门控**版本。

    ## 旧 Z vs 门控 Z

        旧（`trnn_calc32`）:  z_t = tanh( W_hz·z_{t-1} + W_sh·m_t )      ← 整体覆盖
        新（本档）:          g_t = σ( W_g·[m_t ; z_{t-1}] )              ← **写入门**
                            z_t = (1−g_t)·z_{t-1} + g_t·tanh( W_hz·z_{t-1} + W_sh·m_t )

    为什么门可能有用：旧 Z 每步都被**整体覆盖**，慢变化的信息只能靠 `W_hz` 学出来，
    而 `W_hz` 与输入无关（时不变）。门让"这一步要不要更新"**由输入决定** ——
    这正是 CfC/LNN 比普通 RNN 强的那部分结构（liquid time-constant）。
    纪录片（慢、切点稀疏）与快剪（快、切点密集）可以用同一个模型、不同的门开合度。

    ## 为什么这不会破坏可逆性

    记忆环只读 `in⃗`，**不回读 Z**。`g_t` 只出现在 Z 自己的更新里 ⇒ 倒带记忆环
    完全不需要 Z，也不需要门。这条边界（环单向、Z 可丢）与 `trnn_calc` 完全一致。

    ## 门也能吃"液体时间常数"

    `liquid=True` 时门写成 CfC 那族的**闭式解**形状（`A = e^{−Δt/τ}`，`τ` 由输入给）：

        τ_t = softplus(W_τ·m_t)              ← 这条素材这一步的"时间常数"
        a_t = exp(−1/τ_t)                    ← 保留比例（Δt=1 步）
        z_t = a_t·z_{t-1} + (1−a_t)·tanh(W_sh·m_t)

    与门控版的区别：门控是**两个独立通路竞争**，liquid 是**一个连续衰减率**。
    两者都只动 Z。
    """

    kind = "trnn_calc_gate"

    def __init__(self, d, H, C, *, n2=8, seed=0, pm_scale=math.sqrt(2.0), out_hidden=0,
                 z_q: int = 32, bidir: bool = False, liquid: bool = False, **kw):
        super().__init__(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale,
                         out_hidden=out_hidden, z_q=z_q, bidir=bidir, **kw)
        self.liquid = bool(liquid)
        if self.liquid:
            self.Wtau = nn.Linear(H, self.z_q, bias=True)      # 时间常数只读 m_t
        else:
            self.Wg = nn.Linear(H + self.z_q, self.z_q, bias=True)

    def _zstep(self, m, z):
        """一步 Z 更新（门控 / liquid 二选一）。`m (B,K)`、`z (B,q)` → 新 z。"""
        if self.liquid:
            tau = torch.nn.functional.softplus(self.Wtau(m)) + 1e-3    # (B,q) > 0
            a = torch.exp(-1.0 / tau)                                   # 保留比例 ∈(0,1)
            cand = torch.tanh(self.Wsh(m))
            return a * z + (1.0 - a) * cand
        g = torch.sigmoid(self.Wg(torch.cat([m, z], -1)))
        cand = torch.tanh(self.Whz(z) + self.Wsh(m))
        return (1.0 - g) * z + g * cand

    def _pass(self, xs, A=None):
        """🔴 **必须绕开快路径**。

        父类 `_pass` 在 `_FAST` 且无激活时会走 `fast_scan.z_scan`，而 `z_scan` 里写死了
        旧 Z 的公式（`tanh(addmm(bz, z, WhzT) + pre)`）。第一版没覆盖 `_pass`，
        于是 `_zstep`（门控 / liquid）从来没被调用 —— 实测四档模型的数字与
        `trnn_calc32` **一模一样**（96.67/76.10、96.62/72.67），就是这条导致的。

        记忆环仍然走 `linear_scan`（闭式扫描，一行没改），**只有 Z 逐步**。
        """
        if not _FAST or self.act_name != "none":
            return self._pass_ref(xs, A)
        if A is None:
            A = self.A_()
        h = linear_scan(self.ring_matrix(A), xs)     # 记忆环（走 ring_matrix ⇒ 消融开关也生效）
        z0 = torch.zeros(xs.shape[0], self.z_q, device=xs.device, dtype=xs.dtype)
        K = h.shape[-1]
        if self.liquid:
            # liquid：每步只读 m ⇒ 预先把 τ 和候选算成两条 (B,T,q)，循环里只剩逐点运算
            pres = (torch.nn.functional.softplus(self.Wtau(h)) + 1e-3,
                    torch.tanh(self.Wsh(h)))
            params, step = (), _liquid_step
        else:
            # 门控：g 依赖 [m ; z] ⇒ m 那一半预先算好；**权重走 params（图输入）**
            pres = (torch.nn.functional.linear(h, self.Wg.weight[:, :K], self.Wg.bias),
                    self.Wsh(h))                       # raw，留给 step 里 tanh
            params = (self.Whz.weight.T.contiguous(),
                      self.Wg.weight[:, K:].T.contiguous())
            step = _gate_step
        # 🔴 **门控 / liquid 支路一律走 eager，不抓 CUDA graph。**
        # 原因：`make_graphed_callables` 反复 forward+backward 会报
        # "backward through the graph a second time"；而且抓图在 `no_grad` 下
        # 也时成时败（同一份代码两次跑，一次 cache 1 条一次 0 条），
        # 失败是**静默退回**，很容易以为"在走图其实没走"。
        # 主线用的旧 Z（`z_scan`）不受影响 —— 它的权重是显式输入，一直是对的。
        z = _generic_z_loop(step, pres, z0, params)
        return torch.cat([h, z], -1)

    def _pass_ref(self, xs, A=None):
        """逐步实现（形状与父类逐位一致，只把 Z 的更新换成 `_zstep`）。"""
        B = xs.shape[0]
        h = torch.zeros(B, self.H, device=xs.device)
        z = torch.zeros(B, self.z_q, device=xs.device)
        if A is None:
            A = self.A_()
        WhT = (A[:, : self.k * 2] @ self.Pm_t()).T.contiguous()
        hs = []
        for xt in xs.unbind(1):
            h = self._hid(torch.addmm(xt, h, WhT))       # 记忆环（线性、可逆，一行未改）
            z = self._zstep(h, z)                        # 计算支路：门控 / liquid
            hs.append(torch.cat([h, z], -1))
        return torch.stack(hs, 1)


class TRNN_DualPhase(TRNN_Dual):
    """同上，但 Z 换成**输入门控的相位累加器**（专门给「翻转」用的那一档）。

        z_t = R(Θ_t)·z_{t-1}      Θ_t = W_θ·x_t（每对 2 维一个角）

    这就是手稿里 Cayley 到不了的那个本征值 −1：位是 1 时转 π（翻转），是 0 时不动（id）。
    parity 需要一个"累计到几个 1"再 mod 2 的算子 —— 相位正好是它：`sign(z_1)` 就是 parity。
    纯旋转 ⇒ 不衰减、不放大 ⇒ 记忆无穷长，且它自己仍然可逆（不跟 M 通道抢可逆性）。
    """

    kind = "trnn_dual_phase"

    def __init__(self, d, H, C, *, n2=8, seed=0, pm_scale=math.sqrt(2.0), out_hidden=0,
                 z_pairs: int = 1, iso_sq=False, iso_R=4.0, theta_init: float = 0.0):
        super().__init__(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale, out_hidden=out_hidden,
                         z_q=2 * int(z_pairs), z_rank=2 * int(z_pairs), iso_sq=iso_sq,
                         iso_R=iso_R)
        self.z_pairs = int(z_pairs)
        self.W_theta = nn.Linear(d, self.z_pairs, bias=False)
        if theta_init:
            with torch.no_grad():
                self.W_theta.weight.normal_(0.0, theta_init)
        else:
            nn.init.zeros_(self.W_theta.weight)   # 初相位 0：起步是纯恒等
        self.z0 = nn.Parameter(torch.tensor([1.0, 0.0] * self.z_pairs))   # 初相位 0、模 1

    def forward(self, x, h0=None):
        B, T, _ = x.shape
        h = torch.zeros(B, self.H, device=x.device) if h0 is None else h0
        z = self.z0.expand(B, self.z_q).contiguous()
        A = self.A_()
        WhT = (A[:, : self.k * 2] @ self.Pm_t()).T.contiguous()
        w_x = self.Wx.weight.T @ A[:, self.k * 2:].T
        w_z = self.Vz.weight.T @ A[:, self.k * 2:].T
        xs = x @ w_x + self.b
        th = self.W_theta(x)                                     # (B,T,m)
        c, s = torch.cos(th), torch.sin(th)
        hs = []
        for xt, ct, st in zip(xs.unbind(1), c.unbind(1), s.unbind(1)):
            z1, z2 = z[:, 0::2], z[:, 1::2]
            z = torch.stack([z1 * ct - z2 * st, z1 * st + z2 * ct], -1).reshape(B, self.z_q)
            h = self._phi(torch.addmm(xt, h, WhT) + z @ w_z)
            hs.append(torch.cat([h, z], -1))
        return self.out(torch.stack(hs, 1)), torch.stack(hs, 1)


class BiGated(nn.Module):
    """双向 LSTM / GRU 参照：让基线也拿到"未来"上下文，否则对我们不公平。

    `nn.LSTM(bidirectional=True)` 是把一套权重正反各用一次（PyTorch 本来就有两套方向参数），
    所以参数是单向版的 ~2 倍；TRNN 那边是**同一套 A 原样再跑一遍，参数 +0**。
    """

    def __init__(self, d, H, C, *, kind: str = "lstm", seed: int = 0, out_hidden: int = 0,
                 **_):
        super().__init__()
        torch.manual_seed(seed)
        self.kind = kind
        self.H = H
        cls = nn.GRU if kind == "gru" else nn.LSTM
        self.rnn = cls(d, H, batch_first=True, bidirectional=True)
        self.out = Readout(2 * H, C, out_hidden)

    def forward(self, x, h0=None):
        hs, _ = self.rnn(x)
        return self.out(hs), hs

    def n_params(self) -> int:
        return sum(p.numel() for p in self.parameters())


class CfCModel(nn.Module):
    """**LNN 参照组**：CfC（Closed-form Continuous-time，`ncps.torch.CfC`）。

    LNN（液态神经网络）家族的基线，参数与读出和别的模型走同一套 `Readout`，
    用来回答"我们的记忆环 + 计算支路，比一个成熟门控循环强在哪、弱在哪"。

    `ncps` 是懒加载的：没装就只在选 `cfc` 时报错，别的不受影响。
    """

    kind = "cfc"

    def __init__(self, d, H, C, *, units: int = 32, seed: int = 0, out_hidden: int = 0,
                 **_):
        super().__init__()
        from ncps.torch import CfC                                  # 懒加载
        torch.manual_seed(seed)
        self.units = int(units)
        self.cell = CfC(d, self.units, batch_first=True, return_sequences=True)
        self.out = Readout(self.units, C, out_hidden)

    def forward(self, x, h0=None):
        o, _ = self.cell(x)
        return self.out(o), o

    def n_params(self) -> int:
        return sum(p.numel() for p in self.parameters())


# --------------------------------------------------------------------------- #
def build(kind: str, d: int, H: int, C: int, seed: int = 0, n2: int = 8,
          pm_scale: float = math.sqrt(2.0), dr_lam: float = 2.0,
          out_hidden: int = 0) -> nn.Module:
    kind = kind.lower()
    if kind == "rnn":
        torch.manual_seed(seed)
        return VanillaRNN(d, H, C, hidden=out_hidden)
    if kind in ("gru", "lstm"):
        torch.manual_seed(seed)
        return GatedRNN(d, H, C, kind=kind, hidden=out_hidden)
    if kind == "orth":
        return OrthRNN(d, H, C, n2=n2, seed=seed, out_hidden=out_hidden)
    if kind == "trnn":
        return TRNN(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale, out_hidden=out_hidden)
    if kind == "trnn_legacy":
        return TRNN(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale, out_hidden=out_hidden,
                       **dict(pick="lowpass", in_mode="linear", include_dc=False))
    if kind == "trnn_tanh":
        return TRNNTanh(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale, out_hidden=out_hidden)
    if kind == "trnn_dr":
        return TRNN_DR(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale, dr_lam=dr_lam,
                       out_hidden=out_hidden)
    if kind == "trnn_iso":
        return TRNN_Iso(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale, out_hidden=out_hidden)
    if kind == "trnn_iso2":
        return TRNN_Iso2(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale, out_hidden=out_hidden)
    if kind == "trnn_gain":
        return TRNN_Gain(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale,
                         out_hidden=out_hidden)
    if kind == "orth_gain":
        return OrthGain(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale,
                        out_hidden=out_hidden)
    if kind == "trnn_expm":
        return TRNN_Expm(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale, out_hidden=out_hidden)
    if kind == "trnn_expm_tanh":
        return TRNN_Expm(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale, act="tanh")
    if kind == "trnn_dual":
        return TRNN_Dual(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale, out_hidden=out_hidden)
    if kind == "trnn_calc":
        return TRNN_Calc(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale, out_hidden=out_hidden)
    if kind == "bi_lstm":
        return BiGated(d, H, C, kind="lstm", seed=seed, out_hidden=out_hidden)
    if kind == "bi_gru":
        return BiGated(d, H, C, kind="gru", seed=seed, out_hidden=out_hidden)
    if kind == "trnn_calc32_abl_norec":
        return TRNN_Calc32(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale,
                           out_hidden=out_hidden, ring_mode="no_rec")
    if kind == "trnn_calc32_abl_freepm":
        return TRNN_Calc32(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale,
                           out_hidden=out_hidden, ring_mode="free_orth")
    if kind == "trnn_calc32_abl_freelin":
        return TRNN_Calc32(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale,
                           out_hidden=out_hidden, ring_mode="free_linear")
    if kind == "trnn_calc_gate":
        return TRNN_CalcGate(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale,
                             out_hidden=out_hidden, z_q=32)
    if kind == "trnn_calc_gate_liq":
        return TRNN_CalcGate(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale,
                             out_hidden=out_hidden, z_q=32, liquid=True)
    if kind == "trnn_calc_gate_bi":
        return TRNN_CalcGate(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale,
                             out_hidden=out_hidden, z_q=32, bidir=True)
    if kind == "trnn_calc_gate_liq_bi":
        return TRNN_CalcGate(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale,
                             out_hidden=out_hidden, z_q=32, liquid=True, bidir=True)
    if kind == "trnn_calc32_bi":
        return TRNN_Calc32(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale,
                           out_hidden=out_hidden, bidir=True)
    if kind == "cfc":
        return CfCModel(d, H, C, seed=seed, out_hidden=out_hidden, units=32)
    if kind == "cfc64":
        return CfCModel(d, H, C, seed=seed, out_hidden=out_hidden, units=64)
    if kind == "cfc16":
        return CfCModel(d, H, C, seed=seed, out_hidden=out_hidden, units=16)
    if kind == "trnn_calc64":
        return TRNN_Calc64(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale, out_hidden=out_hidden)
    if kind == "trnn_calc32":
        return TRNN_Calc32(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale, out_hidden=out_hidden)
    if kind == "trnn_calc32_legacy":
        return TRNN_Calc32(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale,
                           out_hidden=out_hidden,
                       **dict(pick="lowpass", in_mode="linear", include_dc=False))
    if kind == "trnn_calc_g":
        return TRNN_CalcG(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale, out_hidden=out_hidden)
    if kind == "trnn_dual_phase":
        return TRNN_DualPhase(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale,
                              out_hidden=out_hidden)
    if kind == "trnn_dr_tanh":
        return TRNN_DR(d, H, C, n2=n2, seed=seed, pm_scale=pm_scale, dr_lam=dr_lam,
                       act="tanh", out_hidden=out_hidden)
    raise ValueError(f"不认识的模型 {kind}")


ALL_MODELS = ["rnn", "gru", "lstm", "orth", "trnn", "trnn_tanh",
              "trnn_dr", "trnn_dr_tanh", "trnn_expm", "trnn_expm_tanh",
              "trnn_gain", "orth_gain", "trnn_iso", "trnn_iso2",
              "trnn_dual", "trnn_dual_phase", "trnn_calc", "trnn_calc_g", "trnn_calc32", "trnn_calc64",
              "cfc", "cfc16", "cfc64", "bi_lstm", "bi_gru", "trnn_calc32_bi",
              "trnn_calc_gate", "trnn_calc_gate_liq", "trnn_calc_gate_bi",
              "trnn_calc_gate_liq_bi",
              "trnn_calc32_abl_norec", "trnn_calc32_abl_freepm",
              "trnn_calc32_abl_freelin",
              "trnn_legacy", "trnn_calc32_legacy"]
