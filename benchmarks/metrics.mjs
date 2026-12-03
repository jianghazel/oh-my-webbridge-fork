const text = (value) => (typeof value === "string" ? value : JSON.stringify(value ?? ""));

function quantile(sorted, q) {
  if (!sorted.length) return null;
  if (sorted.length === 1) return sorted[0];
  const pos = (sorted.length - 1) * q;
  const base = Math.floor(pos);
  const rest = pos - base;
  const lower = sorted[base];
  const upper = sorted[Math.min(sorted.length - 1, base + 1)];
  return lower + rest * (upper - lower);
}

function mulberry32(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function bootstrapMedianCi(values, iterations = 400, seed = 20261202) {
  if (!values.length) return { low: null, high: null };
  if (values.length === 1) return { low: values[0], high: values[0] };
  const rng = mulberry32(seed);
  const medians = [];
  const n = values.length;
  for (let i = 0; i < iterations; i++) {
    const resample = Array.from({ length: n }, () => values[Math.floor(rng() * n)]).sort(
      (a, b) => a - b,
    );
    medians.push(quantile(resample, 0.5));
  }
  medians.sort((a, b) => a - b);
  return {
    low: quantile(medians, 0.025),
    high: quantile(medians, 0.975),
  };
}

export function hierarchicalBootstrapMedianCi(roundArrays, iterations = 600, seed = 20261204) {
  const validRounds = (roundArrays ?? [])
    .map((arr) => (arr ?? []).filter(Number.isFinite))
    .filter((arr) => arr.length > 0);
  if (!validRounds.length) return { low: null, high: null };
  if (validRounds.length === 1) return bootstrapMedianCi(validRounds[0], iterations, seed);
  const rng = mulberry32(seed);
  const rCount = validRounds.length;
  const medians = [];
  for (let i = 0; i < iterations; i++) {
    const pooled = [];
    for (let r = 0; r < rCount; r++) {
      const chosenRound = validRounds[Math.floor(rng() * rCount)];
      const m = chosenRound.length;
      for (let j = 0; j < m; j++) {
        pooled.push(chosenRound[Math.floor(rng() * m)]);
      }
    }
    pooled.sort((a, b) => a - b);
    medians.push(quantile(pooled, 0.5));
  }
  medians.sort((a, b) => a - b);
  return {
    low: quantile(medians, 0.025),
    high: quantile(medians, 0.975),
  };
}

export function summarizeLatencies(rawLatencies) {
  const sorted = [...rawLatencies].filter(Number.isFinite).sort((a, b) => a - b);
  if (!sorted.length) {
    return {
      sampleCount: 0,
      p99Reliable: false,
      minMs: null,
      p50Ms: null,
      p90Ms: null,
      p95Ms: null,
      p99Ms: null,
      maxMs: null,
      meanMs: null,
      stddevMs: null,
      iqrMs: null,
      jitterCv: null,
      ci95LowMs: null,
      ci95HighMs: null,
    };
  }
  const n = sorted.length;
  const meanMs = sorted.reduce((acc, v) => acc + v, 0) / n;
  const variance = n > 1 ? sorted.reduce((acc, v) => acc + (v - meanMs) ** 2, 0) / (n - 1) : 0;
  const stddevMs = Math.sqrt(variance);
  const q25 = quantile(sorted, 0.25);
  const q75 = quantile(sorted, 0.75);
  const ci = bootstrapMedianCi(sorted);
  return {
    sampleCount: n,
    p99Reliable: n >= 100,
    minMs: sorted[0],
    p50Ms: quantile(sorted, 0.5),
    p90Ms: quantile(sorted, 0.9),
    p95Ms: quantile(sorted, 0.95),
    p99Ms: quantile(sorted, 0.99),
    maxMs: sorted[n - 1],
    meanMs,
    stddevMs,
    iqrMs: q75 - q25,
    jitterCv: meanMs > 0 ? stddevMs / meanMs : 0,
    ci95LowMs: ci.low,
    ci95HighMs: ci.high,
  };
}

export function summarizePooledRounds(roundArrays, { minSamplesForP99 = 100 } = {}) {
  const validRounds = (roundArrays ?? [])
    .map((arr) => (arr ?? []).filter(Number.isFinite))
    .filter((arr) => arr.length > 0);
  const pooled = validRounds.flat();
  const base = summarizeLatencies(pooled);
  if (!pooled.length) return { ...base, roundCount: 0 };
  const ci = hierarchicalBootstrapMedianCi(validRounds);
  return {
    ...base,
    roundCount: validRounds.length,
    p99Reliable: pooled.length >= minSamplesForP99,
    p99Ms: pooled.length >= minSamplesForP99 ? base.p99Ms : null,
    ci95LowMs: ci.low,
    ci95HighMs: ci.high,
  };
}

export function estimateBpeTokens(input) {
  const source = text(input);
  if (!source) return 0;
  const cjkMatches = source.match(/[\u3400-\u9fff\uf900-\ufaff]/gu)?.length ?? 0;
  const punctuationMatches = source.match(/[{}[\]():,;<>="/\\|@#$%^&*+=~`!?-]/gu)?.length ?? 0;
  const wordRuns = source
    .replace(/[\u3400-\u9fff\uf900-\ufaff]/gu, " ")
    .split(/[^A-Za-z0-9_]+/u)
    .filter(Boolean);
  let wordTokens = 0;
  for (const run of wordRuns) {
    if (/^\d+$/u.test(run)) {
      wordTokens += Math.ceil(run.length / 3);
    } else if (run.length <= 4) {
      wordTokens += 1;
    } else {
      wordTokens += Math.ceil(run.length / 4.2);
    }
  }
  return Math.max(1, Math.round(wordTokens + cjkMatches * 1.15 + punctuationMatches * 0.65));
}

export function countActionableRefs(payload) {
  const raw = text(payload);
  const omwOrKimiRefs = raw.match(/@e[A-Za-z0-9_.-]+/gu)?.length ?? 0;
  const devtoolsUids = raw.match(/\buid=[^\s"']+/gu)?.length ?? 0;
  const pwRefs = raw.match(/\[ref=e\d+\]/gu)?.length ?? 0;
  const browseRefs = raw.match(/(?:^|[\s([]+)e\d+(?=[\s)\]:,]|$)/gmu)?.length ?? 0;
  const axNodes =
    typeof payload === "object" && payload !== null && Array.isArray(payload.nodes)
      ? payload.nodes.length
      : 0;
  return Math.max(omwOrKimiRefs, devtoolsUids, pwRefs, browseRefs, axNodes);
}

export function analyzeSnapshotQuality(payload, expectedRows = 20) {
  const raw = text(payload);
  const seenRows = new Set();
  let totalRowMentions = 0;
  for (const match of raw.matchAll(/\brow (\d+) omw-benchmark-fixture\b/gu)) {
    const idx = Number(match[1]);
    if (Number.isInteger(idx) && idx >= 0 && idx < expectedRows) {
      seenRows.add(idx);
      totalRowMentions++;
    }
  }
  const matchedRows = seenRows.size;
  const rowRecall = expectedRows > 0 ? matchedRows / expectedRows : 1;
  const hasNameControl = /\bName\b/u.test(raw);
  const hasSubmitControl = /\bRecord\b/u.test(raw);
  const controlRecall = (Number(hasNameControl) + Number(hasSubmitControl)) / 2;
  const recordMentions = raw.match(/\bRecord\b/gu)?.length ?? 0;
  const nameMentions = raw.match(/\bName\b/gu)?.length ?? 0;
  const totalMentions = totalRowMentions + recordMentions + nameMentions;
  const uniqueMentions = matchedRows + Number(recordMentions > 0) + Number(nameMentions > 0);
  const duplicationRatio =
    totalMentions > 0 ? Math.max(0, (totalMentions - uniqueMentions) / totalMentions) : 0;
  const estTokens = estimateBpeTokens(raw);
  return {
    expectedRows,
    matchedRows,
    rowRecall,
    partialRecall: matchedRows < expectedRows,
    controlRecall,
    duplicationRatio,
    tokensPerMatchedRow: matchedRows > 0 ? estTokens / matchedRows : null,
  };
}

export function analyzePayloadEconomics(observedValue, wireBytesOverride) {
  const semanticText = text(observedValue);
  const semanticBytes = Buffer.byteLength(semanticText);
  const wireBytes = wireBytesOverride ?? semanticBytes;
  const estimatedTokens = estimateBpeTokens(semanticText);
  const wireTokens =
    wireBytes === semanticBytes
      ? estimatedTokens
      : Math.ceil(estimatedTokens * (wireBytes / Math.max(1, semanticBytes)));
  const refCount = countActionableRefs(observedValue);
  const protocolOverheadRatio =
    wireBytes > 0 ? Math.max(0, (wireBytes - semanticBytes) / wireBytes) : 0;
  return {
    semanticBytes,
    wireBytes,
    estimatedSemanticTokens: estimatedTokens,
    estimatedWireTokens: wireTokens,
    refCount,
    bytesPerRef: refCount > 0 ? wireBytes / refCount : null,
    tokensPerRef: refCount > 0 ? wireTokens / refCount : null,
    protocolOverheadRatio,
  };
}

export function analyzeMcpSchema(toolsResponse) {
  if (!toolsResponse || !Array.isArray(toolsResponse.tools)) {
    return { toolCount: 0, schemaBytes: 0, estimatedSchemaTokens: 0 };
  }
  const serialized = JSON.stringify(toolsResponse.tools);
  return {
    toolCount: toolsResponse.tools.length,
    schemaBytes: Buffer.byteLength(serialized),
    estimatedSchemaTokens: estimateBpeTokens(serialized),
  };
}

export function parseSmapsRollup(smapsContent) {
  if (typeof smapsContent !== "string" || !smapsContent) return null;
  const readKiB = (field) => {
    const m = new RegExp(`^${field}:\\s+(\\d+)\\s+kB`, "mu").exec(smapsContent);
    return m ? Number(m[1]) : null;
  };
  const rssKiB = readKiB("Rss");
  const pssKiB = readKiB("Pss");
  const privClean = readKiB("Private_Clean");
  const privDirty = readKiB("Private_Dirty");
  if (pssKiB === null) return null;
  const ussKiB = privClean !== null && privDirty !== null ? privClean + privDirty : null;
  return { rssKiB, pssKiB, ussKiB };
}

export function parseProcStatCpuMs(statContent, clkTck = 100) {
  if (typeof statContent !== "string" || !statContent) return null;
  const closeParen = statContent.lastIndexOf(")");
  if (closeParen < 0) return null;
  const fields = statContent
    .slice(closeParen + 1)
    .trim()
    .split(/\s+/u);
  // After "(comm)", index 0 is state (field 3), index 11 is utime (field 14), index 12 is stime (field 15).
  const utime = Number(fields[11]);
  const stime = Number(fields[12]);
  if (!Number.isFinite(utime) || !Number.isFinite(stime) || clkTck <= 0) return null;
  return ((utime + stime) * 1000) / clkTck;
}

export function cdpMetricsMap(metricsList) {
  const out = {};
  for (const entry of metricsList ?? []) {
    if (entry && typeof entry.name === "string" && Number.isFinite(entry.value)) {
      out[entry.name] = entry.value;
    }
  }
  return out;
}

export function cdpMetricsDelta(beforeMetrics, afterMetrics) {
  const before = cdpMetricsMap(beforeMetrics);
  const after = cdpMetricsMap(afterMetrics);
  const diff = (key) =>
    Number.isFinite(before[key]) && Number.isFinite(after[key]) ? after[key] - before[key] : null;
  const heapDelta = diff("JSHeapUsedSize");
  const scriptDelta = diff("ScriptDuration");
  const taskDelta = diff("TaskDuration");
  return {
    domNodes: after.Nodes ?? null,
    jsEventListeners: after.JSEventListeners ?? null,
    jsHeapUsedKiB: Number.isFinite(after.JSHeapUsedSize) ? after.JSHeapUsedSize / 1024 : null,
    jsHeapUsedDeltaKiB: heapDelta === null ? null : heapDelta / 1024,
    layoutCountDelta: diff("LayoutCount"),
    recalcStyleCountDelta: diff("RecalcStyleCount"),
    scriptDurationDeltaMs: scriptDelta === null ? null : scriptDelta * 1000,
    taskDurationDeltaMs: taskDelta === null ? null : taskDelta * 1000,
  };
}

export function classifyProcessRss(psRows, workerPid, baselinePids, chromeProfileDir) {
  let workerRssKiB = 0;
  let chromeRssKiB = 0;
  let bridgeRssKiB = 0;
  let workerPssKiB = 0;
  let chromePssKiB = 0;
  let bridgePssKiB = 0;
  let bridgeUssKiB = 0;
  const chromePids = [];
  const bridgePids = [];
  for (const row of psRows) {
    const { pid, rssKiB, pssKiB = null, ussKiB = null, args } = row;
    if (!Number.isFinite(pid) || !Number.isFinite(rssKiB)) continue;
    if (pid === workerPid) {
      workerRssKiB += rssKiB;
      if (Number.isFinite(pssKiB)) workerPssKiB += pssKiB;
      continue;
    }
    if (baselinePids.has(pid)) continue;
    if (
      (chromeProfileDir && args.includes(chromeProfileDir)) ||
      /(?:chrome|chromium|chromedriver)(?:\s|$)/iu.test(args)
    ) {
      chromeRssKiB += rssKiB;
      if (Number.isFinite(pssKiB)) chromePssKiB += pssKiB;
      chromePids.push(pid);
    } else {
      bridgeRssKiB += rssKiB;
      if (Number.isFinite(pssKiB)) bridgePssKiB += pssKiB;
      if (Number.isFinite(ussKiB)) bridgeUssKiB += ussKiB;
      bridgePids.push(pid);
    }
  }
  return {
    workerRssKiB,
    chromeRssKiB,
    bridgeRssKiB,
    totalRssKiB: workerRssKiB + chromeRssKiB + bridgeRssKiB,
    workerPssKiB,
    chromePssKiB,
    bridgePssKiB,
    bridgeUssKiB,
    totalPssKiB: workerPssKiB + chromePssKiB + bridgePssKiB,
    chromePids,
    bridgePids,
  };
}

export function passAtK(n, c, k) {
  if (!Number.isInteger(n) || !Number.isInteger(c) || !Number.isInteger(k)) {
    throw Error("n, c and k must be integers");
  }
  if (n <= 0 || k <= 0 || k > n || c < 0 || c > n) {
    throw Error(`invalid pass@k arguments: n=${n}, c=${c}, k=${k}`);
  }
  if (n - c < k) return 1;
  let product = 1;
  for (let i = n - c + 1; i <= n; i++) {
    product *= 1 - k / i;
  }
  return 1 - product;
}

export function passHatK(n, c, k) {
  if (!Number.isInteger(n) || !Number.isInteger(c) || !Number.isInteger(k)) {
    throw Error("n, c and k must be integers");
  }
  if (n <= 0 || k <= 0 || c < 0 || c > n) {
    throw Error(`invalid pass^k arguments: n=${n}, c=${c}, k=${k}`);
  }
  return (c / n) ** k;
}

export function computeParetoFrontier(candidates) {
  const valid = candidates.filter(
    (c) =>
      (c.track === undefined || c.track === "agent-bridge") &&
      (c.denseRowRecall === undefined || c.denseRowRecall >= 0.95) &&
      Number.isFinite(c.evalP50Ms) &&
      Number.isFinite(c.challengePassRate) &&
      Number.isFinite(c.snapshotTokens),
  );
  return valid
    .filter(
      (a) =>
        !valid.some(
          (b) =>
            b.name !== a.name &&
            b.challengePassRate >= a.challengePassRate &&
            b.evalP50Ms <= a.evalP50Ms &&
            b.snapshotTokens <= a.snapshotTokens &&
            (b.challengePassRate > a.challengePassRate ||
              b.evalP50Ms < a.evalP50Ms ||
              b.snapshotTokens < a.snapshotTokens),
        ),
    )
    .map((c) => c.name);
}
