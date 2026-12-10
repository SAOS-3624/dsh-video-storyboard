#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""sklearn_lite.py —— 三个阈值无关/半相关的指标。**不引 sklearn**（项目铁律：零多余依赖）。

`auc` / `ap` 用的是与常见实现一致的定义（排序统计，不依赖概率标定）。
`best_f1` 是在阈值网格上取最大 F1 —— 衡量"排序头部能到多少"，不受概率绝对标定影响。
"""
from __future__ import annotations

import numpy as np


def auc(score: np.ndarray, label: np.ndarray) -> float:
    s = np.asarray(score, dtype=np.float64)
    y = np.asarray(label) == 1
    n1, n0 = int(y.sum()), int((~y).sum())
    if n1 == 0 or n0 == 0:
        return float("nan")
    order = np.argsort(s, kind="mergesort")
    ranks = np.empty(s.size, dtype=np.float64)
    ranks[order] = np.arange(1, s.size + 1, dtype=np.float64)
    uniq, inv, cnt = np.unique(s, return_inverse=True, return_counts=True)
    if uniq.size < s.size:                       # 并列取平均秩
        sums = np.zeros(uniq.size)
        np.add.at(sums, inv, ranks)
        ranks = (sums / cnt)[inv]
    return float((ranks[y].sum() - n1 * (n1 + 1) / 2) / (n1 * n0))


def average_precision(score: np.ndarray, label: np.ndarray) -> float:
    s = np.asarray(score, dtype=np.float64)
    y = np.asarray(label) == 1
    n1 = int(y.sum())
    if n1 == 0:
        return float("nan")
    order = np.argsort(-s, kind="mergesort")
    y = y[order]
    tp = np.cumsum(y)
    prec = tp / np.arange(1, y.size + 1)
    return float((prec * y).sum() / n1)


def best_f1(score: np.ndarray, label: np.ndarray, grid: int = 60) -> dict:
    """阈值网格上最好的 F1（以及那时的 P/R/θ）。"""
    s = np.asarray(score, dtype=np.float64)
    y = np.asarray(label) == 1
    n1 = int(y.sum())
    if n1 == 0 or n1 == y.size:
        return {"f1": float("nan"), "p": float("nan"), "r": float("nan"), "theta": float("nan")}
    qs = np.unique(np.quantile(s, np.linspace(0.5, 0.9995, grid)))
    best = (-1.0, 0.0, 0.0, 0.0)
    for th in qs.tolist():
        pred = s >= th
        tp = int((pred & y).sum())
        fp = int((pred & ~y).sum())
        fn = int((~pred & y).sum())
        p = tp / max(1, tp + fp)
        r = tp / max(1, tp + fn)
        f1 = 2 * p * r / max(1e-9, p + r)
        if f1 > best[0]:
            best = (f1, p, r, float(th))
    return {"f1": best[0], "p": best[1], "r": best[2], "theta": best[3]}


def auc_ap_f1(score: np.ndarray, label: np.ndarray) -> dict:
    b = best_f1(score, label)
    return {"auc": auc(score, label), "ap": average_precision(score, label), **b}
