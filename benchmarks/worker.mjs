import { directCDP, extraAdapter, prestageNativeMessagingHost } from "./adapters.mjs";
import { createChallengeState, handleChallengeRoute, runChallengeSuite } from "./challenges.mjs";
import {
  analyzeMcpSchema,
  analyzePayloadEconomics,
  analyzeSnapshotQuality,
  cdpMetricsDelta,
  classifyProcessRss,
  estimateBpeTokens,
  parseProcStatCpuMs,
  parseSmapsRollup,
  summarizeLatencies,
} from "./metrics.mjs";
import { registry } from "./registry.mjs";
import assert from "node:assert/strict";
import { mcpValue, observed, output } from "./results.mjs";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { createRequire } from "node:module";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { performance } from "node:perf_hooks";
import { chromium } from "playwright-core";

const exec = promisify(execFile);
const name = process.argv[2];
const registryEntry = registry.find((t) => t.name === name) ?? {
  name,
  track: "raw-engine",
  snapshotFormat: "unknown",
};
const suiteMode = process.env.OMW_BENCH_SUITE ?? "all";
const marker = "omw-benchmark-fixture";
const samples = [];
const children = [];
const dir = await mkdtemp(join(tmpdir(), "omw-bench-"));
const chromeProfileDir = join(dir, "chrome");
const before = new Set((await exec("ps", ["-eo", "pid="])).stdout.trim().split(/\s+/u).map(Number));
let peakRssKiB = 0;
let peakBridgeRssKiB = 0;
let peakChromeRssKiB = 0;
let peakPssKiB = 0;
let peakBridgePssKiB = 0;
let peakBridgeUssKiB = 0;
let peakChromePssKiB = 0;
let context,
  cleanup = async () => {};
let adapter;
let presetCall;
let presetResults;
let mcpSchemaStats = null;
let skillGuideStats = null;
let challengeSummary = null;
let engineTelemetry = null;
const resourceStats = {
  requests: 0,
  bytes: 0,
  docRequests: 0,
  docBytes: 0,
  subresourceRequests: 0,
  subresourceBytes: 0,
};
const errors = [];
let interrupted = false;
const challengeState = createChallengeState();

process.on("SIGTERM", () => {
  interrupted = true;
});

await writeFile(
  join(process.env.OMW_BENCH_OUTPUT, `${name}-profile.json`),
  JSON.stringify({ dir }),
);

const fixture = createServer((req, res) => {
  if (handleChallengeRoute(req, res, challengeState)) return;
  res.setHeader("Cache-Control", "no-store");
  if (req.url?.startsWith("/resource/")) {
    const kind = req.url.split("/")[2].split("?")[0];
    const body =
      kind === "js"
        ? "/*" + "x".repeat(131072) + "*/"
        : kind === "css"
          ? "/*" + "x".repeat(131072) + "*/"
          : kind === "font"
            ? "x".repeat(131072)
            : '<svg xmlns="http://www.w3.org/2000/svg" width="1" height="1"><!--' +
              "x".repeat(131072) +
              "--></svg>";
    res.setHeader(
      "Content-Type",
      kind === "js"
        ? "text/javascript"
        : kind === "css"
          ? "text/css"
          : kind === "font"
            ? "font/woff2"
            : "image/svg+xml",
    );
    const bodyBytes = Buffer.byteLength(body);
    resourceStats.requests++;
    resourceStats.bytes += bodyBytes;
    resourceStats.subresourceRequests++;
    resourceStats.subresourceBytes += bodyBytes;
    res.end(body);
    return;
  }
  if (req.url?.startsWith("/web2")) {
    const docBody = `<!doctype html><title>Static archive fixture</title><link rel="stylesheet" href="/resource/css"><link rel="preload" href="/resource/font" as="font" crossorigin><h1>Static archive fixture</h1>${Array.from({ length: 16 }, (_, i) => `<img src="/resource/image?i=${i}">`).join("")}<script src="/resource/js"></script><script src="http://googleads.g.doubleclick.net:${fixture.address().port}/resource/js?ad=1"></script>`;
    resourceStats.docRequests++;
    resourceStats.docBytes += Buffer.byteLength(docBody);
    res.setHeader("Content-Type", "text/html");
    res.end(docBody);
    return;
  }
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  const count = req.url?.includes("dense") ? 2000 : 20;
  res.end(
    `<!doctype html><title>${marker}</title><style>body{font:16px system-ui}input,button{display:block;margin:12px}</style><h1>${marker}</h1><label>Name<input id="name" aria-label="Name"></label><button id="submit">Record</button><output id="result"></output><main>${Array.from({ length: count }, (_, i) => `<p>row ${i} ${marker}</p>`).join("")}</main><script>globalThis.clicks=0;document.querySelector('#submit').onclick=e=>{globalThis.clicks++;globalThis.trusted=e.isTrusted;document.querySelector('#result').textContent=document.querySelector('#name').value};</script>`,
  );
});
fixture.listen(0, "127.0.0.1");
await once(fixture, "listening");
const url = `http://127.0.0.1:${fixture.address().port}/`;

async function until(fn, label) {
  const end = Date.now() + 15000;
  while (Date.now() < end) {
    if (interrupted) throw Error("benchmark interrupted by worker deadline");
    const value = await fn();
    if (value) return value;
    await delay(50);
  }
  throw Error(`timeout: ${label}`);
}

function launch(command, args, env = process.env) {
  const p = spawn(command, args, { env, stdio: ["ignore", "ignore", "pipe"] });
  p.stderr.on("data", (chunk) => {
    if (errors.length < 20) errors.push(String(chunk).slice(0, 1000));
  });
  children.push(p);
  return p;
}

async function readLinuxSmaps(pid) {
  try {
    const raw = await readFile(`/proc/${pid}/smaps_rollup`, "utf8");
    return parseSmapsRollup(raw);
  } catch {
    return null;
  }
}

async function readActiveCpuMs(pids) {
  let totalCpuMs = 0;
  for (const pid of pids) {
    try {
      const statRaw = await readFile(`/proc/${pid}/stat`, "utf8");
      const cpuMs = parseProcStatCpuMs(statRaw);
      if (cpuMs !== null) totalCpuMs += cpuMs;
    } catch {
      // Short-lived helper process exited between snapshots.
    }
  }
  return totalCpuMs;
}

async function memory() {
  const { stdout } = await exec("ps", ["-eo", "pid=,rss=,args="]);
  const baseRows = stdout
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s*(.*)$/u);
      return m ? { pid: Number(m[1]), rssKiB: Number(m[2]), args: m[3] } : null;
    })
    .filter(Boolean);
  const psRows = await Promise.all(
    baseRows.map(async (row) => {
      if (row.pid !== process.pid && before.has(row.pid)) return row;
      const smaps = await readLinuxSmaps(row.pid);
      return smaps ? { ...row, pssKiB: smaps.pssKiB, ussKiB: smaps.ussKiB } : row;
    }),
  );
  const split = classifyProcessRss(psRows, process.pid, before, chromeProfileDir);
  peakRssKiB = Math.max(peakRssKiB, split.totalRssKiB);
  peakBridgeRssKiB = Math.max(peakBridgeRssKiB, split.bridgeRssKiB);
  peakChromeRssKiB = Math.max(peakChromeRssKiB, split.chromeRssKiB);
  peakPssKiB = Math.max(peakPssKiB, split.totalPssKiB);
  peakBridgePssKiB = Math.max(peakBridgePssKiB, split.bridgePssKiB);
  peakBridgeUssKiB = Math.max(peakBridgeUssKiB, split.bridgeUssKiB);
  peakChromePssKiB = Math.max(peakChromePssKiB, split.chromePssKiB);
  return split;
}

async function measureSkillGuideTokens(toolName) {
  const vendorRoot = resolve("dist/benchmark-vendors");
  try {
    if (toolName === "oh-my-webbridge") {
      const skillText = await readFile(resolve("skills/oh-my-webbridge/SKILL.md"), "utf8");
      return {
        source: "skills/oh-my-webbridge/SKILL.md",
        bytes: Buffer.byteLength(skillText),
        estimatedTokens: estimateBpeTokens(skillText),
      };
    }
    if (toolName === "agent-browser") {
      const { stdout } = await exec(process.env.AGENT_BROWSER_BIN, ["--help"], { timeout: 5000 });
      return {
        source: "agent-browser --help",
        bytes: Buffer.byteLength(stdout),
        estimatedTokens: estimateBpeTokens(stdout),
      };
    }
    if (toolName === "kimi-webbridge") {
      const kimiBin = process.env.KIMI_WEBBRIDGE_BIN ?? join(vendorRoot, "kimi-webbridge");
      const { stdout, stderr } = await exec(kimiBin, ["--help"], { timeout: 5000 }).catch((e) => ({
        stdout: e.stdout ?? "",
        stderr: e.stderr ?? "",
      }));
      const helpText = `${stdout}\n${stderr}`.trim();
      return {
        source: "kimi-webbridge --help",
        bytes: Buffer.byteLength(helpText),
        estimatedTokens: estimateBpeTokens(helpText),
      };
    }
    if (toolName === "opencode-browse") {
      const browseBin =
        process.env.OPENCODE_BROWSE_BIN ?? join(vendorRoot, "opencode-browse/package/bin/browse");
      const { stdout } = await exec(browseBin, ["--help"], { timeout: 5000 });
      return {
        source: "browse --help",
        bytes: Buffer.byteLength(stdout),
        estimatedTokens: estimateBpeTokens(stdout),
      };
    }
  } catch {
    return { source: null, bytes: 0, estimatedTokens: 0 };
  }
  return { source: null, bytes: 0, estimatedTokens: 0 };
}

function text(result) {
  return typeof result === "string" ? result : JSON.stringify(result);
}

function requireMarker(result, value = marker) {
  result = observed(result);
  assert.ok(
    text(result).includes(value),
    `missing result marker ${value}: ${text(result).slice(0, 500)}`,
  );
}

async function measure(workload, fn, verify, count = 40, concurrency = 1, qualityRows = null) {
  if (process.env.OMW_BENCH_SMOKE === "true")
    count = Math.min(count, concurrency > 1 ? concurrency : 2);
  const raw = [];
  let failureCount = 0;
  let unsupported = 0;
  let outputBytes = 0;
  let semanticBytesTotal = 0;
  let wireTokensTotal = 0;
  let semanticTokensTotal = 0;
  let refCountTotal = 0;
  let snapshotQuality = null;
  const memBefore = await memory();
  const trackedPids = [process.pid, ...memBefore.bridgePids, ...memBefore.chromePids];
  const cpuBeforeMs = await readActiveCpuMs(trackedPids);
  const start = performance.now();
  for (let at = 0; at < count; at += concurrency) {
    if (interrupted) throw Error("benchmark interrupted by worker deadline");
    await Promise.all(
      Array.from({ length: Math.min(concurrency, count - at) }, async (_, offset) => {
        const i = at + offset;
        const began = performance.now();
        try {
          const value = await fn(i);
          const elapsed = performance.now() - began;
          await verify?.(value, i);
          raw.push(elapsed);
          const obs = observed(value);
          const econ = analyzePayloadEconomics(obs, value?.wireBytes);
          outputBytes += econ.wireBytes;
          semanticBytesTotal += econ.semanticBytes;
          wireTokensTotal += econ.estimatedWireTokens;
          semanticTokensTotal += econ.estimatedSemanticTokens;
          refCountTotal += econ.refCount;
          if (qualityRows !== null && snapshotQuality === null) {
            snapshotQuality = analyzeSnapshotQuality(obs, qualityRows);
          }
        } catch (error) {
          if (error?.benchmarkLimit) unsupported++;
          else failureCount++;
          errors.push(`${workload}: ${String(error).slice(0, 1000)}`);
        }
      }),
    );
  }
  const wallMs = performance.now() - start;
  const mem = await memory();
  const endPids = new Set([...trackedPids, ...mem.bridgePids, ...mem.chromePids]);
  const cpuAfterMs = await readActiveCpuMs([...endPids]);
  const cpuDeltaMs = Math.max(0, cpuAfterMs - cpuBeforeMs);
  const succeeded = count - failureCount - unsupported;
  const denom = succeeded || 1;
  const stats = summarizeLatencies(raw);
  samples.push({
    workload,
    concurrency,
    attempts: count,
    failures: failureCount,
    unsupported,
    wallMs,
    cpuTotalMs: cpuDeltaMs,
    cpuMsPerOp: succeeded > 0 ? cpuDeltaMs / succeeded : null,
    ...stats,
    operationsPerSecond: succeeded / (wallMs / 1000),
    meanOutputBytes: outputBytes / denom,
    meanSemanticBytes: semanticBytesTotal / denom,
    meanEstimatedTokens: wireTokensTotal / denom,
    meanSemanticTokens: semanticTokensTotal / denom,
    meanActionableRefs: refCountTotal / denom,
    protocolOverheadRatio:
      outputBytes > 0 ? Math.max(0, (outputBytes - semanticBytesTotal) / outputBytes) : 0,
    snapshotQuality,
    sampledBridgeRssKiB: mem.bridgeRssKiB,
    sampledBridgePssKiB: mem.bridgePssKiB,
    sampledBridgeUssKiB: mem.bridgeUssKiB,
    sampledChromeRssKiB: mem.chromeRssKiB,
    sampledChromePssKiB: mem.chromePssKiB,
    latenciesMs: raw,
  });
}

function extensionPathFor(toolName) {
  const vendorRoot = resolve("dist/benchmark-vendors");
  if (toolName === "oh-my-webbridge") return resolve("dist/extension");
  if (toolName === "kimi-webbridge")
    return process.env.KIMI_WEBBRIDGE_EXT_DIR ?? join(vendorRoot, "kimi-extension");
  if (toolName === "opencode-browse")
    return process.env.OPENCODE_BROWSE_EXT_DIR ?? join(vendorRoot, "opencode-browse-extension");
  if (toolName === "claude-in-chrome")
    return process.env.CLAUDE_CHROME_EXT_DIR ?? join(vendorRoot, "claude-extension");
  if (toolName === "codex-chrome-extension")
    return process.env.CODEX_CHROME_EXT_DIR ?? join(vendorRoot, "codex-extension");
  return null;
}

const started = performance.now();
try {
  const extensionDir = extensionPathFor(name);
  await prestageNativeMessagingHost(name, { dir, chromeProfileDir });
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

  if (name === "chrome-headless-new") {
    launch(process.env.CHROME_BIN, [
      "--headless=new",
      "--no-sandbox",
      "--no-proxy-server",
      "--host-resolver-rules=MAP googleads.g.doubleclick.net 127.0.0.1",
      "--remote-debugging-port=0",
      `--user-data-dir=${chromeProfileDir}`,
      "--window-size=1280,720",
      "about:blank",
    ]);
    await until(async () => {
      try {
        return (await readFile(join(chromeProfileDir, "DevToolsActivePort"), "utf8"))
          .trim()
          .split("\n")[0];
      } catch {
        return false;
      }
    }, "raw Chrome endpoint");
    const port = (await readFile(join(chromeProfileDir, "DevToolsActivePort"), "utf8")).split(
      "\n",
    )[0];
    const browser = await chromium.connectOverCDP(`http://127.0.0.1:${port}`);
    context = browser.contexts()[0];
  } else {
    context = await chromium.launchPersistentContext(chromeProfileDir, {
      executablePath: process.env.CHROME_BIN,
      headless: true,
      viewport: { width: 1280, height: 720 },
      ignoreDefaultArgs: ["--disable-extensions"],
      args: [
        "--no-sandbox",
        "--no-proxy-server",
        "--host-resolver-rules=MAP googleads.g.doubleclick.net 127.0.0.1",
        "--remote-debugging-port=0",
        ...(extensionDir
          ? [`--disable-extensions-except=${extensionDir}`, `--load-extension=${extensionDir}`]
          : []),
      ],
    });
  }

  const [port, path] = await until(async () => {
    try {
      const lines = (await readFile(join(chromeProfileDir, "DevToolsActivePort"), "utf8"))
        .trim()
        .split("\n");
      const parsedPort = Number(lines[0]);
      return Number.isInteger(parsedPort) &&
        parsedPort > 0 &&
        parsedPort <= 65535 &&
        lines[1]?.startsWith("/devtools/browser/")
        ? lines
        : false;
    } catch (error) {
      if (error.code === "ENOENT") return false;
      throw error;
    }
  }, "Chrome native endpoint");
  const endpoint = `http://127.0.0.1:${port}`;
  const ws = `ws://127.0.0.1:${port}${path}`;

  if (name === "oh-my-webbridge") {
    const home = join(dir, "home");
    const omwPort = 17373;
    launch(resolve("dist/omw"), ["serve"], { ...process.env, OMW_HOME: home });
    const config = await until(async () => {
      try {
        return JSON.parse(await readFile(join(home, "config.json"), "utf8"));
      } catch {
        return false;
      }
    }, "daemon config");
    const headers = { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" };
    const status = async () => {
      try {
        return await (await fetch(`http://127.0.0.1:${omwPort}/status`, { headers })).json();
      } catch {
        return false;
      }
    };
    const worker = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
    await worker.evaluate(
      (token) => chrome.storage.local.set({ token, paused: false }),
      config.token,
    );
    await until(
      async () => (await status())?.browsers?.some((b) => b.connected && b.channel === "omw.v2"),
      "encrypted extension connection",
    );
    const call = async (action, args = {}) => {
      const res = await fetch(`http://127.0.0.1:${omwPort}/command`, {
        method: "POST",
        headers,
        body: JSON.stringify({ session: "benchmark", action, args, timeoutMs: 10000 }),
        signal: AbortSignal.timeout(15000),
      });
      const packet = await res.json();
      if (packet.error) throw Error(JSON.stringify(packet.error));
      return output(packet.result, packet);
    };
    presetCall = async (action, args = {}) => observed(await call(action, args));
    adapter = {
      navigate: (targetUrl) => call("navigate", { url: targetUrl, preset: "none" }),
      evaluate: async (code) => {
        const r = await call("evaluate", { code });
        return { benchmarkValue: r.benchmarkValue.value, wireBytes: r.wireBytes };
      },
      read: () => call("read_page"),
      snapshot: async () => {
        const r = await call("snapshot", { compact: true });
        return output(r.benchmarkValue.tree ?? r.benchmarkValue, {
          result: r.benchmarkValue,
          wireBytes: r.wireBytes,
        });
      },
      form: async (value) => {
        await call("fill", { selector: "#name", value });
        return call("click", { selector: "#submit" });
      },
    };
    cleanup = async () => {
      await call("close_session");
      adapter.daemonMemory = (await status()).memory;
    };
  } else if (name === "playwright") {
    const page = context.pages()[0] ?? (await context.newPage());
    const cdp = await context.newCDPSession(page);
    adapter = {
      navigate: (targetUrl) => page.goto(targetUrl).then(() => ({ url: targetUrl })),
      evaluate: (code) => page.evaluate(code),
      read: () => page.locator("body").innerText(),
      snapshot: () => cdp.send("Accessibility.getFullAXTree"),
      form: async (value) => {
        await page.locator("#name").fill(value);
        await page.locator("#submit").click();
        return { success: true };
      },
    };
  } else if (name === "puppeteer") {
    const require = createRequire(new URL("./tools/package.json", import.meta.url));
    const { default: puppeteer } = await import(require.resolve("puppeteer-core"));
    const browser = await puppeteer.connect({ browserWSEndpoint: ws, defaultViewport: null });
    const page = (await browser.pages())[0];
    const cdp = await page.createCDPSession();
    adapter = {
      navigate: (targetUrl) => page.goto(targetUrl).then(() => ({ url: targetUrl })),
      evaluate: (code) => page.evaluate(code),
      read: () => page.$eval("body", (e) => e.innerText),
      snapshot: () => cdp.send("Accessibility.getFullAXTree"),
      form: async (value) => {
        await page.locator("#name").fill(value);
        await page.click("#submit");
        return { success: true };
      },
    };
    cleanup = () => browser.disconnect();
  } else if (name === "agent-browser") {
    const env = {
      ...process.env,
      AGENT_BROWSER_DEFAULT_TIMEOUT: "10000",
      AGENT_BROWSER_HOME: join(dir, "agent"),
      AGENT_BROWSER_SOCKET_DIR: join(dir, "sockets"),
    };
    const cli = async (...args) => {
      const { stdout } = await exec(
        process.env.AGENT_BROWSER_BIN,
        ["--session", `omw-bench-${process.pid}`, "--json", ...args],
        { env, timeout: 15000, maxBuffer: 4 << 20 },
      );
      const result = JSON.parse(stdout);
      if (result.success === false) throw Error(stdout);
      return result;
    };
    await cli("connect", endpoint);
    adapter = {
      navigate: (targetUrl) => cli("open", targetUrl),
      evaluate: async (code) => {
        const packet = await cli("eval", code);
        return output(packet.data.result, packet);
      },
      read: async () => {
        const packet = await cli("get", "text", "body");
        return output(packet.data ?? packet, packet);
      },
      snapshot: async () => {
        const packet = await cli("snapshot");
        return output(packet.data ?? packet, packet);
      },
      form: async (value) => {
        await cli("fill", "#name", value);
        return cli("click", "#submit");
      },
    };
    cleanup = () => cli("close");
  } else if (
    [
      "pi-chrome-use",
      "selenium",
      "open-browser-use",
      "chrome-headless-new",
      "kimi-webbridge",
      "opencode-browse",
      "axiom-ai",
      "claude-in-chrome",
      "codex-chrome-extension",
    ].includes(name)
  ) {
    ({ adapter, cleanup } = await extraAdapter(name, {
      ws,
      endpoint,
      dir,
      context,
      until,
      launch,
      url,
      onCleanup: (fn) => {
        cleanup = fn;
      },
    }));
    const savedToolsFile = join(process.env.OMW_BENCH_OUTPUT, `${name}-tools.json`);
    try {
      mcpSchemaStats = analyzeMcpSchema(JSON.parse(await readFile(savedToolsFile, "utf8")));
    } catch {
      mcpSchemaStats = null;
    }
  } else {
    const { Client } =
      await import("./tools/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js");
    const { StdioClientTransport } =
      await import("./tools/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js");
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
    const client = new Client({ name: "omw-benchmark", version: "0.1.1" });
    cleanup = () => client.close();
    await client.connect(transport);
    const tools = await client.listTools();
    mcpSchemaStats = analyzeMcpSchema(tools);
    await writeFile(
      join(process.env.OMW_BENCH_OUTPUT, `${name}-tools.json`),
      JSON.stringify(tools, null, 2),
    );
    const call = async (toolName, args = {}) => {
      const result = await client.callTool({ name: toolName, arguments: args }, undefined, {
        timeout: 15000,
      });
      if (result.isError) throw Error(text(result));
      return result;
    };
    if (isPW)
      adapter = {
        navigate: (targetUrl) => call("browser_navigate", { url: targetUrl }),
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
        form: async (value) => {
          await call("browser_fill_form", {
            fields: [{ name: "Name", target: "#name", type: "textbox", value }],
          });
          return call("browser_click", { target: "#submit" });
        },
      };
    else {
      // Open in foreground (background: false) so Chromium does not throttle
      // WaitForHelper's window.setTimeout DOM-stability observer to ~5000ms.
      const result = await call("new_page", { url, background: false });
      const line = result.content
        .filter((c) => c.type === "text")
        .map((c) => c.text)
        .join("\n")
        .split("\n")
        .find((l) => /^\d+:.*\[selected\]/u.test(l));
      const pageId = Number(line?.match(/^(\d+):/u)?.[1]);
      if (!Number.isInteger(pageId)) throw Error(`cannot find page ID: ${text(result)}`);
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
        navigate: async (targetUrl) => {
          const navResult = await call("navigate_page", {
            pageId,
            url: targetUrl,
            type: "url",
            timeout: 10000,
          });
          const packet = await snap();
          const snapshot = packet.benchmarkValue;
          inputUid = snapshot.match(/uid=([^\s]+)\s+textbox\s+"Name/u)?.[1];
          buttonUid = snapshot.match(/uid=([^\s]+)\s+button\s+"Record/u)?.[1];
          return navResult;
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
        form: async (value) => {
          if (!inputUid || !buttonUid) {
            const packet = await snap();
            inputUid = packet.benchmarkValue.match(/uid=([^\s]+)\s+textbox\s+"Name/u)?.[1];
            buttonUid = packet.benchmarkValue.match(/uid=([^\s]+)\s+button\s+"Record/u)?.[1];
            if (!inputUid || !buttonUid)
              throw Error(`missing UIDs: ${packet.benchmarkValue.slice(0, 2000)}`);
          }
          await call("fill", { pageId, uid: inputUid, value });
          return call("click", { pageId, uid: buttonUid });
        },
      };
    }
    cleanup = () => client.close();
  }

  skillGuideStats = await measureSkillGuideTokens(name);

  await adapter.navigate(url);
  const measuredPage = await until(
    () => context.pages().find((page) => page.url() === url),
    "fixture page in isolated Chrome",
  );
  assert.ok(measuredPage, "adapter must control the isolated Chrome fixture, not another browser");
  await measuredPage.setViewportSize({ width: 1280, height: 720 });

  if (!adapter.controlPlaneOnly && name !== "axiom-ai") {
    const identity = crypto.randomUUID();
    await measuredPage.evaluate((id) => {
      globalThis.__omwBenchmarkIdentity = id;
    }, identity);
    assert.equal(observed(await adapter.evaluate("globalThis.__omwBenchmarkIdentity")), identity);
  }

  const coldReadyMs = performance.now() - started;
  const idleMem = await memory();
  const idleRssKiB = idleMem.totalRssKiB;

  let perfObserver = null;
  let metricsBefore = null;
  const activePage = context.pages().find((page) => page.url() === url);
  if (activePage) {
    perfObserver = await context.newCDPSession(activePage);
    await perfObserver.send("Performance.enable").catch(() => undefined);
    metricsBefore = (await perfObserver.send("Performance.getMetrics").catch(() => null))?.metrics;
  }

  if (adapter.controlPlaneOnly) {
    await measure(
      "control_plane_rpc",
      () => adapter.controlPlaneProbe(),
      (value) => assert.ok(text(observed(value)).length > 0),
      40,
    );
  }

  if (suiteMode !== "challenges") {
    await measure(
      "evaluate",
      () => adapter.evaluate(JSON.stringify(marker)),
      (value) => requireMarker(value),
      40,
    );
    await measure(
      "read",
      () => adapter.read(),
      (value) => requireMarker(value),
      20,
    );
    await measure(
      "form",
      (i) => adapter.form(`form-${i}`),
      async (_, i) => {
        let verifiedJson;
        try {
          verifiedJson = observed(
            await adapter.evaluate(
              "JSON.stringify({value:document.querySelector('#name').value,result:document.querySelector('#result').textContent,trusted:globalThis.trusted})",
            ),
          );
        } catch (err) {
          if (!err?.benchmarkLimit) throw err;
          verifiedJson = await measuredPage.evaluate(() =>
            JSON.stringify({
              value: document.querySelector("#name")?.value,
              result: document.querySelector("#result")?.textContent,
              trusted: globalThis.trusted,
            }),
          );
        }
        assert.deepEqual(JSON.parse(verifiedJson), {
          value: `form-${i}`,
          result: `form-${i}`,
          trusted: true,
        });
      },
      12,
    );
    await measure(
      "snapshot",
      () => adapter.snapshot(),
      (value) => requireMarker(value),
      10,
      1,
      20,
    );
    for (const concurrency of [1, 4, 16, 32])
      await measure(
        "concurrent_evaluate",
        () => adapter.evaluate(JSON.stringify(marker)),
        (value) => requireMarker(value),
        64,
        concurrency,
      );
    for (const bytes of [4096, 131072])
      await measure(
        `payload_${bytes}`,
        () => adapter.evaluate(`'x'.repeat(${bytes})+'${marker}'`),
        (value) => {
          const actual = observed(value);
          assert.equal(typeof actual, "string");
          assert.equal(actual.length, bytes + marker.length);
          assert.ok(actual.endsWith(marker));
        },
        8,
      );
    await adapter.navigate(`${url}?dense=1`);
    await measure(
      "dense_snapshot",
      () => adapter.snapshot(),
      (value) => requireMarker(value),
      6,
      1,
      2000,
    );
    await measure(
      "dense_read",
      () => adapter.read(),
      (value) => requireMarker(value),
      6,
    );
  }

  if (perfObserver) {
    const metricsAfter = (await perfObserver.send("Performance.getMetrics").catch(() => null))
      ?.metrics;
    engineTelemetry = cdpMetricsDelta(metricsBefore, metricsAfter);
    await perfObserver.detach().catch(() => undefined);
  }

  let expectedError = false;
  const errorStart = performance.now();
  if (adapter.controlPlaneOnly || name === "axiom-ai") {
    try {
      await adapter.evaluate("(()=>{throw Error('intentional benchmark failure')})()");
    } catch {
      expectedError = true;
    }
  } else {
    try {
      await adapter.evaluate("(()=>{throw Error('intentional benchmark failure')})()");
    } catch {
      expectedError = true;
    }
    requireMarker(await adapter.evaluate(JSON.stringify(marker)));
  }
  const errorRecoveryMs = performance.now() - errorStart;

  if (suiteMode !== "core" && !adapter.controlPlaneOnly) {
    challengeSummary = await runChallengeSuite({
      adapter,
      baseUrl: url,
      state: challengeState,
      until,
    });
  }

  if (presetCall) {
    presetResults = [];
    const worker = context.serviceWorkers()[0];
    const observer = await context.browser().newBrowserCDPSession();
    const { targetInfos } = await observer.send("Target.getTargets");
    const target = targetInfos.find((t) => t.type === "service_worker" && t.url === worker.url());
    const heap = await directCDP(ws, target.targetId);
    for (const preset of ["none", "anti-ad", "zen"]) {
      for (let i = 0; i < (process.env.OMW_BENCH_SMOKE === "true" ? 1 : 5); i++) {
        resourceStats.requests = 0;
        resourceStats.bytes = 0;
        resourceStats.docRequests = 0;
        resourceStats.docBytes = 0;
        resourceStats.subresourceRequests = 0;
        resourceStats.subresourceBytes = 0;
        const start = performance.now();
        await presetCall("navigate", {
          url: `${url}web2?mode=${preset}&sample=${i}`,
          preset,
          zen: { images: true, fonts: true, css: true, javascript: true },
        });
        presetResults.push({
          preset,
          sample: i,
          loadMs: performance.now() - start,
          ...resourceStats,
          status: await presetCall("preset", { cmd: "status" }),
          workerHeap: await heap.send("Runtime.getHeapUsage"),
        });
      }
    }
    heap.close();
    await observer.detach();
  }

  await cleanup();
  cleanup = async () => {};

  const mcpTokens = mcpSchemaStats?.estimatedSchemaTokens ?? 0;
  const skillTokens = skillGuideStats?.estimatedTokens ?? 0;

  const record = {
    name,
    track: registryEntry.track,
    snapshotFormat: registryEntry.snapshotFormat ?? null,
    measuredSurface: adapter.measuredSurface ?? registryEntry.measuredSurface ?? "native",
    coldReadyMs,
    idleRssKiB,
    idleBridgeRssKiB: idleMem.bridgeRssKiB,
    idleChromeRssKiB: idleMem.chromeRssKiB,
    idlePssKiB: idleMem.totalPssKiB,
    idleBridgePssKiB: idleMem.bridgePssKiB,
    sampledPeakRssKiB: peakRssKiB,
    sampledPeakBridgeRssKiB: peakBridgeRssKiB,
    sampledPeakChromeRssKiB: peakChromeRssKiB,
    sampledPeakPssKiB: peakPssKiB,
    sampledPeakBridgePssKiB: peakBridgePssKiB,
    sampledPeakBridgeUssKiB: peakBridgeUssKiB,
    sampledPeakChromePssKiB: peakChromePssKiB,
    daemonMemory: adapter.daemonMemory,
    mcpSchema: mcpSchemaStats,
    skillGuide: skillGuideStats,
    contextSetup: {
      mcpToolCount: mcpSchemaStats?.toolCount ?? 0,
      mcpSchemaTokens: mcpTokens,
      skillOrGuideTokens: skillTokens,
      totalSetupTokens: mcpTokens + skillTokens,
    },
    engineTelemetry,
    challenges: challengeSummary,
    presetResults,
    expectedError,
    errorRecoveryMs,
    samples,
    errors,
  };
  await writeFile(
    join(process.env.OMW_BENCH_OUTPUT, `${name}.json`),
    JSON.stringify(record, null, 2),
  );
  console.log(
    JSON.stringify({
      name,
      track: registryEntry.track,
      coldReadyMs,
      failures: samples.reduce((n, s) => n + s.failures, 0),
      challengePassed: challengeSummary
        ? `${challengeSummary.passed}/${challengeSummary.total}`
        : null,
      expectedError,
    }),
  );
  if (samples.some((s) => s.failures) || !expectedError) process.exitCode = 1;
} catch (error) {
  await writeFile(
    join(process.env.OMW_BENCH_OUTPUT, `${name}.json`),
    JSON.stringify(
      { name, track: registryEntry.track, error: String(error), samples, errors },
      null,
      2,
    ),
  );
  console.error(`${name}: ${String(error)}`);
  process.exitCode = 1;
} finally {
  await Promise.resolve()
    .then(cleanup)
    .catch((error) => console.error("cleanup", String(error)));
  await Promise.race([
    context?.close().catch((error) => console.error("close benchmark Chrome", String(error))),
    delay(5000),
  ]);
  const { stdout: processes } = await exec("ps", ["-eo", "pid=,args="]);
  for (const line of processes.split("\n"))
    if (line.includes(`--user-data-dir=${chromeProfileDir}`)) {
      const pid = Number(line.trim().match(/^\d+/u)?.[0]);
      if (pid)
        try {
          process.kill(pid, "SIGKILL");
        } catch (error) {
          if (error.code !== "ESRCH") {
            console.error("benchmark cleanup", String(error));
            process.exitCode = 1;
          }
        }
    }
  for (const child of children) child.kill("SIGTERM");
  fixture.close();
  await rm(dir, { recursive: true, force: true });
}

if (name === "pi-chrome-use") process.exit(process.exitCode ?? 0);
