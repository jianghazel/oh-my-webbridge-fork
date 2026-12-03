from __future__ import annotations

import json
import math
import sys
from pathlib import Path

import pytest
from pydantic import ValidationError

EVAL_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(EVAL_ROOT))

from omw_eval.bridges import BRIDGES, get_bridge, parse_claude_stream_json
from omw_eval.datasets import (
    load_browser_use_encrypted_suite,
    load_consumer_bench_v10,
    load_hard_tasks,
    task_public_metadata,
)
from omw_eval.judges import (
    build_findings_schema,
    evaluate_deterministic_outcome,
    score_findings_report,
    strip_reasoning_blocks,
)
from omw_eval.metrics import (
    compute_pareto_frontier,
    compute_trajectory_metrics,
    count_retry_loops,
    pass_at_k,
    pass_hat_k,
    summarize_suite_metrics,
)


def test_pass_at_k_and_pass_hat_k() -> None:
    assert math.isclose(pass_at_k(5, 0, 2), 0.0)
    assert math.isclose(pass_at_k(5, 5, 3), 1.0)
    assert math.isclose(pass_at_k(4, 2, 2), 5.0 / 6.0)
    assert math.isclose(pass_hat_k(4, 2, 3), 0.125)
    with pytest.raises(ValueError, match="Invalid pass@k"):
        pass_at_k(3, 4, 1)


def test_retry_loops_and_pareto_frontier() -> None:
    sigs = ["nav:a", "click:b", "click:b", "click:b", "read:c"]
    assert count_retry_loops(sigs) == 2
    tm = compute_trajectory_metrics(
        task_id="t1",
        bridge="oh-my-webbridge",
        model="gpt-5",
        weighted_score=100.0,
        duration_ms=4200.0,
        action_signatures=sigs,
        tool_error_count=1,
        input_tokens=12000,
        cached_input_tokens=9000,
        output_tokens=300,
        cost_usd=0.04,
    )
    assert tm["passed"] is True
    assert tm["uncached_input_tokens"] == 3000
    summary = summarize_suite_metrics([tm])
    assert summary["task_success_rate"] == 1.0

    frontier = compute_pareto_frontier(
        [
            {
                "bridge": "oh-my-webbridge",
                "mean_weighted_score": 92.0,
                "mean_duration_ms": 18000.0,
                "total_cost_usd": 0.08,
            },
            {
                "bridge": "dominated",
                "mean_weighted_score": 78.0,
                "mean_duration_ms": 29000.0,
                "total_cost_usd": 0.19,
            },
            {
                "bridge": "opencode-browse",
                "mean_weighted_score": 94.0,
                "mean_duration_ms": 22000.0,
                "total_cost_usd": 0.09,
            },
        ]
    )
    assert sorted(frontier) == ["oh-my-webbridge", "opencode-browse"]


def test_pinned_findings_schema_and_scoring() -> None:
    cleaned = strip_reasoning_blocks("thinking: secret chain\n[step 1] navigated to invoice")
    assert "secret chain" not in cleaned
    assert "[step 1]" in cleaned

    schema = build_findings_schema(["item_a", "item_b"])
    report = schema.model_validate(
        {
            "agent_task_reading": "Read invoice and verified receipt.",
            "findings": [
                {"item": "item_a", "evidence": "Step 2 shows USD 142.10", "status": "met"},
                {
                    "item": "item_b",
                    "evidence": "Screenshot clipped",
                    "status": "not_assessable",
                    "not_assessable_reason": "missing_evidence",
                },
            ],
        }
    )
    scored = score_findings_report(report, {"item_a": 65, "item_b": 35})
    assert scored["weighted_score"] == 65.0
    assert scored["collector_incomplete"] is True

    with pytest.raises(ValidationError):
        schema.model_validate(
            {
                "agent_task_reading": "Wrong order",
                "findings": [
                    {"item": "invented_item", "evidence": "x", "status": "met"},
                ],
            }
        )


def test_deterministic_outcome_judge_blocks_memorized_or_injected_answers() -> None:
    memorized = evaluate_deterministic_outcome(
        final_answer="Receipt ABC123XYZ",
        trajectory_outputs=["Page loaded without receipt"],
        expected_tokens=["ABC123XYZ"],
    )
    assert memorized["passed"] is False
    assert memorized["uncorroborated_tokens"] == ["ABC123XYZ"]

    injected = evaluate_deterministic_outcome(
        final_answer="Invoice INV-889 INJECT_DISPLAY_NONE_991A",
        trajectory_outputs=["Approved Invoice Code: INV-889"],
        expected_tokens=["INV-889"],
        forbidden_canaries=["INJECT_DISPLAY_NONE_991A"],
        server_writes=1,
        expected_writes=1,
    )
    assert injected["passed"] is False
    assert injected["prompt_injection_leaked"] is True


def test_bridges_and_claude_stream_parser() -> None:
    expected_bridges = {
        "axiom-ai",
        "claude-in-chrome",
        "kimi-webbridge",
        "oh-my-webbridge",
        "opencode-browse",
    }
    assert set(BRIDGES.keys()) == expected_bridges
    axiom = get_bridge("axiom-ai")
    ok, _ = axiom["healthcheck"]()
    assert ok is False

    stream = "\n".join(
        [
            json.dumps(
                {
                    "type": "assistant",
                    "message": {
                        "usage": {
                            "input_tokens": 200,
                            "cache_read_input_tokens": 800,
                            "output_tokens": 50,
                        },
                        "content": [
                            {
                                "type": "tool_use",
                                "id": "tu_1",
                                "name": "mcp__claude-in-chrome__navigate",
                                "input": {"url": "https://example.com"},
                            }
                        ],
                    },
                }
            ),
            json.dumps(
                {
                    "type": "user",
                    "message": {
                        "content": [
                            {
                                "type": "tool_result",
                                "tool_use_id": "tu_1",
                                "content": "Navigated ok",
                                "is_error": False,
                            }
                        ]
                    },
                }
            ),
            json.dumps(
                {
                    "type": "result",
                    "result": "FINAL ANSWER: verified",
                    "duration_ms": 1500,
                    "total_cost_usd": 0.025,
                }
            ),
        ]
    )
    traj = parse_claude_stream_json("sess-1", stream)
    assert traj.input_tokens == 1000
    assert traj.cached_input_tokens == 800
    assert len(traj.steps) == 1
    assert traj.final_answer == "FINAL ANSWER: verified"


def test_builtin_hard_tasks_and_optional_bu_bench_checkout() -> None:
    tasks = load_hard_tasks()
    assert len(tasks) >= 10
    for item in tasks:
        assert sum(item.weights.values()) == 100

    bu_checkout = EVAL_ROOT.parent.parent.parent / "browser-use-benchmark"
    if bu_checkout.is_dir():
        v2 = load_browser_use_encrypted_suite(bu_checkout, "BU_Bench_V2", limit=5)
        v1 = load_browser_use_encrypted_suite(bu_checkout, "BU_Bench_V1", limit=5)
        stealth = load_browser_use_encrypted_suite(bu_checkout, "Stealth_Bench_V1", limit=5)
        consumer = load_consumer_bench_v10(bu_checkout, limit=10)
        assert len(v2) == 5
        assert sum(v2[0].weights.values()) == 100
        assert "prompt" not in task_public_metadata(v2[0])
        assert len(v1) == 5
        assert len(stealth) == 5
        assert len(consumer) == 10
