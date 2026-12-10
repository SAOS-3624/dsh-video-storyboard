#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""bench_speed.py —— 训练/推理速度与参数量（与线上口径同一份数据）。

    python bench_speed.py --models lstm,gru,cfc64,trnn_calc32,trnn_calc_gate_liq

口径：14 维特征、240 帧窗口、batch 16（与 `eval_cuts.py` 一致）。
报：
  - **训练** ms/step（前向+反向+Adam），以及 1500 步折合成分钟
  - **推理** 单窗口 ms（batch=1，线上逐段跑就是这种）、整段 240 帧 ms
  - 参数、显存峰值
"""
from __future__ import annotations

import argparse, os, statistics, sys, time
from pathlib import Path

import torch

HERE = Path(__file__).resolve().parent
# 运行时只认 `_vendor/`（通用架构的冻结快照）—— 见 `_vendor/VENDOR.md`。
VENDOR = HERE / "_vendor"
if not VENDOR.is_dir():
    sys.exit(f"缺少冻结快照 {VENDOR}（见 scripts/trnn-cuts/_vendor/VENDOR.md）")
for _p in (HERE, VENDOR):
    if str(_p) not in sys.path:
        sys.path.insert(0, str(_p))

_UPSTREAM = os.environ.get("TRNN_REPO")
if _UPSTREAM:
    print(f"⚠️  TRNN_REPO={_UPSTREAM} ⇒ 本次用上游最新代码，不走快照", file=sys.stderr)
    for _p in (Path(_UPSTREAM), Path(_UPSTREAM) / "bench_seq"):
        sys.path.insert(0, str(_p))

from cuts_data import make_cuts                                  # noqa: E402
from eval_cuts import make_model, seg_bce                        # noqa: E402

DEV = "cuda" if torch.cuda.is_available() else "cpu"
WIN = 240


def bench(kind, ds, reps=20, warm=3, bs=16):
    m = make_model(kind, ds.dim, 64, 0, 8, 64, 8, "hybrid", "comb", "linear", 0, 0.5).to(DEV)
    opt = torch.optim.Adam(m.parameters(), lr=1e-3)
    g = torch.Generator().manual_seed(13)
    xb, yb = ds.batch(bs, train=True, g=g)
    xb, yb = xb.to(DEV), yb.to(DEV)
    for _ in range(warm):
        out, _ = m(xb); loss = seg_bce(out.squeeze(-1), yb)
        opt.zero_grad(set_to_none=True); loss.backward(); opt.step()
    torch.cuda.synchronize() if DEV == "cuda" else None
    ts = []
    for _ in range(reps):
        t0 = time.perf_counter()
        out, _ = m(xb); loss = seg_bce(out.squeeze(-1), yb)
        opt.zero_grad(set_to_none=True); loss.backward(); opt.step()
        torch.cuda.synchronize() if DEV == "cuda" else None
        ts.append((time.perf_counter() - t0) * 1000)
    train_ms = statistics.median(ts)

    # 推理：batch=1 单窗口（线上逐段跑）
    m.eval()
    x1 = xb[:1]
    with torch.no_grad():
        for _ in range(warm):
            m(x1)
        torch.cuda.synchronize() if DEV == "cuda" else None
        ts = []
        for _ in range(reps):
            t0 = time.perf_counter(); m(x1)
            torch.cuda.synchronize() if DEV == "cuda" else None
            ts.append((time.perf_counter() - t0) * 1000)
    infer_ms = statistics.median(ts)

    # 推理：batch=32 攒批（我们评估时用的）
    x32 = xb.repeat(2, 1, 1)[:32]
    with torch.no_grad():
        for _ in range(warm):
            m(x32)
        torch.cuda.synchronize() if DEV == "cuda" else None
        ts = []
        for _ in range(reps):
            t0 = time.perf_counter(); m(x32)
            torch.cuda.synchronize() if DEV == "cuda" else None
            ts.append((time.perf_counter() - t0) * 1000)
    infer32_ms = statistics.median(ts)

    if DEV == "cuda":
        mem = torch.cuda.max_memory_allocated() / 1024 ** 2
        torch.cuda.reset_peak_memory_stats()
    else:
        mem = 0.0
    return {"model": kind, "params": m.n_params(), "train_ms": round(train_ms, 1),
            "train_1500_min": round(train_ms * 1500 / 1000 / 60, 1),
            "infer_b1_ms": round(infer_ms, 1),
            "infer_b32_ms": round(infer32_ms, 1),
            "ms_per_frame": round(infer_ms / WIN, 3),
            "fps_single": round(1000 / (infer_ms / WIN), 0),
            "mem_mb": round(mem, 0)}


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--models", default="lstm,gru,cfc64,trnn_calc32,trnn_calc_gate,"
                                        "trnn_calc_gate_liq,trnn_calc_gate_liq_bi")
    ap.add_argument("--reps", type=int, default=20)
    a = ap.parse_args()
    ds = make_cuts()
    print(f"device={DEV}  特征 {ds.dim} 维  窗口 {WIN} 帧  batch 16\n")
    hdr = f"{'模型':24s} {'参数':>7} {'训练ms':>8} {'1500步':>8} {'推理b1':>8} {'推理b32':>9} {'ms/帧':>7} {'帧/s':>7} {'显存':>7}"
    print(hdr); print("-" * len(hdr))
    rows = []
    for kind in a.models.split(","):
        try:
            r = bench(kind, ds, reps=a.reps)
        except Exception as e:
            print(f"{kind:24s}  ❌ {type(e).__name__}: {str(e)[:50]}")
            continue
        rows.append(r)
        print(f"{r['model']:24s} {r['params']:7d} {r['train_ms']:8.1f} "
              f"{r['train_1500_min']:7.1f}m {r['infer_b1_ms']:8.1f} {r['infer_b32_ms']:9.1f} "
              f"{r['ms_per_frame']:7.2f} {r['fps_single']:7.0f} {r['mem_mb']:6.0f}M")
    return rows


if __name__ == "__main__":
    main()
