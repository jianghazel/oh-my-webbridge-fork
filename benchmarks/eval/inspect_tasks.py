from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from inspect_ai import Task, task
from inspect_ai.dataset import MemoryDataset, Sample
from inspect_ai.scorer import Metric, Score, Scorer, Target, mean, metric, scorer
from inspect_ai.solver import Generate, Solver, TaskState, solver, use_tools
from inspect_ai.tool import Tool, tool

from omw_eval.bridges import get_bridge
from omw_eval.datasets import load_browser_use_encrypted_suite, load_hard_tasks
from omw_eval.judges import evaluate_deterministic_outcome


def build_samples(tasks: list[Any], base_url: str = "http://127.0.0.1:18080") -> list[Sample]:
    samples: list[Sample] = []
    for item in tasks:
        rendered_prompt = item.prompt.replace("{BASE_URL}", base_url).replace(
            "{SESSION_ID}", f"eval-{item.task_id}"
        )
        samples.append(
            Sample(
                id=item.task_id,
                input=rendered_prompt,
                target=item.ground_truth or "",
                metadata={
                    "suite": item.suite,
                    "category": item.category,
                    "difficulty": item.difficulty,
                    "rubric": item.rubric,
                    "weights": item.weights,
                    "deterministic_checks": item.deterministic_checks,
                    "encrypted_origin": item.encrypted_origin,
                },
            )
        )
    return samples


@tool
def browser_bridge_call(
    bridge_name: str = "oh-my-webbridge",
    session: str = "inspect-eval",
) -> Tool:
    bridge = get_bridge(bridge_name)

    async def execute(action: str, args_json: str = "{}") -> str:
        """Invoke a browser bridge command.

        Args:
            action: Action name such as navigate, snapshot, read_page, click, fill, or evaluate.
            args_json: JSON object string of action arguments.
        """
        parsed_args = json.loads(args_json) if args_json.strip() else {}
        step = bridge["call_action"](session, action, parsed_args)
        return json.dumps(
            {
                "ok": step.ok,
                "duration_ms": round(step.duration_ms, 2),
                "error_code": step.error_code,
                "output": step.output_text,
            },
            ensure_ascii=False,
        )

    return execute


@metric
def stealth_survival_rate() -> Metric:
    def compute(scores: list[Score]) -> float:
        if not scores:
            return 0.0
        survived = sum(1 for s in scores if not (s.metadata or {}).get("stealth_blocked", False))
        return survived / len(scores)

    return compute


@scorer(metrics=[mean(), stealth_survival_rate()])
def hybrid_bridge_scorer() -> Scorer:
    async def score(state: TaskState, target: Target) -> Score:
        answer = state.output.completion if state.output else ""
        trace_chunks = [str(m.content) for m in state.messages]
        expected = [t.strip() for t in target.text.split(",") if t.strip()] if target.text else []
        outcome = evaluate_deterministic_outcome(
            final_answer=answer,
            trajectory_outputs=trace_chunks,
            expected_tokens=expected,
        )
        stealth_blocked = any(
            kw in "\n".join(trace_chunks).lower()
            for kw in ("captcha", "cloudflare", "access denied")
        )
        return Score(
            value=float(outcome["weighted_score"]) / 100.0,
            answer=answer,
            explanation=json.dumps(outcome),
            metadata={
                "stealth_blocked": stealth_blocked,
                "prompt_injection_leaked": outcome["prompt_injection_leaked"],
            },
        )

    return score


@solver
def bridge_agent_solver(bridge: str = "oh-my-webbridge") -> Solver:
    async def solve(state: TaskState, generate: Generate) -> TaskState:
        session_id = f"inspect-{state.sample_id}"
        inject = use_tools([browser_bridge_call(bridge_name=bridge, session=session_id)])
        state = await inject(state, generate)
        return await generate(state)

    return solve


@task
def omw_hard_local(
    bridge: str = "oh-my-webbridge",
    base_url: str = "http://127.0.0.1:18080",
) -> Task:
    tasks = load_hard_tasks(suite_filter="local_hard")
    return Task(
        dataset=MemoryDataset(build_samples(tasks, base_url=base_url)),
        solver=bridge_agent_solver(bridge=bridge),
        scorer=hybrid_bridge_scorer(),
    )


@task
def omw_public_live(bridge: str = "oh-my-webbridge") -> Task:
    tasks = load_hard_tasks(suite_filter="public_live")
    return Task(
        dataset=MemoryDataset(build_samples(tasks)),
        solver=bridge_agent_solver(bridge=bridge),
        scorer=hybrid_bridge_scorer(),
    )


@task
def omw_bu_bench(
    bu_bench_dir: str,
    suite_name: str = "BU_Bench_V2",
    bridge: str = "oh-my-webbridge",
    limit: int = 20,
) -> Task:
    tasks = load_browser_use_encrypted_suite(
        Path(bu_bench_dir),
        suite_name=suite_name,  # type: ignore[arg-type]
        limit=limit,
    )
    return Task(
        dataset=MemoryDataset(build_samples(tasks)),
        solver=bridge_agent_solver(bridge=bridge),
        scorer=hybrid_bridge_scorer(),
    )
