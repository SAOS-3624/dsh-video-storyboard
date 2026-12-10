#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""sync_vendor.py —— 把通用架构（`3-Life/trnn`）的最新版**显式**同步成快照。

    python scripts/trnn-cuts/sync_vendor.py                 # 用默认路径
    TRNN_REPO=/path/to/trnn python .../sync_vendor.py       # 显式指定
    python scripts/trnn-cuts/sync_vendor.py --check         # 只比对，不写

## 为什么是"显式"

`_vendor/` 是运行时唯一来源（见 `_vendor/VENDOR.md`）。**同步必须是人按下的按钮**：
上游在通用仓库里做别的应用场景实验时，这边不该被顺带改变。

## 同步完必须做的事

重跑 cuts 的 5 折，确认数字没漂。同步可能带上上游的行为变化（默认值、取点规则、
数值路径），**不重跑就等于没验收**。

## 只同步这五个

`models.py` / `ring.py` / `fast_scan.py` / `spec_model.py` / `spectral.py` / `sklearn_lite.py`

**不碰** `bench/eval/train/trnn/{model.py,cut_ring.py}` —— 那是部署用的分叉，另一套数学。
"""
from __future__ import annotations

import argparse
import hashlib
import os
import shutil
import subprocess
import sys
from pathlib import Path

HERE = Path(__file__).resolve().parent
VENDOR = HERE / "_vendor"
FILES = ["models.py", "ring.py", "fast_scan.py", "spec_model.py", "spectral.py"]
# 前五个在上游的位置：models/ring/fast_scan/spec_model 在 bench_seq/，spectral 在根
SRC = {
    "models.py": "bench_seq/models.py",
    "ring.py": "bench_seq/ring.py",
    "fast_scan.py": "bench_seq/fast_scan.py",
    "spec_model.py": "bench_seq/spec_model.py",
    "spectral.py": "spectral.py",
}


def default_repo() -> Path:
    """默认用**与本仓库同级的兄弟目录** `../trnn`（相对解析，不写死本机路径）。"""
    return Path(os.environ.get("TRNN_REPO", HERE.parents[1].parent / "trnn"))


def sha(p: Path) -> str:
    return hashlib.sha256(p.read_bytes()).hexdigest()[:12]


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--repo", default=None, help="通用架构仓库路径（默认 = ../trnn）")
    ap.add_argument("--check", action="store_true", help="只比对，不写文件")
    a = ap.parse_args()
    repo = Path(a.repo) if a.repo else default_repo()

    if not (repo / "bench_seq" / "models.py").exists():
        sys.exit(f"看起来不是 trnn 仓库：{repo}")

    try:
        commit = subprocess.run(["git", "-C", str(repo), "rev-parse", "--short", "HEAD"],
                                capture_output=True, text=True, check=True).stdout.strip()
        dirty = subprocess.run(["git", "-C", str(repo), "status", "--porcelain"],
                               capture_output=True, text=True).stdout.strip()
    except Exception:                                             # noqa: BLE001
        commit, dirty = "unknown", ""
    if dirty and not a.check:
        print(f"⚠️  上游工作区不干净（{len(dirty.splitlines())} 个改动）——"
              f"快照会带上未提交的代码。")

    rows, changed = [], 0
    for name in FILES:
        src = repo / SRC[name]
        dst = VENDOR / name
        if not src.exists():
            rows.append((name, "缺失", "-", "-"))
            continue
        s = sha(src)
        d = sha(dst) if dst.exists() else "-"
        same = (s == d)
        changed += 0 if same else 1
        rows.append((name, "相同" if same else "不同", s, d))
        if not same and not a.check:
            shutil.copy2(src, dst)

    print(f"上游 {repo}  @ {commit}")
    print(f"{'文件':18s}{'状态':8s}{'上游':14s}{'快照':14s}")
    for r in rows:
        print(f"{r[0]:18s}{r[1]:8s}{r[2]:14s}{r[3]:14s}")

    if a.check:
        print(f"\n有 {changed} 个文件与上游不同（--check 模式，未写入）")
        return
    if changed:
        print(f"\n已更新 {changed} 个文件 → {VENDOR}")
        print("🔴 下一步必须重跑 cuts 5 折确认数字没漂，并把结果写进 docs/。")
    else:
        print("\n已是最新，无需改动。")


if __name__ == "__main__":
    main()
