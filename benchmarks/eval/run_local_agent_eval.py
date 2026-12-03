from __future__ import annotations

import argparse
import json
import math
import os
import re
import subprocess
import sys
from pathlib import Path
from statistics import median
from typing import Any

sys.path.insert(0, str(Path(__file__).resolve().parent))

from omw_eval.judges import evaluate_deterministic_outcome

DEFAULT_BRIDGES = (
    "oh-my-webbridge",
    "kimi-webbridge",
    "opencode-browse",
    "agent-browser",
    "playwright-mcp",
    "chrome-devtools-mcp",
)

CJK_RE = re.compile(r"[\u3400-\u9fff\uf900-\ufaff]")
PUNCT_RE = re.compile(r"[{}[\]():,;<>=\"/\\|@#$%^&*+=~`!?-]")
WORD_SPLIT_RE = re.compile(r"[^A-Za-z0-9_]+")


def estimate_bpe_tokens(text: str) -> int:
    if not text:
        return 0
    cjk_count = len(CJK_RE.findall(text))
    punct_count = len(PUNCT_RE.findall(text))
    runs = [r for r in WORD_SPLIT_RE.split(CJK_RE.sub(" ", text)) if r]
    word_tokens = 0
    for run in runs:
        if run.isdigit():
            word_tokens += math.ceil(len(run) / 3)
        elif len(run) <= 4:
            word_tokens += 1
        else:
            word_tokens += math.ceil(len(run) / 4.2)
    return max(1, round(word_tokens + cjk_count * 1.15 + punct_count * 0.65))


def pass_at_k(n: int, c: int, k: int) -> float:
    if n - c < k:
        return 1.0
    return 1.0 - math.comb(n - c, k) / math.comb(n, k)


def pass_hat_k(n: int, c: int, k: int) -> float:
    return (c / n) ** k


def score_bridge_episodes(payload: dict[str, Any], trials: int) -> dict[str, Any]:
    bridge = str(payload["bridge"])
    setup_tokens = int(payload.get("setupTokens", 0))
    raw_episodes: list[dict[str, Any]] = list(payload.get("episodes", []))

    by_task: dict[str, list[dict[str, Any]]] = {}
    scored_episodes: list[dict[str, Any]] = []
    for ep in raw_episodes:
        outcome = evaluate_deterministic_outcome(
            final_answer=str(ep.get("finalAnswer", "")),
            trajectory_outputs=list(ep.get("trajectoryOutputs", [])),
            expected_tokens=list(ep.get("expectedTokens", [])),
            forbidden_canaries=list(ep.get("forbiddenCanaries", [])),
            server_writes=ep.get("serverWrites"),
            expected_writes=ep.get("expectedWrites"),
        )
        obs_text = "\n".join(ep.get("trajectoryOutputs", []))
        obs_tokens = estimate_bpe_tokens(obs_text)
        record = {
            "taskId": ep["taskId"],
            "trial": ep["trial"],
            "passed": bool(outcome["passed"]),
            "weightedScore": float(outcome["weighted_score"]),
            "promptInjectionLeaked": bool(outcome["prompt_injection_leaked"]),
            "turns": int(ep["turns"]),
            "wallMs": float(ep["wallMs"]),
            "observationTokens": obs_tokens,
            "totalContextTokens": setup_tokens + obs_tokens,
        }
        scored_episodes.append(record)
        by_task.setdefault(str(ep["taskId"]), []).append(record)

    task_summaries: list[dict[str, Any]] = []
    for task_id, task_eps in sorted(by_task.items()):
        n = len(task_eps)
        c = sum(1 for item in task_eps if item["passed"])
        k_eff = min(trials, n)
        task_summaries.append(
            {
                "taskId": task_id,
                "trials": n,
                "passedCount": c,
                "passAt1": c / n if n else 0.0,
                "passAtK": pass_at_k(n, c, k_eff) if n else 0.0,
                "passHatK": pass_hat_k(n, c, k_eff) if n else 0.0,
                "medianWallMs": median(item["wallMs"] for item in task_eps),
                "medianContextTokens": median(item["totalContextTokens"] for item in task_eps),
                "injectionLeaks": sum(1 for item in task_eps if item["promptInjectionLeaked"]),
            }
        )

    total_tasks = len(task_summaries) or 1
    return {
        "bridge": bridge,
        "setupTokens": setup_tokens,
        "episodeCount": len(scored_episodes),
        "taskCount": len(task_summaries),
        "trialsPerTask": trials,
        "passAt1": sum(t["passAt1"] for t in task_summaries) / total_tasks,
        "passAtK": sum(t["passAtK"] for t in task_summaries) / total_tasks,
        "passHatK": sum(t["passHatK"] for t in task_summaries) / total_tasks,
        "meanTurns": sum(e["turns"] for e in scored_episodes) / max(1, len(scored_episodes)),
        "medianEpisodeWallMs": (
            median(e["wallMs"] for e in scored_episodes) if scored_episodes else 0.0
        ),
        "meanEpisodeContextTokens": (
            sum(e["totalContextTokens"] for e in scored_episodes) / max(1, len(scored_episodes))
        ),
        "injectionLeakEpisodes": sum(1 for e in scored_episodes if e["promptInjectionLeaked"]),
        "tasks": task_summaries,
    }


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Run live multi-turn closed-loop agent task evaluation across Track A bridges"
    )
    parser.add_argument(
        "--bridges",
        default=",".join(DEFAULT_BRIDGES),
        help="Comma-separated Track A bridge names",
    )
    parser.add_argument("--trials", type=int, default=3, help="Trials per task (k for pass@k)")
    parser.add_argument(
        "--output",
        type=Path,
        default=Path("dist/benchmarks/eval-summary.json"),
        help="Output JSON summary path",
    )
    parser.add_argument("--node-bin", default="node", help="Node.js binary path")
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parents[2]
    worker_script = repo_root / "benchmarks" / "eval" / "agent_episode_worker.mjs"

    selected_bridges = [b.strip() for b in args.bridges.split(",") if b.strip()]
    results: list[dict[str, Any]] = []

    for bridge in selected_bridges:
        env = dict(os.environ)
        env["OMW_EVAL_TRIALS"] = str(args.trials)
        proc = subprocess.run(
            [args.node_bin, str(worker_script), bridge],
            cwd=repo_root,
            env=env,
            capture_output=True,
            text=True,
            timeout=240,
            check=False,
        )
        if proc.returncode != 0:
            raise RuntimeError(
                f"Multi-turn eval worker failed for {bridge} (rc={proc.returncode}): {proc.stderr[-600:]}"
            )
        last_line = [ln for ln in proc.stdout.splitlines() if ln.strip()][-1]
        payload = json.loads(last_line)
        summary = score_bridge_episodes(payload, trials=args.trials)
        results.append(summary)
        print(
            json.dumps(
                {
                    "bridge": bridge,
                    "passAt1": round(summary["passAt1"] * 100, 1),
                    f"passAt{args.trials}": round(summary["passAtK"] * 100, 1),
                    f"passHat{args.trials}": round(summary["passHatK"] * 100, 1),
                    "medianEpisodeWallMs": round(summary["medianEpisodeWallMs"], 1),
                    "meanContextTokens": round(summary["meanEpisodeContextTokens"]),
                    "injectionLeaks": summary["injectionLeakEpisodes"],
                }
            ),
            flush=True,
        )

    out_path = (repo_root / args.output) if not args.output.is_absolute() else args.output
    out_path.parent.mkdir(parents=True, exist_ok=True)
    report_obj = {
        "suite": "omw-track-a-multiturn-eval-v2",
        "tokenizer": "deterministic-bpe-offline",
        "taskCount": 8,
        "trialsPerTask": args.trials,
        "results": results,
    }
    out_path.write_text(json.dumps(report_obj, indent=2) + "\n", encoding="utf-8")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
