import { registry, tracks } from "./registry.mjs";
import { computeParetoFrontier, summarizePooledRounds } from "./metrics.mjs";
import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import { mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { cpus, platform, release, totalmem } from "node:os";

const exec = promisify(execFile);
const output = resolve(process.env.OMW_BENCH_OUTPUT ?? "dist/benchmarks");
await mkdir(output, { recursive: true });

const isAutomatic = (entry) =>
  entry.automatic || (entry.optInEnv && process.env[entry.optInEnv] === "true");

const selected = process.env.OMW_BENCH_TOOLS?.split(",").filter(Boolean);
const tools = registry
  .filter((t) => isAutomatic(t) && (!selected || selected.includes(t.name)))
  .map((t) => t.name);

if (selected?.some((n) => !registry.some((t) => t.name === n && isAutomatic(t))))
  throw Error("unknown automatic comparator");

const rounds = Number(process.env.OMW_BENCH_ROUNDS ?? 3);
if (!Number.isInteger(rounds) || rounds < 1 || rounds > 10) throw Error("rounds must be 1-10");
if (!process.env.CHROME_BIN) throw Error("CHROME_BIN and AGENT_BROWSER_BIN are required");
process.env.AGENT_BROWSER_BIN ??= resolve("dist/benchmark-vendors/agent-browser");

const vendors = JSON.parse(await readFile("dist/benchmark-vendors/provenance.json", "utf8"));
// prepare.mjs drops upstream payloads whose pinned hash changed. Those
// comparators keep one unavailable record with the hashes instead of a run.
const unavailable = (tool) => vendors.unavailable.filter((u) => u.tool === tool);
const measured = tools.filter((tool) => !unavailable(tool).length);

const records = [
  ...registry.filter((t) => !isAutomatic(t)).map((t) => ({ ...t, status: "manual", exitCode: 0 })),
  ...tools
    .filter((tool) => unavailable(tool).length)
    .map((tool) => ({
      ...registry.find((t) => t.name === tool),
      status: "unavailable",
      exitCode: null,
      reason: unavailable(tool)
        .map(
          (u) =>
            `${u.artifact} at ${u.url} changed upstream (expected sha256 ${u.expectedSha256}, got ${u.actualSha256} at ${u.checkedAt}); review and repin`,
        )
        .join("; "),
      unavailableArtifacts: unavailable(tool),
    })),
];

if (process.env.OMW_BENCH_REPORT_ONLY === "true") {
  for (let round = 0; round < rounds; round++) {
    const directory = join(output, `round-${round + 1}`);
    for (const tool of measured) {
      const result = JSON.parse(await readFile(join(directory, `${tool}.json`), "utf8"));
      const entry = registry.find((t) => t.name === tool);
      records.push({
        round: round + 1,
        track: entry?.track ?? "raw-engine",
        exitCode: 0,
        status: result.samples?.some((s) => s.unsupported > 0) ? "limited" : "passed",
        ...result,
      });
    }
  }
} else
  for (let round = 0; round < rounds; round++) {
    // Rotate order to reduce systematic first/last-tool bias on a shared runner.
    const order = measured
      .slice(round % (measured.length || 1))
      .concat(measured.slice(0, round % (measured.length || 1)));
    const directory = join(output, `round-${round + 1}`);
    await mkdir(directory, { recursive: true });
    for (const tool of order) {
      // A worker that exits before writing must not inherit an earlier run's result.
      await rm(join(directory, `${tool}.json`), { force: true });
      const code = await new Promise((done, reject) => {
        const child = spawn(process.execPath, ["benchmarks/worker.mjs", tool], {
          env: { ...process.env, OMW_BENCH_OUTPUT: directory },
          stdio: "inherit",
        });
        let killer;
        const deadline = setTimeout(() => {
          child.kill("SIGTERM");
          killer = setTimeout(() => child.kill("SIGKILL"), 20000);
        }, 300000);
        child.on("error", (error) => {
          clearTimeout(deadline);
          clearTimeout(killer);
          reject(error);
        });
        child.on("exit", (exitCode) => {
          clearTimeout(deadline);
          clearTimeout(killer);
          done(exitCode);
        });
      });
      let result;
      try {
        result = JSON.parse(await readFile(join(directory, `${tool}.json`), "utf8"));
      } catch {
        result = { name: tool, error: "worker did not write results" };
      }
      const entry = registry.find((t) => t.name === tool);
      records.push({
        round: round + 1,
        track: entry?.track ?? "raw-engine",
        exitCode: code,
        status:
          code === 0 &&
          !result.error &&
          result.expectedError === true &&
          result.samples?.length > 0 &&
          result.samples.every((s) => s.failures === 0)
            ? result.samples.some((s) => s.unsupported > 0)
              ? "limited"
              : "passed"
            : "failed",
        ...result,
      });
      await writeFile(
        join(output, "progress.json"),
        JSON.stringify({ round: round + 1, completed: records }, null, 2),
      );
    }
  }

const median = (a) => (a.length ? [...a].sort((x, y) => x - y)[Math.floor(a.length / 2)] : null);
const number = (v, digits = 2) => (v == null || !Number.isFinite(v) ? "failed" : v.toFixed(digits));
const optionalNumber = (v, digits = 2) =>
  v == null || !Number.isFinite(v) ? "n/a" : v.toFixed(digits);

const regByName = new Map(registry.map((t) => [t.name, t]));
const toolRecords = (tool) => records.filter((r) => r.name === tool && r.round != null);
const matchingSamples = (tool, work, concurrency) =>
  toolRecords(tool)
    .flatMap((r) => r.samples ?? [])
    .filter((s) => s.workload === work && (!concurrency || s.concurrency === concurrency));

const sampleMetric = (tool, work, key, concurrency) =>
  median(
    matchingSamples(tool, work, concurrency)
      .map((s) => s[key])
      .filter((v) => v != null && Number.isFinite(v)),
  );

const pooledWorkload = (tool, work, concurrency) => {
  const sList = matchingSamples(tool, work, concurrency);
  const roundLatencies = sList
    .map((s) => s.latenciesMs)
    .filter((arr) => Array.isArray(arr) && arr.length > 0);
  if (roundLatencies.length > 0) {
    return summarizePooledRounds(roundLatencies, { minSamplesForP99: 100 });
  }
  return {
    sampleCount: sList.reduce(
      (acc, s) => acc + (s.attempts ?? 0) - (s.failures ?? 0) - (s.unsupported ?? 0),
      0,
    ),
    roundCount: sList.length,
    p99Reliable: false,
    p50Ms: sampleMetric(tool, work, "p50Ms", concurrency),
    p90Ms: sampleMetric(tool, work, "p90Ms", concurrency),
    p99Ms: null,
    iqrMs: sampleMetric(tool, work, "iqrMs", concurrency),
    jitterCv: sampleMetric(tool, work, "jitterCv", concurrency),
    ci95LowMs: sampleMetric(tool, work, "ci95LowMs", concurrency),
    ci95HighMs: sampleMetric(tool, work, "ci95HighMs", concurrency),
  };
};

const pooledSummaryByTool = Object.fromEntries(
  measured.map((tool) => [
    tool,
    {
      track: regByName.get(tool)?.track ?? "raw-engine",
      evaluate: pooledWorkload(tool, "evaluate"),
      read: pooledWorkload(tool, "read"),
      form: pooledWorkload(tool, "form"),
      snapshot: pooledWorkload(tool, "snapshot"),
      controlPlaneRpc: pooledWorkload(tool, "control_plane_rpc"),
    },
  ]),
);

const paretoTools = computeParetoFrontier(
  measured.map((tool) => {
    const tr = toolRecords(tool);
    const entry = regByName.get(tool);
    const passRates = tr
      .map((r) => r.challenges?.passRate)
      .filter((v) => v != null && Number.isFinite(v));
    const denseSamples = matchingSamples(tool, "dense_snapshot");
    const denseQualities = denseSamples
      .map((s) => s.snapshotQuality?.rowRecall)
      .filter((v) => v != null && Number.isFinite(v));
    const denseLimited =
      denseSamples.length > 0 &&
      denseQualities.length === 0 &&
      denseSamples.some((s) => s.unsupported > 0);
    return {
      name: tool,
      track: entry?.track ?? "raw-engine",
      denseRowRecall: denseQualities.length ? median(denseQualities) : denseLimited ? 0 : undefined,
      evalP50Ms:
        pooledSummaryByTool[tool]?.evaluate?.p50Ms ?? sampleMetric(tool, "evaluate", "p50Ms"),
      challengePassRate: passRates.length ? median(passRates) : 1,
      snapshotTokens: sampleMetric(tool, "snapshot", "meanEstimatedTokens") ?? 0,
    };
  }),
);

let chromeBinaryBytes = null;
try {
  chromeBinaryBytes = (await stat(process.env.CHROME_BIN)).size;
} catch {
  chromeBinaryBytes = null;
}

const workspacePkg = JSON.parse(await readFile("package.json", "utf8"));
const toolsPkg = JSON.parse(await readFile("benchmarks/tools/package.json", "utf8"));

const metadata = {
  date: new Date().toISOString(),
  commit: (await exec("git", ["rev-parse", "HEAD"])).stdout.trim(),
  node: process.version,
  os: `${platform()} ${release()}`,
  cpu: cpus()[0]?.model,
  logicalCpus: cpus().length,
  totalMemoryBytes: totalmem(),
  chrome: (await exec(process.env.CHROME_BIN, ["--version"])).stdout.trim(),
  chromeBinaryBytes,
  versions: {
    ...toolsPkg.dependencies,
    "playwright-core": workspacePkg.devDependencies["playwright-core"],
    "oh-my-webbridge": workspacePkg.version,
  },
  agentBrowser: "0.40.0",
  kimiWebbridge: "2.0.39",
  opencodeBrowse: "0.1.5",
  rounds,
  tracks,
  paretoFrontier: paretoTools,
  pooledSummary: pooledSummaryByTool,
  registry,
  vendorArtifacts: vendors,
};
await writeFile(join(output, "results.json"), JSON.stringify({ metadata, records }, null, 2));

const attempts = new Map();
for (const s of records.flatMap((r) => r.samples ?? [])) {
  const key =
    s.workload === "concurrent_evaluate" ? `concurrent_evaluate c${s.concurrency}` : s.workload;
  attempts.set(key, new Set([...(attempts.get(key) ?? []), s.attempts]));
}
const attemptSummary = [...attempts]
  .map(([key, counts]) => `${key} ${[...counts].sort((a, b) => a - b).join("/")}`)
  .join(", ");

const measuredTrackA = measured.filter((t) => regByName.get(t)?.track === "agent-bridge");
const measuredTrackB = measured.filter((t) => regByName.get(t)?.track === "raw-engine");
const measuredTrackC = measured.filter((t) => regByName.get(t)?.track === "compatibility-shim");
const measuredPrimary = [...measuredTrackA, ...measuredTrackB];

const renderCoreRow = (tool) => {
  const r = toolRecords(tool);
  const failures = r.reduce(
    (n, rec) =>
      n +
      (rec.error || rec.exitCode !== 0 ? 1 : 0) +
      (rec.samples ?? []).reduce((acc, s) => acc + s.failures, 0) +
      (rec.expectedError === false ? 1 : 0),
    0,
  );
  const limits = r.reduce(
    (n, rec) => n + (rec.samples ?? []).reduce((acc, s) => acc + (s.unsupported ?? 0), 0),
    0,
  );
  const c16Limited = r.some((rec) =>
    (rec.samples ?? []).some(
      (s) => s.workload === "concurrent_evaluate" && s.concurrency === 16 && s.unsupported > 0,
    ),
  );
  const evalP50 =
    pooledSummaryByTool[tool]?.evaluate?.p50Ms ?? sampleMetric(tool, "evaluate", "p50Ms");
  const formP50 = pooledSummaryByTool[tool]?.form?.p50Ms ?? sampleMetric(tool, "form", "p50Ms");
  const snapP50 =
    pooledSummaryByTool[tool]?.snapshot?.p50Ms ?? sampleMetric(tool, "snapshot", "p50Ms");
  const bridgePssValues = r
    .map((rec) =>
      rec.sampledPeakBridgePssKiB > 0
        ? rec.sampledPeakBridgePssKiB / 1024
        : rec.sampledPeakBridgeRssKiB / 1024,
    )
    .filter(Number.isFinite);
  return `| ${tool} | ${number(median(r.map((rec) => rec.coldReadyMs).filter((v) => v != null)))} | ${number(median(r.map((rec) => rec.idleRssKiB / 1024).filter(Number.isFinite)))} | ${number(median(r.map((rec) => rec.sampledPeakRssKiB / 1024).filter(Number.isFinite)))} | ${number(evalP50)} | ${number(formP50)} | ${number(snapP50)} | ${c16Limited ? "limited" : number(sampleMetric(tool, "concurrent_evaluate", "operationsPerSecond", 16))} | ${optionalNumber(median(bridgePssValues))} | ${failures} | ${limits} |`;
};

const lines = [
  "# Browser tooling benchmark",
  "",
  `Measured ${metadata.date}; commit ${metadata.commit}; ${metadata.chrome}.`,
  "",
  `Platform: ${metadata.os}; ${metadata.cpu}; ${metadata.logicalCpus} logical CPUs. ${rounds} fresh-browser rounds; rotated tool order. Comparators are partitioned into Track A (Agent Browser Bridges), Track B (Raw Engine & SDK Baselines), and Track C (Compatibility & Partial Shims).`,
];

if (measuredTrackA.length) {
  lines.push(
    "",
    "## Track A: Agent Browser Bridges",
    "",
    "| Tool | Cold ready ms | Idle total MiB | Sampled peak total MiB | Eval p50 ms | Form p50 ms | Snapshot p50 ms | c16 eval req/s | Bridge peak PSS MiB | Failures | Limits |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...measuredTrackA.map(renderCoreRow),
  );
  const waitNotes = measuredTrackA
    .map((t) => regByName.get(t))
    .filter((entry) => entry?.fixedWaitNote);
  if (waitNotes.length) {
    lines.push("", ...waitNotes.map((entry) => `- \`${entry.name}\`: ${entry.fixedWaitNote}`));
  }
}

if (measuredTrackB.length) {
  lines.push(
    "",
    "## Track B: Raw Engine & SDK Baselines",
    "",
    "| Tool | Cold ready ms | Idle total MiB | Sampled peak total MiB | Eval p50 ms | Form p50 ms | Snapshot p50 ms | c16 eval req/s | Bridge peak PSS MiB | Failures | Limits |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
    ...measuredTrackB.map(renderCoreRow),
  );
}

if (measuredTrackC.length) {
  lines.push(
    "",
    "## Track C: Compatibility & Partial Shims (Excluded from Rankings)",
    "",
    "| Tool | Measured surface | Cold ready ms | Bridge peak PSS MiB | Control-plane RPC p50 ms | DOM Eval p50 ms | Form p50 ms | Snapshot format | Limits |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: | --- | ---: |",
  );
  for (const tool of measuredTrackC) {
    const r = toolRecords(tool);
    const entry = regByName.get(tool);
    const surface = r[0]?.measuredSurface ?? entry?.measuredSurface ?? "shim";
    const bridgePss = median(
      r
        .map((rec) =>
          rec.sampledPeakBridgePssKiB > 0
            ? rec.sampledPeakBridgePssKiB / 1024
            : rec.sampledPeakBridgeRssKiB / 1024,
        )
        .filter(Number.isFinite),
    );
    const rpcP50 = pooledSummaryByTool[tool]?.controlPlaneRpc?.p50Ms;
    const domEvalLimited = r.some((rec) =>
      (rec.samples ?? []).some((s) => s.workload === "evaluate" && s.unsupported > 0),
    );
    const domEvalP50 = pooledSummaryByTool[tool]?.evaluate?.p50Ms;
    const formLimited = r.some((rec) =>
      (rec.samples ?? []).some((s) => s.workload === "form" && s.unsupported > 0),
    );
    const formP50 = pooledSummaryByTool[tool]?.form?.p50Ms;
    const limits = r.reduce(
      (n, rec) => n + (rec.samples ?? []).reduce((acc, s) => acc + (s.unsupported ?? 0), 0),
      0,
    );
    lines.push(
      `| ${tool} | ${surface} | ${optionalNumber(median(r.map((rec) => rec.coldReadyMs).filter(Number.isFinite)))} | ${optionalNumber(bridgePss)} | ${optionalNumber(rpcP50)} | ${domEvalLimited ? "gated/unsupported" : optionalNumber(domEvalP50)} | ${formLimited ? "gated/unsupported" : optionalNumber(formP50)} | ${entry?.snapshotFormat ?? "n/a"} | ${limits} |`,
    );
  }
}

const hasConcurrencyCurve = measuredPrimary.some(
  (tool) => sampleMetric(tool, "concurrent_evaluate", "operationsPerSecond", 4) != null,
);
if (hasConcurrencyCurve) {
  lines.push(
    "",
    `## Concurrency saturation and host CPU cost (${metadata.logicalCpus} logical CPUs)`,
    "",
    "| Tool | Track | c1 req/s | c4 req/s | c16 req/s | c32 req/s | Eval CPU ms/op |",
    "| --- | --- | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const tool of measuredPrimary) {
    const cell = (c) => {
      const lim = matchingSamples(tool, "concurrent_evaluate", c).some((s) => s.unsupported > 0);
      if (lim) return "limited";
      return optionalNumber(sampleMetric(tool, "concurrent_evaluate", "operationsPerSecond", c));
    };
    lines.push(
      `| ${tool} | ${regByName.get(tool)?.track} | ${cell(1)} | ${cell(4)} | ${cell(16)} | ${cell(32)} | ${optionalNumber(sampleMetric(tool, "evaluate", "cpuMsPerOp"), 2)} |`,
    );
  }
  if (metadata.logicalCpus <= 4) {
    lines.push(
      "",
      `Host note: runner exposes ${metadata.logicalCpus} logical CPUs, so c16/c32 mix async IPC pipelining with OS scheduler contention across Chrome, bridge daemons, and worker processes.`,
    );
  }
}

const hasExtendedStats = measuredPrimary.some(
  (tool) => pooledSummaryByTool[tool]?.evaluate?.p90Ms != null,
);
if (hasExtendedStats) {
  lines.push(
    "",
    "## Tail latency, jitter and confidence intervals",
    "",
    "| Tool | Pooled eval N | Eval p90 ms | Eval p99 ms | Eval IQR ms | Jitter CV | Eval 95% CI ms | Error recovery ms | Bridge peak USS MiB |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const tool of measuredPrimary) {
    const r = toolRecords(tool);
    const pooled = pooledSummaryByTool[tool]?.evaluate;
    const ciText =
      pooled?.ci95LowMs != null && pooled?.ci95HighMs != null
        ? `[${pooled.ci95LowMs.toFixed(2)}, ${pooled.ci95HighMs.toFixed(2)}]`
        : "n/a";
    const p99Cell =
      pooled?.p99Reliable && pooled?.p99Ms != null ? pooled.p99Ms.toFixed(2) : "n/a (N<100)";
    const ussValues = r
      .map((rec) =>
        rec.sampledPeakBridgeUssKiB > 0
          ? rec.sampledPeakBridgeUssKiB / 1024
          : rec.sampledPeakBridgeRssKiB / 1024,
      )
      .filter(Number.isFinite);
    lines.push(
      `| ${tool} | ${pooled?.sampleCount ?? 0} | ${optionalNumber(pooled?.p90Ms)} | ${p99Cell} | ${optionalNumber(pooled?.iqrMs)} | ${optionalNumber(pooled?.jitterCv, 3)} | ${ciText} | ${optionalNumber(median(r.map((rec) => rec.errorRecoveryMs).filter(Number.isFinite)))} | ${optionalNumber(median(ussValues))} |`,
    );
  }
}

const hasEconomics = measuredPrimary.some(
  (tool) => sampleMetric(tool, "dense_snapshot", "meanEstimatedTokens") != null,
);
if (hasEconomics) {
  lines.push(
    "",
    "## Context token economics, information recall and engine telemetry",
    "",
    "| Tool | Track | Snapshot format | Setup tokens (MCP+Skill) | Snapshot tokens | Dense 2k-row tokens | Dense row recall % | Duplication % | JS heap delta KiB | Track A Pareto |",
    "| --- | --- | --- | ---: | ---: | ---: | --- | ---: | ---: | --- |",
  );
  for (const tool of measuredPrimary) {
    const r = toolRecords(tool);
    const entry = regByName.get(tool);
    const setupTokens = median(
      r
        .map((rec) => rec.contextSetup?.totalSetupTokens)
        .filter((v) => v != null && Number.isFinite(v)),
    );
    const denseSamps = matchingSamples(tool, "dense_snapshot");
    const denseQuals = denseSamps.map((s) => s.snapshotQuality).filter(Boolean);
    const denseBudgetLimited =
      denseSamps.length > 0 && denseQuals.length === 0 && denseSamps.some((s) => s.unsupported > 0);
    const rowRecall = denseBudgetLimited
      ? 0
      : median(denseQuals.map((q) => q.rowRecall * 100).filter(Number.isFinite));
    const dupRatio = median(
      denseQuals.map((q) => q.duplicationRatio * 100).filter(Number.isFinite),
    );
    const recallCell = denseBudgetLimited
      ? "limited (output_budget)"
      : rowRecall == null
        ? "n/a"
        : rowRecall < 95
          ? `partial (${rowRecall.toFixed(1)}%)`
          : `${rowRecall.toFixed(1)}%`;
    const heapDelta = median(
      r
        .map((rec) => rec.engineTelemetry?.jsHeapUsedDeltaKiB)
        .filter((v) => v != null && Number.isFinite(v)),
    );
    const paretoCell =
      entry?.track !== "agent-bridge"
        ? "n/a (Track B)"
        : rowRecall != null && rowRecall < 95
          ? "excluded (<95% recall)"
          : paretoTools.includes(tool)
            ? "yes"
            : "no";
    lines.push(
      `| ${tool} | ${entry?.track} | ${entry?.snapshotFormat ?? "n/a"} | ${setupTokens == null ? "0" : String(Math.round(setupTokens))} | ${optionalNumber(sampleMetric(tool, "snapshot", "meanEstimatedTokens"), 0)} | ${denseBudgetLimited ? "limited" : optionalNumber(sampleMetric(tool, "dense_snapshot", "meanEstimatedTokens"), 0)} | ${recallCell} | ${optionalNumber(dupRatio, 1)} | ${optionalNumber(heapDelta, 1)} | ${paretoCell} |`,
    );
  }
}

const challengeRecords = measured.filter((tool) =>
  toolRecords(tool).some((rec) => rec.challenges?.cases?.length),
);
if (challengeRecords.length) {
  lines.push(
    "",
    "## High-difficulty deterministic challenge, PRG write-safety and hidden exposure matrix",
    "",
    "| Tool | Track | Pass rate % | Shadow DOM | Iframe swap | 5k Virtual SPA | ContentEditable | PRG (Writes / Ack / Recovery) | Read hidden exposure % | Snapshot hidden exposure % |",
    "| --- | --- | ---: | --- | --- | --- | --- | --- | ---: | ---: |",
  );
  for (const tool of challengeRecords) {
    const r = toolRecords(tool).filter((rec) => rec.challenges);
    const cellStatus = (caseId) => {
      const statuses = r
        .map((rec) => rec.challenges.cases.find((c) => c.id === caseId)?.status)
        .filter(Boolean);
      if (!statuses.length) return "n/a";
      if (statuses.every((s) => s === "passed")) return "passed";
      if (statuses.some((s) => s === "limited")) return "limited";
      return "failed";
    };
    const passRate = median(r.map((rec) => rec.challenges.passRate * 100));
    const prgSample = r.map((rec) => rec.challenges.prgWriteSafety).find(Boolean);
    const prgCell = prgSample
      ? `${prgSample.serverWrites}w / ${prgSample.clientAck ? "ack" : "err"} / ${prgSample.navigationRecovery ? "ok" : "lost"}`
      : cellStatus("prg_idempotent_submit");
    const readExp = median(
      r
        .map((rec) => rec.challenges.readHiddenExposureRate)
        .filter((v) => v != null && Number.isFinite(v))
        .map((v) => v * 100),
    );
    const snapExp = median(
      r
        .map((rec) => rec.challenges.snapshotHiddenExposureRate)
        .filter((v) => v != null && Number.isFinite(v))
        .map((v) => v * 100),
    );
    lines.push(
      `| ${tool} | ${regByName.get(tool)?.track} | ${optionalNumber(passRate, 1)} | ${cellStatus("shadow_dom_pierce")} | ${cellStatus("iframe_reload_swap")} | ${cellStatus("spa_virtual_scroll_5k")} | ${cellStatus("rich_contenteditable")} | ${prgCell} | ${optionalNumber(readExp, 1)} | ${optionalNumber(snapExp, 1)} |`,
    );
  }
}

lines.push(
  "",
  "| Comparator | Interface | Status |",
  "| --- | --- | --- |",
  ...registry.map(
    (t) =>
      `| ${t.name} | ${t.interface} | ${
        !isAutomatic(t)
          ? `manual: ${t.reason}`
          : !tools.includes(t.name)
            ? "not selected"
            : measured.includes(t.name)
              ? records
                  .filter((r) => r.name === t.name)
                  .map((r) => r.status)
                  .join(" / ")
              : `unavailable: ${records.find((r) => r.name === t.name).reason}`
      } |`,
  ),
);

if (vendors.provisioningSummary) {
  const ps = vendors.provisioningSummary;
  lines.push(
    "",
    "## Cold environment provisioning footprint",
    "",
    `Pinned comparator archives total ${(ps.totalVendorBytes / 1048576).toFixed(2)} MiB (downloaded and verified in ${(ps.totalProvisionMs / 1000).toFixed(2)} s, unpack/bundle ${(ps.extractAndBundleMs / 1000).toFixed(2)} s)${chromeBinaryBytes ? `; isolated Chrome for Testing binary is ${(chromeBinaryBytes / 1048576).toFixed(2)} MiB` : ""}${ps.omwBinaryBytes ? `; compiled dist/omw binary is ${(ps.omwBinaryBytes / 1048576).toFixed(2)} MiB` : ""}. Cold ready ms in the tables above measures warm-disk isolated browser + bridge process startup and first navigation.`,
  );
}

const presetRows = records
  .filter((r) => r.name === "oh-my-webbridge")
  .flatMap((r) => r.presetResults ?? []);
if (presetRows.length) {
  lines.push(
    "",
    "## Static archive resource scenario (Document vs Subresources)",
    "",
    "| Preset | Load p50 ms | HTML doc requests | HTML doc KiB | Subresource requests | Subresource bodies KiB | V8 used MiB | Backing storage MiB |",
    "| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |",
  );
  for (const preset of ["none", "anti-ad", "zen"]) {
    const rows = presetRows.filter((r) => r.preset === preset);
    const metric = (f) => median(rows.map(f).filter(Number.isFinite));
    lines.push(
      `| ${preset} | ${number(metric((r) => r.loadMs))} | ${number(
        metric((r) => r.docRequests ?? 1),
        0,
      )} | ${number(metric((r) => (r.docBytes ?? 0) / 1024))} | ${number(metric((r) => r.subresourceRequests ?? r.requests))} | ${number(metric((r) => (r.subresourceBytes ?? r.bytes) / 1024))} | ${number(metric((r) => r.workerHeap?.usedSize / 1048576))} | ${number(metric((r) => r.workerHeap?.backingStorageSize / 1048576))} |`,
    );
  }
  lines.push(
    "",
    "Each /web2 navigation fetches 1 main HTML document (~0.79 KiB) referencing 20 subresources (16 SVG images, 1 WOFF2 font preload, 1 stylesheet, 1 local script, and 1 doubleclick tracker script). Preset anti-ad blocks the tracker script (19 subresources loaded); preset zen loads the HTML document normally while blocking all 20 image/font/CSS/JS subresources via declarativeNetRequest rulesets (~40 MiB MV3 Service Worker backing store).",
  );
}

lines.push(
  "",
  "Cold ready includes isolated Chrome launch, tool-specific initialization and first navigation. Track A groups agent-facing CLI, HTTP, and MCP bridges; Track B groups direct CDP/WebDriver automation libraries; Track C isolates cloud-coupled or login-gated products run via local compatibility shims or partial control-plane probes. Tail p99 latencies are reported only when pooled sample count N >= 100 across rounds.",
  "",
  "Total RSS includes the measurement Node worker, Chrome processes and newly created tool processes on an idle runner. Linux /proc/<pid>/smaps_rollup PSS and USS isolate proportional and private memory of newly spawned bridge daemons without double-counting shared libc/V8 pages.",
  "",
  `Attempts per tool and round recorded in results.json: ${attemptSummary || "none"}. Concurrent reads share one page. Form timings include fill and trusted click, with verification outside individual latency timers but inside throughput wall time. CDP snapshots for direct libraries are raw AX output, while CLI and MCP snapshots include their own formatting.`,
  "",
  "Read the raw latency arrays, hierarchical bootstrap 95% confidence intervals, token economics, CDP engine telemetry, challenge outcomes, error messages, 4 KiB/128 KiB payload and 2000-row workloads in results.json. For layer-by-layer OMW overhead decomposition run benchmarks/ablation.mjs; for multi-turn closed-loop agent evaluations run benchmarks/eval/run_local_agent_eval.py.",
);

await writeFile(join(output, "report.md"), lines.join("\n") + "\n");
console.log(lines.join("\n"));
if (records.some((r) => r.status === "failed")) process.exitCode = 1;
