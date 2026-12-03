from __future__ import annotations

import base64
import hashlib
import json
import re
from pathlib import Path
from typing import Any, Literal

from cryptography.fernet import Fernet
from pydantic import Field, create_model, model_validator

BU_ENCRYPTED_SUITES = ("BU_Bench_V2", "BU_Bench_V1", "Stealth_Bench_V1")


def _validate_eval_task(task: Any) -> Any:
    if task.weights:
        if sum(task.weights.values()) != 100:
            raise ValueError(f"{task.task_id}: rubric weights must sum to 100")
        if any(v <= 0 for v in task.weights.values()):
            raise ValueError(f"{task.task_id}: rubric weights must be positive integers")
        if not task.rubric or not task.rubric.strip():
            raise ValueError(f"{task.task_id}: weighted tasks require a non-empty rubric")
        for item_id in task.weights:
            if not re.search(rf"\b{re.escape(item_id)}\b", task.rubric):
                raise ValueError(f"{task.task_id}: weighted item {item_id!r} missing in rubric")
    return task


EvalTaskModel = create_model(
    "EvalTask",
    task_id=(str, ...),
    suite=(str, ...),
    category=(str, ...),
    difficulty=(Literal["medium", "hard", "adversarial"], "hard"),
    prompt=(str, ...),
    start_url=(str | None, None),
    rubric=(str | None, None),
    weights=(dict[str, int], Field(default_factory=dict)),
    ground_truth=(str | None, None),
    deterministic_checks=(dict[str, str | int | bool], Field(default_factory=dict)),
    encrypted_origin=(bool, False),
    __validators__={"weights_check": model_validator(mode="after")(_validate_eval_task)},
)


def task_public_metadata(task: Any) -> dict[str, object]:
    prompt_sha256 = hashlib.sha256(task.prompt.encode("utf-8")).hexdigest()
    return {
        "task_id": task.task_id,
        "suite": task.suite,
        "category": task.category,
        "difficulty": task.difficulty,
        "prompt_sha256": prompt_sha256,
        "encrypted_origin": task.encrypted_origin,
        "weighted_item_count": len(task.weights),
    }


def load_hard_tasks(
    dataset_path: Path | None = None,
    suite_filter: str | None = None,
) -> list[Any]:
    path = dataset_path or (Path(__file__).resolve().parent.parent / "datasets" / "hard_tasks.json")
    raw = json.loads(path.read_text(encoding="utf-8"))
    tasks = [EvalTaskModel.model_validate(entry) for entry in raw["tasks"]]
    if suite_filter:
        tasks = [t for t in tasks if t.suite == suite_filter]
    return tasks


def load_browser_use_encrypted_suite(
    bu_bench_dir: Path,
    suite_name: Literal["BU_Bench_V2", "BU_Bench_V1", "Stealth_Bench_V1"] = "BU_Bench_V2",
    limit: int | None = None,
) -> list[Any]:
    if suite_name not in BU_ENCRYPTED_SUITES:
        raise ValueError(f"Unsupported BU suite {suite_name!r}, expected {BU_ENCRYPTED_SUITES}")
    enc_file = Path(bu_bench_dir) / f"{suite_name}.enc"
    if not enc_file.is_file():
        raise FileNotFoundError(f"Encrypted benchmark file not found: {enc_file}")
    key = base64.urlsafe_b64encode(hashlib.sha256(suite_name.encode("utf-8")).digest())
    decrypted_bytes = Fernet(key).decrypt(base64.b64decode(enc_file.read_bytes()))
    payload = json.loads(decrypted_bytes.decode("utf-8"))
    raw_tasks = payload["tasks"] if isinstance(payload, dict) and "tasks" in payload else payload

    tasks: list[Any] = []
    for entry in raw_tasks:
        tid = str(entry.get("task_id") or entry.get("id") or "")
        instruction = str(entry.get("confirmed_task") or entry.get("task") or "")
        if not tid or not instruction:
            raise ValueError(f"Malformed task entry in {suite_name}")
        category = str(entry.get("category") or entry.get("website") or suite_name)
        weights = entry.get("weights") if suite_name == "BU_Bench_V2" else {}
        rubric = entry.get("rubric") if suite_name == "BU_Bench_V2" else None
        tasks.append(
            EvalTaskModel(
                task_id=tid,
                suite=suite_name,
                category=category,
                difficulty="hard",
                prompt=instruction,
                start_url=entry.get("website") if isinstance(entry.get("website"), str) else None,
                rubric=rubric,
                weights=weights or {},
                ground_truth=entry.get("answer"),
                encrypted_origin=True,
            )
        )
        if limit is not None and len(tasks) >= limit:
            break
    return tasks


def load_consumer_bench_v10(bu_bench_dir: Path, limit: int | None = None) -> list[dict[str, str]]:
    consumer_dir = Path(bu_bench_dir) / "consumer_bench"
    dataset = json.loads((consumer_dir / "dataset-v10.json").read_text(encoding="utf-8"))
    exclusions = json.loads((consumer_dir / "exclusions-v10.json").read_text(encoding="utf-8"))
    excluded_rows = (
        exclusions.get("excluded", exclusions) if isinstance(exclusions, dict) else exclusions
    )
    excluded_ids = {row["id"] if isinstance(row, dict) else str(row) for row in excluded_rows}
    rows = [t for t in dataset["tasks"] if t["id"] not in excluded_ids]
    return rows[:limit] if limit is not None else rows
