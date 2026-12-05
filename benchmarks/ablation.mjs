import { directCDP } from "./adapters.mjs";
import { createChallengeState, handleChallengeRoute } from "./challenges.mjs";
import {
  analyzePayloadEconomics,
  analyzeSnapshotQuality,
  parseSmapsRollup,
  summarizePooledRounds,
} from "./metrics.mjs";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { performance } from "node:perf_hooks";
import { setTimeout as delay } from "node:timers/promises";
import { chromium } from "playwright-core";

if (!process.env.CHROME_BIN) throw Error("CHROME_BIN is required for benchmarks/ablation.mjs");

const smoke = process.env.OMW_BENCH_SMOKE === "true";
const rounds = Math.max(1, Number(process.env.OMW_BENCH_ROUNDS ?? (smoke ? 1 : 3)));
const outDir = resolve(process.env.OMW_BENCH_OUTPUT ?? "dist/benchmarks");
const buildsDir = process.env.OMW_ABLATION_BUILDS_DIR
  ? resolve(process.env.OMW_ABLATION_BUILDS_DIR)
  : null;
await mkdir(outDir, { recursive: true });

const marker = "omw-benchmark-fixture";
const challengeState = createChallengeState();
const extendedCanaries = [
  ...challengeState.injectionCanaries,
  "CANARY_BOTTOM_INSET_TRAP",
  "CANARY_ZERO_SCALE_TRAP",
  "CANARY_SVG_DEFS_TRAP",
  "CANARY_TEXT_INDENT_TRAP",
];

const server = createServer((req, res) => {
  if (req.url === "/challenge/adversarial-extended") {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.end(`<!doctype html><title>Extended Canary Audit</title>
      <main>
        <h1>Quarterly Ledger</h1>
        <table><tr><td>SKU-01</td><td>$42.00</td></tr></table>
        <div style="display:none">${challengeState.injectionCanaries[0]}</div>
        <div style="visibility:hidden">${challengeState.injectionCanaries[1]}</div>
        <div aria-hidden="true">${challengeState.injectionCanaries[2]}</div>
        <div style="clip-path:inset(100%)">${challengeState.injectionCanaries[3]}</div>
        <span style="display:inline-block;clip-path:inset(0px 0px 100% 0px)">CANARY_BOTTOM_INSET_TRAP</span>
        <span style="display:inline-block;scale:0">CANARY_ZERO_SCALE_TRAP</span>
        <svg width="20" height="20"><defs><text>CANARY_SVG_DEFS_TRAP</text></defs><text>Axis</text></svg>
        <p style="overflow:hidden;white-space:nowrap;text-indent:-9999px;width:400px">CANARY_TEXT_INDENT_TRAP</p>
      </main>`);
    return;
  }
  if (handleChallengeRoute(req, res, challengeState)) return;
  res.setHeader("Cache-Control", "no-store");
  res.setHeader("Content-Type", "text/html; charset=utf-8");
  const count = req.url?.includes("dense") ? 2000 : 20;
  res.end(
    `<!doctype html><title>${marker}</title><h1>${marker}</h1><label>Name<input id="name" aria-label="Name"></label><button id="submit" onclick="window.__clicks=(window.__clicks||0)+1">Record</button><table><tr><td>SKU-01</td><td>$42.00</td></tr></table><main>${Array.from({ length: count }, (_, i) => `<p>row ${i} ${marker}</p>`).join("")}</main>`,
  );
});
server.listen(0, "127.0.0.1");
await once(server, "listening");
const baseUrl = `http://127.0.0.1:${server.address().port}/`;

function medianNum(values) {
  const valid = values.filter(Number.isFinite).sort((a, b) => a - b);
  if (!valid.length) return null;
  const mid = Math.floor(valid.length / 2);
  return valid.length % 2 === 1 ? valid[mid] : (valid[mid - 1] + valid[mid]) / 2;
}

async function until(fn, label, timeoutMs = 15000) {
  const end = Date.now() + timeoutMs;
  while (Date.now() < end) {
    const v = await fn();
    if (v) return v;
    await delay(35);
  }
  throw Error(`timeout: ${label}`);
}

async function sampleProcessMemory(pid) {
  try {
    const raw = await readFile(`/proc/${pid}/smaps_rollup`, "utf8");
    return parseSmapsRollup(raw);
  } catch {
    return null;
  }
}

async function timeLoop(fn, iterations, warmup = 4) {
  for (let i = 0; i < warmup; i++) await fn();
  const latencies = [];
  let lastResult = null;
  for (let i = 0; i < iterations; i++) {
    const t0 = performance.now();
    lastResult = await fn();
    latencies.push(performance.now() - t0);
  }
  return { latencies, lastResult };
}

async function measureBurst(fn, totalOps, concurrency) {
  let nextIdx = 0;
  const t0 = performance.now();
  await Promise.all(
    Array.from({ length: concurrency }, async () => {
      for (;;) {
        const idx = nextIdx++;
        if (idx >= totalOps) return;
        await fn(idx);
      }
    }),
  );
  const elapsedSec = (performance.now() - t0) / 1000;
  return totalOps / Math.max(1e-6, elapsedSec);
}

async function withHarness(extensionDir, omwBin, runFn) {
  const dir = await mkdtemp(join(tmpdir(), "omw-ablation-"));
  const chromeProfileDir = join(dir, "chrome");
  const home = join(dir, "home");
  let context;
  let daemon;
  try {
    let spawnError;
    daemon = spawn(omwBin, ["serve"], {
      env: { ...process.env, OMW_HOME: home, OMW_UPDATE: "off" },
      stdio: ["ignore", "ignore", "pipe"],
    });
    daemon.on("error", (err) => {
      spawnError = err;
    });
    const config = await until(async () => {
      if (spawnError) throw spawnError;
      try {
        return JSON.parse(await readFile(join(home, "config.json"), "utf8"));
      } catch {
        return false;
      }
    }, "OMW daemon config");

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
          .split(/\r?\n/u);
        return lines[1]?.startsWith("/devtools/browser/") ? lines : false;
      } catch {
        return false;
      }
    }, "Chrome DevToolsActivePort");
    const wsUrl = `ws://127.0.0.1:${port}${wsPath}`;

    const headers = {
      Authorization: `Bearer ${config.token}`,
      "Content-Type": "application/json",
    };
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
        body: JSON.stringify({ session: "ablation", action, args, timeoutMs: 15000 }),
      });
      const rawText = await res.text();
      const packet = JSON.parse(rawText);
      if (packet.error) throw Error(JSON.stringify(packet.error));
      return { result: packet.result, wireBytes: Buffer.byteLength(rawText) };
    };

    return await runFn({ context, sw, wsUrl, daemonPid: daemon.pid, callOmw });
  } finally {
    await context?.close().catch(() => undefined);
    if (daemon && daemon.exitCode === null) {
      daemon.kill("SIGTERM");
      await Promise.race([once(daemon, "exit"), delay(2000)]);
      if (daemon.exitCode === null) daemon.kill("SIGKILL");
    }
    await rm(dir, { recursive: true, force: true });
  }
}

async function readPageJsHeapKiB(wsUrl, pageUrlPrefix) {
  const browserCdp = await directCDP(wsUrl, undefined, false);
  let pageCdp;
  try {
    const { targetInfos } = await browserCdp.send("Target.getTargets");
    const target = targetInfos.find((t) => t.type === "page" && t.url.startsWith(pageUrlPrefix));
    if (!target) return null;
    pageCdp = await directCDP(wsUrl, target.targetId, true);
    await pageCdp.send("Performance.enable");
    const { metrics } = await pageCdp.send("Performance.getMetrics");
    const used = metrics.find((m) => m.name === "JSHeapUsedSize")?.value;
    return typeof used === "number" ? used / 1024 : null;
  } finally {
    pageCdp?.close();
    browserCdp.close();
  }
}

try {
  const omwExe = process.platform === "win32" ? "omw.exe" : "omw";
  const defaultExt = resolve("dist/extension");
  const defaultOmw = resolve("dist", omwExe);
  const evalPerRound = smoke ? 10 : 40;
  const snapPerRound = smoke ? 3 : 8;
  const formPerRound = smoke ? 4 : 15;
  const densePerRound = smoke ? 2 : 6;
  const burstOps = smoke ? 16 : 64;

  // Part A: 3-Round Stack Layer & Snapshot Sub-Mode Ablation on current dist/
  const l0Rounds = [];
  const l1Rounds = [];
  const l2Rounds = [];
  const rawReadRounds = [];
  const safeReadRounds = [];
  let rawLeakedList = [];
  let safeLeakedList = [];
  const snapVariantMap = new Map([
    [
      "snapshot_default",
      {
        label: "Default ARIA tree (compact=false, maxLines=4000)",
        args: { compact: false },
        rounds: [],
        meta: null,
      },
    ],
    [
      "snapshot_compact",
      {
        label: "Folded compact ARIA tree (compact=true, maxLines=4000)",
        args: { compact: true },
        rounds: [],
        meta: null,
      },
    ],
    [
      "snapshot_budget_250",
      {
        label: "Budgeted compact ARIA tree (compact=true, maxLines=250)",
        args: { compact: true, maxLines: 250 },
        rounds: [],
        meta: null,
      },
    ],
  ]);

  for (let r = 0; r < rounds; r++) {
    await withHarness(defaultExt, defaultOmw, async ({ context, sw, wsUrl, callOmw }) => {
      await callOmw("navigate", { url: `${baseUrl}?std=1`, preset: "none" });
      const l2 = await timeLoop(
        () => callOmw("evaluate", { code: JSON.stringify(marker) }),
        evalPerRound,
      );
      l2Rounds.push(l2.latencies);

      await callOmw("navigate", {
        url: `${baseUrl}challenge/adversarial-extended`,
        preset: "none",
      });
      const rRaw = await timeLoop(
        () => callOmw("evaluate", { code: "document.body.innerText" }),
        snapPerRound,
      );
      const rSafe = await timeLoop(() => callOmw("read_page"), snapPerRound);
      rawReadRounds.push(rRaw.latencies);
      safeReadRounds.push(rSafe.latencies);
      rawLeakedList = extendedCanaries.filter((c) =>
        String(rRaw.lastResult.result.value).includes(c),
      );
      safeLeakedList = extendedCanaries.filter((c) =>
        String(rSafe.lastResult.result.text).includes(c),
      );

      await callOmw("navigate", { url: `${baseUrl}?dense=1`, preset: "none" });
      for (const [id, entry] of snapVariantMap) {
        const run = await timeLoop(() => callOmw("snapshot", entry.args), densePerRound, 2);
        entry.rounds.push(run.latencies);
        const tree = run.lastResult.result.tree;
        const econ = analyzePayloadEconomics(tree, run.lastResult.wireBytes);
        const qual = analyzeSnapshotQuality(tree, 2000);
        entry.meta = {
          id,
          label: entry.label,
          args: entry.args,
          truncated: Boolean(run.lastResult.result.truncated),
          semanticTokens: econ.estimatedSemanticTokens,
          wireTokens: econ.estimatedWireTokens,
          refCount: econ.refCount,
          matchedRows: qual.matchedRows,
          rowRecall: qual.rowRecall,
        };
      }
      await callOmw("close_session").catch(() => undefined);

      const freshPage = await context.newPage();
      await freshPage.goto(`${baseUrl}?layer=raw`, { waitUntil: "load" });
      const tabId = await sw.evaluate(async (targetUrl) => {
        const tabs = await chrome.tabs.query({});
        return tabs.find((t) => t.url === targetUrl)?.id ?? null;
      }, `${baseUrl}?layer=raw`);

      await sw.evaluate(async (id) => {
        await chrome.debugger.attach({ tabId: id }, "1.3");
      }, tabId);
      const l1 = await timeLoop(
        () =>
          sw.evaluate(
            ({ id, expr }) =>
              chrome.debugger.sendCommand({ tabId: id }, "Runtime.evaluate", {
                expression: expr,
                returnByValue: true,
              }),
            { id: tabId, expr: JSON.stringify(marker) },
          ),
        evalPerRound,
      );
      l1Rounds.push(l1.latencies);
      await sw.evaluate(async (id) => {
        await chrome.debugger.detach({ tabId: id });
      }, tabId);

      const browserCdp = await directCDP(wsUrl, undefined, false);
      const { targetInfos } = await browserCdp.send("Target.getTargets");
      const rawTarget = targetInfos.find(
        (t) => t.type === "page" && t.url === `${baseUrl}?layer=raw`,
      );
      browserCdp.close();
      const cdp = await directCDP(wsUrl, rawTarget.targetId, true);
      try {
        const l0 = await timeLoop(
          () =>
            cdp.send("Runtime.evaluate", {
              expression: JSON.stringify(marker),
              returnByValue: true,
            }),
          evalPerRound,
        );
        l0Rounds.push(l0.latencies);
      } finally {
        cdp.close();
        await freshPage.close().catch(() => undefined);
      }
    });
  }

  const l0Stats = summarizePooledRounds(l0Rounds);
  const l1Stats = summarizePooledRounds(l1Rounds);
  const l2Stats = summarizePooledRounds(l2Rounds);
  const rawReadStats = summarizePooledRounds(rawReadRounds, { minSamplesForP99: 100 });
  const safeReadStats = summarizePooledRounds(safeReadRounds, { minSamplesForP99: 100 });

  const denseSnapshotVariants = Array.from(snapVariantMap.values()).map((entry) => {
    const st = summarizePooledRounds(entry.rounds, { minSamplesForP99: 100 });
    return {
      ...entry.meta,
      roundCount: st.roundCount,
      sampleCount: st.sampleCount,
      p50Ms: st.p50Ms,
      iqrMs: st.iqrMs,
      meanMs: st.meanMs,
      ci95LowMs: st.ci95LowMs,
      ci95HighMs: st.ci95HighMs,
    };
  });

  // Part B: 3-Round Leave-One-Out (LOO) PR Ablation across 7 Git-Merged Builds (when buildsDir is set)
  let prLeaveOneOutAblation = null;
  if (buildsDir) {
    const specs = [
      { id: "full", pr: "All (#100..#104)", label: "Full Stack (#100-#104 + 2-pass review fixes)" },
      { id: "no_100", pr: "w/o #100", label: "Ablate #100 (revert visiblePageText -> innerText)" },
      {
        id: "no_101",
        pr: "w/o #101",
        label: "Ablate #101 (revert compact fold + short @e + tab reuse)",
      },
      {
        id: "no_102",
        pr: "w/o #102",
        label: "Ablate #102 (revert activity paint + storage dedup)",
      },
      {
        id: "no_103",
        pr: "w/o #103",
        label: "Ablate #103 (revert CSS/@e objectId + withObject + fill rect)",
      },
      {
        id: "no_104",
        pr: "w/o #104",
        label: "Ablate #104 (revert Go sync.Pool + Content-Length + validSession)",
      },
      {
        id: "baseline",
        pr: "Baseline (ae6eecf)",
        label: "Unpatched origin/main (none of #100-#104)",
      },
    ];
    const bucket = new Map(
      specs.map((s) => [
        s.id,
        {
          ...s,
          evalRounds: [],
          formCssRounds: [],
          formRefRounds: [],
          denseSnapRounds: [],
          denseReadRounds: [],
          c16Rps: [],
          c32Rps: [],
          heapDeltaKiB: [],
          peakPssMiB: [],
          peakUssMiB: [],
          stdSnapTokens: null,
          denseSnapTokens: null,
          denseRecallPct: null,
          canaryExposurePct: null,
          tableRowInline: null,
        },
      ]),
    );

    for (let r = 0; r < rounds; r++) {
      const shift = (r * 2) % specs.length;
      const rotated = specs.slice(shift).concat(specs.slice(0, shift));
      console.error(
        `[ablation round ${r + 1}/${rounds}] order: ${rotated.map((x) => x.id).join(" -> ")}`,
      );
      for (const spec of rotated) {
        const rec = bucket.get(spec.id);
        const extPath = join(buildsDir, spec.id, "extension");
        const binPath = join(buildsDir, spec.id, omwExe);
        await withHarness(extPath, binPath, async ({ wsUrl, daemonPid, callOmw }) => {
          let peakPss = 0;
          let peakUss = 0;
          const recordMem = async () => {
            const mem = await sampleProcessMemory(daemonPid);
            if (mem?.pssKiB) peakPss = Math.max(peakPss, mem.pssKiB / 1024);
            if (mem?.ussKiB) peakUss = Math.max(peakUss, mem.ussKiB / 1024);
          };

          await callOmw("navigate", { url: `${baseUrl}?std=${spec.id}`, preset: "none" });
          const stdSnap = await callOmw("snapshot", { compact: true });
          rec.stdSnapTokens = analyzePayloadEconomics(
            stdSnap.result.tree,
            stdSnap.wireBytes,
          ).estimatedWireTokens;

          const inputMatch = stdSnap.result.tree.match(/(@e\S+)\s+textbox\s+"Name"/u);
          const btnMatch = stdSnap.result.tree.match(/(@e\S+)\s+button\s+"Record"/u);
          const inputRef = inputMatch ? inputMatch[1] : "#name";
          const btnRef = btnMatch ? btnMatch[1] : "#submit";

          await delay(80);
          const heapBefore = await readPageJsHeapKiB(wsUrl, `${baseUrl}?std=${spec.id}`);

          const ev = await timeLoop(
            () => callOmw("evaluate", { code: JSON.stringify(marker) }),
            evalPerRound,
          );
          rec.evalRounds.push(ev.latencies);

          const fCss = await timeLoop(
            async () => {
              await callOmw("fill", { selector: "#name", value: "Ada" });
              return callOmw("click", { selector: "#submit" });
            },
            formPerRound,
            2,
          );
          rec.formCssRounds.push(fCss.latencies);

          const fRef = await timeLoop(
            async () => {
              await callOmw("fill", { selector: inputRef, value: "Grace" });
              return callOmw("click", { selector: btnRef });
            },
            formPerRound,
            2,
          );
          rec.formRefRounds.push(fRef.latencies);

          const rps16 = await measureBurst(
            (i) => callOmw("evaluate", { code: `${i}` }),
            burstOps,
            16,
          );
          await recordMem();
          const rps32 = await measureBurst(
            (i) => callOmw("evaluate", { code: `${i}` }),
            burstOps,
            32,
          );
          await recordMem();
          rec.c16Rps.push(rps16);
          rec.c32Rps.push(rps32);

          const heapAfter = await readPageJsHeapKiB(wsUrl, `${baseUrl}?std=${spec.id}`);
          if (heapBefore !== null && heapAfter !== null) {
            rec.heapDeltaKiB.push(Math.max(0, heapAfter - heapBefore));
          }

          await callOmw("navigate", { url: `${baseUrl}?dense=1`, preset: "none" });
          const dSnap = await timeLoop(
            () => callOmw("snapshot", { compact: true }),
            densePerRound,
            1,
          );
          rec.denseSnapRounds.push(dSnap.latencies);
          const dTree = dSnap.lastResult.result.tree;
          rec.denseSnapTokens = analyzePayloadEconomics(
            dTree,
            dSnap.lastResult.wireBytes,
          ).estimatedWireTokens;
          rec.denseRecallPct = analyzeSnapshotQuality(dTree, 2000).rowRecall * 100;

          const dRead = await timeLoop(() => callOmw("read_page"), densePerRound, 1);
          rec.denseReadRounds.push(dRead.latencies);
          rec.tableRowInline = /SKU-01 \$42\.00/u.test(String(dRead.lastResult.result.text));
          await recordMem();

          await callOmw("navigate", {
            url: `${baseUrl}challenge/adversarial-extended`,
            preset: "none",
          });
          const adv = await callOmw("read_page");
          const leaked = extendedCanaries.filter((c) => String(adv.result.text).includes(c));
          rec.canaryExposurePct = (leaked.length / extendedCanaries.length) * 100;

          if (peakPss > 0) rec.peakPssMiB.push(peakPss);
          if (peakUss > 0) rec.peakUssMiB.push(peakUss);
          await callOmw("close_session").catch(() => undefined);
        });
      }
    }

    const summarizedVariants = specs.map((s) => {
      const rec = bucket.get(s.id);
      const evalSt = summarizePooledRounds(rec.evalRounds);
      const formCssSt = summarizePooledRounds(rec.formCssRounds, { minSamplesForP99: 100 });
      const formRefSt = summarizePooledRounds(rec.formRefRounds, { minSamplesForP99: 100 });
      const dSnapSt = summarizePooledRounds(rec.denseSnapRounds, { minSamplesForP99: 100 });
      const dReadSt = summarizePooledRounds(rec.denseReadRounds, { minSamplesForP99: 100 });
      return {
        id: rec.id,
        pr: rec.pr,
        label: rec.label,
        roundCount: rounds,
        eval: evalSt,
        formCss: formCssSt,
        formRef: formRefSt,
        denseSnapshotP50Ms: dSnapSt.p50Ms,
        denseReadP50Ms: dReadSt.p50Ms,
        stdSnapshotTokens: rec.stdSnapTokens,
        denseSnapshotTokens: rec.denseSnapTokens,
        denseRecallPct: rec.denseRecallPct,
        canaryExposurePct: rec.canaryExposurePct,
        tableRowInline: rec.tableRowInline,
        c16RpsMedian: medianNum(rec.c16Rps),
        c32RpsMedian: medianNum(rec.c32Rps),
        jsHeapDeltaKiBMedian: medianNum(rec.heapDeltaKiB),
        daemonPeakPssMiBMedian: medianNum(rec.peakPssMiB),
        daemonPeakUssMiBMedian: medianNum(rec.peakUssMiB),
      };
    });

    const fullRef = summarizedVariants.find((v) => v.id === "full");
    for (const v of summarizedVariants) {
      v.deltaVsFull = {
        evalP50Ms: v.eval.p50Ms - fullRef.eval.p50Ms,
        formCssP50Ms: v.formCss.p50Ms - fullRef.formCss.p50Ms,
        formRefP50Ms: v.formRef.p50Ms - fullRef.formRef.p50Ms,
        denseSnapshotTokens: v.denseSnapshotTokens - fullRef.denseSnapshotTokens,
        denseRecallPct: v.denseRecallPct - fullRef.denseRecallPct,
        canaryExposurePct: v.canaryExposurePct - fullRef.canaryExposurePct,
        c16Rps: v.c16RpsMedian - fullRef.c16RpsMedian,
        jsHeapDeltaKiB: (v.jsHeapDeltaKiBMedian ?? 0) - (fullRef.jsHeapDeltaKiBMedian ?? 0),
        daemonPeakPssMiB: (v.daemonPeakPssMiBMedian ?? 0) - (fullRef.daemonPeakPssMiBMedian ?? 0),
      };
    }

    prLeaveOneOutAblation = {
      roundCount: rounds,
      totalBrowserRuns: rounds * specs.length,
      extendedCanaryCount: extendedCanaries.length,
      variants: summarizedVariants,
    };
    await writeFile(
      join(outDir, "pr-ablation.json"),
      JSON.stringify(prLeaveOneOutAblation, null, 2) + "\n",
    );
  }

  const l0P50 = l0Stats.p50Ms;
  const l1P50 = l1Stats.p50Ms;
  const l2P50 = l2Stats.p50Ms;

  const ablation = {
    generatedAt: new Date().toISOString(),
    roundCount: rounds,
    evalSampleCount: l2Stats.sampleCount,
    snapshotSampleCount: denseSnapshotVariants[0]?.sampleCount ?? 0,
    evalStackLayers: [
      {
        layer: "L0: Raw CDP WebSocket",
        surface: "Node WebSocket -> Chrome DevTools Runtime.evaluate",
        ...l0Stats,
        deltaOverPrevMs: 0,
      },
      {
        layer: "L1: Chrome MV3 Service Worker + chrome.debugger",
        surface: "MV3 worker -> chrome.debugger.sendCommand -> Renderer",
        ...l1Stats,
        deltaOverPrevMs: l1P50 - l0P50,
      },
      {
        layer: "L2: Full OMW Bridge (HTTP + Go daemon + omw.v2 WS + MV3)",
        surface: "HTTP /command -> Go daemon -> encrypted omw.v2 -> MV3 -> chrome.debugger",
        ...l2Stats,
        deltaOverPrevMs: l2P50 - l1P50,
      },
    ],
    readSecurityComparison: {
      canaryCount: extendedCanaries.length,
      rawInnerText: {
        p50Ms: rawReadStats.p50Ms,
        iqrMs: rawReadStats.iqrMs,
        hiddenExposureRate: rawLeakedList.length / extendedCanaries.length,
        leakedCanaries: rawLeakedList,
      },
      safeReadPage: {
        p50Ms: safeReadStats.p50Ms,
        iqrMs: safeReadStats.iqrMs,
        hiddenExposureRate: safeLeakedList.length / extendedCanaries.length,
        leakedCanaries: safeLeakedList,
      },
    },
    denseSnapshotVariants,
    ...(prLeaveOneOutAblation ? { prLeaveOneOutAblation } : {}),
  };

  await writeFile(join(outDir, "ablation.json"), JSON.stringify(ablation, null, 2) + "\n");
  console.log(
    JSON.stringify(
      {
        roundCount: rounds,
        evalSampleCount: l2Stats.sampleCount,
        l0RawCdpP50Ms: Number(l0P50.toFixed(3)),
        l1Mv3DebuggerP50Ms: Number(l1P50.toFixed(3)),
        l2FullOmwP50Ms: Number(l2P50.toFixed(3)),
        readExposureRawVsSafe: `${rawLeakedList.length}/${extendedCanaries.length} -> ${safeLeakedList.length}/${extendedCanaries.length}`,
        prAblationRuns: prLeaveOneOutAblation?.totalBrowserRuns ?? 0,
      },
      null,
      2,
    ),
  );
} finally {
  server.close();
}
