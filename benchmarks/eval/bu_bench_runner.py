from __future__ import annotations

import argparse
import json
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))

from omw_eval.bridges import BRIDGES, get_bridge
from omw_eval.datasets import (
    BU_ENCRYPTED_SUITES,
    load_browser_use_encrypted_suite,
    load_consumer_bench_v10,
    load_hard_tasks,
    task_public_metadata,
)


def main() -> int:
    parser = argparse.ArgumentParser(
        description="Unified high-difficulty and browser-use/benchmark evaluation CLI"
    )
    parser.add_argument(
        "--list-bridges",
        action="store_true",
        help="List registered browser bridges",
    )
    parser.add_argument(
        "--healthcheck-all",
        action="store_true",
        help="Probe availability of all registered browser bridges",
    )
    parser.add_argument(
        "--verify-datasets",
        action="store_true",
        help="Validate built-in hard tasks and optional browser-use/benchmark encrypted datasets",
    )
    parser.add_argument(
        "--bu-bench-dir",
        type=Path,
        default=None,
        help="Path to a local checkout of github.com/browser-use/benchmark",
    )
    args = parser.parse_args()

    if args.list_bridges:
        rows = [
            {"bridge": name, "category": category}
            for name, (category, _) in sorted(BRIDGES.items())
        ]
        print(json.dumps(rows, indent=2))
        return 0

    if args.healthcheck_all:
        report = {}
        for name in sorted(BRIDGES):
            ok, detail = get_bridge(name)["healthcheck"]()
            report[name] = {"ready": ok, "detail": detail}
        print(json.dumps(report, indent=2))
        return 0

    if args.verify_datasets:
        hard = load_hard_tasks()
        summary: dict[str, object] = {
            "omw_hard_tasks": {
                "count": len(hard),
                "local_hard": sum(1 for t in hard if t.suite == "local_hard"),
                "public_live": sum(1 for t in hard if t.suite == "public_live"),
                "adversarial": sum(1 for t in hard if t.difficulty == "adversarial"),
            }
        }
        if args.bu_bench_dir is not None:
            bu_stats: dict[str, object] = {}
            for suite_name in BU_ENCRYPTED_SUITES:
                loaded = load_browser_use_encrypted_suite(
                    args.bu_bench_dir,
                    suite_name=suite_name,  # type: ignore[arg-type]
                )
                bu_stats[suite_name] = {
                    "count": len(loaded),
                    "weighted_rubrics": sum(1 for t in loaded if t.weights),
                    "sample_public_meta": task_public_metadata(loaded[0]) if loaded else None,
                }
            consumer_rows = load_consumer_bench_v10(args.bu_bench_dir)
            bu_stats["consumer_bench_v10"] = {
                "retained_tasks": len(consumer_rows),
                "cart_endpoints": sum(1 for r in consumer_rows if r.get("endpoint") == "cart"),
                "info_endpoints": sum(
                    1 for r in consumer_rows if r.get("endpoint") == "public_information"
                ),
            }
            summary["browser_use_benchmark"] = bu_stats
        print(json.dumps(summary, indent=2))
        return 0

    parser.print_help()
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
