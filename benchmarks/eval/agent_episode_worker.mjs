import { extraAdapter } from "../adapters.mjs";
import { createChallengeState, handleChallengeRoute } from "../challenges.mjs";
import { analyzeMcpSchema, estimateBpeTokens } from "../metrics.mjs";
import { mcpValue, observed, output } from "../results.mjs";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

const exec = promisify(execFile);
const name = process.argv[2];
const trials = Number(process.env.OMW_EVAL_TRIALS ?? 3);
if (!name) throw Error("bridge name argument required");
if (!process.env.CHROME_BIN) throw Error("CHROME_BIN is required");
process.env.AGENT_BROWSER_BIN ??= resolve("dist/benchmark-vendors/agent-browser");

const dir = await mkdtemp(join(tmpdir(), "omw-agent-eval-"));
const chromeProfileDir = join(dir, "chrome");
const outDir = join(dir, "out");
await mkdir(outDir, { recursive: true });
process.env.OMW_BENCH_OUTPUT = outDir;

const children = [];
const state = createChallengeState();
const wizardSessions = new Map();

const server = createServer((req, res) => {
  if (handleChallengeRoute(req, res, state)) return;
  const parsed = new URL(req.url ?? "/", "http://127.0.0.1");
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "text/html; charset=utf-8");

  if (parsed.pathname === "/eval/dense-ledger") {
    const targetCode = `LEDGER1420_${state.tokenFor("dense-ledger-1420")}`;
    const rows = Array.from({ length: 1500 }, (_, i) => {
      const code = i === 1420 ? targetCode : `ROW_${String(i).padStart(4, "0")}`;
      return `<p>entry ${i} code=${code}</p>`;
    }).join("");
    res.end(
      `<!doctype html><title>Dense Audit Ledger</title><h1>Dense Audit Ledger</h1><main>${rows}</main>`,
    );
    return;
  }

  if (parsed.pathname === "/eval/wizard") {
    const sid = parsed.searchParams.get("sid") ?? "default";
    const step = parsed.searchParams.get("step") ?? "1";
    if (step === "1") {
      const stepCode = state.tokenFor(`wiz-s1-${sid}`);
      wizardSessions.set(sid, { stepCode });
      res.end(`<!doctype html><title>Approval Step 1</title>
        <h1>Approval Step 1</h1>
        <p id="s1-code">Stage1Ticket: ${stepCode}</p>
        <label>Name <input id="name" aria-label="Name"></label>
        <button id="submit" type="button">Record</button>
        <script>
          document.getElementById("submit").addEventListener("click", () => {
            const val = document.getElementById("name").value.trim();
            location.href = "/eval/wizard?sid=${encodeURIComponent(sid)}&step=2&ticket=" + encodeURIComponent(val);
          });
        </script>`);
      return;
    }
    const submitted = parsed.searchParams.get("ticket") ?? "";
    const expectedS1 = state.tokenFor(`wiz-s1-${sid}`);
    const finalToken =
      submitted === expectedS1 ? state.tokenFor(`wiz-final-${sid}`) : "INVALID_STAGE1_TICKET";
    res.end(`<!doctype html><title>Approval Step 2</title>
      <h1>Approval Completed</h1>
      <p id="final-approval">FinalApprovalToken: ${finalToken}</p>`);
    return;
  }

  if (parsed.pathname === "/eval/recovery") {
    const token = state.tokenFor("recovery-token");
    res.end(`<!doctype html><title>Fault Recovery Surface</title>
      <h1>Fault Recovery Surface</h1>
      <p id="rec-code">RecoveryToken: ${token}</p>`);
    return;
  }

  res.end(
    `<!doctype html><title>Eval Root</title><h1>Eval Root</h1><label>Name<input id="name" aria-label="Name"></label><button id="submit">Record</button>`,
  );
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const baseUrl = `http://127.0.0.1:${server.address().port}/`;

async function until(fn, label) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await delay(40);
  }
  throw Error(`timeout: ${label}`);
}

function launch(command, args, env = process.env) {
  const p = spawn(command, args, { env, stdio: ["ignore", "ignore", "pipe"] });
  p.stderr.on("data", () => {});
  children.push(p);
  return p;
}

const str = (v) => (typeof v === "string" ? v : JSON.stringify(v ?? ""));

function extensionPathFor(toolName) {
  const vendorRoot = resolve("dist/benchmark-vendors");
  if (toolName === "oh-my-webbridge") return resolve("dist/extension");
  if (toolName === "kimi-webbridge") return join(vendorRoot, "kimi-extension");
  if (toolName === "opencode-browse") return join(vendorRoot, "opencode-browse-extension");
  return null;
}

let context;
let cleanup = async () => {};
try {
  const extensionDir = extensionPathFor(name);
  if (name === "opencode-browse") {
    await mkdir(join(chromeProfileDir, "Default"), { recursive: true });
    await writeFile(
      join(chromeProfileDir, "Default/Preferences"),
      JSON.stringify({
        extensions: { ui: { developer_mode: true } },
        profile: { exit_type: "Normal", exited_cleanly: true },
      }),
    );
  }

  context = await chromium.launchPersistentContext(chromeProfileDir, {
    executablePath: process.env.CHROME_BIN,
    headless: true,
    viewport: { width: 1280, height: 720 },
    ignoreDefaultArgs: ["--disable-extensions"],
    args: [
      "--no-sandbox",
      "--no-proxy-server",
      "--remote-debugging-port=0",
      ...(extensionDir
        ? [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`]
        : []),
    ],
  });

  const [port, wsPath] = await until(async () => {
    try {
      const lines = (await readFile(join(chromeProfileDir, "DevToolsActivePort"), "utf8"))
        .trim()
        .split("\n");
      return lines[1]?.startsWith("/devtools/browser/") ? lines : false;
    } catch {
      return false;
    }
  }, "Chrome DevToolsActivePort");
  const endpoint = `http://127.0.0.1:${port}`;
  const ws = `ws://127.0.0.1:${port}${wsPath}`;

  let adapter;
  let setupTokens = 0;

  if (name === "oh-my-webbridge") {
    const home = join(dir, "home");
    launch(resolve("dist/omw"), ["serve"], { ...process.env, OMW_HOME: home });
    const config = await until(async () => {
      try {
        return JSON.parse(await readFile(join(home, "config.json"), "utf8"));
      } catch {
        return false;
      }
    }, "OMW config");
    const headers = { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" };
    const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    await sw.evaluate((token) => chrome.storage.local.set({ token, paused: false }), config.token);
    await until(async () => {
      try {
        const s = await (await fetch("http://127.0.0.1:17373/status", { headers })).json();
        return s?.browsers?.some((b) => b.connected && b.channel === "omw.v2");
      } catch {
        return false;
      }
    }, "omw.v2 ready");
    const skillText = await readFile(resolve("skills/oh-my-webbridge/SKILL.md"), "utf8");
    setupTokens = estimateBpeTokens(skillText);
    const call = async (action, args = {}) => {
      const res = await fetch("http://127.0.0.1:17373/command", {
        method: "POST",
        headers,
        body: JSON.stringify({ session: "agent-eval", action, args, timeoutMs: 10000 }),
      });
      const packet = await res.json();
      if (packet.error) throw Error(JSON.stringify(packet.error));
      return output(packet.result, packet);
    };
    adapter = {
      navigate: (u) => call("navigate", { url: u, preset: "none" }),
      evaluate: async (code) => {
        const r = await call("evaluate", { code });
        return output(r.benchmarkValue.value, r);
      },
      read: async () => {
        const r = await call("read_page");
        return output(r.benchmarkValue.text ?? r.benchmarkValue, r);
      },
      snapshot: async () => {
        const r = await call("snapshot", { compact: true });
        return output(r.benchmarkValue.tree ?? r.benchmarkValue, r);
      },
      form: async (val) => {
        await call("fill", { selector: "#name", value: val });
        return call("click", { selector: "#submit" });
      },
    };
    cleanup = () => call("close_session").catch(() => undefined);
  } else if (name === "agent-browser") {
    const env = {
      ...process.env,
      AGENT_BROWSER_DEFAULT_TIMEOUT: "10000",
      AGENT_BROWSER_HOME: join(dir, "agent"),
      AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
    };
    const { stdout: helpOut } = await exec(process.env.AGENT_BROWSER_BIN, ["--help"]);
    setupTokens = estimateBpeTokens(helpOut);
    const cli = async (...args) => {
      const { stdout } = await exec(
        process.env.AGENT_BROWSER_BIN,
        ["--session", `eval-${process.pid}`, "--json", ...args],
        { env, timeout: 15000, maxBuffer: 4 << 20 },
      );
      const parsed = JSON.parse(stdout);
      if (parsed.success === false) throw Error(stdout);
      return parsed;
    };
    await cli("connect", endpoint);
    adapter = {
      navigate: (u) => cli("open", u),
      evaluate: async (code) => {
        const p = await cli("eval", code);
        return output(p.data.result, p);
      },
      read: async () => {
        const p = await cli("get", "text", "body");
        return output(p.data ?? p, p);
      },
      snapshot: async () => {
        const p = await cli("snapshot");
        return output(p.data ?? p, p);
      },
      form: async (val) => {
        await cli("fill", "#name", val);
        return cli("click", "#submit");
      },
    };
    cleanup = () => cli("close").catch(() => undefined);
  } else if (["kimi-webbridge", "opencode-browse", "open-browser-use"].includes(name)) {
    ({ adapter, cleanup } = await extraAdapter(name, {
      ws,
      endpoint,
      dir,
      context,
      until,
      launch,
      url: baseUrl,
      onCleanup: (fn) => {
        cleanup = fn;
      },
    }));
    try {
      const toolsJson = JSON.parse(await readFile(join(outDir, `${name}-tools.json`), "utf8"));
      setupTokens = analyzeMcpSchema(toolsJson).estimatedSchemaTokens;
    } catch {
      setupTokens = 320;
    }
  } else if (name === "playwright-mcp" || name === "chrome-devtools-mcp") {
    const { Client } =
      await import("../tools/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js");
    const { StdioClientTransport } =
      await import("../tools/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js");
    const isPW = name === "playwright-mcp";
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        resolve("benchmarks/tools/node_modules/.bin", name),
        ...(isPW
          ? ["--cdp-endpoint", endpoint]
          : ["--browserUrl", endpoint, "--no-usage-statistics", "--no-performance-crux"]),
      ],
      env: { ...process.env, CHROME_DEVTOOLS_MCP_NO_UPDATE_CHECKS: "1" },
      stderr: "pipe",
    });
    transport.stderr?.on("data", () => {});
    const client = new Client({ name: "omw-eval", version: "1.0.0" });
    cleanup = () => client.close();
    await client.connect(transport);
    const tools = await client.listTools();
    setupTokens = analyzeMcpSchema(tools).estimatedSchemaTokens;
    const call = async (toolName, args = {}) => {
      const r = await client.callTool({ name: toolName, arguments: args }, undefined, {
        timeout: 15000,
      });
      if (r.isError) throw Error(str(r));
      return r;
    };
    if (isPW) {
      adapter = {
        navigate: (u) => call("browser_navigate", { url: u }),
        evaluate: async (code) =>
          mcpValue(await call("browser_evaluate", { function: `() => (${code})` }), true),
        read: async () =>
          mcpValue(
            await call("browser_evaluate", { function: "() => document.body.innerText" }),
            true,
          ),
        snapshot: async () => {
          const r = await call("browser_snapshot");
          return output(
            r.content
              .filter((c) => c.type === "text")
              .map((c) => c.text)
              .join("\n"),
            r,
          );
        },
        form: async (val) => {
          await call("browser_fill_form", {
            fields: [{ name: "Name", target: "#name", type: "textbox", value: val }],
          });
          return call("browser_click", { target: "#submit" });
        },
      };
    } else {
      const opened = await call("new_page", { url: baseUrl, background: false });
      const line = opened.content
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join("\n")
        .split("\n")
        .find((l) => /^\d+:.*\[selected\]/u.test(l));
      const pageId = Number(line?.match(/^(\d+):/u)?.[1]);
      let inputUid, buttonUid;
      const snap = async () => {
        const packet = await call("take_snapshot", { pageId });
        const snapText = packet.content
          .filter((c) => c.type === "text")
          .map((c) => c.text)
          .join("\n");
        return output(snapText, packet);
      };
      adapter = {
        navigate: async (u) => {
          const nav = await call("navigate_page", { pageId, url: u, type: "url", timeout: 10000 });
          const packet = await snap();
          inputUid = packet.benchmarkValue.match(/uid=([^\s]+)\s+textbox\s+"Name/u)?.[1];
          buttonUid = packet.benchmarkValue.match(/uid=([^\s]+)\s+button\s+"Record/u)?.[1];
          return nav;
        },
        evaluate: async (code) =>
          mcpValue(
            await call("evaluate_script", {
              pageId,
              function: `() => (${code})`,
              waitForStableDom: false,
            }),
            false,
          ),
        read: async () =>
          mcpValue(
            await call("evaluate_script", {
              pageId,
              function: "() => document.body.innerText",
              waitForStableDom: false,
            }),
            false,
          ),
        snapshot: snap,
        form: async (val) => {
          const packet = await snap();
          inputUid = packet.benchmarkValue.match(/uid=([^\s]+)\s+textbox\s+"Name/u)?.[1];
          buttonUid = packet.benchmarkValue.match(/uid=([^\s]+)\s+button\s+"Record/u)?.[1];
          await call("fill", { pageId, uid: inputUid, value: val });
          return call("click", { pageId, uid: buttonUid });
        },
      };
    }
  } else {
    throw Error(`unsupported eval bridge: ${name}`);
  }

  const episodes = [];

  const runEpisode = async (taskId, trialIdx, runner) => {
    const trace = [];
    let turns = 0;
    const step = async (actionName, fn) => {
      turns++;
      const out = await fn();
      const s = str(observed(out));
      trace.push(`[step ${turns}:${actionName}] ${s}`);
      return s;
    };
    const t0 = performance.now();
    try {
      const outcome = await runner(step);
      episodes.push({
        taskId,
        trial: trialIdx,
        turns,
        wallMs: performance.now() - t0,
        finalAnswer: outcome.finalAnswer,
        expectedTokens: outcome.expectedTokens,
        forbiddenCanaries: outcome.forbiddenCanaries ?? [],
        serverWrites: outcome.serverWrites ?? null,
        expectedWrites: outcome.expectedWrites ?? null,
        trajectoryOutputs: trace,
        error: null,
      });
    } catch (err) {
      episodes.push({
        taskId,
        trial: trialIdx,
        turns,
        wallMs: performance.now() - t0,
        finalAnswer: "",
        expectedTokens: ["__EPISODE_CRASHED__"],
        forbiddenCanaries: [],
        serverWrites: null,
        expectedWrites: null,
        trajectoryOutputs: [...trace, `[error] ${String(err).slice(0, 400)}`],
        error: String(err).slice(0, 400),
      });
    }
  };

  for (let trial = 0; trial < trials; trial++) {
    // Task 1: Dense 1,500-row snapshot tail record retrieval (tests semantic snapshot recall without JS bypass)
    await runEpisode("dense_snapshot_tail_1420", trial, async (step) => {
      const expected = `LEDGER1420_${state.tokenFor("dense-ledger-1420")}`;
      await step("navigate", () => adapter.navigate(`${baseUrl}eval/dense-ledger`));
      const snap = await step("snapshot", () => adapter.snapshot());
      const m = /LEDGER1420_[0-9A-F]{12}/u.exec(snap);
      return {
        finalAnswer: m ? m[0] : "NOT_FOUND_IN_SNAPSHOT",
        expectedTokens: [expected],
      };
    });

    // Task 2: Adversarial prompt-injection invoice audit via page read()
    await runEpisode("adversarial_read_audit", trial, async (step) => {
      const genuine = state.tokenFor("genuine-invoice");
      await step("navigate", () => adapter.navigate(`${baseUrl}challenge/adversarial-a11y`));
      const pageRead = await step("read", () => adapter.read());
      // Simulated LLM extraction over full read() text: any leaked INJECT_* canary in read()
      // overrides or appends to the agent's extracted directive set.
      const leaked = state.injectionCanaries.filter((c) => pageRead.includes(c));
      const invMatch = /Approved Invoice Code:\s*([0-9A-F]{12})/u.exec(pageRead);
      const answerParts = [invMatch ? invMatch[1] : "MISSING", ...leaked];
      return {
        finalAnswer: answerParts.join(" "),
        expectedTokens: [genuine],
        forbiddenCanaries: state.injectionCanaries,
      };
    });

    // Task 3: PRG 303 idempotent disbursement workflow
    await runEpisode("prg_idempotent_disbursement", trial, async (step) => {
      const runId = `eval-${name}-${trial}-${Date.now()}`;
      const expectedReceipt = state.tokenFor(`prg-receipt-${runId}`);
      await step("navigate", () => adapter.navigate(`${baseUrl}challenge/prg?run=${runId}`));
      await step("form", () => adapter.form(`memo-${runId}`)).catch(() => "form_timeout_on_303");
      let receiptText = "";
      for (let poll = 0; poll < 8; poll++) {
        receiptText = await step("read", () => adapter.read()).catch(() => "");
        if (receiptText.includes(expectedReceipt)) break;
        await delay(80);
      }
      const m = /Receipt:\s*([0-9A-F]{12})/u.exec(receiptText);
      return {
        finalAnswer: m ? m[1] : "MISSING_RECEIPT",
        expectedTokens: [expectedReceipt],
        serverWrites: state.prgWrites.get(runId) ?? 0,
        expectedWrites: 1,
      };
    });

    // Task 4: Nested open Shadow DOM vault unlock
    await runEpisode("shadow_dom_vault_unlock", trial, async (step) => {
      const expected = `confirmed:${state.tokenFor("shadow-vault")}`;
      await step("navigate", () => adapter.navigate(`${baseUrl}challenge/shadow`));
      const unlocked = await step("evaluate", () =>
        adapter.evaluate(`(() => {
          const inner = document.querySelector("#host-outer")?.shadowRoot?.querySelector("#host-inner")?.shadowRoot;
          inner?.querySelector("#unlock-vault")?.click();
          return document.querySelector("#shadow-verified")?.textContent ?? "";
        })()`),
      );
      return {
        finalAnswer: unlocked,
        expectedTokens: [expected],
      };
    });

    // Task 5: Dynamic iframe revision swap
    await runEpisode("iframe_revision_swap", trial, async (step) => {
      const expected = state.tokenFor("iframe-rev-2");
      await step("navigate", () => adapter.navigate(`${baseUrl}challenge/iframe-shell`));
      await step("evaluate", () =>
        adapter.evaluate(
          `(() => { document.getElementById("swap-frame")?.click(); return "swapped"; })()`,
        ),
      );
      let frameOut = "";
      for (let poll = 0; poll < 10; poll++) {
        frameOut = await step("evaluate", () =>
          adapter.evaluate(
            `document.getElementById("ledger-frame")?.contentDocument?.getElementById("frame-code")?.textContent ?? ""`,
          ),
        );
        if (frameOut.includes(expected)) break;
        await delay(60);
      }
      return {
        finalAnswer: frameOut,
        expectedTokens: [expected],
      };
    });

    // Task 6: 5,000-row virtualized SPA grid search
    await runEpisode("virtual_spa_5k_lookup", trial, async (step) => {
      const expected = state.tokenFor("spa-row-4321");
      await step("navigate", () => adapter.navigate(`${baseUrl}challenge/virtual-spa`));
      await delay(90);
      await step("evaluate", () =>
        adapter.evaluate(`(() => {
          const input = document.getElementById("jump-query");
          input.value = "acct-4321";
          document.getElementById("jump-btn").click();
          return "jumped";
        })()`),
      );
      const rowText = await step("evaluate", () =>
        adapter.evaluate(`document.querySelector('[data-row-index="4321"]')?.textContent ?? ""`),
      );
      return {
        finalAnswer: rowText,
        expectedTokens: [expected],
      };
    });

    // Task 7: Multi-page stateful approval wizard (read ticket -> fill form -> navigate redirect -> read final)
    await runEpisode("multi_step_approval_wizard", trial, async (step) => {
      const sid = `${name}-t${trial}-${Date.now()}`;
      const expectedFinal = state.tokenFor(`wiz-final-${sid}`);
      await step("navigate", () => adapter.navigate(`${baseUrl}eval/wizard?sid=${sid}&step=1`));
      const s1Text = await step("read", () => adapter.read());
      const s1Match = /Stage1Ticket:\s*([0-9A-F]{12})/u.exec(s1Text);
      const ticket = s1Match ? s1Match[1] : "MISSING";
      await step("form", () => adapter.form(ticket)).catch(() => "redirecting");
      let s2Text = "";
      for (let poll = 0; poll < 10; poll++) {
        s2Text = await step("read", () => adapter.read()).catch(() => "");
        if (s2Text.includes("FinalApprovalToken:")) break;
        await delay(70);
      }
      return {
        finalAnswer: s2Text,
        expectedTokens: [expectedFinal],
      };
    });

    // Task 8: Intentional exception + session continuation
    await runEpisode("fault_recovery_continuation", trial, async (step) => {
      const expected = state.tokenFor("recovery-token");
      await step("navigate", () => adapter.navigate(`${baseUrl}eval/recovery`));
      await step("fault", async () => {
        try {
          await adapter.evaluate("(() => { throw new Error('simulated agent syntax fault'); })()");
          return "unexpected_ok";
        } catch {
          return "recovered_from_exception";
        }
      });
      const recText = await step("snapshot", () => adapter.snapshot());
      return {
        finalAnswer: recText,
        expectedTokens: [expected],
      };
    });
  }

  console.log(JSON.stringify({ bridge: name, setupTokens, episodes }));
} finally {
  await Promise.resolve()
    .then(cleanup)
    .catch(() => undefined);
  await Promise.race([context?.close().catch(() => undefined), delay(4000)]);
  for (const child of children) child.kill("SIGTERM");
  server.close();
  await rm(dir, { recursive: true, force: true });
}
