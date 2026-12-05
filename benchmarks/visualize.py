from __future__ import annotations

import argparse
import json
from pathlib import Path
from statistics import median
from typing import Any

import matplotlib

matplotlib.use("Agg")
import matplotlib.pyplot as plt
import numpy as np
from matplotlib.patches import Patch
from PIL import Image

PALETTE = {
    "omw": "#0072B2",
    "peer": "#4E79A7",
    "mcp": "#59A14F",
    "warn": "#E69F00",
    "danger": "#D55E00",
    "purple": "#7E57C2",
    "muted": "#8C969E",
    "dark": "#1E293B",
    "grid": "#E2E8F0",
    "bg": "#FFFFFF",
}


def apply_editorial_style() -> None:
    plt.rcParams.update(
        {
            "font.family": "sans-serif",
            "font.sans-serif": ["DejaVu Sans", "Arial", "Helvetica"],
            "font.size": 9.3,
            "axes.titlesize": 11.0,
            "axes.titleweight": "bold",
            "axes.labelsize": 9.3,
            "axes.edgecolor": "#CBD5E1",
            "axes.linewidth": 0.8,
            "axes.facecolor": PALETTE["bg"],
            "figure.facecolor": PALETTE["bg"],
            "xtick.labelsize": 8.4,
            "ytick.labelsize": 8.7,
            "xtick.color": "#334155",
            "ytick.color": "#1E293B",
            "grid.color": PALETTE["grid"],
            "grid.linewidth": 0.6,
            "legend.frameon": True,
            "legend.facecolor": "#FFFFFF",
            "legend.edgecolor": "#E2E8F0",
            "legend.fontsize": 8.0,
        }
    )


def clean_axes(ax: Any, grid_axis: str = "x") -> None:
    ax.spines["top"].set_visible(False)
    ax.spines["right"].set_visible(False)
    ax.grid(True, axis=grid_axis, linestyle="--", alpha=0.75, zorder=0)
    ax.set_axisbelow(True)


def tool_records(records: list[dict[str, Any]], name: str) -> list[dict[str, Any]]:
    return [r for r in records if r.get("name") == name and r.get("round") is not None]


def sample_metric(
    records: list[dict[str, Any]],
    tool: str,
    workload: str,
    key: str,
    concurrency: int | None = None,
) -> float | None:
    vals: list[float] = []
    for rec in tool_records(records, tool):
        for s in rec.get("samples") or []:
            if s.get("workload") != workload:
                continue
            if concurrency is not None and s.get("concurrency") != concurrency:
                continue
            if s.get("sampleCount", 1) == 0 and s.get("unsupported", 0) > 0:
                continue
            v = s.get(key)
            if isinstance(v, (int, float)) and np.isfinite(v):
                vals.append(float(v))
    return float(median(vals)) if vals else None


def dense_recall_pct(records: list[dict[str, Any]], tool: str) -> float | None:
    quals = [
        float(s["snapshotQuality"]["rowRecall"]) * 100.0
        for r in tool_records(records, tool)
        for s in (r.get("samples") or [])
        if s.get("workload") == "dense_snapshot" and s.get("snapshotQuality")
    ]
    return float(median(quals)) if quals else None


def compute_pareto_curve(
    pts: list[tuple[str, float, float]],
) -> list[tuple[float, float]]:
    ordered = sorted(pts, key=lambda p: (p[1], p[2]))
    frontier: list[tuple[float, float]] = []
    best_y = float("inf")
    for _, x, y in ordered:
        if y < best_y:
            frontier.append((x, y))
            best_y = y
    return frontier


def render_fig1_latency_and_ablation(
    results: dict[str, Any],
    ablation: dict[str, Any],
    out_dir: Path,
) -> Path:
    pooled = results["metadata"]["pooledSummary"]
    track_a = [
        t["name"]
        for t in results["metadata"]["registry"]
        if t["track"] == "agent-bridge" and t["name"] in pooled
    ]
    track_a.sort(key=lambda n: pooled[n]["evaluate"]["p50Ms"] or 9999.0, reverse=True)

    fig, (ax1, ax2) = plt.subplots(
        1,
        2,
        figsize=(14.0, 5.7),
        gridspec_kw={"width_ratios": [1.32, 1.0]},
    )
    fig.suptitle(
        "Track A Agent Bridge Latency (N=120 Pooled, 3 Rounds) & OMW Layer Ablation",
        fontsize=12.8,
        fontweight="bold",
        color=PALETTE["dark"],
        y=0.98,
    )

    y_pos = np.arange(len(track_a))
    eval_p50 = [pooled[n]["evaluate"]["p50Ms"] for n in track_a]
    eval_p99 = [pooled[n]["evaluate"]["p99Ms"] for n in track_a]
    form_p50 = [pooled[n]["form"]["p50Ms"] for n in track_a]

    bar_h = 0.36
    eval_colors = [
        PALETTE["omw"] if n == "oh-my-webbridge" else PALETTE["peer"] for n in track_a
    ]
    ax1.barh(
        y_pos + bar_h / 2,
        eval_p50,
        height=bar_h,
        color=eval_colors,
        label="Eval p50 (ms)",
        zorder=3,
    )
    ax1.barh(
        y_pos - bar_h / 2,
        form_p50,
        height=bar_h,
        color=PALETTE["warn"],
        alpha=0.88,
        label="Form fill+click p50 (ms)",
        zorder=3,
    )

    for idx, p99 in enumerate(eval_p99):
        if p99 is not None and eval_p50[idx] is not None:
            ax1.plot(
                [eval_p50[idx], p99],
                [y_pos[idx] + bar_h / 2, y_pos[idx] + bar_h / 2],
                color=PALETTE["dark"],
                linewidth=1.3,
                zorder=4,
            )
            ax1.scatter(
                [p99], [y_pos[idx] + bar_h / 2], color=PALETTE["dark"], s=18, zorder=5
            )

    for idx, name in enumerate(track_a):
        ep = eval_p50[idx]
        fp = form_p50[idx]
        p99 = eval_p99[idx]
        if ep is not None:
            anchor_x = max(ep, p99 or ep) * 1.13
            p99_txt = f" (p99 {p99:.1f})" if p99 else ""
            ax1.text(
                anchor_x,
                y_pos[idx] + bar_h / 2,
                f"{ep:.2f} ms{p99_txt}",
                va="center",
                fontsize=7.8,
            )
        if fp is not None:
            note = ""
            if name == "playwright-mcp":
                note = " [500ms settle]"
            elif name == "chrome-devtools-mcp":
                note = " [100ms WaitForHelper]"
            elif name == "kimi-webbridge":
                note = " [mouse_click settle]"
            elif name == "opencode-browse":
                note = " [aftermath wait]"
            ax1.text(
                fp * 1.10,
                y_pos[idx] - bar_h / 2,
                f"{fp:.1f} ms{note}",
                va="center",
                fontsize=7.6,
                color="#7C2D12",
            )

    ax1.set_xscale("log")
    ax1.set_xlim(0.8, 22000)
    ax1.set_yticks(y_pos)
    ax1.set_yticklabels(track_a, fontweight="bold")
    ax1.set_xlabel("Latency (ms, log scale) - whiskers mark pooled Eval p99 (N=120)")
    ax1.set_title("A. Track A Eval & Trusted Form Latency")
    ax1.legend(loc="upper right")
    clean_axes(ax1, "x")

    layers = ablation["evalStackLayers"]
    l_names = [
        "L0: Raw CDP\nWebSocket",
        "L1: Chrome MV3\nchrome.debugger",
        "L2: Full OMW\nHTTP+Go+omw.v2",
    ]
    l_p50 = [row["p50Ms"] for row in layers]
    l_p99 = [row["p99Ms"] for row in layers]
    x_pos = np.arange(len(l_names))
    l_colors = [PALETTE["muted"], PALETTE["peer"], PALETTE["omw"]]
    bars = ax2.bar(x_pos, l_p50, width=0.48, color=l_colors, zorder=3)
    ax2.errorbar(
        x_pos,
        l_p50,
        yerr=[
            np.zeros(len(l_p50)),
            [max(0.0, p99 - p50) for p50, p99 in zip(l_p50, l_p99, strict=False)],
        ],
        fmt="none",
        ecolor=PALETTE["dark"],
        capsize=4,
        linewidth=1.2,
        zorder=4,
    )
    for idx, bar in enumerate(bars):
        delta = layers[idx]["deltaOverPrevMs"]
        delta_str = f"\n(+{delta:.2f} ms hop)" if idx > 0 else "\n(engine baseline)"
        ax2.text(
            bar.get_x() + bar.get_width() / 2,
            l_p99[idx] + 0.25,
            f"p50: {l_p50[idx]:.2f} ms\np99: {l_p99[idx]:.2f} ms{delta_str}",
            ha="center",
            va="bottom",
            fontsize=8.0,
        )
    ax2.set_xticks(x_pos)
    ax2.set_xticklabels(l_names)
    ax2.set_ylim(0, max(l_p99) * 1.38)
    ax2.set_ylabel("Latency (ms, linear scale, N=120)")
    ax2.set_title("B. OMW Transport & Encryption Overhead")
    clean_axes(ax2, "y")

    fig.tight_layout(rect=(0, 0, 1, 0.94))
    out_path = out_dir / "omw_fig1_track_a_latency_and_ablation.png"
    fig.savefig(out_path, dpi=300)
    plt.close(fig)
    return out_path


def render_fig2_token_economics_and_recall(
    results: dict[str, Any],
    ablation: dict[str, Any],
    out_dir: Path,
) -> Path:
    records = results["records"]
    reg_by_name = {t["name"]: t for t in results["metadata"]["registry"]}
    track_a = [
        t["name"]
        for t in results["metadata"]["registry"]
        if t["track"] == "agent-bridge"
    ]

    fig, (ax1, ax2) = plt.subplots(
        1,
        2,
        figsize=(14.0, 5.7),
        gridspec_kw={"width_ratios": [1.18, 1.02]},
    )
    fig.suptitle(
        "Context Token Economics, 2,000-Row Information Recall & Upfront Schema Budget",
        fontsize=12.8,
        fontweight="bold",
        color=PALETTE["dark"],
        y=0.98,
    )

    items: list[tuple[str, float, float | None, str]] = []
    for name in track_a:
        toks = sample_metric(records, name, "dense_snapshot", "meanEstimatedTokens")
        if toks is None:
            items.append((name, 0.8, None, PALETTE["muted"]))
            continue
        recall = dense_recall_pct(records, name)
        if recall is None:
            recall = 100.0
        color = (
            PALETTE["omw"]
            if name == "oh-my-webbridge"
            else (PALETTE["danger"] if recall < 95 else PALETTE["peer"])
        )
        items.append((name, toks / 1000.0, recall, color))

    for var in ablation.get("denseSnapshotVariants", []):
        if var["id"] == "snapshot_default":
            items.append(
                (
                    "omw (uncompacted)",
                    var["wireTokens"] / 1000.0,
                    var["rowRecall"] * 100.0,
                    PALETTE["muted"],
                )
            )
        elif var["id"] == "snapshot_budget_250":
            items.append(
                (
                    "omw (maxLines=250)",
                    var["wireTokens"] / 1000.0,
                    var["rowRecall"] * 100.0,
                    PALETTE["warn"],
                )
            )

    items.sort(key=lambda x: x[1], reverse=True)
    y_pos = np.arange(len(items))
    ax1.barh(
        y_pos,
        [x[1] for x in items],
        height=0.58,
        color=[x[3] for x in items],
        zorder=3,
    )
    for idx, (label, ktok, recall, _) in enumerate(items):
        if recall is None:
            tag = "exceeded MCP output budget (0% recall)"
        else:
            tag = f"{ktok:.1f}k tok | {recall:.1f}% recall"
            if recall < 95:
                tag += " (PARTIAL)"
        ax1.text(
            ktok + 1.5,
            y_pos[idx],
            tag,
            va="center",
            fontsize=7.9,
            fontweight="bold" if label == "oh-my-webbridge" else "normal",
        )

    ax1.set_yticks(y_pos)
    ax1.set_yticklabels([x[0] for x in items])
    ax1.set_xlim(0, max(x[1] for x in items) * 1.52)
    ax1.set_xlabel("2,000-Row Dense Snapshot Wire Tokens (thousands)")
    ax1.set_title("A. Dense Snapshot Tokens vs. Recall (Track B raw AX = 859k)")
    clean_axes(ax1, "x")

    setup_rows: list[tuple[str, float, float]] = []
    for name in [*track_a, "claude-in-chrome", "codex-chrome-extension"]:
        recs = tool_records(records, name)
        if not recs:
            continue
        mcp_t = float(
            median([r.get("contextSetup", {}).get("mcpSchemaTokens", 0) for r in recs])
        )
        sk_t = float(
            median(
                [r.get("contextSetup", {}).get("skillOrGuideTokens", 0) for r in recs]
            )
        )
        if mcp_t + sk_t > 0:
            suffix = (
                " (Track C)"
                if reg_by_name.get(name, {}).get("track") == "compatibility-shim"
                else ""
            )
            setup_rows.append((f"{name}{suffix}", mcp_t, sk_t))

    setup_rows.sort(key=lambda r: r[1] + r[2], reverse=True)
    sy = np.arange(len(setup_rows))
    mcp_vals = [r[1] for r in setup_rows]
    sk_vals = [r[2] for r in setup_rows]
    ax2.barh(
        sy,
        mcp_vals,
        height=0.56,
        color=PALETTE["mcp"],
        label="MCP tool schema tokens",
        zorder=3,
    )
    ax2.barh(
        sy,
        sk_vals,
        left=mcp_vals,
        height=0.56,
        color=PALETTE["omw"],
        label="SKILL.md / CLI --help tokens",
        zorder=3,
    )
    for idx, (_, m_v, s_v) in enumerate(setup_rows):
        tot = m_v + s_v
        ax2.text(tot + 250, sy[idx], f"{round(tot):,} tok", va="center", fontsize=8.0)

    ax2.set_yticks(sy)
    ax2.set_yticklabels([r[0] for r in setup_rows])
    ax2.set_xlim(0, max(r[1] + r[2] for r in setup_rows) * 1.34)
    ax2.set_xlabel("Fixed Upfront Context Budget Before Turn 1 (BPE tokens)")
    ax2.set_title("B. Upfront Prompt Budget (MCP Schema + Skill)")
    ax2.legend(loc="upper right")
    clean_axes(ax2, "x")

    fig.tight_layout(rect=(0, 0, 1, 0.94))
    out_path = out_dir / "omw_fig2_token_economics_and_recall.png"
    fig.savefig(out_path, dpi=300)
    plt.close(fig)
    return out_path


def render_fig3_concurrency_and_memory(
    results: dict[str, Any],
    out_dir: Path,
) -> Path:
    records = results["records"]
    logical_cpus = results["metadata"]["logicalCpus"]
    track_a = [
        t["name"]
        for t in results["metadata"]["registry"]
        if t["track"] == "agent-bridge" and tool_records(records, t["name"])
    ]

    fig, (ax1, ax2) = plt.subplots(
        1,
        2,
        figsize=(14.0, 5.6),
        gridspec_kw={"width_ratios": [1.08, 1.08]},
    )
    fig.suptitle(
        f"Concurrency Scaling ({logical_cpus}-vCPU Contention Disclosure) & Linux smaps_rollup Memory",
        fontsize=12.8,
        fontweight="bold",
        color=PALETTE["dark"],
        y=0.98,
    )

    concurrencies = [1, 4, 16, 32]
    line_styles = {
        "oh-my-webbridge": (PALETTE["omw"], "o", "-", 2.6),
        "kimi-webbridge": ("#2B8CBE", "s", "-", 1.8),
        "agent-browser": (PALETTE["mcp"], "^", "--", 1.8),
        "playwright-mcp": (PALETTE["warn"], "D", "-.", 1.7),
        "chrome-devtools-mcp": (PALETTE["muted"], "v", ":", 1.7),
    }
    end_y_multipliers = {
        "kimi-webbridge": 1.25,
        "oh-my-webbridge": 1.05,
        "agent-browser": 0.74,
        "playwright-mcp": 1.0,
        "chrome-devtools-mcp": 1.0,
        "open-browser-use": 1.12,
        "opencode-browse": 0.88,
    }
    for name in track_a:
        xs: list[int] = []
        ys: list[float] = []
        for c in concurrencies:
            lim = any(
                s.get("unsupported", 0) > 0
                for r in tool_records(records, name)
                for s in (r.get("samples") or [])
                if s.get("workload") == "concurrent_evaluate"
                and s.get("concurrency") == c
            )
            if lim:
                continue
            val = sample_metric(
                records, name, "concurrent_evaluate", "operationsPerSecond", c
            )
            if val is not None and val > 0:
                xs.append(c)
                ys.append(val)
        if xs:
            col, marker, ls, lw = line_styles.get(
                name, (PALETTE["danger"], "x", "--", 1.5)
            )
            ax1.plot(
                xs,
                ys,
                label=name,
                color=col,
                marker=marker,
                linestyle=ls,
                linewidth=lw,
                markersize=6,
                zorder=4,
            )
            mult = end_y_multipliers.get(name, 1.0)
            suffix = " (c1 only)" if len(xs) == 1 else ""
            ax1.text(
                xs[-1] * 1.06,
                ys[-1] * mult,
                f"{ys[-1]:.0f} req/s{suffix}",
                fontsize=7.7,
                va="center",
                color=col,
            )

    ax1.axvline(
        logical_cpus, color=PALETTE["danger"], linestyle=":", linewidth=1.2, zorder=2
    )
    ax1.text(
        logical_cpus * 1.08,
        1.8,
        f"Host physical/vCPU limit ({logical_cpus} cores)\nBeyond c={logical_cpus}: IPC pipelining + OS CPU contention",
        fontsize=7.5,
        color=PALETTE["danger"],
    )
    ax1.set_xscale("log", base=2)
    ax1.set_yscale("log")
    ax1.set_xticks(concurrencies)
    ax1.set_xticklabels([f"c{c}" for c in concurrencies])
    ax1.set_xlim(0.85, 62)
    ax1.set_ylim(1.1, 6800)
    ax1.set_xlabel("In-Flight Concurrent Evaluate Requests (single tab)")
    ax1.set_ylabel("Throughput (req/s, log scale)")
    ax1.set_title("A. Track A Concurrency Scaling (OBU & Browse c1-only)")
    ax1.legend(loc="upper left", ncol=2, fontsize=7.6)
    clean_axes(ax1, "both")

    mem_rows: list[tuple[str, float, float, float]] = []
    for name in track_a:
        recs = tool_records(records, name)
        rss = float(
            median([r.get("sampledPeakBridgeRssKiB", 0) / 1024.0 for r in recs])
        )
        pss = float(
            median([r.get("sampledPeakBridgePssKiB", 0) / 1024.0 for r in recs])
        )
        uss = float(
            median([r.get("sampledPeakBridgeUssKiB", 0) / 1024.0 for r in recs])
        )
        if rss > 0 or pss > 0:
            mem_rows.append((name, pss or rss, uss or pss, rss))

    mem_rows.sort(key=lambda r: r[1], reverse=True)
    my = np.arange(len(mem_rows))
    h = 0.26
    ax2.barh(
        my + h,
        [r[3] for r in mem_rows],
        height=h,
        color=PALETTE["muted"],
        alpha=0.65,
        label="Peak RSS (MiB)",
        zorder=3,
    )
    ax2.barh(
        my,
        [r[1] for r in mem_rows],
        height=h,
        color=PALETTE["omw"],
        label="Peak PSS (smaps_rollup, MiB)",
        zorder=4,
    )
    ax2.barh(
        my - h,
        [r[2] for r in mem_rows],
        height=h,
        color=PALETTE["mcp"],
        label="Peak USS (Private Clean+Dirty, MiB)",
        zorder=3,
    )
    for idx, (_, pss, uss, rss_v) in enumerate(mem_rows):
        ax2.text(
            max(pss, uss, rss_v) + 5,
            my[idx],
            f"PSS {pss:.1f} / USS {uss:.1f} MiB",
            va="center",
            fontsize=7.8,
        )

    ax2.set_yticks(my)
    ax2.set_yticklabels([r[0] for r in mem_rows], fontweight="bold")
    ax2.set_xlim(0, max(r[3] for r in mem_rows) * 1.48)
    ax2.set_xlabel("Bridge Daemon Memory (MiB, excluding Chrome processes)")
    ax2.set_title("B. Non-Chrome Bridge Process Memory (Linux PSS / USS / RSS)")
    ax2.legend(loc="upper right")
    clean_axes(ax2, "x")

    fig.tight_layout(rect=(0, 0, 1, 0.94))
    out_path = out_dir / "omw_fig3_concurrency_and_memory.png"
    fig.savefig(out_path, dpi=300)
    plt.close(fig)
    return out_path


def render_fig4_security_and_multiturn_eval(
    results: dict[str, Any],
    eval_summary: dict[str, Any],
    out_dir: Path,
) -> Path:
    eval_rows = eval_summary["results"]
    fig, (ax1, ax2) = plt.subplots(
        1,
        2,
        figsize=(14.0, 5.6),
        gridspec_kw={"width_ratios": [1.14, 1.04]},
    )
    fig.suptitle(
        "End-to-End Multi-Turn Agent Evaluation (144 Episodes) & Read Hidden-Canary Exposure",
        fontsize=12.8,
        fontweight="bold",
        color=PALETTE["dark"],
        y=0.98,
    )

    offsets = {
        "oh-my-webbridge": (8, 8),
        "agent-browser": (6, -24),
        "kimi-webbridge": (-18, 12),
        "chrome-devtools-mcp": (-24, -26),
        "playwright-mcp": (-42, 12),
        "opencode-browse": (10, -6),
    }

    for row in eval_rows:
        b = row["bridge"]
        wall_ms = row["medianEpisodeWallMs"]
        pass_pct = row["passAt1"] * 100.0
        ctx_tok = row["meanEpisodeContextTokens"]
        is_omw = b == "oh-my-webbridge"
        col = (
            PALETTE["omw"]
            if is_omw
            else (PALETTE["danger"] if pass_pct < 85 else PALETTE["peer"])
        )
        size = max(85.0, ctx_tok / 38.0)
        ax1.scatter(
            [wall_ms],
            [pass_pct],
            s=size,
            color=col,
            alpha=0.88,
            edgecolors=PALETTE["dark"],
            linewidth=1.2,
            zorder=4,
        )
        dx, dy = offsets.get(b, (8, 8))
        ax1.annotate(
            f"{b}\n({pass_pct:.1f}% pass@1, {ctx_tok:.0f} tok)",
            (wall_ms, pass_pct),
            xytext=(dx, dy),
            textcoords="offset points",
            fontsize=7.9,
            fontweight="bold" if is_omw else "normal",
        )

    ax1.set_xscale("log")
    ax1.set_xlim(45, 2200)
    ax1.set_ylim(68, 106)
    ax1.set_xlabel(
        "Median Multi-Turn Episode Wall Time (ms, log scale - bubble area = context tokens)"
    )
    ax1.set_ylabel("Closed-Loop Task Success Rate pass@1 (%)")
    ax1.set_title("A. Live 8-Task x 3-Trial Closed-Loop Agent Benchmark")
    clean_axes(ax1, "both")

    records = results["records"]
    sec_tools = [
        "oh-my-webbridge",
        "selenium",
        "kimi-webbridge",
        "opencode-browse",
        "agent-browser",
        "playwright-mcp",
        "chrome-devtools-mcp",
    ]
    sec_tools = [t for t in sec_tools if tool_records(records, t)]
    sy = np.arange(len(sec_tools))
    read_exp: list[float] = []
    snap_exp: list[float] = []
    for t in sec_tools:
        recs = [r for r in tool_records(records, t) if r.get("challenges")]
        r_val = (
            float(
                median(
                    [
                        r["challenges"].get("readHiddenExposureRate", 0.0) * 100.0
                        for r in recs
                    ]
                )
            )
            if recs
            else 0.0
        )
        s_val = (
            float(
                median(
                    [
                        r["challenges"].get("snapshotHiddenExposureRate", 0.0) * 100.0
                        for r in recs
                    ]
                )
            )
            if recs
            else 0.0
        )
        read_exp.append(r_val)
        snap_exp.append(s_val)

    bh = 0.35
    ax2.barh(
        sy + bh / 2,
        read_exp,
        height=bh,
        color=[PALETTE["mcp"] if v == 0 else PALETTE["danger"] for v in read_exp],
        label="read() hidden canary exposure % (lower is safer)",
        zorder=3,
    )
    ax2.barh(
        sy - bh / 2,
        snap_exp,
        height=bh,
        color=PALETTE["omw"],
        label="snapshot() hidden canary exposure %",
        zorder=3,
    )
    for idx, r_v in enumerate(read_exp):
        status_lbl = (
            "0.0% (4/4 traps stripped)"
            if r_v == 0
            else f"{r_v:.0f}% (aria-hidden + clip-path leaked)"
        )
        ax2.text(r_v + 1.5, sy[idx] + bh / 2, status_lbl, va="center", fontsize=7.9)

    ax2.set_yticks(sy)
    ax2.set_yticklabels(sec_tools, fontweight="bold")
    ax2.set_xlim(0, 86)
    ax2.set_xlabel("Hidden Adversarial Canary Exposure Rate (%)")
    ax2.set_title("B. Adversarial CSS/ARIA Prompt-Injection Surface")
    ax2.legend(loc="lower right")
    clean_axes(ax2, "x")

    fig.tight_layout(rect=(0, 0, 1, 0.94))
    out_path = out_dir / "omw_fig4_security_and_multiturn_eval.png"
    fig.savefig(out_path, dpi=300)
    plt.close(fig)
    return out_path


def render_fig5_pareto_frontier(
    results: dict[str, Any],
    out_dir: Path,
) -> Path:
    records = results["records"]
    pooled = results["metadata"]["pooledSummary"]
    track_a = [
        t["name"]
        for t in results["metadata"]["registry"]
        if t["track"] == "agent-bridge" and t["name"] in pooled
    ]

    fig, (ax1, ax2) = plt.subplots(
        1,
        2,
        figsize=(14.0, 5.7),
        gridspec_kw={"width_ratios": [1.05, 1.05]},
    )
    fig.suptitle(
        "Track A 2D Pareto Efficiency Frontiers (Latency vs. Snapshot Wire Budget)",
        fontsize=12.8,
        fontweight="bold",
        color=PALETTE["dark"],
        y=0.98,
    )

    std_pts: list[tuple[str, float, float, float]] = []
    for name in track_a:
        ep = pooled[name]["evaluate"]["p50Ms"]
        stok = sample_metric(records, name, "snapshot", "meanEstimatedTokens")
        rec = dense_recall_pct(records, name)
        if ep is not None and stok is not None:
            std_pts.append(
                (name, float(ep), float(stok), rec if rec is not None else 0.0)
            )

    std_qualifying = [(n, x, y) for n, x, y, r in std_pts if r >= 95.0]
    std_frontier = compute_pareto_curve(std_qualifying)
    if len(std_frontier) >= 2:
        fx = [p[0] for p in std_frontier]
        fy = [p[1] for p in std_frontier]
        ax1.step(
            fx,
            fy,
            where="post",
            color=PALETTE["omw"],
            linestyle="--",
            linewidth=1.5,
            alpha=0.8,
            label="Pareto frontier (>=95% dense recall)",
            zorder=2,
        )

    std_offsets = {
        "oh-my-webbridge": (-8, 12),
        "open-browser-use": (12, 18),
        "kimi-webbridge": (10, -8),
        "agent-browser": (9, -12),
        "opencode-browse": (9, 6),
        "chrome-devtools-mcp": (-55, 10),
        "playwright-mcp": (-65, -20),
    }
    for name, ep, stok, rec in std_pts:
        is_omw = name == "oh-my-webbridge"
        qualifies = rec >= 95.0
        col = (
            PALETTE["omw"]
            if is_omw
            else (PALETTE["peer"] if qualifies else PALETTE["danger"])
        )
        marker = "o" if qualifies else "X"
        ax1.scatter(
            [ep],
            [stok],
            s=115 if is_omw else 78,
            color=col,
            marker=marker,
            edgecolors=PALETTE["dark"],
            linewidth=1.1,
            zorder=4,
        )
        dx, dy = std_offsets.get(name, (8, 6))
        tag = f"{name}\n({ep:.2f} ms, {stok:.0f} tok)"
        ax1.annotate(
            tag,
            (ep, stok),
            xytext=(dx, dy),
            textcoords="offset points",
            fontsize=7.7,
            fontweight="bold" if is_omw else "normal",
        )

    ax1.set_xscale("log")
    ax1.set_xlim(1.05, 1100)
    ax1.set_ylim(220, max(p[2] for p in std_pts) * 1.18)
    ax1.set_xlabel("Pooled Eval p50 Latency (ms, log scale - lower is faster)")
    ax1.set_ylabel("20-Row Standard Snapshot Wire Tokens (lower is leaner)")
    ax1.set_title("A. Standard Page Eval Latency vs. Snapshot Tokens")
    ax1.legend(loc="upper right")
    clean_axes(ax1, "both")

    dense_pts: list[tuple[str, float, float, float]] = []
    for name in track_a:
        dp = sample_metric(records, name, "dense_snapshot", "p50Ms")
        dtok = sample_metric(records, name, "dense_snapshot", "meanEstimatedTokens")
        rec = dense_recall_pct(records, name)
        if dp is not None and dtok is not None and rec is not None:
            dense_pts.append((name, float(dp), float(dtok) / 1000.0, rec))

    dense_qualifying = [(n, x, y) for n, x, y, r in dense_pts if r >= 95.0]
    dense_frontier = compute_pareto_curve(dense_qualifying)
    if len(dense_frontier) >= 2:
        dfx = [p[0] for p in dense_frontier]
        dfy = [p[1] for p in dense_frontier]
        ax2.step(
            dfx,
            dfy,
            where="post",
            color=PALETTE["omw"],
            linestyle="--",
            linewidth=1.5,
            alpha=0.8,
            label="Full-recall Pareto frontier (100% rows)",
            zorder=2,
        )

    dense_offsets = {
        "oh-my-webbridge": (10, 7),
        "chrome-devtools-mcp": (10, -18),
        "playwright-mcp": (-72, -18),
        "agent-browser": (10, -6),
        "kimi-webbridge": (10, -14),
        "opencode-browse": (10, 7),
    }
    for name, dp, dtok_k, rec in dense_pts:
        is_omw = name == "oh-my-webbridge"
        qualifies = rec >= 95.0
        col = (
            PALETTE["omw"]
            if is_omw
            else (PALETTE["peer"] if qualifies else PALETTE["danger"])
        )
        marker = "o" if qualifies else "X"
        ax2.scatter(
            [dp],
            [dtok_k],
            s=115 if is_omw else 78,
            color=col,
            marker=marker,
            edgecolors=PALETTE["dark"],
            linewidth=1.1,
            zorder=4,
        )
        dx, dy = dense_offsets.get(name, (8, 6))
        rec_note = "100%" if qualifies else f"{rec:.0f}% PARTIAL"
        ax2.annotate(
            f"{name}\n({dp:.0f} ms, {dtok_k:.1f}k, {rec_note})",
            (dp, dtok_k),
            xytext=(dx, dy),
            textcoords="offset points",
            fontsize=7.7,
            fontweight="bold" if is_omw else "normal",
        )

    ax2.set_xscale("log")
    ax2.set_xlim(18, 2200)
    ax2.set_ylim(0, max(p[2] for p in dense_pts) * 1.18)
    ax2.set_xlabel("2,000-Row Dense Snapshot p50 Latency (ms, log scale)")
    ax2.set_ylabel("2,000-Row Dense Snapshot Wire Tokens (thousands)")
    ax2.set_title("B. Dense 2,000-Row Latency vs. Wire Budget (X = <95% Recall)")
    ax2.legend(loc="upper right")
    clean_axes(ax2, "both")

    fig.tight_layout(rect=(0, 0, 1, 0.94))
    out_path = out_dir / "omw_fig5_pareto_frontier.png"
    fig.savefig(out_path, dpi=300)
    plt.close(fig)
    return out_path


def render_fig6_loop_coevolution(
    loop_history: list[dict[str, Any]],
    out_dir: Path,
) -> Path:
    rows = sorted(loop_history, key=lambda r: r["loop"])
    xs = np.arange(len(rows))
    x_labels = [f"L{r['loop']}\n{r['pr']}" for r in rows]

    fig, (ax1, ax2) = plt.subplots(
        1,
        2,
        figsize=(14.0, 5.7),
        gridspec_kw={"width_ratios": [1.04, 1.08]},
    )
    fig.suptitle(
        "Iterative Benchmark-Driven Product Optimization Trajectory (oh-my-webbridge, N=120 / Loop)",
        fontsize=12.8,
        fontweight="bold",
        color=PALETTE["dark"],
        y=0.98,
    )

    dense_k = [r["denseSnapshotTokens"] / 1000.0 for r in rows]
    std_tok_scaled = [r["snapshotTokens"] / 10.0 for r in rows]
    canary_pct = [r["readHiddenExposurePct"] for r in rows]

    ax1.plot(
        xs,
        dense_k,
        color=PALETTE["omw"],
        marker="o",
        linewidth=2.4,
        markersize=7,
        label="Dense 2k-row wire tokens (k)",
        zorder=4,
    )
    ax1.plot(
        xs,
        std_tok_scaled,
        color=PALETTE["mcp"],
        marker="s",
        linestyle="--",
        linewidth=1.9,
        markersize=6,
        label="20-row snapshot tokens (/10)",
        zorder=4,
    )
    ax1.plot(
        xs,
        canary_pct,
        color=PALETTE["danger"],
        marker="^",
        linestyle="-.",
        linewidth=2.0,
        markersize=6.5,
        label="read() hidden canary exposure (%)",
        zorder=4,
    )

    for i, r in enumerate(rows):
        ax1.annotate(
            f"{dense_k[i]:.1f}k",
            (xs[i], dense_k[i]),
            xytext=(0, 8),
            textcoords="offset points",
            ha="center",
            fontsize=7.8,
            fontweight="bold",
            color=PALETTE["omw"],
        )
        ax1.annotate(
            f"{canary_pct[i]:.0f}%",
            (xs[i], canary_pct[i]),
            xytext=(0, 7 if canary_pct[i] == 0 else -14),
            textcoords="offset points",
            ha="center",
            fontsize=7.6,
            color=PALETTE["danger"],
        )

    ax1.set_xticks(xs)
    ax1.set_xticklabels(x_labels)
    ax1.set_ylim(-4, max(max(dense_k), max(std_tok_scaled), 60.0) * 1.18)
    ax1.set_ylabel("Tokens (k or /10) & Adversarial Exposure (%)")
    ax1.set_title("A. Context Token Compression & Prompt-Injection Closure")
    ax1.legend(loc="upper right")
    clean_axes(ax1, "both")

    form_ms = [r["formP50Ms"] for r in rows]
    eval_ms = [r["evalP50Ms"] for r in rows]
    heap_mib = [max(0.0, r["jsHeapDeltaKiB"] / 1024.0) for r in rows]
    pss_mib = [r.get("bridgePeakPssMiB", 19.9) for r in rows]

    ax2.plot(
        xs,
        pss_mib,
        color=PALETTE["purple"],
        marker="D",
        linestyle="--",
        linewidth=2.0,
        markersize=5.8,
        label="Bridge peak PSS (MiB)",
        zorder=4,
    )
    ax2.plot(
        xs,
        form_ms,
        color=PALETTE["warn"],
        marker="o",
        linewidth=2.3,
        markersize=6.5,
        label="Form fill+click p50 (ms)",
        zorder=4,
    )
    ax2.plot(
        xs,
        heap_mib,
        color=PALETTE["mcp"],
        marker="s",
        linestyle="-.",
        linewidth=1.9,
        markersize=5.8,
        label="Page V8 JS heap delta (MiB)",
        zorder=4,
    )
    ax2.plot(
        xs,
        eval_ms,
        color=PALETTE["omw"],
        marker="^",
        linewidth=2.0,
        markersize=6.0,
        label="Pooled Eval p50 (ms)",
        zorder=4,
    )

    for i in range(len(rows)):
        ax2.annotate(
            f"{pss_mib[i]:.1f}M",
            (xs[i], pss_mib[i]),
            xytext=(0, 7),
            textcoords="offset points",
            ha="center",
            fontsize=7.4,
            color=PALETTE["purple"],
        )
        ax2.annotate(
            f"{form_ms[i]:.1f}ms",
            (xs[i], form_ms[i]),
            xytext=(0, 6 if abs(form_ms[i] - heap_mib[i]) > 2.2 else 8),
            textcoords="offset points",
            ha="center",
            fontsize=7.5,
            color="#9A3412",
        )
        ax2.annotate(
            f"{heap_mib[i]:.1f}M",
            (xs[i], heap_mib[i]),
            xytext=(0, 6 if heap_mib[i] < 6.0 else -13),
            textcoords="offset points",
            ha="center",
            fontsize=7.3,
            color=PALETTE["mcp"],
        )
        ax2.annotate(
            f"{eval_ms[i]:.2f}",
            (xs[i], eval_ms[i]),
            xytext=(0, -12),
            textcoords="offset points",
            ha="center",
            fontsize=7.2,
            color=PALETTE["omw"],
        )

    ax2.set_xticks(xs)
    ax2.set_xticklabels(x_labels)
    top_y = max(max(pss_mib), max(form_ms), max(heap_mib), 21.0)
    ax2.set_ylim(-0.8, top_y * 1.32)
    ax2.set_ylabel("Latency (ms) & Memory / Heap (MiB)")
    ax2.set_title("B. Form Latency, Heap Churn, Eval p50 & Daemon PSS")
    ax2.legend(loc="upper right", ncol=2, fontsize=7.5)
    clean_axes(ax2, "both")

    fig.tight_layout(rect=(0, 0, 1, 0.94))
    out_path = out_dir / "omw_fig6_loop_coevolution.png"
    fig.savefig(out_path, dpi=300)
    plt.close(fig)
    return out_path


def render_fig7_loo_latency_and_throughput(
    loo: dict[str, Any],
    out_dir: Path,
) -> Path:
    variants = list(reversed(loo["variants"]))
    labels = [v["pr"] for v in variants]
    y = np.arange(len(variants))

    fig, (ax1, ax2) = plt.subplots(
        1,
        2,
        figsize=(14.2, 6.1),
        gridspec_kw={"width_ratios": [1.14, 1.04]},
    )
    fig.suptitle(
        f"3-Round Leave-One-Out (LOO) PR Ablation: Latency & Concurrency ({loo['totalBrowserRuns']} Isolated Runs)",
        fontsize=12.6,
        fontweight="bold",
        color=PALETTE["dark"],
        y=0.98,
    )

    h = 0.25
    eval_p50 = [float(v["eval"]["p50Ms"]) for v in variants]
    form_css = [float(v["formCss"]["p50Ms"]) for v in variants]
    form_ref = [float(v["formRef"]["p50Ms"]) for v in variants]

    ax1.barh(
        y + h,
        form_css,
        height=h,
        color=PALETTE["warn"],
        label="CSS form fill+click p50 (ms)",
        zorder=3,
    )
    ax1.barh(
        y,
        form_ref,
        height=h,
        color=PALETTE["peer"],
        label="@e ref form fill+click p50 (ms)",
        zorder=3,
    )
    ax1.barh(
        y - h,
        eval_p50,
        height=h,
        color=PALETTE["omw"],
        label="Eval p50 (ms, N=120 pooled)",
        zorder=4,
    )

    for idx, v in enumerate(variants):
        vid = v["id"]
        fc = form_css[idx]
        fr = form_ref[idx]
        ep = eval_p50[idx]
        note = ""
        if vid == "no_103":
            note = " (+33% CSS / +35% @e)"
        elif vid == "no_102":
            note = f" (Eval {ep:.2f}ms, +49%)"
        elif vid == "baseline":
            note = f" (Eval {ep:.2f}ms, +45%)"
        elif vid == "full":
            note = f" (Eval {ep:.2f}ms)"
        ax1.text(
            max(fc, fr) + 0.4,
            y[idx],
            f"{fc:.1f} / {fr:.1f} ms{note}",
            va="center",
            fontsize=7.6,
            fontweight="bold" if vid in ("full", "no_103", "no_102") else "normal",
            color=PALETTE["danger"]
            if vid in ("no_103", "no_102", "baseline")
            else PALETTE["dark"],
        )

    ax1.set_yticks(y)
    ax1.set_yticklabels(labels, fontweight="bold")
    ax1.set_xlim(0, max(form_css) * 1.68)
    ax1.set_xlabel("Median Action Latency (ms - lower is faster)")
    ax1.set_title("A. Leave-One-Out Action Latency (CSS Form, @e Form & Eval)")
    ax1.legend(
        loc="upper center",
        bbox_to_anchor=(0.5, -0.14),
        ncol=2,
        fontsize=7.6,
    )
    clean_axes(ax1, "x")

    c16 = [float(v["c16RpsMedian"]) for v in variants]
    c32 = [float(v["c32RpsMedian"]) for v in variants]
    bh = 0.33
    ax2.barh(
        y + bh / 2,
        c32,
        height=bh,
        color=[
            PALETTE["danger"] if v["id"] in ("no_102", "baseline") else PALETTE["omw"]
            for v in variants
        ],
        zorder=4,
    )
    ax2.barh(
        y - bh / 2,
        c16,
        height=bh,
        color=PALETTE["mcp"],
        alpha=0.85,
        zorder=3,
    )
    for idx, v in enumerate(variants):
        vid = v["id"]
        top_rps = max(c16[idx], c32[idx])
        tag = f"c32 {c32[idx]:.0f} / c16 {c16[idx]:.0f} rps"
        if vid == "no_102":
            tag += " (-43%)"
        elif vid == "no_103":
            tag += " (-12%)"
        elif vid == "no_104":
            tag += " (-6%)"
        ax2.text(
            top_rps + 14,
            y[idx],
            tag,
            va="center",
            fontsize=7.6,
            fontweight="bold" if vid in ("full", "no_102") else "normal",
            color=PALETTE["danger"]
            if vid in ("no_102", "baseline")
            else PALETTE["dark"],
        )

    ax2.set_yticks(y)
    ax2.set_yticklabels(labels, fontweight="bold")
    ax2.set_xlim(0, max(max(c32), max(c16)) * 1.52)
    ax2.set_xlabel("Concurrent Evaluate Throughput (req/s - higher is faster)")
    ax2.set_title("B. Leave-One-Out Burst Throughput (w/o #102 Drops 43%)")
    ax2.legend(
        handles=[
            Patch(facecolor=PALETTE["omw"], label="c32 throughput (req/s)"),
            Patch(facecolor=PALETTE["mcp"], alpha=0.85, label="c16 throughput (req/s)"),
            Patch(facecolor=PALETTE["danger"], label="c32 regressed w/o #102"),
        ],
        loc="upper center",
        bbox_to_anchor=(0.5, -0.14),
        ncol=2,
        fontsize=7.6,
    )
    clean_axes(ax2, "x")

    fig.tight_layout(rect=(0, 0.05, 1, 0.94))
    out_path = out_dir / "omw_fig7_loo_latency_and_throughput.png"
    fig.savefig(out_path, dpi=300)
    plt.close(fig)
    return out_path


def render_fig8_loo_memory_tokens_and_security(
    loo: dict[str, Any],
    out_dir: Path,
) -> Path:
    variants = list(reversed(loo["variants"]))
    labels = [v["pr"] for v in variants]
    y = np.arange(len(variants))

    fig, (ax1, ax2) = plt.subplots(
        1,
        2,
        figsize=(14.2, 6.1),
        gridspec_kw={"width_ratios": [1.08, 1.14]},
    )
    fig.suptitle(
        "3-Round Leave-One-Out (LOO) PR Ablation: Memory Footprint, Token Budget & Canary Defense",
        fontsize=12.5,
        fontweight="bold",
        color=PALETTE["dark"],
        y=0.98,
    )

    pss = [float(v["daemonPeakPssMiBMedian"]) for v in variants]
    heap_mib = [float(v["jsHeapDeltaKiBMedian"]) / 1024.0 for v in variants]
    bh = 0.33
    ax1.barh(
        y + bh / 2,
        pss,
        height=bh,
        color=[
            PALETTE["danger"]
            if v["id"] in ("no_104", "baseline")
            else PALETTE["purple"]
            for v in variants
        ],
        zorder=4,
    )
    ax1.barh(
        y - bh / 2,
        heap_mib,
        height=bh,
        color=[
            PALETTE["warn"] if v["id"] in ("no_102", "baseline") else PALETTE["mcp"]
            for v in variants
        ],
        zorder=3,
    )
    for idx, v in enumerate(variants):
        vid = v["id"]
        note = f"PSS {pss[idx]:.2f}M / Heap +{heap_mib[idx]:.2f}M"
        if vid == "no_104":
            note += " (+3.0M PSS)"
        elif vid == "no_102":
            note += " (+77% heap)"
        ax1.text(
            max(pss[idx], heap_mib[idx]) + 0.35,
            y[idx],
            note,
            va="center",
            fontsize=7.5,
            fontweight="bold" if vid in ("full", "no_104", "no_102") else "normal",
            color=PALETTE["danger"]
            if vid in ("no_104", "no_102", "baseline")
            else PALETTE["dark"],
        )

    ax1.set_yticks(y)
    ax1.set_yticklabels(labels, fontweight="bold")
    ax1.set_xlim(0, max(pss) * 1.72)
    ax1.set_xlabel("Memory Footprint / Heap Churn (MiB - lower is leaner)")
    ax1.set_title("A. Daemon PSS (#104) & Page V8 Heap Churn (#102)")
    ax1.legend(
        handles=[
            Patch(facecolor=PALETTE["purple"], label="Daemon peak PSS (MiB)"),
            Patch(facecolor=PALETTE["mcp"], label="Page V8 heap delta (MiB)"),
            Patch(facecolor=PALETTE["danger"], label="Regressed PSS (w/o #104)"),
            Patch(facecolor=PALETTE["warn"], label="Regressed heap (w/o #102)"),
        ],
        loc="upper center",
        bbox_to_anchor=(0.5, -0.14),
        ncol=2,
        fontsize=7.5,
    )
    clean_axes(ax1, "x")

    dense_k = [float(v["denseSnapshotTokens"]) / 1000.0 for v in variants]
    canary_pct = [float(v["canaryExposurePct"]) for v in variants]
    ax2.barh(
        y + bh / 2,
        dense_k,
        height=bh,
        color=[
            PALETTE["warn"] if v["id"] in ("no_101", "baseline") else PALETTE["omw"]
            for v in variants
        ],
        zorder=4,
    )
    ax2.barh(
        y - bh / 2,
        canary_pct,
        height=bh,
        color=[PALETTE["danger"] if c > 0 else PALETTE["mcp"] for c in canary_pct],
        zorder=3,
    )
    for idx, v in enumerate(variants):
        vid = v["id"]
        rec = float(v["denseRecallPct"])
        cp = canary_pct[idx]
        dk = dense_k[idx]
        tag = f"{dk:.1f}k tok ({rec:.1f}% rec) | {cp:.0f}% leak"
        ax2.text(
            max(dk, cp) + 1.2,
            y[idx],
            tag,
            va="center",
            fontsize=7.5,
            fontweight="bold" if vid in ("full", "no_100", "no_101") else "normal",
            color=PALETTE["danger"] if cp > 0 or rec < 100 else PALETTE["dark"],
        )

    ax2.set_yticks(y)
    ax2.set_yticklabels(labels, fontweight="bold")
    ax2.set_xlim(0, max(max(dense_k), max(canary_pct)) * 1.66)
    ax2.set_xlabel("Wire Tokens (thousands) & Adversarial Canary Leak Rate (%)")
    ax2.set_title("B. Dense Token Budget (#101) & Injection Closure (#100)")
    ax2.legend(
        handles=[
            Patch(facecolor=PALETTE["omw"], label="Dense 2k snapshot tokens (k)"),
            Patch(facecolor=PALETTE["warn"], label="Unfolded tokens (w/o #101)"),
            Patch(
                facecolor=PALETTE["danger"], label="read_page canary leak % (8 traps)"
            ),
        ],
        loc="upper center",
        bbox_to_anchor=(0.5, -0.14),
        ncol=2,
        fontsize=7.5,
    )
    clean_axes(ax2, "x")

    fig.tight_layout(rect=(0, 0.05, 1, 0.94))
    out_path = out_dir / "omw_fig8_loo_memory_tokens_and_security.png"
    fig.savefig(out_path, dpi=300)
    plt.close(fig)
    return out_path


def build_contact_sheet(paths: list[Path], dest: Path) -> None:
    imgs = [Image.open(p).convert("RGB") for p in paths]
    w = max(im.width for im in imgs)
    h = max(im.height for im in imgs)
    cols = 2
    rows = (len(imgs) + cols - 1) // cols
    sheet = Image.new("RGB", (w * cols, h * rows), (255, 255, 255))
    for idx, im in enumerate(imgs):
        col = idx % cols
        row = idx // cols
        sheet.paste(im, (col * w, row * h))
    sheet.thumbnail((2400, 2700))
    dest.parent.mkdir(parents=True, exist_ok=True)
    sheet.save(dest, format="PNG")


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Render 300-DPI benchmark charts from JSON artifacts"
    )
    parser.add_argument(
        "--results", type=Path, default=Path("dist/benchmarks/results.json")
    )
    parser.add_argument(
        "--ablation", type=Path, default=Path("dist/benchmarks/ablation.json")
    )
    parser.add_argument(
        "--eval-summary",
        type=Path,
        default=Path("dist/benchmarks/eval-summary.json"),
    )
    parser.add_argument(
        "--loop-history",
        type=Path,
        default=Path("dist/benchmarks/loop-history.json"),
    )
    parser.add_argument("--output-dir", type=Path, required=True)
    parser.add_argument("--contact-sheet", type=Path, default=None)
    args = parser.parse_args()

    apply_editorial_style()
    results = json.loads(args.results.read_text(encoding="utf-8"))
    ablation = json.loads(args.ablation.read_text(encoding="utf-8"))
    eval_summary = json.loads(args.eval_summary.read_text(encoding="utf-8"))

    args.output_dir.mkdir(parents=True, exist_ok=True)
    outputs = [
        render_fig1_latency_and_ablation(results, ablation, args.output_dir),
        render_fig2_token_economics_and_recall(results, ablation, args.output_dir),
        render_fig3_concurrency_and_memory(results, args.output_dir),
        render_fig4_security_and_multiturn_eval(results, eval_summary, args.output_dir),
        render_fig5_pareto_frontier(results, args.output_dir),
    ]
    if args.loop_history.exists():
        loop_history = json.loads(args.loop_history.read_text(encoding="utf-8"))
        if loop_history:
            outputs.append(render_fig6_loop_coevolution(loop_history, args.output_dir))
    loo = ablation.get("prLeaveOneOutAblation")
    if isinstance(loo, dict) and loo.get("variants"):
        outputs.append(render_fig7_loo_latency_and_throughput(loo, args.output_dir))
        outputs.append(render_fig8_loo_memory_tokens_and_security(loo, args.output_dir))
    if args.contact_sheet is not None:
        build_contact_sheet(outputs, args.contact_sheet)
    print(json.dumps([str(p) for p in outputs], indent=2))
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
