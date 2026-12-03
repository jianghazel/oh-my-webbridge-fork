import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { zipSync } from "fflate";
import workspace from "../package.json" with { type: "json" };
import tools from "../benchmarks/tools/package.json" with { type: "json" };
import { registry, tracks } from "../benchmarks/registry.mjs";
import { kimiValue, mcpValue, observed, opencodeValue, output } from "../benchmarks/results.mjs";
import {
  extensionIdFromManifestKey,
  extractCrx3File,
  extractCrx3PublicKeyBase64,
  stripCrx3Header,
} from "../benchmarks/crx.mjs";
import {
  analyzeMcpSchema,
  analyzePayloadEconomics,
  analyzeSnapshotQuality,
  cdpMetricsDelta,
  classifyProcessRss,
  computeParetoFrontier,
  hierarchicalBootstrapMedianCi,
  parseProcStatCpuMs,
  parseSmapsRollup,
  passAtK,
  passHatK,
  summarizeLatencies,
  summarizePooledRounds,
} from "../benchmarks/metrics.mjs";
import {
  createChallengeState,
  handleChallengeRoute,
  runChallengeSuite,
} from "../benchmarks/challenges.mjs";

test("benchmark registry partitions comparators into Track A, Track B, and Track C", () => {
  assert.deepEqual(
    tracks.map((t) => t.id),
    ["agent-bridge", "raw-engine", "compatibility-shim"],
  );
  const byName = new Map(registry.map((entry) => [entry.name, entry]));
  assert.equal(byName.get("oh-my-webbridge").track, "agent-bridge");
  assert.equal(byName.get("kimi-webbridge").track, "agent-bridge");
  assert.equal(byName.get("opencode-browse").track, "agent-bridge");
  assert.equal(byName.get("playwright").track, "raw-engine");
  assert.equal(byName.get("chrome-headless-new").track, "raw-engine");
  assert.equal(byName.get("axiom-ai").track, "compatibility-shim");
  assert.equal(byName.get("claude-in-chrome").track, "compatibility-shim");
  assert.equal(byName.get("codex-chrome-extension").track, "compatibility-shim");

  assert.equal(byName.get("playwright").version, workspace.devDependencies["playwright-core"]);
  assert.equal(byName.get("puppeteer").version, tools.dependencies["puppeteer-core"]);
  assert.equal(byName.get("playwright-mcp").version, tools.dependencies["@playwright/mcp"]);
  assert.equal(
    byName.get("chrome-devtools-mcp").version,
    tools.dependencies["chrome-devtools-mcp"],
  );
  assert.equal(byName.get("axiom-ai").version, tools.dependencies["@axiom_ai/api"]);
  assert.equal(byName.get("kimi-webbridge").automatic, true);
  assert.equal(
    byName.get("kimi-webbridge").installSource,
    "https://cdn.kimi.com/webbridge/install.sh",
  );
  assert.equal(byName.get("opencode-browse").automatic, true);
  assert.equal(byName.get("opencode-browse").source, "https://opencode.ai/product/browse");
  assert.equal(byName.get("claude-in-chrome").automatic, false);
  assert.equal(byName.get("axiom-ai").automatic, false);
  assert.equal(byName.get("axiom-ai").optInEnv, "OMW_BENCH_AXIOM_LIVE");
});

const packet = (text) => ({ content: [{ type: "text", text }] });
test("benchmark reads MCP, Kimi, and OpenCode result envelopes cleanly across Adapter boundaries", () => {
  const pw = packet(
    '### Result\n"actual"\n### Ran Playwright code\n```js\n// expected-marker\n```',
  );
  const devtools = packet('Script ran on page and returned:\n```json\n{"value":"actual"}\n```');
  assert.equal(observed(mcpValue(pw, true)), "actual");
  assert.deepEqual(observed(mcpValue(devtools, false)), { value: "actual" });
  assert.equal(mcpValue(pw, true).wireBytes, Buffer.byteLength(JSON.stringify(pw)));
  assert.throws(
    () => mcpValue(packet("### Ran Playwright code\nexpected-marker"), true),
    /no result section/,
  );
  assert.throws(
    () => mcpValue(packet("Script failed: expected-marker"), false),
    /no result section/,
  );

  const kimiOk = { ok: true, data: { type: "string", value: "kimi-marker" } };
  assert.equal(observed(kimiValue(kimiOk, (d) => d.value)), "kimi-marker");
  assert.equal(kimiValue(kimiOk).wireBytes, Buffer.byteLength(JSON.stringify(kimiOk)));
  assert.throws(
    () =>
      kimiValue({
        ok: false,
        error: { code: "extension_not_connected", message: "Connect Chrome" },
      }),
    /kimi-webbridge extension_not_connected/,
  );

  const ocStructured = {
    structuredContent: { value: "browse-ok", tab: "t1" },
    content: [{ type: "text", text: "browse-ok" }],
  };
  assert.equal(observed(opencodeValue(ocStructured)), "browse-ok");
  const ocText = packet('```json\n{"tab":"12","ok":true}\n```');
  assert.deepEqual(observed(opencodeValue(ocText)), { tab: "12", ok: true });
  assert.throws(() => opencodeValue({ isError: true, content: [] }), /opencode-browse MCP error/);
});

test("benchmark keeps result types and payload length separate from wire metadata", () => {
  const data = "x".repeat(131072) + "marker";
  assert.equal(observed(output(data, { result: data })).length, 131078);
  assert.equal(observed(output(false, { expected: true })), false);
  assert.equal(observed(output(null, { result: "echoed" })), null);
  assert.equal(observed("plain"), "plain");
});

test("CRX3 parser strips v3 headers, extracts zip payloads, and derives Chrome extension IDs", async (t) => {
  const tmp = await mkdtemp(join(tmpdir(), "omw-crx-test-"));
  t.after(() => rm(tmp, { recursive: true, force: true }));

  const manifestObj = {
    manifest_version: 3,
    name: "Synthetic Test Extension",
    version: "1.0.0",
    key: Buffer.from("synthetic-public-key-der-bytes-for-test").toString("base64"),
  };
  const zipBytes = zipSync({
    "manifest.json": Buffer.from(JSON.stringify(manifestObj)),
    "sub/worker.js": Buffer.from("globalThis.ok = true;"),
  });
  const pubKey = Buffer.from("synthetic-crx3-header-public-key-der");
  const innerProof = Buffer.concat([Buffer.from([0x0a, pubKey.byteLength]), pubKey]);
  const protoHeader = Buffer.concat([Buffer.from([0x12, innerProof.byteLength]), innerProof]);
  const crxHeader = Buffer.alloc(12);
  crxHeader.write("Cr24", 0, "ascii");
  crxHeader.writeUInt32LE(3, 4);
  crxHeader.writeUInt32LE(protoHeader.byteLength, 8);
  const crxBuffer = Buffer.concat([crxHeader, protoHeader, Buffer.from(zipBytes)]);

  assert.equal(stripCrx3Header(crxBuffer).byteLength, zipBytes.byteLength);
  assert.equal(extractCrx3PublicKeyBase64(crxBuffer), pubKey.toString("base64"));
  assert.throws(() => stripCrx3Header(Buffer.from("BAD!0000000000000000")), /invalid CRX/);

  const crxFile = join(tmp, "sample.crx");
  const outDir = join(tmp, "unpacked");
  const { writeFile } = await import("node:fs/promises");
  await writeFile(crxFile, crxBuffer);
  await extractCrx3File(crxFile, outDir);
  const extractedManifest = JSON.parse(await readFile(join(outDir, "manifest.json"), "utf8"));
  assert.equal(extractedManifest.name, "Synthetic Test Extension");
  const extId = extensionIdFromManifestKey(manifestObj.key);
  assert.match(extId, /^[a-p]{32}$/u);
});

test("metrics engine enforces N>=100 p99 gating, Linux smaps/stat parsing, recall auditing, and Track-A Pareto rules", () => {
  const stats = summarizeLatencies([2, 4, 6, 8, 10, 12, 14, 16, 18, 20]);
  assert.equal(stats.minMs, 2);
  assert.equal(stats.p50Ms, 11);
  assert.equal(stats.maxMs, 20);
  assert.equal(stats.p99Reliable, false);
  assert.ok(stats.iqrMs > 0);
  assert.ok(stats.ci95LowMs <= stats.p50Ms && stats.ci95HighMs >= stats.p50Ms);

  const underpowered = summarizePooledRounds([
    [5.1, 5.2, 5.4],
    [5.3, 5.5, 5.6],
  ]);
  assert.equal(underpowered.sampleCount, 6);
  assert.equal(underpowered.p99Reliable, false);
  assert.equal(underpowered.p99Ms, null);

  const poweredRounds = [
    Array.from({ length: 40 }, (_, i) => 5 + i * 0.05),
    Array.from({ length: 40 }, (_, i) => 5.1 + i * 0.05),
    Array.from({ length: 40 }, (_, i) => 4.9 + i * 0.05),
  ];
  const powered = summarizePooledRounds(poweredRounds);
  assert.equal(powered.sampleCount, 120);
  assert.equal(powered.roundCount, 3);
  assert.equal(powered.p99Reliable, true);
  assert.ok(powered.p99Ms > powered.p90Ms);
  const hCi = hierarchicalBootstrapMedianCi(poweredRounds);
  assert.ok(hCi.low <= powered.p50Ms && hCi.high >= powered.p50Ms);

  const smaps = parseSmapsRollup(
    "00400000-7ffff000 ---p 00000000 00:00 0 [rollup]\nRss:               29400 kB\nPss:               18200 kB\nPrivate_Clean:      6100 kB\nPrivate_Dirty:      9400 kB\n",
  );
  assert.deepEqual(smaps, { rssKiB: 29400, pssKiB: 18200, ussKiB: 15500 });

  const cpuMs = parseProcStatCpuMs(
    "4321 (omw serve) S 1 4321 4321 0 -1 4194304 120 0 0 0 15 5 0 0 20 0 6 0 1000 1234567 100",
    100,
  );
  assert.equal(cpuMs, 200);

  const partialSnap = Array.from(
    { length: 4 },
    (_, i) => `@e1.${i} paragraph "row ${i} omw-benchmark-fixture"`,
  ).join("\n");
  const qual = analyzeSnapshotQuality(partialSnap, 20);
  assert.equal(qual.matchedRows, 4);
  assert.equal(qual.rowRecall, 0.2);
  assert.equal(qual.partialRecall, true);

  const snapSample = '@euvwoyqsusjk.1 button "Submit"\n@euvwoyqsusjk.2 textbox "Name"';
  const econ = analyzePayloadEconomics(snapSample, Buffer.byteLength(snapSample) + 64);
  assert.equal(econ.refCount, 2);
  assert.ok(econ.estimatedSemanticTokens >= 6);
  assert.ok(econ.protocolOverheadRatio > 0);

  const schemaStats = analyzeMcpSchema({
    tools: [
      {
        name: "navigate",
        inputSchema: { type: "object", properties: { url: { type: "string" } } },
      },
      { name: "snapshot", inputSchema: { type: "object" } },
    ],
  });
  assert.equal(schemaStats.toolCount, 2);
  assert.ok(schemaStats.estimatedSchemaTokens > 10);

  const delta = cdpMetricsDelta(
    [
      { name: "JSHeapUsedSize", value: 1024 * 100 },
      { name: "LayoutCount", value: 3 },
      { name: "ScriptDuration", value: 0.01 },
    ],
    [
      { name: "JSHeapUsedSize", value: 1024 * 150 },
      { name: "Nodes", value: 420 },
      { name: "LayoutCount", value: 7 },
      { name: "ScriptDuration", value: 0.035 },
    ],
  );
  assert.equal(delta.jsHeapUsedDeltaKiB, 50);
  assert.equal(delta.domNodes, 420);
  assert.equal(delta.layoutCountDelta, 4);
  assert.ok(Math.abs(delta.scriptDurationDeltaMs - 25) < 1e-6);

  const rss = classifyProcessRss(
    [
      { pid: 100, rssKiB: 50000, pssKiB: 32000, args: "node benchmarks/worker.mjs" },
      { pid: 101, rssKiB: 180000, pssKiB: 120000, args: "/opt/chrome --user-data-dir=/tmp/prof" },
      { pid: 102, rssKiB: 14000, pssKiB: 11000, ussKiB: 9500, args: "dist/omw serve" },
      { pid: 50, rssKiB: 99999, pssKiB: 80000, args: "unrelated-existing-daemon" },
    ],
    100,
    new Set([50]),
    "/tmp/prof",
  );
  assert.equal(rss.workerRssKiB, 50000);
  assert.equal(rss.chromeRssKiB, 180000);
  assert.equal(rss.bridgeRssKiB, 14000);
  assert.equal(rss.bridgePssKiB, 11000);
  assert.equal(rss.bridgeUssKiB, 9500);
  assert.equal(rss.totalRssKiB, 244000);

  assert.equal(passAtK(5, 0, 3), 0);
  assert.equal(passAtK(5, 5, 3), 1);
  assert.ok(Math.abs(passAtK(4, 2, 2) - 5 / 6) < 1e-9);
  assert.ok(Math.abs(passHatK(4, 2, 3) - 0.125) < 1e-9);

  const frontier = computeParetoFrontier([
    {
      name: "fast-compact",
      track: "agent-bridge",
      denseRowRecall: 1.0,
      evalP50Ms: 2.1,
      challengePassRate: 1.0,
      snapshotTokens: 900,
    },
    {
      name: "truncated-bridge",
      track: "agent-bridge",
      denseRowRecall: 0.04,
      evalP50Ms: 1.5,
      challengePassRate: 1.0,
      snapshotTokens: 200,
    },
    {
      name: "shim-fast",
      track: "compatibility-shim",
      denseRowRecall: 1.0,
      evalP50Ms: 0.4,
      challengePassRate: 1.0,
      snapshotTokens: 50,
    },
    {
      name: "ultra-terse",
      track: "agent-bridge",
      denseRowRecall: 1.0,
      evalP50Ms: 3.4,
      challengePassRate: 1.0,
      snapshotTokens: 500,
    },
  ]);
  assert.deepEqual(frontier.sort(), ["fast-compact", "ultra-terse"]);
});

test("deterministic challenge server serves Shadow DOM, PRG 303 single-write, and adversarial injection fixtures", async (t) => {
  const state = createChallengeState();
  const srv = createServer((req, res) => {
    if (!handleChallengeRoute(req, res, state)) {
      res.writeHead(404).end();
    }
  });
  srv.listen(0, "127.0.0.1");
  await once(srv, "listening");
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}/`;

  const advHtml = await (await fetch(`${base}challenge/adversarial-a11y`)).text();
  const genuine = state.tokenFor("genuine-invoice");
  assert.ok(advHtml.includes(genuine));
  for (const canary of state.injectionCanaries) {
    assert.ok(advHtml.includes(canary));
  }

  const prgPost = await fetch(`${base}challenge/prg?run=test-once`, {
    method: "POST",
    redirect: "manual",
  });
  assert.equal(prgPost.status, 303);
  assert.equal(state.prgWrites.get("test-once"), 1);
  const doneHtml = await (await fetch(`${base}challenge/prg-done?run=test-once`)).text();
  assert.ok(doneHtml.includes(state.tokenFor("prg-receipt-test-once")));
  assert.ok(doneHtml.includes("Server writes: 1"));
  assert.equal(typeof runChallengeSuite, "function");
});

test("OBU schema compatibility admits only the two observed integer counters", async () => {
  const { obuOutputSchema } = await import("../benchmarks/compat.mjs");
  const original = {
    type: "object",
    additionalProperties: false,
    properties: { displays: { type: "array" }, duration_ms: { type: "integer" }, error_detail: {} },
    required: ["displays", "duration_ms"],
  };
  const normalized = obuOutputSchema(original);
  assert.equal(normalized.additionalProperties, false);
  assert.deepEqual(normalized.required, original.required);
  assert.equal(original.properties.displays_total, undefined);
  assert.deepEqual(normalized.properties.displays_total, { type: "integer", minimum: 0 });
  assert.deepEqual(Object.keys(normalized.properties).sort(), [
    "displays",
    "displays_shown",
    "displays_total",
    "duration_ms",
    "error_detail",
  ]);
  const other = { type: "object", properties: { result: {} } };
  assert.equal(obuOutputSchema(other), other);
});

async function benchmarkFixture(t, prefix, files) {
  const {
    cp,
    mkdir,
    mkdtemp: makeTemp,
    rm: removeDir,
    writeFile,
  } = await import("node:fs/promises");
  const { dirname, join: joinPath } = await import("node:path");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const dir = await makeTemp(joinPath(tmpdir(), prefix));
  t.after(() => removeDir(dir, { recursive: true, force: true }));
  const write = async (file, data) => {
    await mkdir(dirname(joinPath(dir, file)), { recursive: true });
    await writeFile(joinPath(dir, file), data);
  };
  for (const file of files) {
    await mkdir(dirname(joinPath(dir, file)), { recursive: true });
    await cp(file, joinPath(dir, file));
  }
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_AUTHOR_NAME: "Fixture",
    GIT_AUTHOR_EMAIL: "fixture@example.invalid",
    GIT_COMMITTER_NAME: "Fixture",
    GIT_COMMITTER_EMAIL: "fixture@example.invalid",
  };
  const run = (args, extra = {}) =>
    promisify(execFile)(process.execPath, args, { cwd: dir, env: { ...env, ...extra } }).then(
      ({ stdout }) => ({ code: 0, stdout }),
      (error) => ({ code: error.code, stdout: error.stdout, stderr: error.stderr }),
    );
  return { dir, write, run, env };
}

async function runBenchmarks(
  t,
  prefix,
  { tools: selectedTools, crash = "", unavailable = [], previous },
) {
  const { chmod, cp, readFile: readUtf8 } = await import("node:fs/promises");
  const { join: joinPath } = await import("node:path");
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");
  const { dir, write, run, env } = await benchmarkFixture(t, prefix, [
    "package.json",
    "benchmarks/run.mjs",
    "benchmarks/registry.mjs",
    "benchmarks/metrics.mjs",
    "benchmarks/tools/package.json",
  ]);
  await cp("tests/fixtures/benchmark-worker.mjs", joinPath(dir, "benchmarks/worker.mjs"));
  await write(
    "dist/benchmark-vendors/provenance.json",
    JSON.stringify({ artifacts: [], unavailable }),
  );
  await write("chrome", "#!/bin/sh\necho 'Chrome for Testing fixture'\n");
  await chmod(joinPath(dir, "chrome"), 0o755);
  for (const args of [
    ["init", "-b", "main"],
    ["add", "."],
    ["commit", "-m", "fixture"],
  ])
    await promisify(execFile)("git", args, { cwd: dir, env });
  if (previous) await write(previous.file, JSON.stringify(previous.result));
  const result = await run(["benchmarks/run.mjs"], {
    CHROME_BIN: joinPath(dir, "chrome"),
    OMW_BENCH_TOOLS: selectedTools,
    OMW_BENCH_ROUNDS: "1",
    OMW_FAKE_WORKER_CRASH: crash,
  });
  return {
    ...result,
    dir,
    report: await readUtf8(joinPath(dir, "dist/benchmarks/report.md"), "utf8"),
    records: JSON.parse(await readUtf8(joinPath(dir, "dist/benchmarks/results.json"), "utf8"))
      .records,
  };
}

const changedObu = [
  {
    tool: "open-browser-use",
    artifact: "obu.tar.gz",
    url: "https://github.com/open-browser-use/open-browser-use/releases/download/v0.1.12/open-browser-use-0.1.12-linux-x64-gnu.tar.gz",
    expectedSha256: "a".repeat(64),
    actualSha256: "b".repeat(64),
    checkedAt: "2026-11-02T16:20:58.000Z",
  },
];

test("benchmark summary uses recorded attempts, includes manual rows, and never reuses an earlier result", async (t) => {
  const result = await runBenchmarks(t, "omw-bench-run-", {
    tools: "playwright,puppeteer",
    crash: "puppeteer",
    previous: {
      file: "dist/benchmarks/round-1/puppeteer.json",
      result: {
        name: "puppeteer",
        coldReadyMs: 111,
        expectedError: true,
        samples: [{ workload: "evaluate", concurrency: 1, attempts: 20, failures: 0, p50Ms: 1.23 }],
      },
    },
  });
  assert.equal(result.code, 1, "a worker without results fails the run");
  const crashed = result.records.find((r) => r.name === "puppeteer");
  assert.equal(crashed.status, "failed");
  assert.equal(crashed.error, "worker did not write results");
  assert.equal(crashed.samples, undefined);
  assert.match(result.report, /^\| puppeteer \| failed \| failed \| failed \| failed \|/mu);
  assert.match(result.report, /^\| claude-in-chrome \| [^|]+ \| manual: /mu);
  assert.match(result.report, /^\| axiom-ai \| [^|]+ \| manual: /mu);
  assert.match(
    result.report,
    /Attempts per tool and round recorded in results\.json: evaluate 2, concurrent_evaluate c16 16\./u,
  );
  assert.doesNotMatch(result.report, /20 eval\/read|64 requests/u);
});

test("comparators with changed upstream payloads are reported unavailable without failing", async (t) => {
  const { access } = await import("node:fs/promises");
  const result = await runBenchmarks(t, "omw-bench-unavailable-", {
    tools: "playwright,open-browser-use",
    unavailable: changedObu,
  });
  assert.equal(result.code, 0, result.stderr);
  const obu = result.records.filter((r) => r.name === "open-browser-use");
  assert.equal(obu.length, 1);
  assert.equal(obu[0].status, "unavailable");
  assert.deepEqual(obu[0].unavailableArtifacts, changedObu);
  assert.match(
    obu[0].reason,
    /obu\.tar\.gz at \S+ changed upstream \(expected sha256 a{64}, got b{64}/u,
  );
  assert.equal(result.records.find((r) => r.name === "playwright").status, "passed");
  await assert.rejects(access(join(result.dir, "dist/benchmarks/round-1/open-browser-use.json")));
  assert.match(result.report, /^\| open-browser-use \| [^|]+ \| unavailable: obu\.tar\.gz at /mu);
  assert.doesNotMatch(result.report, /^\| open-browser-use \| [\d.]+ \|/mu);
});

test("benchmark preparation records changed upstream payloads across all pinned vendors instead of stopping", async (t) => {
  const { access, chmod, cp, readFile: readUtf8, symlink } = await import("node:fs/promises");
  const { resolve } = await import("node:path");
  const { dir, write, run } = await benchmarkFixture(t, "omw-bench-prepare-", [
    "benchmarks/prepare.mjs",
    "benchmarks/crx.mjs",
  ]);
  await symlink(resolve("node_modules"), join(dir, "node_modules"), "dir");
  const pi = "benchmarks/tools/node_modules/pi-chrome-use/src";
  await write(`${pi}/browser-execute.ts`, "export const executeBrowserCode = () => undefined;\n");
  await write(`${pi}/session-store.ts`, "export const SessionStore = {};\n");
  await cp("tests/fixtures/fake-curl.sh", join(dir, "curl"));
  await chmod(join(dir, "curl"), 0o755);
  const result = await run(["benchmarks/prepare.mjs"], { PATH: `${dir}:${process.env.PATH}` });
  assert.equal(result.code, 0, result.stderr);
  const vendors = join(dir, "dist/benchmark-vendors");
  const provenance = JSON.parse(await readUtf8(join(vendors, "provenance.json"), "utf8"));
  assert.deepEqual(
    provenance.unavailable.map((u) => [u.tool, u.artifact]),
    [
      ["agent-browser", "agent-browser"],
      ["open-browser-use", "obu.tar.gz"],
      ["kimi-webbridge", "kimi-webbridge"],
      ["kimi-webbridge", "kimi-extension.crx"],
      ["opencode-browse", "opencode-browse.tgz"],
      ["opencode-browse", "opencode-browse-extension.zip"],
    ],
  );
  for (const u of provenance.unavailable) {
    const pinned = provenance.artifacts.find((a) => a.id === u.artifact);
    assert.equal(u.url, pinned.url);
    assert.equal(u.expectedSha256, pinned.sha256);
    assert.notEqual(u.actualSha256, pinned.sha256);
    assert.ok(!Number.isNaN(Date.parse(u.checkedAt)));
    await assert.rejects(access(join(vendors, u.artifact)), `${u.artifact} is removed`);
  }
  await assert.rejects(access(join(vendors, "obu")));
  await assert.rejects(access(join(vendors, "kimi-extension")));
  await assert.rejects(access(join(vendors, "opencode-browse")));
  await access(join(vendors, "pi.mjs"));
  assert.match(result.stdout, /kimi-webbridge unavailable: kimi-webbridge changed upstream/u);
  assert.match(
    result.stdout,
    /opencode-browse unavailable: opencode-browse\.tgz changed upstream/u,
  );
});
