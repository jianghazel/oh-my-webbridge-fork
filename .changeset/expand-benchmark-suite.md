---
"oh-my-webbridge": minor
---

# Harden `read_page` visibility filtering, compact `snapshot` budgets and Track A/B/C benchmarks

<!-- security -->

`read_page` now walks rendered DOM and open Shadow DOM subtrees while stripping `aria-hidden="true"`, `hidden`, `inert`, `opacity: 0`, `font-size: 0`, `clip-path: inset(...)` / `clip: rect(0,0,0,0)` traps, clipped 1px boxes, and off-screen negative-coordinate elements across Chrome and Firefox, reducing hidden prompt-injection canary exposure from 50% to 0%. `snapshot` folds single-child `StaticText` containers in `compact: true` mode and accepts `maxLines` (`1..4000`, default `2000`) and `maxChars` (`256..192000`, default `100000`) budgets, cutting 2,000-row dense page wire tokens from 63,135 (`truncated: true`) to 40,411 (`100%` row recall, `truncated: false`).

The benchmark suite (`benchmarks/`) now partitions 15 comparators into Track A (`agent-bridge`), Track B (`raw-engine`), and Track C (`compatibility-shim`), adds [Kimi Browser Extension](https://www.kimi.com/en/products/kimi-browser-extension) (`2.0.39` / ext `2.0.40`), [OpenCode Browse](https://opencode.ai/product/browse) (`0.1.5`), [Claude in Chrome](https://code.claude.com/docs/en/chrome) and [axiom.ai](https://axiom.ai/docs/developer-hub/api/) (`@axiom_ai/api` `1.4.0`), enforces `N >= 100` pooled sample gating for `p99` with hierarchical cross-round bootstrap 95% confidence intervals, samples Linux `/proc/<pid>/smaps_rollup` PSS/USS and `/proc/<pid>/stat` CPU ms/op, audits 2,000-row snapshot recall and decomposed PRG `303` write safety, adds layer-by-layer overhead ablation (`benchmarks/ablation.mjs`), 300-DPI matplotlib visualization (`benchmarks/visualize.py`), and multi-turn closed-loop evaluation (`benchmarks/eval/` with [UK AISI Inspect AI](https://github.com/UKGovernmentBEIS/inspect_evals), [browser-use/benchmark](https://github.com/browser-use/benchmark) and [Promptfoo](https://www.promptfoo.dev/docs/guides/)). ([#99](https://github.com/oh-my-webbridge/oh-my-webbridge/pull/99))
