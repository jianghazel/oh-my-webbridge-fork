# Browser interface, challenge and agent evaluation benchmarks

For end-to-end task time, token usage and tool calls with the installed agent skill, see the [skill evaluation](skills/results.md). For multi-turn evaluations with [Inspect AI](https://github.com/UKGovernmentBEIS/inspect_evals), [browser-use/benchmark](https://github.com/browser-use/benchmark) (`BU_Bench_V2`, `BU_Bench_V1`, `Stealth_Bench_V1`, `consumer_bench` V10), [Promptfoo](https://www.promptfoo.dev/docs/guides/) and the local 8-task closed-loop runner (`run_local_agent_eval.py`), see the [agent evaluation suite](eval/README.md). For LLM tokenizer efficiency across 14 identifier encodings, see the [ID token benchmark](ids/README.md).

Run the deterministic local benchmark, layer-by-layer ablation, multi-turn agent evaluation and chart generator from the repository root on a Linux host:

```sh
pnpm install
npm ci --ignore-scripts --prefix benchmarks/tools
pnpm run build
go build -trimpath -ldflags='-s -w' -o dist/omw ./cmd/omw
node benchmarks/prepare.mjs
CHROME_BIN=/absolute/chrome CHROMEDRIVER_BIN=/matching/chromedriver node benchmarks/run.mjs
CHROME_BIN=/absolute/chrome node benchmarks/ablation.mjs
CHROME_BIN=/absolute/chrome CHROMEDRIVER_BIN=/matching/chromedriver uv run --directory benchmarks/eval python run_local_agent_eval.py
uv run --directory benchmarks/eval python ../visualize.py --output-dir dist/benchmarks/charts
```

The `checks` workflow downloads current stable Chrome for Testing and verifies every pinned vendor artifact against its SHA-256 digest before extracting it into `dist/benchmark-vendors`. NPM comparator versions and transitive dependencies are pinned in `tools/package-lock.json`. Measurement packages remain development-only and are never bundled with the extension or Go daemon.

## Track taxonomy and comparator matrix

Comparators are partitioned into three tracks so incompatible execution surfaces never mix in rankings or Pareto frontiers:

- Track A (`agent-bridge`): Out-of-process CLI, HTTP and MCP browser bridges built for autonomous agents, emitting semantic page snapshots and element references. Pareto optimality is computed strictly within Track A among bridges achieving `>= 95%` row recall on 2,000-row dense pages.
- Track B (`raw-engine`): Direct CDP and WebDriver automation libraries without an agent tool protocol, skill prompt or compacted semantic snapshot serializer.
- Track C (`compatibility-shim`): Cloud-coupled or login-gated commercial products exercised via local compatibility shims, third-party Native Messaging hosts or unauthenticated control-plane RPC probes. Track C entries are excluded from Track A and Track B rankings.

| Comparator               | Track                | Interface                                      | Snapshot format              | Execution mode                    | Upstream reference                                                                                                                          |
| ------------------------ | -------------------- | ---------------------------------------------- | ---------------------------- | --------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `oh-my-webbridge`        | `agent-bridge`       | HTTP daemon + Chrome/Firefox MV3               | `semantic-aria-compact`      | Automatic                         | [oh-my-webbridge](https://github.com/oh-my-webbridge/oh-my-webbridge)                                                                       |
| `kimi-webbridge`         | `agent-bridge`       | HTTP daemon (`2.0.39`) + Chrome MV3 (`2.0.40`) | `semantic-aria`              | Automatic (hash-pinned)           | [Kimi Browser Extension](https://www.kimi.com/en/products/kimi-browser-extension) / [install.sh](https://cdn.kimi.com/webbridge/install.sh) |
| `opencode-browse`        | `agent-bridge`       | MCP stdio + Rust relay + Chrome MV3 (`0.1.5`)  | `semantic-truncated-80`      | Automatic (hash-pinned)           | [OpenCode Browse](https://opencode.ai/product/browse) / [anomalyco/browse](https://github.com/anomalyco/browse)                             |
| `agent-browser`          | `agent-bridge`       | Native CLI (`0.40.0`) over CDP                 | `semantic-aria`              | Automatic (hash-pinned)           | [agent-browser v0.40.0](https://github.com/vercel-labs/agent-browser/tree/v0.40.0)                                                          |
| `playwright-mcp`         | `agent-bridge`       | MCP stdio server over CDP                      | `semantic-aria`              | Automatic                         | [Playwright MCP](https://github.com/microsoft/playwright-mcp)                                                                               |
| `chrome-devtools-mcp`    | `agent-bridge`       | MCP stdio server over CDP                      | `semantic-aria`              | Automatic                         | [Chrome DevTools MCP](https://github.com/ChromeDevTools/chrome-devtools-mcp)                                                                |
| `open-browser-use`       | `agent-bridge`       | Released MCP + native host (`0.1.12`)          | `dom-snapshot`               | Automatic (hash-pinned)           | [open-browser-use](https://github.com/open-browser-use/open-browser-use)                                                                    |
| `chrome-headless-new`    | `raw-engine`         | `Chrome --headless=new` + direct WebSocket CDP | `raw-cdp-full-ax-json`       | Automatic                         | [Chrome Headless](https://developer.chrome.com/docs/chromium/headless)                                                                      |
| `playwright`             | `raw-engine`         | Node library over CDP                          | `raw-cdp-full-ax-json`       | Automatic                         | [Playwright connectOverCDP](https://playwright.dev/docs/api/class-browsertype#browser-type-connect-over-cdp)                                |
| `puppeteer`              | `raw-engine`         | Node library over CDP                          | `raw-cdp-full-ax-json`       | Automatic                         | [Puppeteer connect](https://pptr.dev/api/puppeteer.puppeteer.connect)                                                                       |
| `pi-chrome-use`          | `raw-engine`         | Pi execution core (`1.1.1`, no model)          | `raw-cdp-full-ax-json`       | Automatic                         | [pi-chrome-use](https://www.npmjs.com/package/pi-chrome-use)                                                                                |
| `selenium`               | `raw-engine`         | WebDriver + matching ChromeDriver              | `raw-cdp-full-ax-json`       | Automatic                         | [Selenium WebDriver](https://www.selenium.dev/documentation/webdriver/)                                                                     |
| `axiom-ai`               | `compatibility-shim` | `@axiom_ai/api` (`1.4.0`) Step & Chrome API    | `page-metadata-only`         | Opt-in (`OMW_BENCH_AXIOM_LIVE`)   | [axiom.ai API](https://axiom.ai/docs/developer-hub/api/) / [axiom-api](https://github.com/axiom-browser-automation/axiom-api)               |
| `claude-in-chrome`       | `compatibility-shim` | Chrome MV3 + Claude Code (`claude --chrome`)   | `control-plane-rpc-only`     | Opt-in (`OMW_BENCH_CLAUDE_LOCAL`) | [Claude Code Chrome docs](https://code.claude.com/docs/en/chrome)                                                                           |
| `codex-chrome-extension` | `compatibility-shim` | Official ChatGPT Chrome extension + MCP host   | `double-escaped-cdp-ax-json` | Opt-in (`OMW_BENCH_CODEX_LOCAL`)  | [ChatGPT Chrome extension](https://learn.chatgpt.com/docs/chrome-extension)                                                                 |

`prepare.mjs` downloads pinned release binaries and extension archives without running shell installers, checks SHA-256 digests, strips CRX3 headers via `crx.mjs`, and records cold provisioning time and byte sizes in `dist/benchmark-vendors/provenance.json`. Unpacked vendor directories and third-party commercial CRX payloads remain gitignored under `dist/` or temporary directories and are never committed to the repository.

## Workloads, ablation and high-difficulty challenges

Every comparator runs in a fresh isolated Chrome profile against the same local HTTP server, `1280x720` viewport and Chrome binary across rotated rounds (`OMW_BENCH_ROUNDS=3` by default):

- Core workloads execute `evaluate` (`40/round`, `N=120` across 3 rounds), `read` (`20/round`), trusted `form` fill and click (`12/round`), `snapshot` (`10/round`), `concurrent_evaluate` across `c1`, `c4`, `c16` and `c32` (`64/level`), `payload_4096` and `payload_131072` (`8/round`), 2,000-row `dense_snapshot` and `dense_read` (`6/round`), and post-exception `errorRecoveryMs`.
- Built-in action-settle waits in upstream tools are preserved as shipped and documented alongside results: `@playwright/mcp` defaults to `--timeout-settle=500ms` (`config.d.ts:248`), `chrome-devtools-mcp` awaits `WaitForHelper.expectNavigationIn=100ms` (`WaitForHelper.js:76,253`), `opencode-browse` runs `aftermath::after` navigation probes (`aftermath.rs:71`) and slices snapshots at `maxItems=80` (`capture.js:1428`), and `kimi-webbridge` runs two `100ms` geometry/hover settle pauses plus focus-emulation teardown in `mouse_click` (`background.js:741`).
- `benchmarks/ablation.mjs` isolates `oh-my-webbridge` overhead across `L0` raw CDP WebSocket, `L1` Chrome MV3 `chrome.debugger.sendCommand`, `L2` full HTTP + Go daemon + encrypted `omw.v2` transport, `L3` raw `innerText` vs CSS/ARIA-filtered `read_page`, and `L4` default vs compact vs line-budgeted snapshots.
- Deterministic challenge cases verify `shadow_dom_pierce`, `iframe_reload_swap`, `spa_virtual_scroll_5k`, `rich_contenteditable`, decomposed `prg_idempotent_submit` (`writeSuccess`, `exactlyOnce`, `clientAck`, `navigationRecovery`, `retrySafe`), and `adversarial_a11y_injection` (`readHiddenExposureRate` and `snapshotHiddenExposureRate`).

## Statistical and resource accounting rules

- Multi-round pooling (`summarizePooledRounds`) reports `p99Ms` only when pooled sample count `N >= 100` (`n/a (N<100)` otherwise) and computes 95% median confidence intervals via two-stage hierarchical cross-round bootstrap resampling (`hierarchicalBootstrapMedianCi`).
- Process memory samples Linux `/proc/<pid>/smaps_rollup` (`PSS` and `USS`) alongside `RSS`, while `/proc/<pid>/stat` tracks `cpuMsPerOp` across worker, bridge and Chrome processes.
- Context token economics account for fixed upfront setup tokens (`mcpSchemaTokens` + `skillOrGuideTokens` from `SKILL.md` or `--help`), wire vs semantic tokens, `rowRecall` (`partial` when `< 95%`), and `duplicationRatio`.
- Static archive measurements on `/web2` report main HTML `docRequests` / `docBytes` separately from `subresourceRequests` / `subresourceBytes` across `none` (20 subresources), `anti-ad` (19 subresources) and `zen` (1 HTML document, 0 subresources).
