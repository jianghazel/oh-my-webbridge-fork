import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { chmod, mkdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { build } from "esbuild";
import { extractCrx3File, extractZipFile } from "./crx.mjs";

const exec = promisify(execFile);
const root = resolve("dist/benchmark-vendors");
await mkdir(root, { recursive: true });

const artifacts = [
  {
    id: "agent-browser",
    tool: "agent-browser",
    url: "https://github.com/vercel-labs/agent-browser/releases/download/v0.40.0/agent-browser-linux-x64",
    sha256: "da26cc8029c004325b960fa955951063380cb61e622cc580fd5adf3aa89e4676",
    env: "AGENT_BROWSER_BIN",
  },
  {
    id: "obu.tar.gz",
    tool: "open-browser-use",
    url: "https://github.com/open-browser-use/open-browser-use/releases/download/v0.1.12/open-browser-use-0.1.12-linux-x64-gnu.tar.gz",
    sha256: "01e4dc6f3a6d39174e087a9a28095ac441e844c7cc1c981be20e4a2f299e38a3",
  },
  {
    id: "kimi-webbridge",
    tool: "kimi-webbridge",
    url: "https://cdn.kimi.com/webbridge/v2.0.39/releases/kimi-webbridge-linux-amd64",
    sha256: "20017fe8faaf950ccee849ec4efc39d655848e089f7048d5cce8c61ca593eb25",
    env: "KIMI_WEBBRIDGE_BIN",
  },
  {
    id: "kimi-extension.crx",
    tool: "kimi-webbridge",
    url: "https://clients2.google.com/service/update2/crx?response=redirect&prodversion=130.0.0.0&acceptformat=crx2,crx3&x=id%3Dfldmhceldgbpfpkbgopacenieobmligc%26uc",
    sha256: "00a2e2efc23002e573bb1c6c3689d0be290aeb489c5b34d97a3026fa06cfe202",
  },
  {
    id: "opencode-browse.tgz",
    tool: "opencode-browse",
    url: "https://anoma.ly/release/browse/files/8ba73f16322a42544cad3a97490bfd14957b97b108b58f43913e6ca088a3cdd7/opencode-browse-linux-x64-0.1.5.tgz",
    sha256: "8ba73f16322a42544cad3a97490bfd14957b97b108b58f43913e6ca088a3cdd7",
  },
  {
    id: "opencode-browse-extension.zip",
    tool: "opencode-browse",
    url: "https://anoma.ly/release/browse/files/5527b8e2865068ebd4060c6274ce7633bc06e1d2080fd19974a1cf9c7a7fe18d/browse-extension-0.1.5.zip",
    sha256: "5527b8e2865068ebd4060c6274ce7633bc06e1d2080fd19974a1cf9c7a7fe18d",
  },
];

// Mutable vendor URLs can serve new bytes after a release tag exists. Changed
// bytes are unreviewed, so they are deleted and the comparator is recorded as
// unavailable; the other comparators are still prepared and measured.
const unavailable = [];
const provisioning = [];
const totalStart = performance.now();

for (const a of artifacts) {
  const file = join(root, a.id);
  const dlStart = performance.now();
  try {
    await exec("curl", [
      "-A",
      "Mozilla/5.0 (compatible; Google-Agent; +https://developers.google.com/crawling/docs/crawlers-fetchers/google-agent)",
      "-fsSL",
      "--retry",
      "3",
      "--max-time",
      "120",
      a.url,
      "-o",
      file,
    ]);
  } catch (error) {
    await rm(file, { force: true });
    unavailable.push({
      tool: a.tool,
      artifact: a.id,
      url: a.url,
      expectedSha256: a.sha256,
      actualSha256: `download_error:${error.code ?? "unknown"}`,
      checkedAt: new Date().toISOString(),
    });
    continue;
  }
  const downloadMs = performance.now() - dlStart;
  const buf = await readFile(file);
  const actual = createHash("sha256").update(buf).digest("hex");
  if (actual !== a.sha256) {
    await rm(file, { force: true });
    unavailable.push({
      tool: a.tool,
      artifact: a.id,
      url: a.url,
      expectedSha256: a.sha256,
      actualSha256: actual,
      checkedAt: new Date().toISOString(),
    });
    continue;
  }
  if (a.env) await chmod(file, 0o755);
  provisioning.push({
    tool: a.tool,
    artifact: a.id,
    bytes: buf.byteLength,
    downloadMs,
  });
}

const ready = (tool) => !unavailable.some((u) => u.tool === tool);
const extractStart = performance.now();

if (ready("open-browser-use")) {
  await rm(join(root, "obu"), { recursive: true, force: true });
  await mkdir(join(root, "obu"), { recursive: true });
  await exec("tar", [
    ...(process.platform === "win32" ? ["--force-local"] : []),
    "--no-same-owner",
    "-m",
    "-xzf",
    join(root, "obu.tar.gz"),
    "-C",
    join(root, "obu"),
  ]);
}

if (ready("kimi-webbridge")) {
  const kimiExt = join(root, "kimi-extension");
  await rm(kimiExt, { recursive: true, force: true });
  await extractCrx3File(join(root, "kimi-extension.crx"), kimiExt);
}

if (ready("opencode-browse")) {
  const browseRoot = join(root, "opencode-browse");
  const browseExt = join(root, "opencode-browse-extension");
  await rm(browseRoot, { recursive: true, force: true });
  await rm(browseExt, { recursive: true, force: true });
  await mkdir(browseRoot, { recursive: true });
  await exec("tar", [
    ...(process.platform === "win32" ? ["--force-local"] : []),
    "--no-same-owner",
    "-m",
    "-xzf",
    join(root, "opencode-browse.tgz"),
    "-C",
    browseRoot,
  ]);
  await chmod(join(browseRoot, "package/bin/browse"), 0o755);
  await extractZipFile(join(root, "opencode-browse-extension.zip"), browseExt);
}

const pi = resolve("benchmarks/tools/node_modules/pi-chrome-use/src");
await build({
  stdin: {
    contents: `export {executeBrowserCode} from ${JSON.stringify(join(pi, "browser-execute.ts"))};export {SessionStore} from ${JSON.stringify(join(pi, "session-store.ts"))};`,
    resolveDir: process.cwd(),
  },
  outfile: join(root, "pi.mjs"),
  bundle: true,
  format: "esm",
  platform: "node",
  target: "node24",
});
const extractAndBundleMs = performance.now() - extractStart;

let omwBinaryBytes = null;
try {
  omwBinaryBytes = (await stat(resolve("dist/omw"))).size;
} catch {
  omwBinaryBytes = null;
}

await writeFile(
  join(root, "provenance.json"),
  JSON.stringify(
    {
      artifacts,
      unavailable,
      provisioning,
      provisioningSummary: {
        totalVendorBytes: provisioning.reduce((acc, item) => acc + item.bytes, 0),
        totalProvisionMs: performance.now() - totalStart,
        extractAndBundleMs,
        omwBinaryBytes,
      },
    },
    null,
    2,
  ) + "\n",
);
for (const u of unavailable)
  console.log(
    `${u.tool} unavailable: ${u.artifact} changed upstream (expected ${u.expectedSha256}, got ${u.actualSha256}); review and repin`,
  );
console.log("Pinned vendor payloads prepared. No installer or personal profile used.");
