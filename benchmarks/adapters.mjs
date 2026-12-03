import { obuOutputSchema } from "./compat.mjs";
import { extensionIdFromManifestKey } from "./crx.mjs";
import { createRequire } from "node:module";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { createServer } from "node:net";
import { createServer as createHttpServer } from "node:http";
import { once } from "node:events";
import { chmod, mkdir, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { kimiValue, observed, opencodeValue, output } from "./results.mjs";

const require = createRequire(new URL("./tools/package.json", import.meta.url));
const exec = promisify(execFile);

export async function prestageNativeMessagingHost(name, { dir, chromeProfileDir }) {
  const root = resolve("dist/benchmark-vendors");
  const nmDir = join(chromeProfileDir, "NativeMessagingHosts");

  if (name === "codex-chrome-extension") {
    const mcpBin = process.env.CODEX_CHROME_MCP_BIN;
    if (!mcpBin) {
      throw Error(
        "CODEX_CHROME_MCP_BIN is required for codex-chrome-extension local Native Messaging mode",
      );
    }
    await rm("/tmp/codex-browser-use", { recursive: true, force: true }).catch(() => undefined);
    const launcherPath = join(dir, "codex-native-host.sh");
    await writeFile(
      launcherPath,
      `#!/bin/sh\nexport HOME=${JSON.stringify(dir)}\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(mcpBin)} --native-host --browser chrome "$@"\n`,
      { mode: 0o755 },
    );
    await chmod(launcherPath, 0o755);
    const extDir = process.env.CODEX_CHROME_EXT_DIR ?? join(root, "codex-extension");
    const manifest = JSON.parse(await readFile(join(extDir, "manifest.json"), "utf8"));
    const extId = manifest.key
      ? extensionIdFromManifestKey(manifest.key)
      : "hehggadaopoacecdllhhajmbjkdcmajg";
    const nm = JSON.stringify(
      {
        name: "com.openai.codexextension",
        description: "Codex Control Chrome MCP Native Host",
        path: launcherPath,
        type: "stdio",
        allowed_origins: [`chrome-extension://${extId}/`],
      },
      null,
      2,
    );
    await mkdir(nmDir, { recursive: true });
    await writeFile(join(nmDir, "com.openai.codexextension.json"), nm);
    return;
  }

  if (name === "claude-in-chrome") {
    const nativeHostBin = process.env.CLAUDE_CODE_NATIVE_HOST_BIN;
    if (!nativeHostBin) {
      throw Error(
        "CLAUDE_CODE_NATIVE_HOST_BIN is required for claude-in-chrome Track C control-plane probe",
      );
    }
    const claudeHome = join(dir, "claude-home");
    await mkdir(claudeHome, { recursive: true });
    const sockDir = `/tmp/claude-mcp-browser-bridge-${process.env.USER || "spark"}`;
    await rm(sockDir, { recursive: true, force: true }).catch(() => undefined);
    const launcherPath = join(dir, "claude-native-host.sh");
    const invokeCmd = /\.(?:c?js|mjs)$/iu.test(nativeHostBin)
      ? `${JSON.stringify(process.execPath)} ${JSON.stringify(nativeHostBin)}`
      : JSON.stringify(nativeHostBin);
    await writeFile(
      launcherPath,
      `#!/bin/sh\nexport HOME=${JSON.stringify(claudeHome)}\nexport TMPDIR=/tmp\nexport USER=${JSON.stringify(process.env.USER || "spark")}\nexec ${invokeCmd} --chrome-native-host "$@"\n`,
      { mode: 0o755 },
    );
    await chmod(launcherPath, 0o755);
    const extDir = process.env.CLAUDE_CHROME_EXT_DIR ?? join(root, "claude-extension");
    const manifest = JSON.parse(await readFile(join(extDir, "manifest.json"), "utf8"));
    const extId = manifest.key
      ? extensionIdFromManifestKey(manifest.key)
      : "fcoeoabgfenejglbffodgkkbkcdhcgfn";
    const nm = JSON.stringify(
      {
        name: "com.anthropic.claude_browser_extension",
        description: "Claude in Chrome Native Host",
        path: launcherPath,
        type: "stdio",
        allowed_origins: [`chrome-extension://${extId}/`],
      },
      null,
      2,
    );
    const nmCode = JSON.stringify(
      {
        name: "com.anthropic.claude_code_browser_extension",
        description: "Claude Code Chrome Native Host",
        path: launcherPath,
        type: "stdio",
        allowed_origins: [`chrome-extension://${extId}/`],
      },
      null,
      2,
    );
    await mkdir(nmDir, { recursive: true });
    await writeFile(join(nmDir, "com.anthropic.claude_browser_extension.json"), nm);
    await writeFile(join(nmDir, "com.anthropic.claude_code_browser_extension.json"), nmCode);
  }
}

async function reserveFreePort(preferredPort) {
  const tryBind = (port) =>
    new Promise((ok, no) => {
      const srv = createServer();
      srv.unref();
      srv.once("error", no);
      srv.listen(port, "127.0.0.1", () => {
        const chosen = srv.address().port;
        srv.close(() => ok(chosen));
      });
    });
  if (preferredPort) {
    try {
      return await tryBind(preferredPort);
    } catch {
      return tryBind(0);
    }
  }
  return tryBind(0);
}

export async function directCDP(ws, targetId, attachPage = true) {
  const socket = new WebSocket(ws);
  await new Promise((ok, no) => {
    socket.onopen = ok;
    socket.onerror = no;
  });
  let next = 0;
  const pending = new Map();
  socket.onmessage = (e) => {
    const m = JSON.parse(e.data);
    const p = pending.get(m.id);
    if (p) {
      pending.delete(m.id);
      clearTimeout(p.timer);
      if (m.error) p.reject(Error(JSON.stringify(m.error)));
      else p.resolve(m.result);
    }
  };
  socket.onclose = () => {
    for (const p of pending.values()) {
      clearTimeout(p.timer);
      p.reject(Error("CDP closed"));
    }
    pending.clear();
  };
  const call = (method, params = {}, sessionId) =>
    new Promise((resolveCall, rejectCall) => {
      const id = ++next;
      const timer = setTimeout(() => {
        pending.delete(id);
        rejectCall(Error(`CDP timeout: ${method}`));
      }, 10000);
      pending.set(id, { resolve: resolveCall, reject: rejectCall, timer });
      socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
    });
  if (!attachPage) {
    return { send: call, close: () => socket.close() };
  }
  const { targetInfos } = await call("Target.getTargets");
  const target = targetInfos.find((t) => (targetId ? t.targetId === targetId : t.type === "page"));
  if (!target) throw Error("no fixture page target");
  const { sessionId } = await call("Target.attachToTarget", {
    targetId: target.targetId,
    flatten: true,
  });
  return { send: (m, p) => call(m, p, sessionId), close: () => socket.close() };
}

async function cdpActions(send, until) {
  const evaluate = async (code) => {
    const r = await send("Runtime.evaluate", {
      expression: code,
      returnByValue: true,
      awaitPromise: true,
    });
    if (r.exceptionDetails) throw Error(JSON.stringify(r.exceptionDetails));
    return r.result.value;
  };
  return {
    navigate: async (url) => {
      await send("Page.navigate", { url });
      await until(
        async () =>
          (await evaluate("location.href")) === url &&
          (await evaluate("document.readyState")) === "complete",
        "navigation",
      );
      return { url };
    },
    evaluate,
    read: () => evaluate("document.body.innerText"),
    snapshot: () => send("Accessibility.getFullAXTree"),
    form: async (value) => {
      await evaluate(`(()=>{const e=document.querySelector('#name');e.focus();e.select()})()`);
      await send("Input.insertText", { text: value });
      const p = await evaluate(
        `(()=>{const r=document.querySelector('#submit').getBoundingClientRect();return{x:r.x+r.width/2,y:r.y+r.height/2}})()`,
      );
      await send("Input.dispatchMouseEvent", {
        type: "mousePressed",
        ...p,
        button: "left",
        clickCount: 1,
      });
      await send("Input.dispatchMouseEvent", {
        type: "mouseReleased",
        ...p,
        button: "left",
        clickCount: 1,
      });
      return { success: true };
    },
  };
}

export async function extraAdapter(
  name,
  { ws, endpoint, dir, context, until, launch, url, onCleanup },
) {
  const root = resolve("dist/benchmark-vendors");

  if (name === "chrome-headless-new") {
    const cdp = await directCDP(ws);
    return { adapter: await cdpActions(cdp.send, until), cleanup: cdp.close };
  }

  if (name === "kimi-webbridge") {
    const kimiBin = process.env.KIMI_WEBBRIDGE_BIN ?? join(root, "kimi-webbridge");
    const kimiHome = join(dir, "kimi-home");
    const kimiCfgDir = join(kimiHome, ".kimi-webbridge");
    await mkdir(kimiCfgDir, { recursive: true });
    const daemonPort = await reserveFreePort(10086);
    const daemonAddr = `127.0.0.1:${daemonPort}`;
    await writeFile(join(kimiCfgDir, "config.json"), JSON.stringify({ addr: daemonAddr }));
    const kimiEnv = { ...process.env, HOME: kimiHome };
    await exec(kimiBin, ["start", "--addr", daemonAddr], { env: kimiEnv, timeout: 15000 });
    const stopDaemon = async () => {
      await exec(kimiBin, ["stop"], { env: kimiEnv, timeout: 10000 }).catch(() => undefined);
    };
    onCleanup(stopDaemon);

    const statusUrl = `http://${daemonAddr}/status`;
    const commandUrl = `http://${daemonAddr}/command`;
    if (daemonPort !== 10086 && context) {
      const worker =
        context.serviceWorkers()[0] ??
        (await context.waitForEvent("serviceworker", { timeout: 10000 }).catch(() => null));
      if (worker) {
        await worker
          .evaluate((wsUrl) => {
            chrome.storage.local.set({
              wsUrl,
              daemonWsUrl: wsUrl,
              localAgentWsUrl: wsUrl,
            });
          }, `ws://${daemonAddr}/ws`)
          .catch(() => undefined);
      }
    }
    await until(async () => {
      try {
        const s = await (await fetch(statusUrl, { signal: AbortSignal.timeout(2000) })).json();
        return Boolean(s?.running && s?.extension_connected);
      } catch {
        return false;
      }
    }, "kimi-webbridge extension connection");

    const session = `omw-bench-${process.pid}`;
    let opened = false;
    const call = async (action, args = {}, selector = (d) => d) => {
      const res = await fetch(commandUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ session, action, args }),
        signal: AbortSignal.timeout(15000),
      });
      const envelope = await res.json();
      return kimiValue(envelope, selector);
    };

    return {
      adapter: {
        navigate: async (targetUrl) => {
          const r = await call("navigate", {
            url: targetUrl,
            newTab: !opened,
            ...(opened ? {} : { group_title: "Benchmark" }),
          });
          opened = true;
          return r;
        },
        evaluate: (code) =>
          call("evaluate", { code: `(() => (${code}))()` }, (data) => data?.value),
        read: () => call("read_page", {}, (data) => data?.text ?? data),
        snapshot: () => call("snapshot", { format: "aria" }),
        form: async (value) => {
          await call("fill", { selector: "#name", value });
          return call("mouse_click", { selector: "#submit", focus_emulation: true });
        },
      },
      cleanup: async () => {
        await call("close_session", { mode: "explicit" }).catch(() =>
          call("close_session", {}).catch(() => undefined),
        );
        await stopDaemon();
      },
    };
  }

  if (name === "opencode-browse") {
    const { Client } =
      await import("./tools/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js");
    const { StdioClientTransport } =
      await import("./tools/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js");

    const browseBin =
      process.env.OPENCODE_BROWSE_BIN ?? join(root, "opencode-browse/package/bin/browse");
    const extDir = process.env.OPENCODE_BROWSE_EXT_DIR ?? join(root, "opencode-browse-extension");
    const manifest = JSON.parse(await readFile(join(extDir, "manifest.json"), "utf8"));
    const sw =
      context.serviceWorkers()[0] ??
      (await context.waitForEvent("serviceworker", { timeout: 10000 }));
    const extId = manifest.key ? extensionIdFromManifestKey(manifest.key) : new URL(sw.url()).host;

    const browseHome = join(dir, "browse-home");
    const relayPort = await reserveFreePort(19988);
    const browseEnv = {
      ...process.env,
      HOME: browseHome,
      OPENCODE_BROWSER_HOME: browseHome,
      OPENCODE_BROWSER_PORT: String(relayPort),
      OPENCODE_BROWSER_EXTENSION_ORIGINS: `chrome-extension://${extId}`,
      OPENCODE_BROWSER_AUTO_UPDATE: "off",
      OPENCODE_BROWSER_UPDATE_CHECK: "0",
      OPENCODE_BROWSER_HUMAN_INPUT: "0",
      OPENCODE_BROWSER_TOOLS: "all",
    };
    await mkdir(browseHome, { recursive: true });
    launch(browseBin, ["serve"], browseEnv);

    await until(async () => {
      try {
        const { stdout } = await exec(browseBin, ["status", "--json"], {
          env: browseEnv,
          timeout: 5000,
        });
        return Boolean(JSON.parse(stdout)?.relay?.endpoint);
      } catch {
        return false;
      }
    }, "opencode-browse relay startup");

    const pairOut = await exec(browseBin, ["pair", "--wait-seconds", "1"], {
      env: browseEnv,
      timeout: 15000,
    }).catch((err) => ({ stdout: err.stdout ?? "", stderr: err.stderr ?? "" }));
    const codeMatch = /Pairing code:\s*([0-9A-Z]{4}-[0-9A-Z]{4})/iu.exec(
      `${pairOut.stdout}\n${pairOut.stderr}`,
    );
    if (!codeMatch) {
      throw Error(
        `opencode-browse pair issued no pairing code: ${String(pairOut.stdout).slice(0, 300)}`,
      );
    }
    const pairingCode = codeMatch[1];

    const settingsPage = await context.newPage();
    try {
      await settingsPage.goto(`chrome-extension://${extId}/settings.html`);
      await settingsPage.evaluate(
        async ({ addr, code, nonDefaultPort }) => {
          const fill = (el, val) => {
            el.value = val;
            el.dispatchEvent(new Event("input", { bubbles: true }));
          };
          for (let i = 0; i < 80; i++) {
            const form = document.querySelector("form.relay-form");
            if (form) {
              const inputs = [...form.querySelectorAll("input")];
              const codeInput = inputs.find((el) => el.placeholder === "XXXX-XXXX");
              const addrInput = inputs.find((el) => el.placeholder !== "XXXX-XXXX");
              if (nonDefaultPort && addrInput) fill(addrInput, addr);
              if (codeInput) {
                fill(codeInput, code);
                form.requestSubmit();
                return true;
              }
            }
            await new Promise((r) => setTimeout(r, 100));
          }
          return false;
        },
        {
          addr: `127.0.0.1:${relayPort}`,
          code: pairingCode,
          nonDefaultPort: relayPort !== 19988,
        },
      );
      await until(async () => {
        try {
          const { stdout } = await exec(browseBin, ["status", "--json"], {
            env: browseEnv,
            timeout: 5000,
          });
          return Boolean(JSON.parse(stdout)?.extension?.connected);
        } catch {
          return false;
        }
      }, "opencode-browse extension pairing");
    } finally {
      await settingsPage.close().catch(() => undefined);
    }

    const transport = new StdioClientTransport({
      command: browseBin,
      args: ["mcp"],
      env: browseEnv,
      stderr: "pipe",
    });
    transport.stderr?.on("data", () => {});
    const client = new Client({ name: "opencode", version: "1.0.0" });
    onCleanup(() => client.close());
    await client.connect(transport);
    const listedTools = await client.listTools();
    await writeFile(
      join(process.env.OMW_BENCH_OUTPUT, "opencode-browse-tools.json"),
      JSON.stringify(listedTools, null, 2),
    );
    let tabId;

    const callMcp = async (toolName, args = {}) => {
      const packet = await client.callTool({ name: toolName, arguments: args }, undefined, {
        timeout: 15000,
      });
      try {
        return opencodeValue(packet);
      } catch (error) {
        if (String(error.message).includes("document changed while eval ran")) {
          throw Object.assign(
            Error("opencode-browse rejects overlapping concurrent eval calls on one tab"),
            { benchmarkLimit: "concurrent_eval_realm" },
          );
        }
        throw error;
      }
    };

    return {
      adapter: {
        navigate: async (targetUrl) => {
          const r = await callMcp("navigate", {
            url: targetUrl,
            ...(tabId !== undefined
              ? { tab: tabId }
              : { allowedOrigins: [new URL(targetUrl).origin] }),
          });
          if (
            r.benchmarkValue &&
            typeof r.benchmarkValue === "object" &&
            "tab" in r.benchmarkValue
          ) {
            tabId = r.benchmarkValue.tab;
          } else if (typeof r.benchmarkValue === "string") {
            const m = /\btab[:\s]+([^\s,]+)/iu.exec(r.benchmarkValue);
            if (m) tabId = m[1];
          }
          return r;
        },
        evaluate: async (code) => {
          const r = await callMcp("eval", {
            tab: tabId,
            expression: `(() => (${code}))()`,
            world: "main",
          });
          if (
            typeof r.benchmarkValue === "string" &&
            r.benchmarkValue.length >= 100000 &&
            code.includes("131072")
          ) {
            throw Object.assign(
              Error("opencode-browse eval truncates string results above 100k characters"),
              { benchmarkLimit: "output_budget" },
            );
          }
          return r;
        },
        read: () =>
          callMcp("eval", {
            tab: tabId,
            expression: "document.body.innerText",
            world: "main",
          }),
        snapshot: () => callMcp("snapshot", { tab: tabId }),
        form: async (value) => {
          await callMcp("fill", {
            tab: tabId,
            selector: "#name",
            value,
          });
          return callMcp("click", {
            tab: tabId,
            selector: "#submit",
          });
        },
      },
      cleanup: () => client.close(),
    };
  }

  if (name === "axiom-ai") {
    const useLocalShim = process.env.OMW_BENCH_AXIOM_SHIM === "true";
    const apiKey = process.env.AXIOM_API_KEY ?? (useLocalShim ? "local-desktop-shim" : "");
    if (!apiKey) {
      throw Error("AXIOM_API_KEY or OMW_BENCH_AXIOM_SHIM=true is required when running axiom-ai");
    }
    let desktopShim = null;
    if (useLocalShim) {
      const page = context.pages()[0] ?? (await context.newPage());
      desktopShim = createHttpServer(async (req, res) => {
        let body = "";
        for await (const chunk of req) body += chunk;
        const payload = body ? JSON.parse(body) : {};
        res.setHeader("Content-Type", "application/json");
        if (req.url === "/axiom/browser/open") {
          res.end(JSON.stringify({ endpoint: "axiom-local-step-shim" }));
          return;
        }
        if (req.url === "/axiom/browser/close") {
          res.end(JSON.stringify({ message: "closed" }));
          return;
        }
        if (req.url === "/axiom/step") {
          const { method, params } = payload;
          try {
            if (method === "gotoV4070") {
              await page.goto(params[0], { waitUntil: "load" });
              res.end(JSON.stringify({ message: { url: page.url() } }));
              return;
            }
            if (method === "AxiomApiSmartScrapeV4400") {
              const scraped = await page.locator(params[1] || "body").innerText();
              res.end(JSON.stringify({ message: [[scraped]] }));
              return;
            }
            if (method === "scrapeMetadata") {
              const heading = await page
                .locator("h1")
                .first()
                .textContent()
                .catch(() => "");
              const meta = {
                title: await page.title(),
                url: page.url(),
                heading,
              };
              res.end(JSON.stringify({ message: meta }));
              return;
            }
            if (method === "enterTextV4500") {
              await page.locator(params[0]).fill(params[1]);
              res.end(JSON.stringify({ message: { ok: true } }));
              return;
            }
            if (method === "clickV3130") {
              await page.locator(params[0]).click();
              res.end(JSON.stringify({ message: { ok: true } }));
              return;
            }
            res.statusCode = 400;
            res.end(JSON.stringify({ message: `Unsupported step: ${method}` }));
          } catch (err) {
            res.statusCode = 500;
            res.end(JSON.stringify({ message: String(err) }));
          }
          return;
        }
        res.statusCode = 404;
        res.end("{}");
      });
      desktopShim.listen(3333, "127.0.0.1");
      await once(desktopShim, "listening");
    }
    const { AxiomApi } = await import("./tools/node_modules/@axiom_ai/api/dist/es/index.js");
    const target = useLocalShim || process.env.AXIOM_TARGET === "desktop" ? "desktop" : "cloud";
    const axiom = new AxiomApi(apiKey, { target });
    const cdpEndpoint = await axiom.browserOpen({ idleTimeoutMs: 60000 });
    onCleanup(async () => {
      await axiom.browserClose(cdpEndpoint).catch(() => undefined);
      desktopShim?.close();
    });
    let currentUrl = process.env.OMW_BENCH_PUBLIC_URL ?? url;
    return {
      adapter: {
        measuredSurface: useLocalShim ? "step-to-cdp-local-shim" : `axiom-${target}`,
        navigate: async (targetUrl) => {
          currentUrl = targetUrl;
          const r = await axiom.goto(targetUrl, false, false);
          return output({ url: targetUrl }, r ?? { ok: true });
        },
        evaluate: async () => {
          throw Object.assign(
            Error("Axiom Step API exposes structured scrape/actions without arbitrary JS eval"),
            { benchmarkLimit: "no_arbitrary_eval" },
          );
        },
        read: async () => {
          const rows = await axiom.scrape(currentUrl, "body", null, 1, {});
          return output(JSON.stringify(rows), rows);
        },
        snapshot: async () => {
          const meta = await axiom.scrapeMetadata(["title", "description"]);
          return output(meta, meta);
        },
        form: async (value) => {
          await axiom.enterText("#name", value, 0, false, null, false);
          const clicked = await axiom.click("#submit", "left", false);
          return output({ success: true }, clicked ?? { ok: true });
        },
      },
      cleanup: async () => {
        await axiom.browserClose(cdpEndpoint).catch(() => undefined);
        desktopShim?.close();
      },
    };
  }

  if (name === "claude-in-chrome") {
    const { Client } =
      await import("./tools/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js");
    const { StdioClientTransport } =
      await import("./tools/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js");
    const mcpBin = process.env.CLAUDE_CHROME_MCP_BIN;
    if (!mcpBin) {
      throw Error("CLAUDE_CHROME_MCP_BIN is required for claude-in-chrome Track C probe");
    }
    const claudeHome = join(dir, "claude-home");
    const sockDir = `/tmp/claude-mcp-browser-bridge-${process.env.USER || "spark"}`;
    await until(
      async () => (await readdir(sockDir).catch(() => [])).length > 0,
      "claude-in-chrome native-messaging bridge socket",
    );

    const transport = new StdioClientTransport({
      command: "python3",
      args: [mcpBin],
      env: {
        ...process.env,
        HOME: claudeHome,
        USER: process.env.USER || "spark",
        CHROME_MCP_SOCKET_DIR: sockDir,
      },
      stderr: "pipe",
    });
    transport.stderr?.on("data", () => {});
    const client = new Client({ name: "omw-benchmark", version: "1.0.0" });
    onCleanup(() => client.close());
    await client.connect(transport);
    const tools = await client.listTools();
    await writeFile(
      join(process.env.OMW_BENCH_OUTPUT, "claude-in-chrome-tools.json"),
      JSON.stringify(tools, null, 2),
    );
    await until(async () => {
      const probe = await client
        .callTool({ name: "browser_tab_list", arguments: {} }, undefined, {
          timeout: 5000,
        })
        .catch(() => ({ isError: true }));
      return !probe.isError;
    }, "claude-in-chrome extension native handshake");
    const gated = () => {
      throw Object.assign(
        Error(
          "claude-in-chrome gates page DOM actions behind interactive claude.ai sign-in and api.anthropic.com URL category checks",
        ),
        { benchmarkLimit: "auth_and_url_safety_gate" },
      );
    };
    return {
      adapter: {
        controlPlaneOnly: true,
        measuredSurface: "native-messaging-control-plane-only",
        controlPlaneProbe: async () => {
          const r = await client.callTool({ name: "browser_tab_list", arguments: {} }, undefined, {
            timeout: 15000,
          });
          if (r.isError) throw Error(JSON.stringify(r));
          const textOut = (r.content ?? []).map((c) => c.text ?? "").join("\n");
          return output(textOut, r);
        },
        navigate: async (targetUrl) => {
          const page = context.pages()[0] ?? (await context.newPage());
          await page.goto(targetUrl, { waitUntil: "load" });
          return { url: targetUrl };
        },
        evaluate: async () => gated(),
        read: async () => gated(),
        snapshot: async () => gated(),
        form: async () => gated(),
      },
      cleanup: () => client.close(),
    };
  }

  if (name === "pi-chrome-use") {
    const { executeBrowserCode, SessionStore } = await import(pathToFileURL(join(root, "pi.mjs")));
    const sessionID = `bench-${process.pid}`;
    const ctx = { sessionID, workspaceDir: dir };
    const invoke = async (code) => {
      const r = await executeBrowserCode(
        { code, description: "deterministic local benchmark", timeout: 15000 },
        ctx,
      );
      return output(JSON.parse(r.result), r);
    };
    await invoke(
      `await session.connect({wsUrl:${JSON.stringify(ws)}});const {targetInfos}=await session._call('Target.getTargets',{});await session.use(targetInfos.find(t=>t.type==='page').targetId);return true`,
    );
    const send = async (method, params = {}) => {
      const r = await invoke(
        `return await session._call(${JSON.stringify(method)},${JSON.stringify(params)})`,
      );
      return r.benchmarkValue;
    };
    onCleanup(() => SessionStore.evict(sessionID));
    const actions = await cdpActions(send, until);
    return { adapter: actions, cleanup: () => SessionStore.evict(sessionID) };
  }

  if (name === "selenium") {
    const { Builder } = require("selenium-webdriver");
    const chrome = require("selenium-webdriver/chrome");
    const driver = await new Builder()
      .forBrowser("chrome")
      .setChromeOptions(new chrome.Options().debuggerAddress(new URL(endpoint).host))
      .setChromeService(new chrome.ServiceBuilder(process.env.CHROMEDRIVER_BIN))
      .build();
    await driver.manage().setTimeouts({ implicit: 0, pageLoad: 10000, script: 10000 });
    return {
      adapter: {
        navigate: (targetUrl) => driver.get(targetUrl),
        evaluate: (code) => driver.executeScript(`return (${code})`),
        read: () => driver.findElement({ css: "body" }).getText(),
        snapshot: () => driver.sendAndGetDevToolsCommand("Accessibility.getFullAXTree", {}),
        form: async (value) => {
          const input = await driver.findElement({ css: "#name" });
          await input.clear();
          await input.sendKeys(value);
          await driver.findElement({ css: "#submit" }).click();
          return { success: true };
        },
      },
      cleanup: () => driver.quit(),
    };
  }

  if (name === "open-browser-use") {
    const { Client } =
      await import("./tools/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js");
    const { StdioClientTransport } =
      await import("./tools/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js");
    const obu = join(root, "obu");
    const runtime = join(dir, "runtime");
    await mkdir(runtime, { mode: 0o700, recursive: true });
    const socket = join(runtime, "host.sock");
    launch(
      join(obu, "bin/obu-host"),
      ["--socket", socket, "--cdp-url", endpoint, "--session-id", `benchmark-${process.pid}`],
      { ...process.env, OBU_RUNTIME_DIR: runtime },
    );
    await until(async () => {
      try {
        return (await stat(socket)).isSocket();
      } catch {
        return false;
      }
    }, "OBU host socket");

    const transport = new StdioClientTransport({
      command: join(obu, "bin/obu-node-repl"),
      args: ["--working-dir", obu, "mcp", "stdio"],
      env: {
        ...process.env,
        PATH: `${obu}:${join(obu, "bin")}:${process.env.PATH}`,
        HOME: join(dir, "obu-home"),
        XDG_RUNTIME_DIR: join(dir, "runtime"),
        OBU_NODE_BINARY: join(obu, "node/bin/node"),
        OBU_TRUSTED_MODULE_SHA256S:
          "6bc9be41e6d085d500bd6b13e757b5c7bee21cd7078553d8b2c89f2f07a67ed5",
        OBU_RUNTIME_DIR: runtime,
        OBU_BACKENDS: `cdp:cdp:${socket}`,
        OBU_CDP_URL: endpoint,
      },
      stderr: "pipe",
    });
    transport.stderr?.on("data", () => {});
    const { AjvJsonSchemaValidator } =
      await import("./tools/node_modules/@modelcontextprotocol/sdk/dist/esm/validation/ajv-provider.js");
    const validator = new AjvJsonSchemaValidator();
    const client = new Client(
      { name: "omw-benchmark", version: "1" },
      {
        jsonSchemaValidator: {
          getValidator: (schema) => validator.getValidator(obuOutputSchema(schema)),
        },
      },
    );
    onCleanup(() => client.close());
    await client.connect(transport);
    await writeFile(
      join(process.env.OMW_BENCH_OUTPUT, "open-browser-use-tools.json"),
      JSON.stringify(await client.listTools(), null, 2),
    );
    await writeFile(
      join(process.env.OMW_BENCH_OUTPUT, "open-browser-use-schema-compat.json"),
      JSON.stringify(
        {
          version: "0.1.12",
          allowedAdditionalOutputFields: ["displays_shown", "displays_total"],
          validation: "strict; nonnegative integer counters only",
        },
        null,
        2,
      ),
    );
    const invoke = async (source) => {
      const r = await client.callTool(
        { name: "js", arguments: { source, timeout_ms: 12000 } },
        undefined,
        { timeout: 15000 },
      );
      if (r.isError) throw Error(JSON.stringify(r));
      const data = r.structuredContent;
      if (data?.truncated?.displays || data?.truncated?.result)
        throw Object.assign(Error("OBU output exceeds its native MCP result/display budget"), {
          benchmarkLimit: "output_budget",
        });
      const displays = data?.displays ?? [];
      const value = displays.at(-1)?.value ?? data?.result;
      return output(value, r);
    };
    const call = async (source) => {
      try {
        return await invoke(source);
      } catch (error) {
        if (error.code === -32603 && error.message.includes("kernel is busy"))
          throw Object.assign(Error("OBU rejects concurrent cells in one persistent kernel"), {
            benchmarkLimit: "single_kernel",
          });
        throw error;
      }
    };
    await call(
      `globalThis.browser=await agent.browsers.get('cdp');globalThis.tab=await browser.tabs.create(${JSON.stringify(url)});await tab.attach();display(true)`,
    );
    return {
      adapter: {
        navigate: (targetUrl) => call(`await tab.goto(${JSON.stringify(targetUrl)});display(true)`),
        evaluate: (code) =>
          call(`display(await tab.evaluate(${JSON.stringify(code)},{maxJsonBytes:1048576}))`),
        read: () => call(`display(await tab.locator('body').innerText())`),
        snapshot: () => call("display(await tab.domSnapshot())"),
        form: (value) =>
          call(
            `await tab.locator('#name').fill(${JSON.stringify(value)});await tab.locator('#submit').click();display(true)`,
          ),
      },
      cleanup: () => client.close(),
    };
  }

  if (name === "codex-chrome-extension") {
    const { Client } =
      await import("./tools/node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js");
    const { StdioClientTransport } =
      await import("./tools/node_modules/@modelcontextprotocol/sdk/dist/esm/client/stdio.js");
    const mcpBin = process.env.CODEX_CHROME_MCP_BIN;
    await until(
      async () => (await readdir("/tmp/codex-browser-use").catch(() => [])).length > 0,
      "codex native-messaging socket",
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [mcpBin, "--stdio"],
      env: { ...process.env, HOME: dir, CODEX_CONTROL_CHROME_NO_AUTO_REGISTER: "1" },
      stderr: "pipe",
    });
    transport.stderr?.on("data", () => {});
    const client = new Client({ name: "omw-benchmark", version: "1.0.0" });
    onCleanup(() => client.close());
    await client.connect(transport);
    const tools = await client.listTools();
    await writeFile(
      join(process.env.OMW_BENCH_OUTPUT, "codex-chrome-extension-tools.json"),
      JSON.stringify(tools, null, 2),
    );
    const callMcp = async (toolName, args = {}) => {
      const r = await client.callTool({ name: toolName, arguments: args }, undefined, {
        timeout: 15000,
      });
      if (r.isError) throw Error(JSON.stringify(r));
      return { parsed: JSON.parse(r.content[0].text), raw: r };
    };
    const created = await callMcp("chrome_create_tab");
    const tabId = created.parsed.tabId ?? created.parsed.id;
    await callMcp("chrome_attach_tab", { tabId });
    const evalJs = async (code) => {
      const { parsed, raw } = await callMcp("chrome_evaluate", {
        tabId,
        expression: code,
        awaitPromise: true,
      });
      if (parsed.exceptionDetails) throw Error(JSON.stringify(parsed.exceptionDetails));
      return output(parsed.result?.value, raw);
    };
    return {
      adapter: {
        measuredSurface: "third-party-native-host (codex-control-chrome-mcp 1.4.2)",
        navigate: async (targetUrl) => {
          const { parsed, raw } = await callMcp("chrome_navigate", { tabId, url: targetUrl });
          await until(
            async () => observed(await evalJs("document.readyState")) === "complete",
            "codex navigation",
          );
          return output(parsed, raw);
        },
        evaluate: evalJs,
        read: () => evalJs("document.body.innerText"),
        snapshot: async () => {
          const { parsed, raw } = await callMcp("chrome_cdp_send", {
            tabId,
            method: "Accessibility.getFullAXTree",
            params: {},
          });
          return output(parsed, raw);
        },
        form: async (value) => {
          await evalJs(`(()=>{const e=document.querySelector('#name');e.focus();e.value='';})()`);
          await callMcp("chrome_cdp_send", {
            tabId,
            method: "Input.insertText",
            params: { text: value },
          });
          const pt = observed(
            await evalJs(
              `(()=>{const r=document.querySelector('#submit').getBoundingClientRect();return {x:r.x+r.width/2,y:r.y+r.height/2};})()`,
            ),
          );
          await callMcp("chrome_cdp_send", {
            tabId,
            method: "Input.dispatchMouseEvent",
            params: { type: "mousePressed", ...pt, button: "left", clickCount: 1 },
          });
          const { parsed, raw } = await callMcp("chrome_cdp_send", {
            tabId,
            method: "Input.dispatchMouseEvent",
            params: { type: "mouseReleased", ...pt, button: "left", clickCount: 1 },
          });
          return output(parsed, raw);
        },
      },
      cleanup: () => client.close(),
    };
  }

  throw Error(`no adapter: ${name}`);
}
