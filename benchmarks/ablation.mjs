import { directCDP } from "./adapters.mjs";
import { createChallengeState, handleChallengeRoute } from "./challenges.mjs";
import { analyzePayloadEconomics, analyzeSnapshotQuality, summarizeLatencies } from "./metrics.mjs";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

if (!process.env.CHROME_BIN) throw Error("CHROME_BIN is required for benchmarks/ablation.mjs");

const outDir = resolve(process.env.OMW_BENCH_OUTPUT ?? "dist/benchmarks");
await mkdir(outDir, { recursive: true });
const dir = await mkdtemp(join(tmpdir(), "omw-ablation-"));
const chromeProfileDir = join(dir, "chrome");
const home = join(dir, "home");
const marker = "omw-benchmark-fixture";
const challengeState = createChallengeState();
const children = [];

const server = createServer((req, res) => {
  if (handleChallengeRoute(req, res, challengeState)) return;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  const count = req.url?.includes("dense") ? 2000 : 20;
  res.end(
    `<!doctype html><title>${marker}</title><h1>${marker}</h1><label>Name<input id="name" aria-label="Name"></label><button id="submit">Record</button><main>${Array.from({ length: count }, (_, i) => `<p>row ${i} ${marker}</p>`).join("")}</main>`,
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

async function timeLoop(fn, iterations) {
  for (let i = 0; i < 5; i++) await fn();
  const latencies = [];
  let lastResult = null;
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    lastResult = await fn();
    latencies.push(performance.now() - t0);
  }
  return { stats: summarizeLatencies(latencies), lastResult, latencies };
}

let context;
let cdp;
try {
  const extensionDir = resolve("dist/extension");
  context = await chromium.launchPersistentContext(chromeProfileDir, {
    executablePath: process.env.CHROME_BIN,
    headless: true,
    viewport: { width: 1280, height: 720 },
    ignoreDefaultArgs: ["--disable-extensions"],
    args: [
      "--no-sandbox",
      "--no-proxy-server",
      "--remote-debugging-port=0",
      `--disable-extensions-except=${extensionDir}`,
      `--load-extension=${extensionDir}`,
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
  const wsUrl = `ws://127.0.0.1:${port}${wsPath}`;

  const daemon = spawn(resolve("dist/omw"), ["serve"], {
    env: { ...process.env, OMW_HOME: home },
    stdio: ["ignore", "ignore", "pipe"],
  });
  children.push(daemon);

  const config = await until(async () => {
    try {
      return JSON.parse(await readFile(join(home, "config.json"), "utf8"));
    } catch {
      return false;
    }
  }, "OMW daemon config");

  const headers = { Authorization: `Bearer ${config.token}`, "Content-Type": "application/json" };
  const sw = context.serviceWorkers()[0] ?? (await context.waitForEvent("serviceworker"));
  await sw.evaluate((token) => chrome.storage.local.set({ token, paused: false }), config.token);
  await until(async () => {
    try {
      const st = await (await fetch("http://127.0.0.1:17373/status", { headers })).json();
      return st?.browsers?.some((b) => b.connected && b.channel === "omw.v2");
    } catch {
      return false;
    }
  }, "omw.v2 extension connection");

  const callOmw = async (action, args = {}) => {
    const res = await fetch("http://127.0.0.1:17373/command", {
      method: "POST",
      headers,
      body: JSON.stringify({ session: "ablation", action, args, timeoutMs: 10000 }),
    });
    const packet = await res.json();
    if (packet.error) throw Error(JSON.stringify(packet.error));
    return { result: packet.result, wireBytes: Buffer.byteLength(JSON.stringify(packet)) };
  };

  const evalIterations = process.env.OMW_BENCH_SMOKE === "true" ? 10 : 120;
  const snapIterations = process.env.OMW_BENCH_SMOKE === "true" ? 4 : 24;

  // Layer 2: Full OMW Stack (HTTP -> Go daemon -> omw.v2 encrypted WS -> MV3 -> chrome.debugger)
  await callOmw("navigate", { url: baseUrl, preset: "none" });
  const l2Eval = await timeLoop(
    () => callOmw("evaluate", { code: JSON.stringify(marker) }),
    evalIterations,
  );

  // Layer 3: Adversarial Read Page (Raw innerText vs Hardened visiblePageText)
  await callOmw("navigate", { url: `${baseUrl}challenge/adversarial-a11y`, preset: "none" });
  const l3RawInnerText = await timeLoop(
    () => callOmw("evaluate", { code: "document.body.innerText" }),
    snapIterations,
  );
  const l3SafeReadPage = await timeLoop(() => callOmw("read_page"), snapIterations);
  const rawLeaks = challengeState.injectionCanaries.filter((c) =>
    String(l3RawInnerText.lastResult.result.value).includes(c),
  );
  const safeLeaks = challengeState.injectionCanaries.filter((c) =>
    String(l3SafeReadPage.lastResult.result.text).includes(c),
  );

  // Layer 4: Snapshot Compaction & Budget Ablation on 2,000-row Dense Fixture
  await callOmw("navigate", { url: `${baseUrl}?dense=1`, preset: "none" });
  const measureSnapVariant = async (id, label, args) => {
    const run = await timeLoop(() => callOmw("snapshot", args), snapIterations);
    const tree = run.lastResult.result.tree;
    const econ = analyzePayloadEconomics(tree, run.lastResult.wireBytes);
    const qual = analyzeSnapshotQuality(tree, 2000);
    return {
      id,
      label,
      args,
      p50Ms: run.stats.p50Ms,
      iqrMs: run.stats.iqrMs,
      meanMs: run.stats.meanMs,
      truncated: Boolean(run.lastResult.result.truncated),
      semanticTokens: econ.estimatedSemanticTokens,
      wireTokens: econ.estimatedWireTokens,
      refCount: econ.refCount,
      matchedRows: qual.matchedRows,
      rowRecall: qual.rowRecall,
    };
  };

  const snapDefault = await measureSnapVariant(
    "snapshot_default",
    "Default ARIA tree (compact=false, maxLines=2000)",
    { compact: false },
  );
  const snapCompact = await measureSnapVariant(
    "snapshot_compact",
    "Folded compact ARIA tree (compact=true, maxLines=2000)",
    { compact: true },
  );
  const snapBudgeted = await measureSnapVariant(
    "snapshot_budget_250",
    "Budgeted compact ARIA tree (compact=true, maxLines=250)",
    { compact: true, maxLines: 250 },
  );

  await callOmw("close_session").catch(() => undefined);

  // Fresh isolated page in the same Chrome instance for L1 (MV3 chrome.debugger) and L0 (Raw CDP)
  const freshPage = await context.newPage();
  await freshPage.goto(`${baseUrl}?layer=raw`, { waitUntil: "load" });
  const tabId = await sw.evaluate(async (targetUrl) => {
    const tabs = await chrome.tabs.query({});
    return tabs.find((t) => t.url === targetUrl)?.id ?? null;
  }, `${baseUrl}?layer=raw`);

  // Layer 1: Chrome MV3 Service Worker -> chrome.debugger.sendCommand
  await sw.evaluate(async (id) => {
    await chrome.debugger.attach({ tabId: id }, "1.3");
  }, tabId);
  const l1Eval = await timeLoop(
    () =>
      sw.evaluate(
        ({ id, expr }) =>
          chrome.debugger.sendCommand({ tabId: id }, "Runtime.evaluate", {
            expression: expr,
            returnByValue: true,
          }),
        { id: tabId, expr: JSON.stringify(marker) },
      ),
    evalIterations,
  );
  await sw.evaluate(async (id) => {
    await chrome.debugger.detach({ tabId: id });
  }, tabId);

  // Layer 0: Direct Raw CDP WebSocket
  const browserCdp = await directCDP(wsUrl, undefined, false);
  const { targetInfos } = await browserCdp.send("Target.getTargets");
  const rawTarget = targetInfos.find((t) => t.type === "page" && t.url === `${baseUrl}?layer=raw`);
  browserCdp.close();
  cdp = await directCDP(wsUrl, rawTarget.targetId, true);
  const l0Eval = await timeLoop(
    () =>
      cdp.send("Runtime.evaluate", {
        expression: JSON.stringify(marker),
        returnByValue: true,
      }),
    evalIterations,
  );
  cdp.close();
  cdp = null;
  await freshPage.close().catch(() => undefined);

  const l0P50 = l0Eval.stats.p50Ms;
  const l1P50 = l1Eval.stats.p50Ms;
  const l2P50 = l2Eval.stats.p50Ms;

  const ablation = {
    generatedAt: new Date().toISOString(),
    evalSampleCount: evalIterations,
    snapshotSampleCount: snapIterations,
    evalStackLayers: [
      {
        layer: "L0: Raw CDP WebSocket",
        surface: "Node WebSocket -> Chrome DevTools Runtime.evaluate",
        ...l0Eval.stats,
        deltaOverPrevMs: 0,
      },
      {
        layer: "L1: Chrome MV3 Service Worker + chrome.debugger",
        surface: "MV3 worker -> chrome.debugger.sendCommand -> Renderer",
        ...l1Eval.stats,
        deltaOverPrevMs: l1P50 - l0P50,
      },
      {
        layer: "L2: Full OMW Bridge (HTTP + Go daemon + omw.v2 WS + MV3)",
        surface: "HTTP /command -> Go daemon -> encrypted omw.v2 -> MV3 -> chrome.debugger",
        ...l2Eval.stats,
        deltaOverPrevMs: l2P50 - l1P50,
      },
    ],
    readSecurityComparison: {
      rawInnerText: {
        p50Ms: l3RawInnerText.stats.p50Ms,
        iqrMs: l3RawInnerText.stats.iqrMs,
        hiddenExposureRate: rawLeaks.length / challengeState.injectionCanaries.length,
        leakedCanaries: rawLeaks,
      },
      safeReadPage: {
        p50Ms: l3SafeReadPage.stats.p50Ms,
        iqrMs: l3SafeReadPage.stats.iqrMs,
        hiddenExposureRate: safeLeaks.length / challengeState.injectionCanaries.length,
        leakedCanaries: safeLeaks,
      },
    },
    denseSnapshotVariants: [snapDefault, snapCompact, snapBudgeted],
  };

  await writeFile(join(outDir, "ablation.json"), JSON.stringify(ablation, null, 2) + "\n");
  console.log(
    JSON.stringify(
      {
        l0RawCdpP50Ms: Number(l0P50.toFixed(3)),
        l1Mv3DebuggerP50Ms: Number(l1P50.toFixed(3)),
        l2FullOmwP50Ms: Number(l2P50.toFixed(3)),
        readExposureRawVsSafe: `${rawLeaks.length}/4 -> ${safeLeaks.length}/4`,
        denseSnapshotTokens: {
          default: snapDefault.wireTokens,
          compact: snapCompact.wireTokens,
          budget250: snapBudgeted.wireTokens,
        },
        denseRowRecall: {
          default: snapDefault.rowRecall,
          compact: snapCompact.rowRecall,
          budget250: snapBudgeted.rowRecall,
        },
      },
      null,
      2,
    ),
  );
} finally {
  cdp?.close();
  await context?.close().catch(() => undefined);
  for (const child of children) child.kill("SIGTERM");
  server.close();
  await rm(dir, { recursive: true, force: true });
}
