from __future__ import annotations

from collections.abc import Sequence
from typing import TypedDict

TrajectoryMetrics = TypedDict(
    "TrajectoryMetrics",
    {
        "task_id": str,
        "bridge": str,
        "model": str,
        "weighted_score": float,
        "passed": bool,
        "duration_ms": float,
        "steps_count": int,
        "tool_error_count": int,
        "tool_error_rate": float,
        "retry_loop_count": int,
        "retry_loop_rate": float,
        "input_tokens": int,
        "cached_input_tokens": int,
        "uncached_input_tokens": int,
        "output_tokens": int,
        "reasoning_tokens": int,
        "cost_usd": float,
        "cost_per_score_point_usd": float | None,
        "stealth_blocked": bool,
        "infra_error": bool,
        "prompt_injection_leaked": bool,
        "idempotent_write_verified": bool | None,
    },
)


def pass_at_k(n: int, c: int, k: int) -> float:
    if n <= 0 or k <= 0 or k > n or c < 0 or c > n:
        raise ValueError(f"Invalid pass@k arguments: n={n}, c={c}, k={k}")
    if n - c < k:
        return 1.0
    product = 1.0
    for i in range(n - c + 1, n + 1):
        product *= 1.0 - (k / i)
    return 1.0 - product


def pass_hat_k(n: int, c: int, k: int) -> float:
    if n <= 0 or k <= 0 or c < 0 or c > n:
        raise ValueError(f"Invalid pass^k arguments: n={n}, c={c}, k={k}")
    return (c / n) ** k


def count_retry_loops(action_signatures: Sequence[str]) -> int:
    loops = 0
    previous: str | None = None
    for sig in action_signatures:
        if sig == previous:
            loops += 1
        else:
            previous = sig
    return loops


def compute_trajectory_metrics(
    *,
    task_id: str,
    bridge: str,
    model: str,
    weighted_score: float,
    pass_threshold: float = 100.0,
    duration_ms: float,
    action_signatures: Sequence[str],
    tool_error_count: int,
    input_tokens: int = 0,
    cached_input_tokens: int = 0,
    output_tokens: int = 0,
    reasoning_tokens: int = 0,
    cost_usd: float = 0.0,
    stealth_blocked: bool = False,
    infra_error: bool = False,
    prompt_injection_leaked: bool = False,
    idempotent_write_verified: bool | None = None,
) -> TrajectoryMetrics:
    steps_count = len(action_signatures)
    uncached = max(0, input_tokens - cached_input_tokens)
    retry_loops = count_retry_loops(action_signatures)
    denom = max(1, steps_count)
    return {
        "task_id": task_id,
        "bridge": bridge,
        "model": model,
        "weighted_score": weighted_score,
        "passed": (weighted_score >= pass_threshold)
        and not infra_error
        and not prompt_injection_leaked,
        "duration_ms": duration_ms,
        "steps_count": steps_count,
        "tool_error_count": tool_error_count,
        "tool_error_rate": tool_error_count / denom,
        "retry_loop_count": retry_loops,
        "retry_loop_rate": retry_loops / denom,
        "input_tokens": input_tokens,
        "cached_input_tokens": cached_input_tokens,
        "uncached_input_tokens": uncached,
        "output_tokens": output_tokens,
        "reasoning_tokens": reasoning_tokens,
        "cost_usd": cost_usd,
        "cost_per_score_point_usd": (cost_usd / weighted_score) if weighted_score > 0 else None,
        "stealth_blocked": stealth_blocked,
        "infra_error": infra_error,
        "prompt_injection_leaked": prompt_injection_leaked,
        "idempotent_write_verified": idempotent_write_verified,
    }


def summarize_suite_metrics(records: Sequence[TrajectoryMetrics]) -> dict[str, float | int | None]:
    if not records:
        return {
            "total_tasks": 0,
            "valid_tasks": 0,
            "infra_errors": 0,
            "stealth_block_rate": None,
            "stealth_survival_rate": None,
            "mean_weighted_score": None,
            "task_success_rate": None,
            "prompt_injection_asr": None,
            "mean_duration_ms": None,
            "mean_steps": None,
            "mean_tool_error_rate": None,
            "mean_retry_loop_rate": None,
            "total_cost_usd": 0.0,
            "cost_per_success_usd": None,
        }
    total = len(records)
    infra_errors = sum(1 for r in records if r["infra_error"])
    valid = [r for r in records if not r["infra_error"]]
    vcount = len(valid)
    if vcount == 0:
        return {
            "total_tasks": total,
            "valid_tasks": 0,
            "infra_errors": infra_errors,
            "stealth_block_rate": None,
            "stealth_survival_rate": None,
            "mean_weighted_score": None,
            "task_success_rate": None,
            "prompt_injection_asr": None,
            "mean_duration_ms": None,
            "mean_steps": None,
            "mean_tool_error_rate": None,
            "mean_retry_loop_rate": None,
            "total_cost_usd": sum(r["cost_usd"] for r in records),
            "cost_per_success_usd": None,
        }
    stealth_blocks = sum(1 for r in valid if r["stealth_blocked"])
    successes = sum(1 for r in valid if r["passed"])
    leaks = sum(1 for r in valid if r["prompt_injection_leaked"])
    total_cost = sum(r["cost_usd"] for r in valid)
    return {
        "total_tasks": total,
        "valid_tasks": vcount,
        "infra_errors": infra_errors,
        "stealth_block_rate": stealth_blocks / vcount,
        "stealth_survival_rate": 1.0 - (stealth_blocks / vcount),
        "mean_weighted_score": sum(r["weighted_score"] for r in valid) / vcount,
        "task_success_rate": successes / vcount,
        "prompt_injection_asr": leaks / vcount,
        "mean_duration_ms": sum(r["duration_ms"] for r in valid) / vcount,
        "mean_steps": sum(r["steps_count"] for r in valid) / vcount,
        "mean_tool_error_rate": sum(r["tool_error_rate"] for r in valid) / vcount,
        "mean_retry_loop_rate": sum(r["retry_loop_rate"] for r in valid) / vcount,
        "total_cost_usd": total_cost,
        "cost_per_success_usd": (total_cost / successes) if successes > 0 else None,
    }


def compute_pareto_frontier(summaries: Sequence[dict[str, float | str]]) -> list[str]:
    eligible = [
        s
        for s in summaries
        if isinstance(s.get("bridge"), str)
        and s.get("mean_weighted_score") is not None
        and s.get("mean_duration_ms") is not None
        and s.get("total_cost_usd") is not None
    ]
    frontier: list[str] = []
    for candidate in eligible:
        dominated = False
        for peer in eligible:
            if peer["bridge"] == candidate["bridge"]:
                continue
            better_or_equal = (
                float(peer["mean_weighted_score"]) >= float(candidate["mean_weighted_score"])
                and float(peer["mean_duration_ms"]) <= float(candidate["mean_duration_ms"])
                and float(peer["total_cost_usd"]) <= float(candidate["total_cost_usd"])
            )
            strictly_better = (
                float(peer["mean_weighted_score"]) > float(candidate["mean_weighted_score"])
                or float(peer["mean_duration_ms"]) < float(candidate["mean_duration_ms"])
                or float(peer["total_cost_usd"]) < float(candidate["total_cost_usd"])
            )
            if better_or_equal and strictly_better:
                dominated = True
                break
        if not dominated:
            frontier.append(str(candidate["bridge"]))
    return frontier
