# trnn-cuts —— TRNN 在切口检测（cuts）上的跑分

> 数据与逐条结果在 `bench/eval/train/trnn/`（**该目录不进 git**，只有脚本进）。
> 通用架构（记忆环 / 取点 / 各档模型）在**另一个仓库** `TRNN`。
> **运行时只读本地快照 `_vendor/`**（见 `_vendor/VENDOR.md`）—— 上游怎么改都不影响这里；
> 要受益于上游改进，跑一次 `python sync_vendor.py`，然后**重跑 5 折**确认数字没漂。

## 目录

| 路径 | 是什么 |
|---|---|
| `eval_cuts.py` / `bench_speed.py` | 评测 / 开销，`sys.path` 指向 `_vendor/` |
| `sync_vendor.py` | **显式**把上游快照同步过来（`--check` 只比对） |
| `cuts_data.py` / `sklearn_lite.py` | 本仓库自己的：数据装载 / 指标（上游没有这两个） |
| `_vendor/` | 通用架构的冻结快照（5 个文件），**不要手改** |

⚠️ `bench/eval/train/trnn/` 里另有一份 `cuts_data.py`、`eval_cuts.py`（本地工作副本，
不进 git）。两边的 `cuts_data.py` 内容**已经不一致**（11755 vs 11636 字节），
哪份是正本需要确认 —— 合并前别拿两边的数字互相比较。

## 为什么放在 `scripts/` 而不是 `bench/`

`bench/` 整个目录被 `.gitignore` 第 34 行忽略（里面是几万个 `.feat` 缓存和产物）。
这三个脚本是**可复用工具**，不是产物，所以放这里；它们只**读** `bench/` 的数据。

## 口径（**必须照这个，否则数字和历史对不上**）

| 项 | 值 | 为什么 |
|---|---|---|
| 特征缓存 | `bench/eval/probe/cache/`（**featureVersion 4**） | 旧版 v3 跑出来的数字全错（与 `docs/实验-计算支路-结果` 对不上），为此查过一个多小时 |
| 特征维度 | 14 维 | — |
| `dt` / `age` | **置零**（第 12、13 维） | 与 `train_export.py: DROPPED` 一致。`age` 实测 = **帧号 × 0.04**（相关系数 1.000000），BBC 7 万帧 ⇒ 到 2954、SHOT 几千帧 ⇒ 只到 77，两域均值差 **54 倍** |
| 标准化 | 用**训练域** mean/std | 同上（`train_export.py`） |
| 窗口 | 240 帧，段间**清状态** | 训练与推理同构 |
| 损失 | 逐帧 BCE，`-1`/`-100` 不计 | `seg_bce` |
| 划分 | BBC 11 − 留出 2 → 训 9；测试 = BBC 留出 2 + SHOT 全 27 | `FOLDS` 里 5 个划分 |
| 出点判据 | `decodeCuts` + `pickTheta`（`src/storyboard/cfc.js`） | 顺序不能换：先过 θ → 再 ±peakWin 严格最大 → 再卡 minGap |
| 真值 | **连续段中心**，不是每个标 1 的帧 | 一个切点被标成连续 3~5 帧：`bbc-05` 的 `pos=1984` 帧 = **458 段** = 头里 `cuts=458` |

## 用法

```bash
# 1) 速度/参数量
python bench_speed.py --models trnn_calc32,trnn_calc_gate_liq,cfc64,lstm

# 2) 跑分（默认 1 折；正式结论要 5 折 + 配对差）
python eval_cuts.py --models trnn_calc32 --steps 1500 --folds 5 \
    --out-hidden 64 --out runs/x.json

# 3) 消融（把记忆环的递归/正交/固定取点分别拆掉）
python eval_cuts.py --models trnn_calc32,trnn_calc32_abl_norec,\
trnn_calc32_abl_freelin,trnn_calc32_abl_freepm --steps 1500 --folds 5 \
    --out-hidden 64 --out runs/abl.json
```

## 已知结论（5 折，1500 步，MLP 读出 64）

| 模型 | 参数 | BBC F1 | SHOT F1 |
|---|---|---|---|
| `trnn_calc32` | 13649 | 97.34±1.24 | **81.23±0.50** |
| 现役 lnn（CfC） | ~24k | 97.86 | 79.88 |

⇒ **SHOT 赢 1.35，BBC 输 0.52。**

消融（配对差，同一折相减）：拆掉环的递归 **−3.62±2.22（显著）**；去正交 −1.02±1.08（边缘）；
取点可学 +0.18±0.67（无差）。

🔴 **小于 2 点的单折差异一律不可信** —— 折间 sd 就有 1.2~2.2。

## 速度（RTX 8G，240 帧窗口，batch 16）

| 模型 | 参数 | 训练 ms/step | 推理 ms（单窗口） | 帧/s |
|---|---|---|---|---|
| lstm | 24705 | 2.8 | 0.3 | 772k |
| gru | 19585 | 3.1 | 0.3 | 776k |
| **cfc64（现役 lnn 那一族）** | 47361 | **293.3** | **69.9** | 3.4k |
| **`trnn_calc32`** | 13649 | **19.6** | **4.0** | **60k** |
| `trnn_calc_gate_liq` | 15729 | 19.1 | 4.5 | 54k |

⇒ **对 CfC 快 15 倍训练、17 倍推理**；对 LSTM/GRU 慢 7 倍，但 SHOT 高 5+ 点。

⚠️ **速度与 GPU 状态强相关**：同一份代码在两个不同时刻测出过 `trnn_calc32` 19.6 与 43.7
ms/step（CfC 也同步从 293 变成 574，所以是机器状态不是代码）。
**只做同一批次内的相对比较，不要跨批次引用绝对值。**

## 依赖

```bash
pip install torch numpy      # 可选：ncps（只跑 cfc 档时需要）
```
