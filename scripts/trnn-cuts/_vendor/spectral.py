#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""spectral.py —— **两条支路都做 FFT 取点**，取点规则可学、保留点数可学。

## 为什么要重写这一层（对着手稿）

手稿第一页写得很清楚，两条支路是**对称**的：

    将 n⃗ 数据进行 FFT，并取低频，如前 n 个数据点（一个点有幅值与相位，数据量为 2n）
    m⃗ 同理，取 k 个点（数据量 2k）
    保证 2n+2k = K
    记 FFT 并低通后的向量为：n⃗ → I⃗(2n 维)，m⃗ → M⃗(2k 维)

上一轮有两处偏离手稿：

1. **in 路根本没做 FFT**：`bench_seq/models.py` 里 in 路是 `nn.Linear(d, 2n)`，
   README 自己认账「`P_in` 从 FFT 改成可学习线性层 ❌ 偏离原稿」。本模块把 in 路改回 FFT。
2. **取点被写死成「低通」**（固定取前 k 个频点）。手稿写的是「取低频」，但用户 2026-12-09
   澄清本意是**「取能量占比最高 / 最能代表这个数据的那些频点」**，低通只是当时的措辞。
   本模块把取点做成可学的。

## 四条硬约束（都是实测撞出来的，见 `probe/probe_select.py`）

### ① 自同步：`score="learned"` 零代价，`energy`/`hybrid` 要付 4~15 bit/步

`selector.py` 的 `AdaptiveSelector` 因为「回溯端算不出同一套 S」被整体禁用。
本模块把这件事拆成两个口径：

- **`score="learned"`（打分器只依赖参数）⇒ 完全自同步。** `S` 是 `w` 的确定性函数，
  回溯端拿同一个 `w` 就能重算，**零侧信息**。这是默认档。
- **`score="energy"` / `"hybrid"`（打分含当帧能量）⇒ 需要把 `S` 记下来。**
  回溯时 `S_in(t)` 依赖 `in_t`，而 `in_t` 恰恰是**要求解的未知量** —— 所以
  **`in` 路和 `m` 路在这里没有区别，两者都有循环依赖**。

  但代价极小：记下「这一步选了哪些频点」只要 `log2 C(|cand|, M)` bit/步。
  实测 `L=64, M=4` → **14.9 bit**、`L=32, M=14` → **3.9 bit**。这与 12-08 那条
  结论同构：「Z 一旦读状态，就变成要记下来的东西」—— 自适应取点也一样，只是便宜到
  可以忽略。**编码端自适应、回溯端查表**，是本模块给出的解法。

### ② 「降多少」不能用软权重门做 —— 那是等价衰减

探针 3 实测：把 `s = a ⊙ [M ; 0] + (1−a) ⊙ [0 ; I]` 的门 `a` 从 1 降到 0.9，
`‖W_h^20‖` 从 0.352 掉到 0.043。**软门 <1 等价于给记忆加衰减**，这正是 README
「`A = D·R` 实测负收益」和 `probe_decay.py` 标定过的坑。

⇒ 本模块用 **straight-through top-k**：前向是硬取点（选中 1 / 没选中 0，**不衰减**），
反向借一条 sigmoid 软路径把梯度送回打分器。探针 5 实测：前向只保留 M 个频点，
而打分器梯度非零。

### ③ 端点频点仍然排除

`k=0` 与 `k=L/2` 在 re_im 口径下占 2 个槽位只给 1 个实自由度，`rank(P_m)` 会掉，
回溯立刻锁死（README 硬事实 ①）。所以候选恒为内部频点 `1 .. L/2−1`。

### ④ 维度闭环靠「固定槽位」，不是靠「输出维数 = 候选数」

`A` 必须是 `K×K` 且 `K` 恒定（可逆的前提）。所以 `SpectralBranch` 的输出维数
是构造时定死的 `out_dim`，实际保留的 `2·M_eff` 个数填在**前** `2·M_eff` 槽、
其余填 0。于是：

    out_dim_in + out_dim_m = K        ← 构造时定死，`A` 形状永不变化
    M_eff = round(ρ · out_dim/2)      ← 由可学的 ρ 决定，**可训练**

代价：没被选中的槽位恒为 0（浪费但无害，`A` 的那些列只是被乘 0）。
好处：「降多少」变成连续可微的旋钮，而维度闭环一点没破。

## 「最能代表数据」怎么算（`score` 三档）

| score | 打分 | 特点 |
|---|---|---|
| `energy` | `log(e_b)`，`e_b = |c_b|²` | 纯当帧能量。会被单个强样本带偏 |
| `learned` | `w_b`（每个频点一个可学标量） | 完全交给任务决定，初始化为 0 |
| `hybrid` | `w_b + β·log(e_b)` | 可学偏置 + 能量先验，β 可学 |

探针 6 的读数：纯能量在窄带族上与低通同分（100% vs 93.8%），但在**扫频**上
40.0% vs 12.9%、**白噪声**上 22.9% vs 19.0% —— 能量取点在谱宽的族上明显更优。
`hybrid` 允许模型在「高能量」与「样本间稳定」之间自己权衡（探针 6 用变异系数 CV
衡量稳定性：CV 低 = 该频点在整族里稳定出现 = 更能代表数据）。

## 接口

    br = SpectralBranch(L, out_dim, score="learned", name="in")
    I  = br.encode(v)                 # (..., L) → (..., out_dim)，未选中处为 0
    v̂  = br.decode(I, S)             # 补零逆 FFT（energy/hybrid 档必须传 S）
    br.selected(v)                    # 这一步实际选了哪些频点（诊断 / 回溯查表用）
"""

from __future__ import annotations

import math
from typing import Optional

import torch
import torch.nn as nn

SCORES = ("energy", "learned", "hybrid")
RULES = ("free", "band", "comb")


# --------------------------------------------------------------------------- #
# 规律取点：规则本身写进槽位 ⇒ 解码端自解释，不需要侧信道
# --------------------------------------------------------------------------- #
def rule_slots(rule: str) -> int:
    """规则占几个槽（写在 packed 向量的**最前面**）。"""
    return {"free": 0, "band": 1, "comb": 2}[rule]


def rule_candidates(rule: str, n_cand: int, M: int, lo: int = 1) -> list[tuple]:
    """枚举所有合法规则。

    Args:
        n_cand: 候选频点个数
        lo:     最低频点号（`include_dc=False` 时是 1，`True` 时是 0）

    - `band`: `(f0,)`            —— `S = {f0, f0+1, ..., f0+M−1}`，连续区域
    - `comb`: `(f0, Δ)`          —— `S = {f0 + i·Δ}`，等间隔（谐波信号）
    - `free`: `()`（不枚举，靠 top-M）

    🔴 实测（`probe/probe_rule.py`，L=32，16 次平均）为什么默认 `comb` 而不是 `band`：

        | 族          | M | band(1参) | comb(2参) | free(侧信息) |
        |---|---|---|---|---|
        | 窄带三正弦   | 4 | 93.8% | **100.0%** | 100.0% |
        | 谐波(基频2)  | 4 | 78.4% | **100.0%** | 100.0% |
        | 高斯脉冲包   | 4 | 77.4% | 77.4% | 77.4% |
        | 线性扫频     | 4 | 33.9% | **48.2%** | 48.2% |
        | 白噪声       | 4 | 44.9% | 48.7% | **56.5%** |

    **10 格里 9 格 `comb` 与 `free` 完全持平**，只有白噪声 M=4 差 7.8 个点。
    `band`（「能量最高的区域」这个直觉）明显更差 —— 它漏掉了谐波结构：
    基频 2 的谐波落在 `{2,4,6,8}`，是**等间隔**的，`band` 只能连着取 4 个、抓不全。
    """
    if rule == "free":
        return [()]
    hi = lo + n_cand - 1                       # 最高候选频点号
    out: list[tuple] = []
    if rule == "band":
        for f0 in range(lo, hi - M + 2):
            out.append((f0,))
    elif rule == "comb":
        for d in range(1, n_cand):
            for f0 in range(lo, hi + 1):
                if f0 + (M - 1) * d <= hi:
                    out.append((f0, d))
    else:
        raise ValueError(f"未知 rule {rule!r}，只能是 {RULES}")
    return out


def rule_to_bins(rule: str, args: tuple, M: int) -> list[int]:
    """规则 → 实际频点号（1-based，已排除端点）。"""
    if rule == "free":
        raise ValueError("free 规则没有固定形状，必须由 top-M 给出")
    if rule == "band":
        (f0,) = args
        return [f0 + i for i in range(M)]
    f0, d = args
    return [f0 + i * d for i in range(M)]


# --------------------------------------------------------------------------- #
# 单边酉 DFT（与 cell.py / models.py 同一口径）
# --------------------------------------------------------------------------- #
def unit_rfft(v: torch.Tensor) -> torch.Tensor:
    """`(... , L) → (... , L//2+1)`，酉归一化：`Σ_k w_k |c_k|² == Σ_i v_i²`。"""
    L = v.shape[-1]
    return torch.fft.rfft(v, dim=-1) / math.sqrt(L)


def unit_irfft(c: torch.Tensor, L: int) -> torch.Tensor:
    """酉归一化逆变换；调用前应已把未选频点补零。"""
    return torch.fft.irfft(c * math.sqrt(L), n=L, dim=-1)


def interior_bins(L: int, include_dc: bool = False) -> torch.Tensor:
    """候选频点。

    ## `include_dc`：🔴 2026-12-09 修正上一轮的过度收紧

    上一轮（README 硬事实 ①）写「端点必须排除，否则 rank 掉、回溯立刻锁死」。
    **实测这句话过度了**：

    | L=32, M=6 | rank | σ_min | `‖PPᵀ−I‖` |
    |---|---|---|---|
    | 排除端点 | 12/12 | 1.0 | 6.7e-16 |
    | 含 bin 0 | **11/12** | 0（那一列恒 0） | 1.0 |

    代价只是 **rank 少 1**（`Im c_0 ≡ 0` ⇒ 那两行线性相关），**不是「回溯锁死」**。
    而那一列恒为 0 ⇒ `A` 的对应列只是被乘 0 ⇒ **对 A 无害**。

    收益是**巨大的**：实测「带直流偏置」那族（`3.0 + 0.3·噪声`）
      - 排除 bin 0 ⇒ **R² = −110**（完全没还原，能量全在 bin 0 而它被丢了）
      - 含 bin 0   ⇒ **R² = +0.198**（保留能量 99.4%）

    所以 `include_dc=True` 是默认。bin `L/2`（Nyquist）同理但收益小，暂不放。
    """
    lo = 0 if include_dc else 1
    return torch.arange(lo, L // 2, dtype=torch.long)


def bin_weight(L: int, k: int) -> float:
    """共轭对称配额：端点占 1 份，内部点占 2 份。"""
    return 1.0 if (k == 0 or k == L // 2) else 2.0


# --------------------------------------------------------------------------- #
# straight-through top-k：硬取点（不衰减）+ 软梯度
# --------------------------------------------------------------------------- #
def st_topk_mask(logit: torch.Tensor, M: int, temp: float = 1.0,
                 M_soft: Optional[torch.Tensor] = None) -> torch.Tensor:
    """`logit (..., B)` → mask `(..., B)`，恰有 `M` 个 1（其余 0），但梯度可穿过。

    前向 = `scatter(topk)` 的硬掩码 ⇒ **选中就是 1 ⇒ 不引入衰减**（探针 3 的坑）。
    反向 = 一条软路径的梯度 ⇒ 打分器与预算 `ρ` 都可学。

    Args:
        M:      前向实际保留的频点数（整数）。
        M_soft: `M` 的**可微代理**（`ρ·M_max`）。给了就让阈值按它连续插值 ⇒ `ρ` 有梯度。
                不给就退回「阈值 = 第 M 大的 logit」，此时只有打分器可学、`ρ` 无梯度。

    ## 软路径为什么用「相对阈值」而不是绝对 logit

    第一版写的是 `sigmoid(soft_scale·logit)`。**这是错的**：logit = `w + β·log(e)`，
    能量大的频点 logit 远大于 0 ⇒ `sigmoid` 早已饱和 ⇒ `sigmoid' ≈ 0` ⇒
    **恰好在最该学的地方梯度消失**。

    改成 `sigmoid((logit − θ)/T)`，`θ` 是**排名边界**（第 M 大的值）：于是
    **边界两侧梯度最大**（这正是「该不该把它换进来」的信号），远离边界的频点梯度
    自然衰减 —— 与 top-k 的语义一致。

    ## `M_soft` 怎么进图

    `θ` 取排序后 logit 的**连续分位点**：`p = ρ·B`（`B` = 候选数），在
    `sorted[floor(p)]` 与 `sorted[floor(p)+1]` 之间线性插值。`ρ` 增大 ⇒ `θ` 下降 ⇒
    软掩码整体变宽 ⇒ 梯度告诉 `ρ`「该多留几个」还是「该少留几个」。
    """
    if not (1 <= M <= logit.shape[-1]):
        raise ValueError(f"M={M} 越界（候选 {logit.shape[-1]} 个）")
    B = logit.shape[-1]
    srt = torch.sort(logit, dim=-1, descending=True).values
    hard = torch.zeros_like(logit).scatter_(-1, torch.topk(logit, M, dim=-1).indices, 1.0)
    lead = logit.shape[:-1]

    if M_soft is None:
        theta = srt[..., M - 1:M]
    else:
        # M_soft 是标量（ρ·M_max），要广播到 (..., 1) 才能和 srt 的批次维对齐
        p = M_soft.detach().clamp(1.0, float(B)) - 1.0
        lo = p.floor().long().clamp(0, B - 1)
        hi = (lo + 1).clamp(0, B - 1)
        frac = (p - lo.to(p.dtype)).clamp(0.0, 1.0)
        lo_v = srt[..., lo].unsqueeze(-1)                 # (..., 1)
        hi_v = srt[..., hi].unsqueeze(-1)
        theta = lo_v * (1.0 - frac) + hi_v * frac
        theta = theta + _rho_coupling(srt, M_soft, lo, hi, B)

    soft = torch.sigmoid((logit - theta) / max(temp, 1e-6))
    return hard + (soft - soft.detach())


def _rho_coupling(srt: torch.Tensor, M_soft: torch.Tensor,
                  lo: torch.Tensor, hi: torch.Tensor, B: int) -> torch.Tensor:
    """把 `ρ` 的梯度接到阈值上：`∂θ/∂ρ ≈ −(相邻两个排序 logit 的差)`。

    直观：`ρ` 涨一点 ⇒ 边界往外挪一格 ⇒ `θ` 下降「一格的落差」。用有限差分近似这个
    斜率，方向对、量级对，且不引入新的随机性。

    前向贡献恒为 0（`M_soft − M_soft.detach()` 为 0），只在反向起作用 ⇒ 不改数值。
    """
    slope = (srt[..., lo] - srt[..., hi]).unsqueeze(-1)    # ≥0，(..., 1)
    return -slope * (M_soft - M_soft.detach())


def _rho_coupling_sorted(logit: torch.Tensor, M_soft: torch.Tensor) -> torch.Tensor:
    """规则打分的 ρ 耦合（不需要 lo/hi，排序后直接取相邻差）。

    与 `_rho_coupling` 同一条思路，只是这里 `logit` 已经是「每条规则的得分」，
    排序后取第 `p` 与第 `p+1` 名的落差当斜率。前向贡献恒 0。
    """
    R = logit.shape[-1]
    srt = torch.sort(logit, dim=-1, descending=True).values
    p = M_soft.detach().clamp(1.0, float(R)) - 1.0
    lo = p.floor().long().clamp(0, max(R - 2, 0))
    hi = (lo + 1).clamp(0, R - 1)
    slope = (srt[..., lo] - srt[..., hi]).unsqueeze(-1)
    return -slope * (M_soft - M_soft.detach())


# --------------------------------------------------------------------------- #
# 一条支路：FFT → 打分 → top-M → pack(re_im) 到固定槽位
# --------------------------------------------------------------------------- #
class SpectralBranch(nn.Module):
    """`R^L → R^{out_dim}` 的可学谱取点。**in 路与 m 路共用这一套**。

    Args:
        L:       这条支路的信号长度（in 路 = N，m 路 = K）
        out_dim: **槽位数（偶数）**。输出恒为 `out_dim` 维 ⇒ `A` 的列数固定、形状不变。
                 实际保留 `M_eff = round(ρ·out_dim/2)` 个频点，填在前 `2·M_eff` 槽。
        score:   `energy` / `learned` / `hybrid`
        name:    `"in"` 或 `"m"`（只用于报错文案）
    """

    def __init__(self, L: int, out_dim: int, score: str = "learned",
                 name: str = "in", scale: float = math.sqrt(2.0),
                 rho_max: float = 1.0, rule: str = "comb",
                 include_dc: bool = True):
        super().__init__()
        if L <= 0 or L % 2:
            raise ValueError(f"L 必须为正偶数，收到 {L}")
        if out_dim <= 0 or out_dim % 2:
            raise ValueError(f"out_dim 必须为正偶数（每个频点占 Re/Im 两槽），收到 {out_dim}")
        if score not in SCORES:
            raise ValueError(f"score 只能是 {SCORES}，收到 {score!r}")
        if rule not in RULES:
            raise ValueError(f"rule 只能是 {RULES}，收到 {rule!r}")
        if not (0.0 < rho_max <= 1.0):
            raise ValueError(f"rho_max 必须在 (0,1]，收到 {rho_max}")
        cand = interior_bins(L, include_dc=include_dc)
        if out_dim // 2 > len(cand):
            # 槽位多于候选频点：允许（未用的槽恒为 0，浪费但无害），
            # 但至少要有 1 个候选可用。只在 n2 大而 N 小的时候出现（如 win=4 ⇒ N=8 ⇒ 3 个候选）。
            if len(cand) < 1:
                raise ValueError(f"L={L} 没有可用频点")

        self.L, self.out_dim, self.score, self.name = int(L), int(out_dim), score, name
        self.scale = float(scale)                      # √2 ⇒ 行正交，‖P_m‖=1（否则半衰恒 3 步）
        self.rule = rule
        self.include_dc = bool(include_dc)
        self.n_rule = rule_slots(rule)                 # 规则槽数（0/1/2）
        # 频点槽数 = (out_dim − 规则槽) / 2。规则槽占了位置，所以数据槽变少。
        self.M_max = (out_dim - self.n_rule) // 2
        if self.M_max < 1:
            raise ValueError(f"out_dim={out_dim} 减掉 {self.n_rule} 个规则槽后，"
                             f"剩 {2 * self.M_max} 个数据槽，不够放 1 个频点")
        # ρ 的上界。**m 路在「正交不衰减 + 能量取点」下必须设 <1**，否则状态发散
        # （实测 ρ_m=0.95 ⇒ ‖h‖ 0.86→15.85；0.5 ⇒ 收敛）。见 spec_model.py 的说明。
        self.rho_max = float(rho_max)
        self.register_buffer("cand", cand, persistent=False)
        # 可学打分器：每个候选频点一个标量。energy 档不用它（注册成 0 且不训）。
        self.w = nn.Parameter(torch.zeros(len(cand)))
        # hybrid 的能量权重 β：初值 1 ⇒ 起步等价纯能量，训练中自己决定要不要偏向可学
        self.log_beta = nn.Parameter(torch.zeros(()))
        # 预算 ρ：实际保留 M_eff = round(ρ·M_max) 个频点。ρ 可微（ST）。
        # 初值 logit(0.8) ⇒ ρ=0.8 ⇒ 起步保留八成槽位，给「缩」留梯度空间。
        self.rho_raw = nn.Parameter(torch.tensor(math.log(0.8 / 0.2)))
        # 规则的**可学偏置**：每条候选规则一个标量（与打分同一套 ST 机制）。
        n_cand = len(cand)
        self._rules = rule_candidates(rule, n_cand, self.M_max, lo=int(cand[0]))
        if rule != "free" and len(self._rules) > 0:
            self.w_rule = nn.Parameter(torch.zeros(len(self._rules)))
        else:
            self.w_rule = None

    # ---- 预算 ----
    def rho(self) -> torch.Tensor:
        """`ρ ∈ (0, rho_max]`，可微。"""
        return self.rho_max * torch.sigmoid(self.rho_raw)

    def budget(self) -> tuple[torch.Tensor, int]:
        """`(M 的可微代理, 实际保留的整数频点数)`。

        `M` 被夹在 `[1, min(M_max, |cand|)]` —— 槽位可以比候选频点多（多出来的恒为 0），
        但保留数不可能超过候选数。
        """
        rho = self.rho()                                         # ∈ (0, rho_max]
        cap = min(self.M_max, len(self.cand))
        m_soft = rho * cap
        m_hard = int(round(float(m_soft.detach())))
        m_hard = max(1, min(cap, m_hard))
        # ST：前向用整数，反向走连续量 ⇒ ρ 可学
        m = m_soft + (torch.tensor(float(m_hard), device=m_soft.device) - m_soft.detach())
        return m, m_hard

    def _logit(self, e: torch.Tensor) -> torch.Tensor:
        """`e (..., B)` 候选频点能量 → 打分。"""
        le = torch.log(e + 1e-12)
        if self.score == "energy":
            return le
        if self.score == "learned":
            return self.w.expand_as(le)
        beta = torch.exp(self.log_beta.clamp(-4.0, 4.0))
        return self.w.expand_as(le) + beta * le

    # ---- 规则打分：每条候选规则留多少能量（+ 可学偏置）----
    def _rule_logit(self, e: torch.Tensor, M: int,
                    M_soft: Optional[torch.Tensor] = None) -> torch.Tensor:
        """`e (..., B)` → `(..., R)`，每条候选规则的得分。

        得分 = 该规则覆盖的频点能量之和（对数）+ 可学偏置 `w_rule`。
        与频点打分同一套 ST 机制 ⇒ 规则选择可学、且**逐帧**可变。

        `M_soft` 给了就把 `ρ` 的梯度接上（与 `st_topk_mask` 同一条思路）：
        `ρ` 涨 ⇒ 边界往外挪 ⇒ 阈值下降「一格的落差」。
        """
        dev = e.device
        cov = self._coverage(M)                              # (R, B)
        e_cov = e @ cov.T                                    # (..., R)
        le = torch.log(e_cov + 1e-12)
        if self.w_rule is not None:
            beta = torch.exp(self.log_beta.clamp(-4.0, 4.0))
            le = self.w_rule.expand_as(le) + beta * le
        if M_soft is not None:
            le = le + _rho_coupling_sorted(le, M_soft)
        return le

    def _select(self, v: torch.Tensor):
        """`(cand 复系数, mask, m_hard, 规则参数)`。

        `rule != "free"` 时按**规则**选（每帧选一条，规则写进槽位）；
        `rule == "free"` 时按频点 top-M（需要侧信息）。
        """
        c = unit_rfft(v)[..., self.cand]                        # (..., B)
        e = c.real ** 2 + c.imag ** 2
        m_soft, m_hard = self.budget()

        if self.rule == "free" or len(self._rules) == 0:
            mask = st_topk_mask(self._logit(e), m_hard, M_soft=m_soft)
            return c, mask, m_hard, None

        # 规则选择：ST argmax（硬选一条，反向走软分布）
        rl = self._rule_logit(e, m_hard, M_soft=m_soft)     # (..., R)
        pick = rl.argmax(-1)                                    # (...)
        hard = torch.zeros_like(rl).scatter_(-1, pick.unsqueeze(-1), 1.0)
        soft = torch.softmax(rl, dim=-1)
        rw = hard + (soft - soft.detach())                      # (..., R) ST
        cov = self._coverage(m_hard)                            # (R, B)
        mask = rw @ cov                                         # (..., B) ∈ {0,1}
        args = [self._rules[int(i)] for i in pick.reshape(-1)]
        return c, mask, m_hard, (args, pick)

    def _coverage(self, M: int) -> torch.Tensor:
        """`(R, B)` 规则 → 频点的 0/1 覆盖矩阵（缓存）。"""
        key = M
        if not hasattr(self, "_cov_cache"):
            self._cov_cache = {}
        if key not in self._cov_cache:
            lo = int(self.cand[0])
            cov = torch.zeros(len(self._rules), len(self.cand))
            for i, a in enumerate(self._rules):
                for b in rule_to_bins(self.rule, a, M):
                    cov[i, b - lo] = 1.0
            self._cov_cache[key] = cov
        return self._cov_cache[key].to(self.w.device)

    # ---- 编解码 ----
    def encode(self, v: torch.Tensor) -> torch.Tensor:
        """`(... , L)` → `(... , out_dim)`。

        布局：`[规则槽 (0/1/2 个)] + [选中频点的 Re/Im (2·M_eff 个)] + [补零]`。
        规则槽是**整数值的浮点表示**（`f0`、`Δ`），解码端 `round()` 读回。
        """
        c, mask, m_hard, rinfo = self._select(v)
        sel = c * mask                                          # 未选中 ⇒ 0
        order = torch.argsort((1.0 - mask).detach() * 1e6
                              + torch.arange(mask.shape[-1], device=mask.device),
                              dim=-1)
        sel = torch.gather(sel, -1, order)[..., :m_hard]
        packed = torch.stack([sel.real, sel.imag], dim=-1).flatten(-2) * self.scale

        if self.n_rule and rinfo is not None:
            args, pick = rinfo
            rslots = torch.tensor([[float(x) for x in a] for a in args],
                                  device=packed.device, dtype=packed.dtype)
            rslots = rslots.reshape(*packed.shape[:-1], self.n_rule)
            packed = torch.cat([rslots, packed], -1)

        pad = self.out_dim - packed.shape[-1]
        if pad > 0:
            packed = torch.nn.functional.pad(packed, (0, pad))
        return packed

    def decode(self, packed: torch.Tensor, S: Optional[torch.Tensor] = None) -> torch.Tensor:
        """`(... , out_dim)` → `(... , L)`。

        **规则自解释**：`rule != "free"` 时**不需要外部传 S** —— 规则就写在
        packed 的前 `n_rule` 个槽里，解码端 `round()` 读回 `f0`/`Δ` ⇒ 还原频点集。
        `rule == "free"` 时必须传 `S`（侧信息）。
        """
        rl = self.L // 2 + 1
        lead = packed.shape[:-1]
        if self.n_rule:
            rslots = packed[..., : self.n_rule]
            M = (self.out_dim - self.n_rule) // 2
            M = min(M, len(self.cand))
            bins = self._bins_from_rule_slots(rslots, M)         # (..., M)
            x = packed[..., self.n_rule: self.n_rule + 2 * M] / self.scale
        else:
            if S is None:
                raise ValueError("rule='free' 时 decode 必须传 S（侧信息）")
            bins = S.to(packed.device)
            x = packed[..., : 2 * bins.shape[-1]] / self.scale

        C = torch.zeros(*lead, rl,
                        dtype=torch.complex64 if packed.dtype == torch.float32
                        else torch.complex128, device=packed.device)
        n = int(torch.tensor(lead).prod()) if lead else 1
        base = torch.arange(n, device=packed.device).unsqueeze(-1) * rl
        flat = (base + bins.reshape(n, -1)).reshape(-1)
        vals = torch.complex(x[..., 0::2], x[..., 1::2]).reshape(-1)
        C.reshape(-1).scatter_(0, flat, vals.to(C.dtype))
        return unit_irfft(C, self.L)

    def _bins_from_rule_slots(self, rslots: torch.Tensor, M: int) -> torch.Tensor:
        """规则槽 → 频点号 `(..., M)`。槽里是浮点整数，`round()` 读回。"""
        lo = int(self.cand[0])
        hi = int(self.cand[-1])
        a = rslots.round().long()
        if self.rule == "band":
            f0 = a[..., 0].clamp(lo, hi)
            return f0.unsqueeze(-1) + torch.arange(M, device=a.device)
        f0, d = a[..., 0].clamp(lo, hi), a[..., 1].clamp(1, hi)
        return f0.unsqueeze(-1) + d.unsqueeze(-1) * torch.arange(M, device=a.device)

    # ---- 诊断 ----
    @torch.no_grad()
    def selected(self, v: torch.Tensor) -> torch.Tensor:
        """这一步实际选了哪些频点（**升序**索引）。`rule='free'` 时回溯端查表用的就是它。"""
        c = unit_rfft(v)[..., self.cand]
        e = c.real ** 2 + c.imag ** 2
        _, m_hard = self.budget()
        if self.rule == "free" or len(self._rules) == 0:
            idx = torch.topk(self._logit(e), m_hard, dim=-1).indices
            return torch.sort(self.cand[idx], dim=-1).values
        rl = self._rule_logit(e, m_hard)
        pick = rl.argmax(-1)
        out = []
        for i in pick.reshape(-1):
            out.append(rule_to_bins(self.rule, self._rules[int(i)], m_hard))
        return torch.tensor(out, device=v.device).reshape(*v.shape[:-1], m_hard)

    @torch.no_grad()
    def rule_args(self, v: torch.Tensor) -> list[tuple]:
        """这一步选的规则参数（诊断用）。"""
        c = unit_rfft(v)[..., self.cand]
        e = c.real ** 2 + c.imag ** 2
        _, m_hard = self.budget()
        if self.rule == "free" or len(self._rules) == 0:
            return []
        rl = self._rule_logit(e, m_hard)
        return [self._rules[int(i)] for i in rl.argmax(-1).reshape(-1)]

    @torch.no_grad()
    def keep_ratio(self, v: torch.Tensor) -> torch.Tensor:
        """保留能量占比（§9「丢高频占比」的补集）。

        ⚠️ **能量高 ≠ 还原得像**，要「有多像」请用 `r2()`。
        （实测「3.0+0.3·噪声」族：排除 bin 0 时 keep=0.4% / R²=−115；
          含 bin 0 时 keep=99% / R²=+0.22 —— 两者能差出一个数量级。）
        """
        c = unit_rfft(v)
        w = torch.tensor([bin_weight(self.L, k) for k in range(c.shape[-1])],
                         device=v.device, dtype=v.dtype)
        tot = (w * (c.real ** 2 + c.imag ** 2)).sum(-1).clamp_min(1e-30)
        cand = c[..., self.cand]
        e = cand.real ** 2 + cand.imag ** 2
        _, m_hard = self.budget()
        if self.rule == "free" or len(self._rules) == 0:
            mask = st_topk_mask(self._logit(e), m_hard).detach()
        else:
            rl = self._rule_logit(e, m_hard)
            pick = rl.argmax(-1)
            hard = torch.zeros_like(rl).scatter_(-1, pick.unsqueeze(-1), 1.0)
            mask = hard @ self._coverage(m_hard)
        # 权重必须按**实际频点号**取（bin 0 的权重是 1，内部点是 2），
        # 否则 keep 会算出 >1 的假数（第一版固定乘 2 ⇒ 实测 1.98）。
        wc = torch.tensor([bin_weight(self.L, int(k)) for k in self.cand],
                          device=v.device, dtype=v.dtype)
        return (wc * e * mask).sum(-1) / tot

    @torch.no_grad()
    def r2(self, v: torch.Tensor) -> torch.Tensor:
        """**还原得像不像**（用户 2026-12-09 要的指标）。

        `R² = 1 − ‖v−v̂‖²/Var(v)`。与 `keep_ratio` 的区别：
        能量被直流主导时 `keep` 可以很高而 `R²` 是**负的**
        （实测「3.0 + 0.3·噪声」族排除 bin 0 时 keep=0.4% / **R²=−110**）。
        """
        packed = self.encode(v)
        back = self.decode(packed, None if self.n_rule else self.selected(v))
        err = ((v - back) ** 2).sum(-1)
        var = v.var(-1, unbiased=False) * v.shape[-1]
        return 1.0 - err / var.clamp_min(1e-30)

    def extra_repr(self) -> str:
        return (f"L={self.L}, out_dim={self.out_dim}, score={self.score}, "
                f"name={self.name}")


# --------------------------------------------------------------------------- #
# 自检
# --------------------------------------------------------------------------- #
if __name__ == "__main__":
    torch.manual_seed(0)
    L, out_dim = 32, 8
    for sc in SCORES:
        br = SpectralBranch(L, out_dim, score=sc)
        v = torch.randn(3, L)
        S = br.selected(v)
        I = br.encode(v)
        back = br.decode(I, S)
        _, mh = br.budget()
        print(f"score={sc:8s} I{tuple(I.shape)} M_eff={mh}/{br.M_max} "
              f"keep={float(br.keep_ratio(v).mean()):.3f} "
              f"S[0]={S[0].tolist()} "
              f"‖v−v̂‖/‖v‖={float((v - back).norm() / v.norm()):.3f}")
    print()
    print("维度闭环：out_dim_in + out_dim_m = K，构造时定死；")
    print("「保留几个频点」由 ρ 控制可学，前向不衰减（ST top-k）。")
