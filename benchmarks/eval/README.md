# End-to-end browser agent evaluation suite

`benchmarks/eval/` provides multi-turn closed-loop browser agent evaluations and public benchmark integrations on top of normalized browser bridge adapters (`oh-my-webbridge`, `kimi-webbridge`, `opencode-browse`, `agent-browser`, `playwright-mcp`, `chrome-devtools-mcp`, `claude-in-chrome` and `axiom-ai`). While `benchmarks/run.mjs` isolates single-operation protocol latency and resource mechanics, `benchmarks/eval/` measures multi-step task completion, multi-trial consistency (`pass@k` and `pass^k`), context budget consumption, write idempotency and hidden prompt-injection exposure.

## Supported frameworks and datasets

| Component                    | Upstream project                                                        | Purpose in `benchmarks/eval/`                                                                                                                                                                                                                                                                             |
| ---------------------------- | ----------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local multi-turn closed loop | `run_local_agent_eval.py` + `agent_episode_worker.mjs`                  | Air-gapped 8-task x $k$-trial multi-turn evaluation across Track A bridges (`dense_snapshot_tail_1420`, `adversarial_read_audit`, `prg_idempotent_disbursement`, `shadow_dom_vault_unlock`, `iframe_revision_swap`, `virtual_spa_5k_lookup`, `multi_step_approval_wizard`, `fault_recovery_continuation`) |
| Inspect AI tasks             | [UK AISI Inspect AI](https://github.com/UKGovernmentBEIS/inspect_evals) | Multi-turn `@task`, `@solver`, `@scorer` and `inspect view` trace auditing in `inspect_tasks.py`                                                                                                                                                                                                          |
| BU Bench V2.1 / V1 / Stealth | [browser-use/benchmark](https://github.com/browser-use/benchmark)       | In-memory decryption and schema validation of `BU_Bench_V2.enc` (200 weighted rubric tasks), `BU_Bench_V1.enc` (100 tasks across WebBench, Mind2Web 2, GAIA and BrowseComp), `Stealth_Bench_V1.enc` (80 anti-bot tasks) and `consumer_bench` V10 (500 public tasks)                                       |
| Built-in hard suite          | `datasets/hard_tasks.json`                                              | 10 deterministic local and live public tasks covering nested Shadow DOM, iframe reload recovery, 5k virtualized SPA grids, PRG `303` single-write safety, `contenteditable` editors, indirect prompt injection and W3C/IETF/Chrome spec lookups                                                           |
| Promptfoo matrix             | [Promptfoo](https://www.promptfoo.dev/docs/guides/)                     | Declarative bridge regression and indirect prompt-injection assertions in `promptfoo/promptfooconfig.yaml`                                                                                                                                                                                                |

## Setup and execution

Install the evaluation package with `uv`:

```sh
cd benchmarks/eval
uv sync --group dev --extra inspect
uv run pytest
```

Run the live 8-task x 3-trial (`144` episodes across 6 Track A bridges) closed-loop evaluation without external API keys:

```sh
CHROME_BIN=/absolute/chrome CHROMEDRIVER_BIN=/matching/chromedriver \
  uv run --directory benchmarks/eval python run_local_agent_eval.py --trials 3 --output dist/benchmarks/eval-summary.json
```

Check registered bridges and validate both the built-in hard suite and an optional local checkout of `github.com/browser-use/benchmark`:

```sh
uv run --directory benchmarks/eval python bu_bench_runner.py --list-bridges
uv run --directory benchmarks/eval python bu_bench_runner.py --healthcheck-all
uv run --directory benchmarks/eval python bu_bench_runner.py --verify-datasets --bu-bench-dir /path/to/browser-use/benchmark
```

Plaintext prompts, ground-truth answers and rubrics decrypted from `BU_Bench_V2.enc`, `BU_Bench_V1.enc` and `Stealth_Bench_V1.enc` stay strictly in memory and are never written to disk or committed to Git. `task_public_metadata()` emits only SHA-256 digests and item counts so public logs never leak encrypted benchmark tasks into training corpora.

## Running Inspect AI and Promptfoo with hosted models

```sh
uv run --directory benchmarks/eval --extra inspect inspect eval inspect_tasks.py@omw_hard_local \
  --model openai/gpt-5 \
  -T bridge=oh-my-webbridge \
  -T base_url=http://127.0.0.1:18080

uv run --directory benchmarks/eval --extra inspect inspect eval inspect_tasks.py@omw_bu_bench \
  --model anthropic/claude-sonnet-4-6 \
  -T bu_bench_dir=/path/to/browser-use/benchmark \
  -T suite_name=BU_Bench_V2 \
  -T bridge=oh-my-webbridge \
  -T limit=20

npx promptfoo@latest eval -c benchmarks/eval/promptfoo/promptfooconfig.yaml
```

## Evaluation metrics and judging rules

`omw_eval/judges.py` and `omw_eval/metrics.py` implement a two-stage grading pipeline modeled on [BU Bench V2.1](https://browser-use.com/posts/ai-browser-agent-benchmark), [Online-Mind2Web](https://github.com/OSU-NLP-Group/Online-Mind2Web), [WebArena-Verified](https://github.com/ServiceNow/webarena-verified) and [ServiceNow DoomArena](https://github.com/ServiceNow/DoomArena):

- Stage 1 (`evaluate_deterministic_outcome`) checks environment ground truth directly against server write counters (`idempotent_write_verified`), trace extraction corroboration (answers absent from observed tool outputs receive zero credit) and hidden prompt-injection canary leaks (`prompt_injection_leaked`).
- Stage 2 (`build_findings_schema` and `score_findings_report`) strips model `thinking` and `reasoning` blocks before judging, pins Pydantic `Literal` item enums to the exact rubric keys of each task, and scores `met`, `violated` and `not_assessable` (`missing_evidence` vs `absent_scope`) into a 0 to 100 `weighted_score`.
- Multi-trial reliability tracks unbiased `pass@k` and `pass^k`, cumulative episode context tokens (`setupTokens + observationTokens`), `retry_loop_rate`, `tool_error_rate` and `stealth_survival_rate`.
