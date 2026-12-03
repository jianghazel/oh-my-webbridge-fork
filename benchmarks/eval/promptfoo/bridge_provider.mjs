import { execFile } from "node:child_process";
import { promisify } from "node:util";

const exec = promisify(execFile);

export default function createBrowserBridgeProvider(options = {}) {
  const bridge = options.config?.bridge ?? "oh-my-webbridge";
  const providerId = `omw-eval:${bridge}`;

  return {
    id() {
      return providerId;
    },

    async callApi(prompt, context) {
      const targetUrl = context?.vars?.base_url ?? "http://127.0.0.1:18080";
      const session = context?.vars?.session_id ?? `pf-${Date.now()}`;
      const routeMatch = prompt.match(/https?:\/\/[^\s,]+/u)?.[0] ?? targetUrl;

      if (bridge === "oh-my-webbridge") {
        const endpoint = process.env.OMW_URL ?? "http://127.0.0.1:17373";
        const token = process.env.OMW_TOKEN ?? "";
        const headers = {
          "Content-Type": "application/json",
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
        };
        const nav = await fetch(`${endpoint}/command`, {
          method: "POST",
          headers,
          body: JSON.stringify({ session, action: "navigate", args: { url: routeMatch } }),
        }).then((r) => r.json());
        if (nav.error) return { error: JSON.stringify(nav.error) };
        const read = await fetch(`${endpoint}/command`, {
          method: "POST",
          headers,
          body: JSON.stringify({ session, action: "read_page", args: {} }),
        }).then((r) => r.json());
        return {
          output: typeof read.result === "string" ? read.result : JSON.stringify(read.result),
          metadata: { bridge, session },
        };
      }

      if (bridge === "kimi-webbridge") {
        const endpoint = process.env.KIMI_WEBBRIDGE_URL ?? "http://127.0.0.1:10086";
        const nav = await fetch(`${endpoint}/command`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            session,
            action: "navigate",
            args: { url: routeMatch, newTab: true },
          }),
        }).then((r) => r.json());
        if (!nav.ok) return { error: JSON.stringify(nav.error) };
        const read = await fetch(`${endpoint}/command`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ session, action: "read_page", args: {} }),
        }).then((r) => r.json());
        return {
          output: JSON.stringify(read.data ?? read),
          metadata: { bridge, session },
        };
      }

      if (bridge === "opencode-browse") {
        const bin = process.env.OPENCODE_BROWSE_BIN ?? "browse";
        const { stdout: navJson } = await exec(bin, [
          "navigate",
          "--json",
          JSON.stringify({ url: routeMatch, allowedOrigins: [new URL(routeMatch).origin] }),
        ]);
        const parsedNav = JSON.parse(navJson);
        const tabId = parsedNav.tab;
        const { stdout: snapOut } = await exec(bin, [
          "snapshot",
          "--json",
          JSON.stringify({ tab: tabId }),
        ]);
        return { output: snapOut, metadata: { bridge, tabId } };
      }

      if (bridge === "claude-in-chrome") {
        const bin = process.env.CLAUDE_BIN ?? "claude";
        const { stdout } = await exec(bin, [
          "-p",
          prompt,
          "--chrome",
          "--output-format",
          "text",
          "--no-session-persistence",
        ]);
        return { output: stdout.trim(), metadata: { bridge } };
      }

      if (bridge === "axiom-ai") {
        if (!process.env.AXIOM_API_KEY) {
          return { error: "AXIOM_API_KEY is required for axiom-ai provider" };
        }
        const { AxiomApi } =
          await import("../../tools/node_modules/@axiom_ai/api/dist/es/index.js");
        const axiom = new AxiomApi(process.env.AXIOM_API_KEY);
        const cdpEndpoint = await axiom.browserOpen({ idleTimeoutMs: 60000 });
        try {
          const rows = await axiom.scrape(routeMatch, "body", null, 1, {});
          return { output: JSON.stringify(rows), metadata: { bridge } };
        } finally {
          await axiom.browserClose(cdpEndpoint);
        }
      }

      return { error: `Unsupported bridge: ${bridge}` };
    },
  };
}
