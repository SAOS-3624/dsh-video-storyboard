# _vendor —— 通用架构的**冻结快照**（运行时唯一来源）

这个目录是 `3-Life/trnn`（通用架构仓库）在某个提交上的**拷贝**。
本仓库的评测/基准脚本**只认这里**，不再读上游 `trnn/` 目录
—— 那边的任何改动都不影响这边，直到有人显式跑一次 `sync_vendor.py`。

## 来源

| 项 | 值 |
|---|---|
| 上游仓库 | 与本仓库**同级**的 `trnn/` 目录（可用 `TRNN_REPO` 覆盖） |
| 提交 | `d7a40ac`（2026-12-10） |
| 拷贝时间 | 2026-12-10 22:49 |
| 许可 | 与上游一致（本仓库 LICENSE） |

## 五个文件分别是

| 文件 | 作用 |
|---|---|
| `models.py` | 各档模型（记忆环 + 计算支路 + 读出 的拼装），`build()` 工厂 |
| `ring.py` | 记忆环（`MemoryRing` / `RingPlan`） |
| `fast_scan.py` | 闭式扫描 + CUDA graph（`TRNN_FAST=0` 可关） |
| `spec_model.py` | 谱取点档（两路 FFT + 可学取点） |
| `spectral.py` | 谱取点的底层（`SpectralBranch`） |

## 不在这里的东西

`sklearn_lite.py`（auc / ap / best_f1）**是本仓库自己的**，住在 `scripts/trnn-cuts/`。
它曾经在上游，后来被清出去了 —— 属于应用侧的判据工具，不属于通用架构。

## 规矩（很重要）

1. **不要直接改这里的文件。** 改了就会和上游分叉，下次同步要么被覆盖、要么静默不一致。
   要改就去改上游，然后跑一次：

   ```bash
   python scripts/trnn-cuts/sync_vendor.py            # 默认读 ../trnn
   TRNN_REPO=/path/to/trnn python .../sync_vendor.py  # 或者显式指定
   ```

2. **同步是一次有意识的动作**，不是自动的。同步后必须重跑一遍 cuts 的 5 折，
   确认数字没漂（同步可能带上上游的行为变化）。

3. **这里不是那个"分叉"。** 部署用的 `TRNNCut`（旧世代、自包含、带 `export_weights()`）
   在 `bench/eval/train/trnn/model.py` + `cut_ring.py`，那是**另一套数学**，
   两者同名会出事（`ring` 这个名字曾经同时指两份不同的实现）。**不要把它并进来。**

## 为什么要有这个目录

之前是"**活链接**"：评测脚本把上游 `trnn/` 直接插进 `sys.path`
⇒ 上游一改（哪怕是清理)，这边的分数和能不能跑就跟着变 ——
实际已经断过一次：上游删掉 `sklearn_lite.py` 后，`bench/eval/train/trnn/eval_cuts.py`
直接 `ModuleNotFoundError`。

快照的意义：**通用仓库做别的应用场景实验时，这边完全不受影响**；
要受益于上游改进，就显式同步一次，并为此重跑验收。
