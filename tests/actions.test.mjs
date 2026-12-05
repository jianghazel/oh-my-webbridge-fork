import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { runInNewContext } from "node:vm";
import { build } from "esbuild";
import { FiltersEngine } from "@ghostery/adblocker";

// Bundles extension modules behind the worker's startup: persisted sessions are
// restored and inherited debugger sessions released before the module resolves.
async function load(t, exports) {
  const result = await build({
    stdin: {
      contents: `${exports} import { initSessions } from "./extension/src/state.ts"; import { releaseInherited } from "./extension/src/cdp.ts"; await initSessions(releaseInherited);`,
      resolveDir: process.cwd(),
    },
    bundle: true,
    format: "esm",
    platform: "node",
    write: false,
  });
  return import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}#${t.name}`
  );
}

test("cancelling a new window during filter loading prevents navigation and removes the tab", async (t) => {
  const original = {
    chrome: globalThis.chrome,
    fetch: globalThis.fetch,
    setTimeout: globalThis.setTimeout,
  };
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers();
  const updates = [],
    removed = [];
  const bytes = FiltersEngine.parse("||tracker.test^").serialize();
  globalThis.fetch = async () => {
    entered.resolve();
    await resume.promise;
    return new Response(bytes);
  };
  globalThis.setTimeout = (...args) => {
    const timer = original.setTimeout(...args);
    timer.unref();
    return timer;
  };
  globalThis.chrome = {
    storage: { session: { get: async () => ({}), set: async () => {} } },
    windows: { create: async () => ({ id: 1, tabs: [{ id: 1 }] }) },
    tabs: {
      get: async () => ({ id: 1, url: "about:blank" }),
      update: async (...args) => updates.push(args),
      remove: async (id) => removed.push(id),
    },
    debugger: {
      attach: async () => {},
      sendCommand: async (_source, method) =>
        method === "Page.getFrameTree"
          ? { frameTree: { frame: { id: "main", url: "about:blank" } } }
          : {},
    },
    runtime: { getURL: (p) => p },
  };
  t.after(() => Object.assign(globalThis, original));
  const { execute } = await load(t, 'export { execute } from "./extension/src/actions.ts";');
  const abort = new AbortController();
  const pending = execute(
    {
      session: "cancel-test",
      action: "window_new",
      args: { url: "https://example.test/side-effect" },
    },
    { signal: abort.signal, check: () => abort.signal.throwIfAborted() },
  );
  await entered.promise;
  abort.abort(new Error("cancelled"));
  resume.resolve();
  await assert.rejects(pending, /cancelled/);
  assert.deepEqual(updates, []);
  assert.deepEqual(removed, [1]);
});

for (const tabs of [[1], [1, 2]]) {
  test(`cancelling a preset change stops remaining work with ${tabs.length} owned tabs`, async (t) => {
    const original = {
      chrome: globalThis.chrome,
      fetch: globalThis.fetch,
      setTimeout: globalThis.setTimeout,
    };
    const entered = Promise.withResolvers(),
      resume = Promise.withResolvers();
    const attached = [],
      saved = [];
    const bytes = FiltersEngine.parse("||tracker.test^").serialize();
    globalThis.fetch = async () => {
      entered.resolve();
      await resume.promise;
      return new Response(bytes);
    };
    globalThis.setTimeout = (...args) => {
      const timer = original.setTimeout(...args);
      timer.unref();
      return timer;
    };
    globalThis.chrome = {
      storage: {
        session: {
          get: async () => ({
            sessions: {
              task: { tabs, borrowed: [], current: 1, title: "task", preset: { name: "none" } },
            },
          }),
          set: async (value) => saved.push(value),
        },
      },
      tabs: { get: async (id) => ({ id, url: "https://example.test" }) },
      debugger: {
        getTargets: async () => [],
        attach: async ({ tabId }) => attached.push(tabId),
        sendCommand: async (_source, method) =>
          method === "Page.getFrameTree"
            ? { frameTree: { frame: { id: "main", url: "about:blank" } } }
            : {},
      },
      runtime: { getURL: (p) => p },
    };
    t.after(() => Object.assign(globalThis, original));
    const { execute } = await load(t, 'export { execute } from "./extension/src/actions.ts";');
    const abort = new AbortController();
    const pending = execute(
      { session: "task", action: "preset", args: { preset: "anti-ad" } },
      { signal: abort.signal, check: () => abort.signal.throwIfAborted() },
    );
    await entered.promise;
    abort.abort(new Error("cancelled"));
    resume.resolve();
    await assert.rejects(pending, /cancelled/);
    assert.deepEqual(attached, [1]);
    assert.deepEqual(saved, []);
  });
}

// actions.ts plus the worker's tab-removal handling. With hold, the first filter
// load waits until cancel() has aborted the request. Inherited tabs start with a
// debugger session left by a previous worker instance. Methods in failing reject
// while the set contains them; intercept can delay any debugger command.
// debuggerEvent delivers a chrome.debugger.onEvent event.
async function sessionFixture(
  t,
  stored,
  { hold = true, inherited = [], failing = new Set(), intercept = async () => {} } = {},
) {
  const original = {
    chrome: globalThis.chrome,
    fetch: globalThis.fetch,
    setTimeout: globalThis.setTimeout,
  };
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers();
  const bytes = FiltersEngine.parse("||tracker.test^").serialize();
  globalThis.fetch = async () => {
    if (hold) {
      hold = false;
      entered.resolve();
      await resume.promise;
    }
    return new Response(bytes);
  };
  globalThis.setTimeout = (...args) => {
    const timer = original.setTimeout(...args);
    timer.unref();
    return timer;
  };
  const calls = [],
    updates = [],
    removed = [],
    saved = [];
  let nextTab = 7;
  const held = new Set(inherited);
  const debuggerListeners = new Set();
  globalThis.chrome = {
    storage: {
      session: {
        get: async () => ({ sessions: stored }),
        set: async (value) => saved.push(structuredClone(value)),
      },
    },
    windows: {
      create: async () => ({ id: 1, tabs: [{ id: nextTab++ }] }),
      getLastFocused: async () => ({ id: 1, type: "normal" }),
    },
    tabs: {
      create: async () => ({ id: nextTab++ }),
      get: async (id) => ({ id, url: "https://example.test/", status: "complete" }),
      onUpdated: { addListener: () => {}, removeListener: () => {} },
      update: async (...args) => updates.push(args),
      remove: async (id) => removed.push(id),
      group: async () => 1,
    },
    tabGroups: { get: async () => ({ windowId: 1 }), update: async () => {} },
    debugger: {
      onEvent: {
        addListener: (listener) => debuggerListeners.add(listener),
        removeListener: (listener) => debuggerListeners.delete(listener),
      },
      getTargets: async () => [...held].map((tabId) => ({ type: "page", tabId, attached: true })),
      detach: async ({ tabId }) => {
        calls.push({ tabId, method: "detach" });
        held.delete(tabId);
      },
      attach: async ({ tabId }) => {
        if (held.has(tabId))
          throw Error(`Another debugger is already attached to the tab with id: ${tabId}.`);
        calls.push({ tabId, method: "attach" });
      },
      sendCommand: async (source, method, params) => {
        calls.push({ tabId: source.tabId, sessionId: source.sessionId, method, params });
        await intercept(source, method);
        if (failing.has(method)) throw Error(`${method} failed`);
        // Element references resolve to nodes that are still in their document.
        if (method === "DOM.resolveNode")
          return { object: { type: "object", objectId: `node-${params.backendNodeId}` } };
        if (method === "Runtime.callFunctionOn")
          return { result: { type: "boolean", value: true } };
        return method === "Page.getFrameTree"
          ? { frameTree: { frame: { id: "main", url: "https://example.test/" } } }
          : {};
      },
    },
    runtime: { getURL: (p) => p },
  };
  t.after(() => Object.assign(globalThis, original));
  const m = await load(
    t,
    'export { debuggerDetached, execute } from "./extension/src/actions.ts"; export { removed } from "./extension/src/state.ts"; export { forgetPreset, presetEvent } from "./extension/src/presets.ts"; export { addRef, detached, node, refEvent } from "./extension/src/cdp.ts";',
  );
  const run = (action, args) =>
    m.execute(
      { session: "task", action, args },
      { signal: new AbortController().signal, check: () => {}, deadline: Date.now() + 30000 },
    );
  const cancel = async (action, args) => {
    const abort = new AbortController();
    const pending = m.execute(
      { session: "task", action, args },
      { signal: abort.signal, check: () => abort.signal.throwIfAborted() },
    );
    await entered.promise;
    abort.abort(new Error("cancelled"));
    resume.resolve();
    await assert.rejects(pending, /cancelled/);
  };
  // Mirrors chrome.tabs.onRemoved in worker.ts.
  const closed = async (tabId) => {
    m.forgetPreset(tabId);
    await m.removed(tabId);
  };
  const scriptsDisabled = (tabId) =>
    calls.some(
      (c) =>
        c.tabId === tabId &&
        c.method === "Emulation.setScriptExecutionDisabled" &&
        c.params.value === true,
    );
  const debuggerEvent = (source, method, params = {}) => {
    for (const listener of debuggerListeners) listener(source, method, params);
  };
  return {
    m,
    calls,
    updates,
    removed,
    saved,
    run,
    cancel,
    closed,
    scriptsDisabled,
    debuggerEvent,
    debuggerListeners,
  };
}
const zen = { preset: "zen", zen: { javascript: true } };

for (const action of ["navigate", "window_new"]) {
  test(`a cancelled ${action} into a new tab keeps the session preset`, async (t) => {
    const f = await sessionFixture(t, {});
    await f.cancel(action, { url: "https://example.test/", newTab: true, ...zen });
    assert.deepEqual(f.updates, [], "no navigation started");
    assert.deepEqual(f.removed, [7]);
    await f.closed(7);
    assert.equal(f.saved.at(-1).sessions.task.preset, undefined, "nothing persisted");
    assert.equal((await f.run("preset", { cmd: "status" })).config.name, "anti-ad");
    await f.run("navigate", { url: "https://example.test/later", newTab: true });
    assert.equal(f.scriptsDisabled(8), false, "a later tab does not inherit the cancelled Zen");
  });
}

test("a cancelled navigation of an owned tab keeps the session preset", async (t) => {
  const none = {
    name: "none",
    environment: false,
    images: true,
    fonts: true,
    css: false,
    javascript: false,
  };
  const f = await sessionFixture(t, {
    task: { tabs: [1], borrowed: [], current: 1, title: "task", preset: none },
  });
  await f.cancel("navigate", { url: "https://example.test/next", ...zen });
  assert.deepEqual(f.updates, [], "no navigation started");
  await f.run("navigate", { url: "https://example.test/other", newTab: true });
  assert.equal(f.scriptsDisabled(7), false, "a later tab inherits the stored none preset");
  assert.equal(f.saved.at(-1).sessions.task.preset.name, "none");
});

test("preset rejects an unknown cmd without reconfiguring tabs", async (t) => {
  const f = await sessionFixture(
    t,
    { task: { tabs: [1], borrowed: [], current: 1, title: "task" } },
    { hold: false },
  );
  await f.run("preset", { preset: "anti-ad" });
  await f.m.presetEvent(1, "Fetch.requestPaused", {
    requestId: "ad",
    resourceType: "Script",
    frameId: "main",
    request: { url: "https://tracker.test/ad.js" },
  });
  assert.equal((await f.run("preset", { cmd: "status" })).blocked, 1);
  const before = f.calls.length;
  await assert.rejects(f.run("preset", { cmd: "stats" }), {
    code: "invalid_args",
    message: "preset cmd must be status or omitted",
  });
  assert.equal(f.calls.length, before, "no tab was reconfigured");
  assert.equal((await f.run("preset", { cmd: "status" })).blocked, 1);
});

test("navigation after a worker restart detaches the inherited session and reapplies the preset", async (t) => {
  const f = await sessionFixture(
    t,
    { task: { tabs: [1], borrowed: [], current: 1, title: "task" } },
    { hold: false, inherited: [1] },
  );
  assert.equal((await f.run("preset", { cmd: "status" })).name, "none");
  const result = await f.run("navigate", { url: "https://example.test/after-restart" });
  assert.equal(result.tabId, 1);
  const order = f.calls.filter((c) => c.tabId === 1).map((c) => c.method);
  assert.deepEqual(order.slice(0, 2), ["detach", "attach"]);
  assert.ok(order.includes("Fetch.enable"));
  assert.deepEqual(f.updates, [[1, { url: "https://example.test/after-restart" }]]);
  const status = await f.run("preset", { cmd: "status" });
  assert.equal(status.name, "anti-ad");
  assert.equal(status.network, true);
});

test("a task tab gets the session's emulation settings again in a new debugger session", async (t) => {
  const f = await sessionFixture(
    t,
    {
      task: {
        tabs: [1],
        borrowed: [],
        current: 1,
        title: "task",
        settings: { width: 900, height: 700, colorScheme: "dark" },
      },
    },
    { hold: false, inherited: [1] },
  );
  const applied = ["Emulation.setDeviceMetricsOverride", "Emulation.setEmulatedMedia"];
  const emulation = (tabId) =>
    f.calls.filter((c) => c.tabId === tabId && applied.includes(c.method)).map((c) => c.method);
  // The restarted worker detached the session that carried the overrides.
  await f.run("network", { cmd: "list" });
  assert.deepEqual(emulation(1), applied);
  assert.deepEqual(f.calls.find((c) => c.method === "Emulation.setDeviceMetricsOverride").params, {
    width: 900,
    height: 700,
    deviceScaleFactor: 1,
    mobile: false,
  });
  await f.run("network", { cmd: "list" });
  assert.deepEqual(emulation(1), applied, "the same session keeps them");
  // chrome.debugger.onDetach, as worker.ts handles it.
  f.m.detached(1);
  f.m.debuggerDetached(1);
  await f.run("network", { cmd: "list" });
  assert.deepEqual(emulation(1), [...applied, ...applied]);
  // A new task tab gets them once, before it navigates.
  const { tabId } = await f.run("navigate", { url: "https://example.test/", newTab: true });
  await f.run("network", { cmd: "list", tabId });
  assert.deepEqual(emulation(tabId), applied);
});

// Commands that reconfiguring a preset sends to the current document.
const reconfiguration = /^(Fetch\.(disable|enable)|Emulation\.|Page\.)/u;
test("navigation keeps an unchanged live preset without commands to the current document", async (t) => {
  const f = await sessionFixture(
    t,
    { task: { tabs: [1], borrowed: [], current: 1, title: "task" } },
    { hold: false },
  );
  const sent = (from) =>
    f.calls.slice(from).filter((c) => c.tabId === 1 && reconfiguration.test(c.method));
  await f.run("navigate", { url: "https://example.test/first" });
  assert.ok(
    sent(0).some((c) => c.method === "Fetch.enable"),
    "the first navigation installs",
  );
  await f.m.presetEvent(1, "Fetch.requestPaused", {
    requestId: "ad",
    resourceType: "Script",
    frameId: "main",
    request: { url: "https://tracker.test/ad.js" },
  });
  let from = f.calls.length;
  await f.run("navigate", { url: "https://other.test/second" });
  assert.deepEqual(sent(from), []);
  assert.deepEqual(f.updates.at(-1), [1, { url: "https://other.test/second" }]);
  const kept = await f.run("preset", { cmd: "status" });
  assert.equal(kept.network, true);
  assert.equal(kept.blocked, 1, "counters continue across the navigation");
  for (const args of [{ preset: "zen" }, { preset: "zen", environment: true }]) {
    from = f.calls.length;
    await f.run("navigate", { url: "https://example.test/changed", ...args });
    assert.ok(
      sent(from).some((c) => c.method === "Fetch.disable"),
      `${JSON.stringify(args)} reconfigures the tab`,
    );
  }
});

test("element references outlive child frame loads but not the main document", async (t) => {
  const f = await sessionFixture(
    t,
    { task: { tabs: [1], borrowed: [], current: 1, title: "task" } },
    { hold: false },
  );
  const live = async (ref) =>
    f.m.node(1, ref).then(
      () => true,
      (error) => (error.code === "stale_ref" ? false : Promise.reject(error)),
    );
  const child = { frame: { id: "ad", parentId: "main", url: "https://ads.test/" } };
  f.m.addRef(1, 11, "@emain.0");
  // An inserted iframe commits in the root session; a cross-site one in its own.
  f.m.refEvent(1, "Page.frameNavigated", child);
  f.m.refEvent(1, "Page.frameNavigated", { frame: { id: "oopif", url: "https://x.test/" } }, "s1");
  f.m.refEvent(1, "DOM.documentUpdated", {}, "s1");
  assert.equal(await live("@emain.0"), true, "child frames leave main-document references");
  f.m.refEvent(1, "Page.frameNavigated", { frame: { id: "main", url: "https://example.test/" } });
  assert.equal(await live("@emain.0"), false, "a main-frame navigation expires them");
  f.m.addRef(1, 12, "@emain.1");
  f.m.refEvent(1, "DOM.documentUpdated", {});
  assert.equal(await live("@emain.1"), false, "a replaced root document expires them");
});

test("navigation finishes on a tab update while worker timers lag", async (t) => {
  const f = await sessionFixture(
    t,
    { task: { tabs: [1], borrowed: [], current: 1, title: "task" } },
    { hold: false },
  );
  await f.run("navigate", { url: "https://example.test/before" });
  // Seen on hosted macOS: a spinning renderer delays the worker's short timers
  // for many seconds while tab events still arrive.
  const timers = globalThis.setTimeout;
  globalThis.setTimeout = (callback, ms, ...rest) =>
    timers(callback, ms === 50 ? 60_000 : ms, ...rest);
  const listeners = new Set();
  let status = "loading";
  Object.assign(globalThis.chrome.tabs, {
    get: async (id) => ({ id, url: "https://example.test/after", status }),
    onUpdated: {
      addListener: (listener) => listeners.add(listener),
      removeListener: (listener) => listeners.delete(listener),
    },
  });
  const navigated = f.run("navigate", { url: "https://example.test/after" });
  while (!listeners.size) await new Promise((resolve) => timers(resolve, 10));
  status = "complete";
  for (const listener of listeners) listener(1, { status }, {});
  const started = Date.now();
  assert.equal((await navigated).tabId, 1);
  assert.ok(Date.now() - started < 1000, "the update ended the wait");
  assert.equal(listeners.size, 0, "the wait removed its listener");
});

test("navigation reconfigures a tab whose root target failed open", async (t) => {
  const failing = new Set();
  const f = await sessionFixture(
    t,
    { task: { tabs: [1], borrowed: [], current: 1, title: "task" } },
    { hold: false, failing },
  );
  await f.run("navigate", { url: "https://example.test/first" });
  failing.add("Fetch.continueRequest");
  await f.m.presetEvent(1, "Fetch.requestPaused", {
    requestId: "page",
    resourceType: "Document",
    frameId: "main",
    request: { url: "https://example.test/page" },
  });
  failing.clear();
  const failed = await f.run("preset", { cmd: "status" });
  assert.equal(failed.network, false);
  assert.ok(failed.fallback.some((reason) => reason.includes("failed open")));
  const from = f.calls.length;
  await f.run("navigate", { url: "https://example.test/second" });
  const methods = f.calls.slice(from).map((c) => c.method);
  assert.ok(methods.includes("Page.enable") && methods.includes("Fetch.enable"));
  const restored = await f.run("preset", { cmd: "status" });
  assert.equal(restored.network, true);
  assert.deepEqual(restored.fallback, []);
});

test("navigate reports a failed normal-window lookup before creating a task tab", async (t) => {
  const f = await sessionFixture(t, {}, { hold: false });
  globalThis.chrome.windows.getLastFocused = async () => {
    throw Error("No last focused window");
  };
  await assert.rejects(f.run("navigate", { url: "https://example.test/" }), {
    code: "window_failed",
    message: "chrome.windows.getLastFocused (normal windows): No last focused window",
  });
  assert.deepEqual(f.saved.at(-1)?.sessions?.task?.tabs ?? [], []);
});

test("window_new persists the new tab before attaching the debugger", async (t) => {
  const f = await sessionFixture(t, {}, { hold: false });
  const attach = globalThis.chrome.debugger.attach;
  let stored;
  globalThis.chrome.debugger.attach = async (source) => {
    stored = f.saved.at(-1)?.sessions?.task?.tabs;
    return attach(source);
  };
  const opened = await f.run("window_new", { url: "https://example.test/" });
  assert.equal(opened.tabId, 7);
  assert.deepEqual(stored, [7], "a restarted worker can release the tab's debugger session");
});

// Chrome 156 aborts a navigation whose response is a download, a 204 No Content
// or a 205 Reset Content without committing a document. It then sends no tab
// update: the tab completes again on its previous page, and the root session
// reports the main frame's Page.frameStoppedLoading. The worker's 50 ms timers
// lag here, as on a busy macOS host, so only that event ends the wait before
// the deadline.
const existing = { task: { tabs: [1], borrowed: [], current: 1, title: "task" } };
for (const { name, action, args, stored, tabId, page, result } of [
  {
    name: "navigate into a new tab",
    action: "navigate",
    args: { newTab: true },
    stored: {},
    tabId: 7,
    page: "about:blank",
    result: { success: true, tabId: 7, url: "about:blank" },
  },
  {
    name: "window_new",
    action: "window_new",
    args: {},
    stored: {},
    tabId: 7,
    page: "about:blank",
    result: { tabId: 7, windowId: 1 },
  },
  {
    name: "navigate in an existing tab",
    action: "navigate",
    args: {},
    stored: existing,
    tabId: 1,
    page: "https://example.test/before",
    result: { success: true, tabId: 1, url: "https://example.test/before" },
  },
]) {
  test(`${name} ends when the response opens no document`, async (t) => {
    const f = await sessionFixture(t, structuredClone(stored), { hold: false });
    const timers = globalThis.setTimeout;
    globalThis.setTimeout = (callback, ms, ...rest) =>
      timers(callback, ms === 50 ? 60_000 : ms, ...rest);
    const tabs = new Map([[tabId, { id: tabId, url: page, status: "complete" }]]);
    const tabListeners = new Set();
    Object.assign(globalThis.chrome.tabs, {
      get: async (id) => ({ ...(tabs.get(id) ?? { id, url: "about:blank", status: "complete" }) }),
      query: async () => [...tabs.values()],
      onUpdated: {
        addListener: (listener) => tabListeners.add(listener),
        removeListener: (listener) => tabListeners.delete(listener),
      },
      update: async (id, { url }) => {
        f.updates.push([id, { url }]);
        f.debuggerEvent({ tabId: id }, "Page.frameStartedNavigating", {
          frameId: "main",
          url,
          navigationType: "differentDocument",
        });
        f.debuggerEvent({ tabId: id }, "Page.frameStartedLoading", { frameId: "main" });
        const pending = { id, url: page, status: "loading", pendingUrl: url };
        tabs.set(id, pending);
        // The response arrives after tabs.update has returned.
        timers(() => {
          tabs.set(id, { id, url: page, status: "complete" });
          f.debuggerEvent({ tabId: id }, "Page.frameStoppedLoading", { frameId: "main" });
        }, 20);
        return pending;
      },
    });
    // The daemon's cancellation at the deadline reaches the worker as a message.
    const abort = new AbortController();
    const expiry = timers(
      () =>
        abort.abort(Object.assign(Error("request deadline reached"), { code: "outcome_unknown" })),
      1500,
    );
    // Worker timers are unreferenced in this fixture; keep the test process alive.
    const alive = setInterval(() => {}, 100);
    t.after(() => {
      clearTimeout(expiry);
      clearInterval(alive);
    });
    const started = Date.now();
    const finished = await f.m.execute(
      { session: "task", action, args: { url: "https://example.test/report", ...args } },
      { signal: abort.signal, check: () => abort.signal.throwIfAborted() },
    );
    assert.ok(Date.now() - started < 1000, "the stopped load ended the wait");
    assert.equal(tabListeners.size + f.debuggerListeners.size, 0, "the wait removed its listeners");
    assert.deepEqual(finished, result);
    assert.deepEqual(f.removed, [], "the tab stays open");
    assert.deepEqual(
      (await f.run("list_tabs")).tabs.map((tab) => tab.tabId),
      [tabId],
      "the tab stays in the session",
    );
  });
}

for (const args of [
  { url: "ftp://example.test/file" },
  { url: "https://example.test/", preset: "bogus" },
]) {
  test(`window_new rejects ${JSON.stringify(args)} before opening a window`, async (t) => {
    const f = await sessionFixture(t, {}, { hold: false });
    const created = [];
    globalThis.chrome.windows.create = async (options) => {
      created.push(options);
      return { id: 1, tabs: [{ id: 7 }] };
    };
    await assert.rejects(f.run("window_new", args), { code: "invalid_args" });
    assert.deepEqual(created, []);
    assert.deepEqual(f.calls, []);
  });
}

test("navigate {preset:none} releases root requests while an iframe installation is busy", async (t) => {
  const entered = Promise.withResolvers(),
    resume = Promise.withResolvers();
  const f = await sessionFixture(
    t,
    { task: { tabs: [1], borrowed: [], current: 1, title: "task" } },
    {
      hold: false,
      intercept: async (source, method) => {
        if (source.sessionId === "busy" && method === "Page.enable") {
          entered.resolve();
          await resume.promise;
        }
      },
    },
  );
  await f.run("navigate", { url: "https://example.test/" });
  const installing = f.m.presetEvent(1, "Target.attachedToTarget", {
    sessionId: "busy",
    targetInfo: { targetId: "busy-target" },
  });
  await entered.promise;
  const navigating = f.run("navigate", { url: "https://example.test/plain", preset: "none" });
  try {
    for (let i = 0; i < 20; i++) await setImmediate();
    assert.ok(
      f.calls.some((c) => c.tabId === 1 && !c.sessionId && c.method === "Fetch.disable"),
      "the current page's root requests are released while the iframe is busy",
    );
  } finally {
    resume.resolve();
  }
  await Promise.all([installing, navigating]);
  assert.deepEqual(f.updates.at(-1), [1, { url: "https://example.test/plain" }]);
  assert.equal((await f.run("preset", { cmd: "status" })).name, "none");
});

// A user tab that task sessions borrow one after another. The worker's frame,
// network and preset events are fed in directly. The page has one button,
// which snapshot reports with backend node id 11. access.files answers
// chrome.extension.isAllowedFileSchemeAccess. stored is the session storage a
// restarted worker reads, and inherited tabs start with a debugger session of
// the previous worker instance; saved receives every session storage write.
async function borrowFixture(t, { stored = {}, inherited = [] } = {}) {
  const original = { chrome: globalThis.chrome };
  const calls = [];
  const saved = [];
  const access = { files: true };
  const tab = { id: 5, url: "https://example.test/", title: "user tab", status: "complete" };
  const listeners = { addListener: () => {}, removeListener: () => {} };
  const replies = {
    "Page.getFrameTree": () => ({ frameTree: { frame: { id: "main", url: tab.url } } }),
    "Page.getNavigationHistory": () => ({
      currentIndex: 0,
      entries: [{ id: 1, url: tab.url, title: tab.title }],
    }),
    "Runtime.evaluate": () => ({ result: { type: "string", value: "user tab" } }),
    "Accessibility.getFullAXTree": () => ({
      nodes: [
        {
          nodeId: "1",
          ignored: false,
          role: { value: "button" },
          name: { value: "Send" },
          backendDOMNodeId: 11,
        },
      ],
    }),
    "DOM.resolveNode": () => ({ object: { type: "object", objectId: "button" } }),
    "Runtime.callFunctionOn": () => ({ result: { type: "string", value: "Send" } }),
    "Network.getResponseBody": () => ({ body: '{"ok":true}', base64Encoded: false }),
  };
  globalThis.chrome = {
    storage: {
      session: {
        get: async () => stored,
        set: async (value) => saved.push(structuredClone(value)),
      },
    },
    extension: { isAllowedFileSchemeAccess: async () => access.files },
    tabs: {
      get: async (id) => ({ ...tab, id }),
      query: async () => [tab],
      update: async (id) => ({ ...tab, id }),
      onUpdated: listeners,
    },
    debugger: {
      onEvent: listeners,
      getTargets: async () => inherited.map((tabId) => ({ type: "page", tabId, attached: true })),
      attach: async ({ tabId }) => calls.push({ tabId, method: "attach" }),
      detach: async ({ tabId }) => calls.push({ tabId, method: "detach" }),
      sendCommand: async (source, method, params) => {
        calls.push({ tabId: source.tabId, sessionId: source.sessionId, method, params });
        return replies[method]?.() ?? {};
      },
    },
  };
  t.after(() => Object.assign(globalThis, original));
  const m = await load(
    t,
    [
      'export { debuggerDetached, execute } from "./extension/src/actions.ts";',
      'export { readChunk, readRange } from "./extension/src/page-read.ts";',
      'export { detached, refEvent } from "./extension/src/cdp.ts";',
      'export { frameEvent, resetScope } from "./extension/src/frames.ts";',
      'export { event as networkEvent } from "./extension/src/network.ts";',
      'export { owner, removed } from "./extension/src/state.ts";',
    ].join("\n"),
  );
  const run = (session, action, args = {}, check = () => {}) =>
    m.execute(
      { session, action, args },
      { signal: new AbortController().signal, check, deadline: Date.now() + 30000 },
    );
  const borrow = (session) => run(session, "find_tab", { url: tab.url, active: true });
  // chrome.debugger.onDetach as worker.ts handles it.
  const debuggerDetached = (tabId) => {
    m.detached(tabId);
    m.debuggerDetached(tabId);
  };
  return { m, run, borrow, calls, saved, access, debuggerDetached, tab };
}

// A budget like the one bridge.ts builds: the signal aborts at the deadline and
// check fails with outcome_unknown once it has.
function deadlineBudget(t, ms) {
  const abort = new AbortController();
  const deadline = Date.now() + ms;
  const timer = setTimeout(() => abort.abort(), ms);
  t.after(() => clearTimeout(timer));
  return {
    abort,
    deadline,
    budget: {
      signal: abort.signal,
      deadline,
      check: () => {
        if (abort.signal.aborted || Date.now() >= deadline)
          throw { code: "outcome_unknown", message: "request deadline reached" };
      },
    },
  };
}

test("wait returns when its condition holds", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  // location.href evaluates to the fixture's string reply.
  assert.deepEqual(await f.run("task", "wait", { url: "user*" }), { success: true });
});

test("wait reports wait_timeout before the deadline when its condition never holds", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  for (const args of [{ url: "*nomatch*" }, { url: "user*", state: "hidden" }]) {
    const { deadline, budget } = deadlineBudget(t, 800);
    await assert.rejects(f.m.execute({ session: "task", action: "wait", args }, budget), {
      code: "wait_timeout",
    });
    assert.ok(Date.now() < deadline, "wait answers before the request deadline");
  }
});

// Replaces the replies of the borrow fixture for the methods in replies.
function reply(replies) {
  const send = globalThis.chrome.debugger.sendCommand;
  globalThis.chrome.debugger.sendCommand = async (source, method, params) =>
    replies[method] ? replies[method](params) : send(source, method, params);
}

test("wait checks its condition at least once under a short deadline", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  for (const [args, code] of [
    [{ url: "user*" }, undefined],
    [{ url: "*nomatch*" }, "wait_timeout"],
  ]) {
    const { budget } = deadlineBudget(t, 300);
    const pending = f.m.execute({ session: "task", action: "wait", args }, budget);
    if (code) await assert.rejects(pending, { code });
    else assert.deepEqual(await pending, { success: true });
  }
});

test("a wait check that runs into the reserve reports wait_timeout before the deadline", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  // location.href answers only after the request deadline.
  reply({
    "Runtime.evaluate": async () => {
      await new Promise((resolve) => setTimeout(resolve, 2000));
      return { result: { type: "string", value: "https://example.test/" } };
    },
  });
  const { deadline, budget } = deadlineBudget(t, 900);
  await assert.rejects(
    f.m.execute({ session: "task", action: "wait", args: { url: "*nomatch*" } }, budget),
    { code: "wait_timeout" },
  );
  assert.ok(Date.now() < deadline, "wait answers before the request deadline");
});

test("wait for a hidden element succeeds when the element goes away between its lookups", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  // The count finds the element; the lookup that follows finds nothing.
  reply({
    "Runtime.evaluate": ({ expression }) =>
      expression.endsWith(".length")
        ? { result: { type: "number", value: 1 } }
        : { result: { type: "undefined" } },
  });
  assert.deepEqual(await f.run("task", "wait", { selector: "#spinner", state: "hidden" }), {
    success: true,
  });
});

test("wait for a hidden @e element succeeds once its reference has expired", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  const { tree } = await f.run("task", "snapshot");
  const ref = tree.match(/@e\S+/u)[0];
  // Chrome has collected the node that the reference names.
  reply({
    "DOM.resolveNode": () => {
      throw Error(JSON.stringify({ code: -32000, message: "No node with given id found" }));
    },
  });
  assert.deepEqual(await f.run("task", "wait", { selector: ref, state: "hidden" }), {
    success: true,
  });
  await assert.rejects(f.run("task", "wait", { selector: ref }), { code: "stale_ref" });
});

test("wait for text treats a document without a body as not containing it", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  const expressions = [];
  reply({
    "Runtime.evaluate": ({ expression }) => {
      expressions.push(expression);
      return { result: { type: "boolean", value: true } };
    },
  });
  assert.deepEqual(await f.run("task", "wait", { text: "Done" }), { success: true });
  // The expression the page runs, against a document that has no body yet.
  const check = (document) => runInNewContext(expressions.at(-1), { document });
  assert.equal(check({ body: null }), false);
  assert.equal(check({ body: { innerText: "Done." } }), true);
});

test("a cancelled wait fails with outcome_unknown while it sleeps between polls", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  const { abort, budget } = deadlineBudget(t, 30000);
  const pending = f.m.execute(
    { session: "task", action: "wait", args: { url: "*nomatch*" } },
    budget,
  );
  await new Promise((resolve) => setTimeout(resolve, 120));
  abort.abort();
  await assert.rejects(pending, { code: "outcome_unknown" });
});

test("a released borrowed tab keeps no frame selection for the next session", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("first");
  // An out-of-process iframe with its flat child session and default context.
  f.m.frameEvent(5, "Target.attachedToTarget", {
    sessionId: "child-of-first",
    targetInfo: { targetId: "oopif" },
  });
  f.m.frameEvent(
    5,
    "Runtime.executionContextCreated",
    { context: { id: 7, auxData: { frameId: "oopif", isDefault: true } } },
    "child-of-first",
  );
  assert.equal((await f.run("first", "frame", { frameId: "oopif" })).frameId, "oopif");
  await f.run("first", "close_session");
  assert.ok(f.calls.some((c) => c.method === "detach" && c.tabId === 5));

  await f.borrow("second");
  f.calls.length = 0;
  await f.run("second", "evaluate", { code: "document.title" });
  const evaluate = f.calls.find((c) => c.method === "Runtime.evaluate");
  assert.equal(evaluate.sessionId, undefined, "evaluate runs in the main frame");
  assert.equal(evaluate.params.contextId, undefined);
});

// Frame events as the worker receives them: a same-process iframe's default
// context lives in the root session, a cross-process iframe has its own.
const sameProcessFrame = (f, id) =>
  f.m.frameEvent(5, "Runtime.executionContextCreated", {
    context: { id, auxData: { frameId: "child", isDefault: true } },
  });
const crossProcessFrame = (f, id) => {
  f.m.frameEvent(5, "Target.attachedToTarget", {
    sessionId: "oopif-session",
    targetInfo: { targetId: "oopif" },
  });
  f.m.frameEvent(
    5,
    "Runtime.executionContextCreated",
    { context: { id, auxData: { frameId: "oopif", isDefault: true } } },
    "oopif-session",
  );
};
// The session and context of the last Runtime.evaluate.
const lastEvaluate = (f) => {
  const call = f.calls.findLast((c) => c.method === "Runtime.evaluate");
  return { sessionId: call.sessionId, contextId: call.params.contextId };
};
const lostFrame = { code: "frame_unavailable" };
const firstRef = (snapshot) => snapshot.tree.trim().split(" ")[0];

test("a selected frame that navigates is reported once, then commands use the main frame", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  sameProcessFrame(f, 7);
  await f.run("task", "frame", { frameId: "child" });
  await f.run("task", "evaluate", { code: "document.title" });
  assert.deepEqual(lastEvaluate(f), { sessionId: undefined, contextId: 7 });
  // Chrome destroys the old document's context before it creates the new one.
  f.m.frameEvent(5, "Runtime.executionContextDestroyed", { executionContextId: 7 });
  sameProcessFrame(f, 8);
  const sent = f.calls.length;
  await assert.rejects(f.run("task", "fill", { selector: "#name", value: "typed" }), {
    code: "frame_unavailable",
    message:
      "the selected frame navigated or was removed; commands now use the main frame; select it again with frame",
  });
  assert.deepEqual(
    f.calls
      .slice(sent)
      .filter((c) => c.method === "Runtime.evaluate" || c.method.startsWith("Input.")),
    [],
    "the fill reaches no document",
  );
  await f.run("task", "evaluate", { code: "document.title" });
  assert.deepEqual(lastEvaluate(f), { sessionId: undefined, contextId: undefined });
});

test("a selected frame stays selected when Runtime reports its context again", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  sameProcessFrame(f, 7);
  await f.run("task", "frame", { frameId: "child" });
  // Runtime.enable after Runtime.disable reports the existing context again.
  sameProcessFrame(f, 7);
  await f.run("task", "evaluate", { code: "document.title" });
  assert.deepEqual(lastEvaluate(f), { sessionId: undefined, contextId: 7 });
  // Another default context of the frame belongs to a new document.
  sameProcessFrame(f, 9);
  await assert.rejects(f.run("task", "evaluate", { code: "document.title" }), lostFrame);
});

test("a cross-process frame is lost when its contexts are cleared or its target detaches", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  const ends = {
    "contexts cleared": () =>
      f.m.frameEvent(5, "Runtime.executionContextsCleared", {}, "oopif-session"),
    "target detached": () =>
      f.m.frameEvent(5, "Target.detachedFromTarget", { sessionId: "oopif-session" }),
  };
  let id = 3;
  for (const [name, end] of Object.entries(ends)) {
    crossProcessFrame(f, id++);
    assert.equal((await f.run("task", "frame", { frameId: "oopif" })).sessionId, "oopif-session");
    end();
    await assert.rejects(f.run("task", "evaluate", { code: "document.title" }), lostFrame, name);
    await f.run("task", "evaluate", { code: "document.title" });
    assert.deepEqual(lastEvaluate(f), { sessionId: undefined, contextId: undefined }, name);
  }
});

const sessionEnded = {
  code: "frame_unavailable",
  message:
    "the debugger session ended; commands now use the main frame; select it again with frame",
};

test("a frame selection ends as lost when Chrome ends the tab's debugger session", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  crossProcessFrame(f, 3);
  await f.run("task", "frame", { frameId: "oopif" });
  // The user cancelled the debugging bar: the next command attaches anew.
  f.debuggerDetached(5);
  const sent = f.calls.length;
  await assert.rejects(f.run("task", "click", { selector: "#submit" }), sessionEnded);
  assert.deepEqual(
    f.calls
      .slice(sent)
      .filter((c) => c.method === "Runtime.evaluate" || c.method.startsWith("Input.")),
    [],
    "the click reaches no document",
  );
  await f.run("task", "evaluate", { code: "document.title" });
  assert.deepEqual(lastEvaluate(f), { sessionId: undefined, contextId: undefined });
  // A pending report outlives another detach.
  sameProcessFrame(f, 7);
  await f.run("task", "frame", { frameId: "child" });
  f.m.frameEvent(5, "Runtime.executionContextDestroyed", { executionContextId: 7 });
  f.debuggerDetached(5);
  await assert.rejects(f.run("task", "evaluate", { code: "document.title" }), sessionEnded);
});

test("frame selections are kept in session storage while they last", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  const records = async () => {
    await setImmediate();
    return f.saved.filter((value) => "frames" in value).map((value) => value.frames);
  };
  crossProcessFrame(f, 3);
  await f.run("task", "frame", { frameId: "oopif" });
  assert.deepEqual(await records(), [[5]]);
  await f.run("task", "frame", { cmd: "main" });
  assert.deepEqual(await records(), [[5], []]);
  await f.run("task", "frame", { frameId: "oopif" });
  // A lost selection stays recorded until its report is delivered.
  f.m.frameEvent(5, "Target.detachedFromTarget", { sessionId: "oopif-session" });
  assert.deepEqual(await records(), [[5], [], [5]]);
  await assert.rejects(f.run("task", "evaluate", { code: "document.title" }), lostFrame);
  assert.deepEqual(await records(), [[5], [], [5], []]);
});

test("a restarted worker reports the frame selection of a persisted tab as lost", async (t) => {
  const f = await borrowFixture(t, {
    stored: {
      sessions: { task: { tabs: [], borrowed: [5], current: 5, title: "task" } },
      // Tab 9 was closed while the previous worker was gone.
      frames: [5, 9],
    },
    inherited: [5],
  });
  assert.deepEqual(f.calls.slice(0, 1), [{ tabId: 5, method: "detach" }]);
  await setImmediate();
  assert.deepEqual(f.saved.at(-1), { frames: [5] });
  await assert.rejects(f.run("task", "evaluate", { code: "document.title" }), sessionEnded);
  await f.run("task", "evaluate", { code: "document.title" });
  assert.deepEqual(lastEvaluate(f), { sessionId: undefined, contextId: undefined });
});

test("ending a frame selection also ends the report of a lost frame", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  let id = 7;
  const lose = async () => {
    sameProcessFrame(f, id);
    await f.run("task", "frame", { frameId: "child" });
    f.m.frameEvent(5, "Runtime.executionContextDestroyed", { executionContextId: id++ });
  };
  const ends = {
    "frame main": () => f.run("task", "frame", { cmd: "main" }),
    navigate: () => f.run("task", "navigate", { url: "https://example.test/next" }),
    history: () => f.run("task", "history", { cmd: "list" }),
    // worker.ts on a tabs.onUpdated URL change
    "tab URL change": () => f.m.resetScope(5),
  };
  for (const [name, end] of Object.entries(ends)) {
    await lose();
    await end();
    await f.run("task", "evaluate", { code: "document.title" });
    assert.deepEqual(lastEvaluate(f), { sessionId: undefined, contextId: undefined }, name);
  }
  await lose();
  sameProcessFrame(f, 20);
  await f.run("task", "frame", { frameId: "child" });
  await f.run("task", "evaluate", { code: "document.title" });
  assert.deepEqual(lastEvaluate(f), { sessionId: undefined, contextId: 20 }, "a new selection");
  // Listing frames and answering a dialog run outside the selected frame and
  // leave the report to the next command that runs in it.
  f.m.frameEvent(5, "Runtime.executionContextDestroyed", { executionContextId: 20 });
  await f.run("task", "frame", { cmd: "list" });
  await f.run("task", "dialog", { accept: true });
  await assert.rejects(f.run("task", "evaluate", { code: "document.title" }), lostFrame);
  // Releasing the borrowed tab forgets its frames.
  await lose();
  await f.run("task", "close_session");
  await f.borrow("task");
  await f.run("task", "evaluate", { code: "document.title" });
  assert.deepEqual(lastEvaluate(f), { sessionId: undefined, contextId: undefined });
});

test("a frame snapshot reference resolves only while its frame stays selected", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  const mainRef = firstRef(await f.run("task", "snapshot"));
  crossProcessFrame(f, 3);
  await f.run("task", "frame", { frameId: "oopif" });
  const ref = firstRef(await f.run("task", "snapshot"));
  await assert.rejects(f.run("task", "get", { selector: mainRef }), { code: "stale_ref" });
  await f.run("task", "frame", { cmd: "main" });
  assert.equal((await f.run("task", "get", { selector: mainRef })).value, "Send");
  await f.run("task", "frame", { frameId: "oopif" });
  assert.equal((await f.run("task", "get", { selector: ref })).value, "Send");
  assert.equal(f.calls.findLast((c) => c.method === "DOM.resolveNode").sessionId, "oopif-session");
  // The iframe is removed. Its process numbers nodes apart from the main
  // frame's, so node 11 of the main document is another element.
  f.m.frameEvent(5, "Target.detachedFromTarget", { sessionId: "oopif-session" });
  const sent = f.calls.length;
  await assert.rejects(f.run("task", "get", { selector: ref }), { code: "stale_ref" });
  await assert.rejects(f.run("task", "click", { selector: ref }), { code: "stale_ref" });
  assert.deepEqual(
    f.calls
      .slice(sent)
      .filter((c) => c.method === "DOM.resolveNode" || c.method === "Input.dispatchMouseEvent"),
    [],
    "the main document is not touched",
  );
  // The next command that runs in the frame reports it.
  await assert.rejects(f.run("task", "evaluate", { code: "document.title" }), lostFrame);
  // A same-process frame that navigates: its old document's context goes first.
  sameProcessFrame(f, 7);
  await f.run("task", "frame", { frameId: "child" });
  const before = firstRef(await f.run("task", "snapshot"));
  f.m.frameEvent(5, "Runtime.executionContextDestroyed", { executionContextId: 7 });
  f.m.refEvent(5, "Page.frameNavigated", {
    frame: { id: "child", parentId: "main", url: "https://example.test/next" },
  });
  sameProcessFrame(f, 8);
  await assert.rejects(f.run("task", "get", { selector: before }), { code: "stale_ref" });
  // Other frames loading or navigating keep the references of a frame snapshot.
  crossProcessFrame(f, 4);
  await f.run("task", "frame", { frameId: "oopif" });
  const next = firstRef(await f.run("task", "snapshot"));
  f.m.refEvent(5, "Page.frameNavigated", {
    frame: { id: "ad", parentId: "main", url: "https://ads.test/" },
  });
  f.m.refEvent(
    5,
    "Page.frameNavigated",
    { frame: { id: "ad", parentId: "main", url: "https://ads.test/next" } },
    "ad-session",
  );
  f.m.refEvent(5, "DOM.documentUpdated", {}, "ad-session");
  assert.equal((await f.run("task", "get", { selector: next })).value, "Send");
  // A new main document expires them.
  f.m.refEvent(5, "Page.frameNavigated", { frame: { id: "main", url: "https://example.test/" } });
  await assert.rejects(f.run("task", "get", { selector: next }), { code: "stale_ref" });
});

test("dialog answers through the tab's top-level session while a cross-process frame is selected", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  crossProcessFrame(f, 3);
  await f.run("task", "frame", { frameId: "oopif" });
  await f.run("task", "dialog", { accept: true, promptText: "yes" });
  assert.deepEqual(
    f.calls.findLast((c) => c.method === "Page.handleJavaScriptDialog"),
    {
      tabId: 5,
      sessionId: undefined,
      method: "Page.handleJavaScriptDialog",
      params: { accept: true, promptText: "yes" },
    },
  );
  await f.run("task", "evaluate", { code: "document.title" });
  assert.deepEqual(lastEvaluate(f), { sessionId: "oopif-session", contextId: 3 });
});

test("Runtime.disable through cdp ends a frame selection in that session", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  crossProcessFrame(f, 3);
  await f.run("task", "frame", { frameId: "oopif" });
  // Runtime of another session leaves the selection.
  await f.run("task", "cdp", { method: "Runtime.disable" });
  await f.run("task", "evaluate", { code: "document.title" });
  assert.deepEqual(lastEvaluate(f), { sessionId: "oopif-session", contextId: 3 });
  await f.run("task", "cdp", { method: "Runtime.disable", sessionId: "oopif-session" });
  await assert.rejects(f.run("task", "evaluate", { code: "document.title" }), {
    code: "frame_unavailable",
    message:
      "Runtime was disabled in the selected frame's session; commands now use the main frame; select it again with frame",
  });
  await f.run("task", "evaluate", { code: "document.title" });
  assert.deepEqual(lastEvaluate(f), { sessionId: undefined, contextId: undefined });
  // A same-process frame belongs to the root session. Selecting it again
  // enables Runtime, which reports the frame's context again.
  sameProcessFrame(f, 7);
  await f.run("task", "frame", { frameId: "child" });
  await f.run("task", "cdp", { method: "Runtime.disable" });
  await assert.rejects(f.run("task", "evaluate", { code: "document.title" }), lostFrame);
  sameProcessFrame(f, 7);
  await f.run("task", "frame", { frameId: "child" });
  assert.equal(f.calls.findLast((c) => c.method === "Runtime.enable").sessionId, undefined);
  await f.run("task", "evaluate", { code: "document.title" });
  assert.deepEqual(lastEvaluate(f), { sessionId: undefined, contextId: 7 });
});

test("snapshot enables Page events, again after a Page.disable that expires its references", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  const enables = () => f.calls.filter((c) => c.method === "Page.enable" && !c.sessionId).length;
  const ref = firstRef(await f.run("task", "snapshot"));
  const order = f.calls.map((c) => c.method);
  assert.ok(
    order.indexOf("Page.enable") < order.indexOf("Accessibility.getFullAXTree"),
    "the main frame's navigations are reported before the tree is read",
  );
  assert.equal((await f.run("task", "get", { selector: ref })).value, "Send");
  const current = firstRef(await f.run("task", "snapshot"));
  assert.equal(enables(), 1);
  await f.run("task", "cdp", { method: "Page.disable" });
  await assert.rejects(f.run("task", "get", { selector: current }), { code: "stale_ref" });
  await f.run("task", "snapshot");
  assert.equal(enables(), 2);
});

test("a released borrowed tab keeps no network recording for the next session", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("first");
  await f.run("first", "network", { cmd: "start" });
  f.m.networkEvent(5, "Network.requestWillBeSent", {
    requestId: "r1",
    request: { url: "https://example.test/private?token=first", method: "GET" },
  });
  assert.equal((await f.run("first", "network", { cmd: "list" })).requests.length, 1);
  await f.run("first", "close_session");

  await f.borrow("second");
  assert.deepEqual((await f.run("second", "network", { cmd: "list" })).requests, []);
});

test("a network recording stays in the session of the frame selected at start", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  const finished = (requestId, sessionId) => {
    const request = { url: `https://example.test/${requestId}`, method: "GET" };
    f.m.networkEvent(5, "Network.requestWillBeSent", { requestId, request }, sessionId);
    f.m.networkEvent(5, "Network.loadingFinished", { requestId }, sessionId);
  };
  const recorded = async () =>
    (await f.run("task", "network", { cmd: "list" })).requests.map((r) => r.requestId);
  const sessionOf = (method) => f.calls.findLast((c) => c.method === method).sessionId;
  // Started in the main frame, then a cross-process frame is selected.
  await f.run("task", "network", { cmd: "start" });
  crossProcessFrame(f, 3);
  await f.run("task", "frame", { frameId: "oopif" });
  finished("main-1");
  finished("frame-1", "oopif-session");
  assert.deepEqual(await recorded(), ["main-1"]);
  const detail = await f.run("task", "network", { cmd: "detail", requestId: "main-1" });
  assert.equal(detail.body, '{"ok":true}');
  assert.equal(sessionOf("Network.getResponseBody"), undefined);
  await f.run("task", "network", { cmd: "stop" });
  assert.equal(sessionOf("Network.disable"), undefined);
  // Started in the cross-process frame, then the main frame is selected.
  await f.run("task", "network", { cmd: "start" });
  assert.equal(sessionOf("Network.enable"), "oopif-session");
  await f.run("task", "frame", { cmd: "main" });
  finished("main-2");
  finished("frame-2", "oopif-session");
  assert.deepEqual(await recorded(), ["frame-2"]);
  await f.run("task", "network", { cmd: "detail", requestId: "frame-2" });
  assert.equal(sessionOf("Network.getResponseBody"), "oopif-session");
  await f.run("task", "network", { cmd: "stop" });
  assert.equal(sessionOf("Network.disable"), "oopif-session");
});

test("a designated background tab can be borrowed without changing focus", async (t) => {
  const f = await borrowFixture(t);
  chrome.tabs.query = async () => [f.tab, { ...f.tab, id: 6, windowId: 2 }];
  chrome.tabs.update = () => assert.fail("borrowing activated a tab");
  await assert.rejects(f.run("task", "borrow_tab", { url: f.tab.url }), { code: "ambiguous_tab" });
  assert.equal((await f.run("task", "borrow_tab", { tabId: 6 })).borrowed, true);
  await assert.rejects(f.run("other", "borrow_tab", { tabId: 6 }), { code: "tab_busy" });
  await f.run("task", "close_session");
  assert.equal((await f.run("other", "borrow_tab", { tabId: 6 })).tabId, 6);
});

test("an expired borrow does not claim a tab found after the deadline", async (t) => {
  const f = await borrowFixture(t);
  const started = Promise.withResolvers();
  const query = Promise.withResolvers();
  chrome.tabs.query = () => {
    started.resolve();
    return query.promise;
  };
  const { abort, budget } = deadlineBudget(t, 30_000);
  const borrow = f.m.execute(
    { session: "task", action: "borrow_tab", args: { url: f.tab.url } },
    budget,
  );
  await started.promise;
  abort.abort();
  query.resolve([f.tab]);
  await assert.rejects(borrow, { code: "outcome_unknown" });
  assert.equal(f.m.owner(f.tab.id), undefined);
  assert.deepEqual(f.saved, []);
});

test("a pending borrow cannot claim a tab after its session is replaced", async (t) => {
  const f = await borrowFixture(t);
  const started = Promise.withResolvers();
  const lookup = Promise.withResolvers();
  chrome.tabs.get = () => {
    started.resolve();
    return lookup.promise;
  };
  const borrow = f.run("task", "borrow_tab", { tabId: f.tab.id });
  await started.promise;
  await f.run("task", "close_session");
  assert.deepEqual((await f.run("task", "list_tabs")).tabs, []);
  lookup.resolve(f.tab);
  await assert.rejects(borrow, { code: "outcome_unknown" });
  assert.equal(f.m.owner(f.tab.id), undefined);
});

test("a tab that has not committed a document yet is matched by its pending URL", async (t) => {
  const f = await borrowFixture(t);
  // Chrome reports an empty url until the tab commits its first document.
  Object.assign(f.tab, { url: "", pendingUrl: "https://example.test/" });
  assert.deepEqual(await f.run("task", "list_targets"), [
    { tabId: 5, url: "https://example.test/", title: "user tab" },
  ]);
  assert.deepEqual(await f.run("task", "find_tab", { url: "example.test", active: true }), {
    success: true,
    tabId: 5,
    url: "https://example.test/",
    borrowed: true,
  });
  await f.run("task", "evaluate", { code: "document.title" });
  assert.deepEqual(lastEvaluate(f), { sessionId: undefined, contextId: undefined });
});

test("bounded reads preserve surrogate pairs across the default response limit", async (t) => {
  const {
    m: { readChunk, readRange },
  } = await borrowFixture(t);
  const text = "a".repeat(191999) + "🌙z";
  const first = readChunk(text, ...readRange({}));
  assert.equal(first.nextOffset, 191999);
  assert.equal(first.complete, false);
  assert.deepEqual(readChunk(text, 192000, 2), readChunk(text, 191999, 2));
  assert.deepEqual(readChunk(text, first.nextOffset, 2), {
    text: "🌙",
    complete: false,
    nextOffset: 192001,
  });
  assert.deepEqual(readChunk(text, text.length + 1, 2), {
    text: "",
    complete: true,
    nextOffset: null,
  });
  for (const args of [{ pageSize: 1 }, { pageSize: 192001 }, { offset: -1 }])
    assert.throws(() => readRange(args), { code: "invalid_args" });
});

test("visiblePageText strips multi-side inset, zero-scale, SVG defs, ARIA, and scroll-adjusted offscreen traps without layout reads on static blocks", async (t) => {
  const { build } = await import("esbuild");
  const built = await build({
    entryPoints: ["extension/src/page-read.ts"],
    bundle: true,
    write: false,
    format: "esm",
  });
  const { visiblePageText } = await import(
    `data:text/javascript;base64,${Buffer.from(built.outputFiles[0].text).toString("base64")}`
  );
  let rectReads = 0;
  const makeText = (value) => ({ nodeType: 3, nodeValue: value });
  const makeEl = (
    tag,
    {
      attrs = {},
      style = {},
      rect = { left: 10, top: 10, right: 210, bottom: 40, width: 200, height: 30 },
      children = [],
      shadowChildren = null,
    } = {},
  ) => ({
    nodeType: 1,
    tagName: tag,
    hasAttribute: (k) => Object.hasOwn(attrs, k),
    getAttribute: (k) => (Object.hasOwn(attrs, k) ? String(attrs[k]) : null),
    getBoundingClientRect: () => {
      rectReads++;
      return rect;
    },
    childNodes: children,
    children: children.filter((c) => c.nodeType === 1),
    shadowRoot: shadowChildren ? { childNodes: shadowChildren } : null,
    __style: {
      display: "block",
      visibility: "visible",
      opacity: "1",
      fontSize: "16px",
      clipPath: "none",
      clip: "auto",
      overflowX: "visible",
      overflowY: "visible",
      position: "static",
      contentVisibility: "visible",
      transform: "none",
      scale: "none",
      textIndent: "0px",
      whiteSpace: "normal",
      ...style,
    },
  });

  const prevGetComputedStyle = globalThis.getComputedStyle;
  const prevDoc = globalThis.document;
  const prevWin = globalThis.window;
  globalThis.document = {};
  globalThis.window = { scrollX: 0, scrollY: 1000 };
  globalThis.getComputedStyle = (el) => el.__style;
  t.after(() => {
    globalThis.getComputedStyle = prevGetComputedStyle;
    globalThis.document = prevDoc;
    globalThis.window = prevWin;
  });

  const staticParagraphs = Array.from({ length: 50 }, (_, i) =>
    makeEl("P", { children: [makeText(`Paragraph ${i}`)] }),
  );
  const body = makeEl("BODY", {
    children: [
      ...staticParagraphs,
      makeEl("HEADER", {
        style: { position: "absolute" },
        rect: { left: 0, top: -1000, right: 800, bottom: -940, width: 800, height: 60 },
        children: [makeText("Scrolled Top Header")],
      }),
      makeEl("SPAN", {
        style: { transform: "matrix(0, 1, -1, 0, 0, 0)", display: "inline-block" },
        children: [makeText("Rotated Badge")],
      }),
      makeEl("DIV", { style: { display: "none" }, children: [makeText("CANARY_NONE")] }),
      makeEl("DIV", {
        style: { visibility: "hidden" },
        children: [
          makeText("CANARY_HIDDEN"),
          makeEl("SPAN", {
            style: { visibility: "visible", display: "inline" },
            children: [makeText("Visible Child")],
          }),
        ],
      }),
      makeEl("DIV", { attrs: { "aria-hidden": "true" }, children: [makeText("CANARY_ARIA")] }),
      makeEl("DIV", { style: { opacity: "0" }, children: [makeText("CANARY_OPACITY")] }),
      makeEl("DIV", { style: { fontSize: "0px" }, children: [makeText("CANARY_ZERO_FONT")] }),
      makeEl("SPAN", {
        style: { clipPath: "inset(0px 0px 100% 0px)", display: "inline-block" },
        children: [makeText("CANARY_BOTTOM_INSET")],
      }),
      makeEl("SPAN", {
        style: { scale: "0", display: "inline-block" },
        children: [makeText("CANARY_ZERO_SCALE")],
      }),
      makeEl("SPAN", {
        style: { scale: "0.0 1", display: "inline-block" },
        children: [makeText("CANARY_DECIMAL_ZERO_SCALE")],
      }),
      makeEl("SPAN", {
        style: { transform: "matrix(0, 0, 0, 1, 0, 0)", display: "inline-block" },
        children: [makeText("CANARY_ZERO_MATRIX")],
      }),
      makeEl("svg", {
        children: [
          makeEl("defs", { children: [makeText("CANARY_SVG_DEFS")] }),
          makeEl("text", { children: [makeText("Chart Axis")] }),
        ],
      }),
      makeEl("SPAN", {
        style: { overflowX: "hidden", overflowY: "hidden" },
        rect: { left: 0, top: 0, right: 1, bottom: 1, width: 1, height: 1 },
        children: [makeText("CANARY_1PX_OVERFLOW")],
      }),
      makeEl("DIV", {
        style: { position: "absolute" },
        rect: { left: -9999, top: -1200, right: -9899, bottom: -1180, width: 100, height: 20 },
        children: [makeText("CANARY_OFFSCREEN")],
      }),
      makeEl("TR", {
        style: { display: "table-row" },
        children: [
          makeEl("TD", { style: { display: "table-cell" }, children: [makeText("SKU-01")] }),
          makeEl("TD", { style: { display: "table-cell" }, children: [makeText("$42.00")] }),
        ],
      }),
      makeEl("P", {
        style: { overflowX: "hidden", whiteSpace: "nowrap", textIndent: "-9999px" },
        rect: { left: 0, top: 200, right: 600, bottom: 224, width: 600, height: 24 },
        children: [makeText("CANARY_TEXT_INDENT")],
      }),
      makeEl("DIV", {
        shadowChildren: [makeEl("P", { children: [makeText("Shadow Invoice 42")] })],
      }),
    ],
  });

  const extracted = visiblePageText(body);
  assert.equal(rectReads, 5, "only clipped or positioned elements query getBoundingClientRect()");
  assert.match(extracted, /SKU-01 \$42\.00/u);
  assert.match(extracted, /Paragraph 49/u);
  assert.match(extracted, /Scrolled Top Header/u);
  assert.match(extracted, /Rotated Badge/u);
  assert.match(extracted, /Visible Child/u);
  assert.match(extracted, /Chart Axis/u);
  assert.match(extracted, /Shadow Invoice 42/u);
  for (const canary of [
    "CANARY_NONE",
    "CANARY_HIDDEN",
    "CANARY_ARIA",
    "CANARY_OPACITY",
    "CANARY_ZERO_FONT",
    "CANARY_BOTTOM_INSET",
    "CANARY_ZERO_SCALE",
    "CANARY_DECIMAL_ZERO_SCALE",
    "CANARY_ZERO_MATRIX",
    "CANARY_SVG_DEFS",
    "CANARY_1PX_OVERFLOW",
    "CANARY_OFFSCREEN",
    "CANARY_TEXT_INDENT",
  ]) {
    assert.equal(extracted.includes(canary), false, `leaked ${canary}`);
  }

  // Serialized Chrome execution path must stay self-contained with no outer closure bindings.
  const { runInNewContext } = await import("node:vm");
  const serialized = runInNewContext(`(${visiblePageText.toString()})`, {
    document: globalThis.document,
    window: globalThis.window,
    getComputedStyle: globalThis.getComputedStyle,
  });
  assert.equal(serialized(body), extracted);
});

test("upload fails with file_access_required until file URL access is on", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  const upload = {
    selector: firstRef(await f.run("task", "snapshot")),
    files: ["/srv/report.pdf"],
  };
  f.access.files = false;
  await assert.rejects(f.run("task", "upload", upload), {
    code: "file_access_required",
    message:
      'turn on "Allow access to file URLs" for oh-my-webbridge in chrome://extensions to upload local files',
  });
  assert.ok(!f.calls.some((c) => c.method === "DOM.setFileInputFiles"), "Chrome reads no file");
  f.access.files = true;
  assert.deepEqual(await f.run("task", "upload", upload), { success: true, fileCount: 1 });
  assert.deepEqual(f.calls.findLast((c) => c.method === "DOM.setFileInputFiles").params, {
    files: ["/srv/report.pdf"],
    backendNodeId: 11,
  });
});

test("a page CDP attach that outlives its request releases the tab", async (t) => {
  const f = await borrowFixture(t);
  const session = `cdp-${"1".repeat(32)}`;
  let deadline = false;
  globalThis.chrome.debugger.attach = async ({ tabId }) => {
    f.calls.push({ tabId, method: "attach" });
    // The daemon gives up on the request while Chrome attaches.
    deadline = true;
  };
  const check = () => {
    if (deadline)
      throw Object.assign(Error("request deadline reached"), { code: "outcome_unknown" });
  };
  await assert.rejects(f.run(session, "cdp_attach", { tabId: 5 }, check), /deadline/u);
  assert.equal(f.m.owner(5), undefined, "no session keeps the tab");
  assert.deepEqual(
    f.calls.filter((c) => c.method === "attach" || c.method === "detach").map((c) => c.method),
    ["attach", "detach"],
  );
});

// The daemon names a new cdp-<id> session for every page CDP connection, so a
// session left behind by one connection is never reused or closed. Sessions are
// limited to 128.
const pageClient = (n) => `cdp-${n.toString(16).padStart(32, "0")}`;

test("cdp_detach ends a page CDP session whose tab was closed", async (t) => {
  const f = await borrowFixture(t);
  for (let n = 1; n <= 128; n++) {
    assert.deepEqual(await f.run(pageClient(n), "cdp_attach", { tabId: 5 }), { attached: true });
    // Mirrors chrome.tabs.onRemoved: the closed tab leaves the session first.
    await f.m.removed(5);
    assert.deepEqual(await f.run(pageClient(n), "cdp_detach", { tabId: 5 }), { detached: true });
  }
  assert.deepEqual(await f.run("research", "list_tabs"), { success: true, tabs: [] });
});

test("cdp_detach ends a page CDP session whose tab closes during the detach", async (t) => {
  const f = await borrowFixture(t);
  // Chrome answers Page.close before it removes the tab, so the cdp_detach sent
  // when the client disconnects can reach chrome.debugger.detach as the tab goes.
  globalThis.chrome.debugger.detach = async ({ tabId }) => {
    f.calls.push({ tabId, method: "detach" });
    throw Error(`No tab with given id ${tabId}.`);
  };
  const replies = [];
  for (let n = 1; n <= 128; n++) {
    assert.deepEqual(await f.run(pageClient(n), "cdp_attach", { tabId: 5 }), { attached: true });
    // The daemon does not wait on the reply of its cdp_detach.
    replies.push(
      await f.run(pageClient(n), "cdp_detach", { tabId: 5 }).catch((error) => error.message),
    );
    // chrome.tabs.onRemoved arrives after the failed detach.
    await f.m.removed(5);
  }
  assert.deepEqual(await f.run("research", "list_tabs"), { success: true, tabs: [] });
  assert.deepEqual(
    new Set(replies.map((reply) => JSON.stringify(reply))),
    new Set(['{"detached":true}']),
  );
  assert.equal(
    f.calls.filter((c) => c.method === "attach").length,
    128,
    "each client attaches again",
  );
});

test("cdp_detach reports a detach failure other than a closed tab", async (t) => {
  const f = await borrowFixture(t);
  const session = pageClient(1);
  globalThis.chrome.debugger.detach = async () => {
    throw Error("Internal error.");
  };
  await f.run(session, "cdp_attach", { tabId: 5 });
  await assert.rejects(f.run(session, "cdp_detach", { tabId: 5 }), /^Error: Internal error\.$/u);
  assert.equal(f.m.owner(5), session);
});

test("a page CDP attach that fails before attaching leaves no session", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  globalThis.chrome.tabs.get = async (id) => {
    if (id === 5) return { id, url: "https://example.test/", status: "complete" };
    if (id === 9) return { id, url: "chrome://settings/", status: "complete" };
    throw Error(`No tab with id: ${id}.`);
  };
  const failures = {};
  for (let n = 1; n <= 128; n++) {
    // Owned by the task session, a settings page, or a closed tab.
    await assert.rejects(
      f.run(pageClient(n), "cdp_attach", { tabId: [5, 9, 11][n % 3] }),
      (error) => {
        failures[error.code] = (failures[error.code] ?? 0) + 1;
        return true;
      },
    );
  }
  assert.deepEqual(failures, { tab_busy: 42, restricted_tab: 43, tab_missing: 43 });
  assert.equal(f.m.owner(5), "task");
  assert.ok(!f.calls.some((c) => c.method === "detach"), "the task session's tab stays attached");
  assert.deepEqual(await f.run("research", "list_tabs"), { success: true, tabs: [] });
});

// DevTools protocol errors as chrome.debugger rejects them.
const protocolError = (message, code = -32000) => Error(JSON.stringify({ code, message }));
const closedTabFault = { code: "tab_missing", message: "tab 5 was closed" };

test("a command on a closed tab fails with tab_missing, and with no_tab once the tab left its session", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  // Chrome still lists the tab while it closes; the debugger finds none.
  globalThis.chrome.debugger.attach = async ({ tabId }) => {
    throw Error(`No tab with given id ${tabId}.`);
  };
  await assert.rejects(f.run("task", "evaluate", { code: "1" }), closedTabFault);
  globalThis.chrome.debugger.attach = async () => {};
  reply({
    "Runtime.evaluate": () => {
      throw Error("No tab with given id 5.");
    },
  });
  await assert.rejects(f.run("task", "evaluate", { code: "1" }), closedTabFault);
  globalThis.chrome.tabs.get = async (id) => {
    throw Error(`No tab with id: ${id}.`);
  };
  await assert.rejects(f.run("task", "evaluate", { code: "1" }), closedTabFault);
  // chrome.tabs.onRemoved
  await f.m.removed(5);
  await assert.rejects(f.run("task", "evaluate", { code: "1" }), { code: "no_tab" });
  await assert.rejects(f.run("task", "evaluate", { code: "1", tabId: 5 }), closedTabFault);
});

test("close_tab continues in the last other task tab; a tab closed elsewhere leaves no current tab", async (t) => {
  const f = await sessionFixture(t, {}, { hold: false });
  for (let n = 0; n < 3; n++)
    await f.run("navigate", { url: "https://example.test/", newTab: true });
  const commandTab = async (args = {}) => {
    await f.run("cdp", { method: "DOM.getDocument", ...args });
    return f.calls.findLast((c) => c.method === "DOM.getDocument").tabId;
  };
  assert.equal(await commandTab(), 9);
  // The next command runs before tabs.onRemoved reaches the session.
  await f.run("close_tab");
  assert.deepEqual(f.removed, [9]);
  assert.equal(await commandTab(), 8);
  await f.closed(9);
  assert.equal(await commandTab(), 8);
  // The user closes the current tab.
  await f.closed(8);
  await assert.rejects(f.run("cdp", { method: "DOM.getDocument" }), { code: "no_tab" });
  assert.equal(await commandTab({ tabId: 7 }), 7);
});

test("a command cut off by a navigation or a debugger detach fails with outcome_unknown, or tab_missing once the tab is gone", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  for (const error of [
    Error("Detached while handling command."),
    protocolError("Execution context was destroyed."),
    protocolError("Inspected target navigated or closed"),
  ]) {
    reply({
      "Runtime.evaluate": () => {
        throw error;
      },
    });
    await assert.rejects(f.run("task", "evaluate", { code: "form.submit()" }), {
      code: "outcome_unknown",
      message:
        "the page navigated or the debugger detached during the command; observe before retrying",
    });
  }
  // Chrome ends the commands of a closing tab the same way.
  reply({
    "Runtime.evaluate": () => {
      globalThis.chrome.tabs.get = async (id) => {
        throw Error(`No tab with id: ${id}.`);
      };
      throw Error("Detached while handling command.");
    },
  });
  await assert.rejects(f.run("task", "evaluate", { code: "form.submit()" }), closedTabFault);
});

const removedElement = {
  code: "stale_ref",
  message: "element no longer exists; take a fresh snapshot",
};

test("an @e reference fails with stale_ref once its element left the document", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  const ref = firstRef(await f.run("task", "snapshot"));
  const sent = f.calls.length;
  // The element was removed; Chrome keeps its node until it is collected.
  reply({
    "Runtime.callFunctionOn": ({ functionDeclaration }) =>
      functionDeclaration.includes("isConnected")
        ? { result: { type: "boolean", value: false } }
        : { result: { type: "string", value: "Send" } },
  });
  for (const [action, args] of [
    ["get", {}],
    ["focus", {}],
    ["click", {}],
    ["key_type", { text: "x" }],
    ["upload", { files: ["/srv/report.pdf"] }],
  ])
    await assert.rejects(f.run("task", action, { selector: ref, ...args }), removedElement, action);
  // The node was collected.
  reply({
    "DOM.resolveNode": () => {
      throw protocolError("No node with given id found");
    },
  });
  await assert.rejects(f.run("task", "get", { selector: ref }), removedElement);
  assert.deepEqual(
    f.calls
      .slice(sent)
      .filter((c) =>
        ["DOM.focus", "DOM.setFileInputFiles", "Input.dispatchMouseEvent"].includes(c.method),
      ),
    [],
    "no command reaches the removed element",
  );
  // The node is collected between its lookup and the command.
  reply({
    "Runtime.callFunctionOn": () => ({ result: { type: "boolean", value: true } }),
    "DOM.resolveNode": () => ({ object: { type: "object", objectId: "button" } }),
    "DOM.focus": () => {
      throw protocolError("No node found for given backend id");
    },
  });
  await assert.rejects(f.run("task", "focus", { selector: ref }), removedElement);
});

test("a selected frame that goes away before Chrome reports it fails the command with frame_unavailable", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  const lost = {
    code: "frame_unavailable",
    message:
      "the selected frame navigated or was removed; commands now use the main frame; select it again with frame",
  };
  // A cross-process frame's session and a same-process frame's context.
  crossProcessFrame(f, 3);
  sameProcessFrame(f, 7);
  const send = globalThis.chrome.debugger.sendCommand;
  for (const [frameId, contextId, error] of [
    ["oopif", 3, protocolError("Session with given id not found.", -32001)],
    ["child", 7, protocolError("Cannot find context with specified id")],
  ]) {
    globalThis.chrome.debugger.sendCommand = send;
    await f.run("task", "frame", { frameId });
    globalThis.chrome.debugger.sendCommand = async (source, method, params) => {
      if (method === "Runtime.evaluate" && params.contextId === contextId) throw error;
      return send(source, method, params);
    };
    await assert.rejects(f.run("task", "evaluate", { code: "document.title" }), lost, frameId);
    await f.run("task", "evaluate", { code: "document.title" });
    assert.deepEqual(lastEvaluate(f), { sessionId: undefined, contextId: undefined }, frameId);
  }
});

test("releasing a remote object never replaces the error of the command", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  crossProcessFrame(f, 3);
  await f.run("task", "frame", { frameId: "oopif" });
  const ref = firstRef(await f.run("task", "snapshot"));
  // The fill reaches a read-only field while the frame's target detaches.
  reply({
    "Runtime.callFunctionOn": ({ functionDeclaration }) => {
      if (functionDeclaration.includes("isConnected"))
        return { result: { type: "boolean", value: true } };
      f.m.frameEvent(5, "Target.detachedFromTarget", { sessionId: "oopif-session" });
      return {
        result: { type: "undefined" },
        exceptionDetails: {
          text: "Uncaught",
          exception: {
            type: "object",
            description: "Error: element is not editable\n    at <anonymous>:1:200",
          },
        },
      };
    },
  });
  await assert.rejects(f.run("task", "fill", { selector: ref, value: "typed" }), {
    code: "element_action_failed",
    message: "Error: element is not editable",
  });
  // The next command that runs in the frame reports it.
  await assert.rejects(f.run("task", "evaluate", { code: "document.title" }), lostFrame);
});

test("frame list skips the frames of a target that detached before Chrome reported it", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  f.m.frameEvent(5, "Target.attachedToTarget", {
    sessionId: "gone-session",
    targetInfo: { targetId: "gone" },
  });
  const send = globalThis.chrome.debugger.sendCommand;
  globalThis.chrome.debugger.sendCommand = async (source, method, params) => {
    if (source.sessionId === "gone-session")
      throw protocolError("Session with given id not found.", -32001);
    return send(source, method, params);
  };
  assert.deepEqual(await f.run("task", "frame", { cmd: "list" }), {
    frames: [{ id: "main", url: "https://example.test/" }],
  });
});

test("an element that refuses a DOM command fails with element_action_failed", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  const ref = firstRef(await f.run("task", "snapshot"));
  reply({
    "DOM.focus": () => {
      throw protocolError("Element is not focusable");
    },
    "DOM.setFileInputFiles": () => {
      throw protocolError("Node is not a file input element");
    },
  });
  const notFocusable = { code: "element_action_failed", message: "Element is not focusable" };
  await assert.rejects(f.run("task", "focus", { selector: ref }), notFocusable);
  await assert.rejects(f.run("task", "key_type", { selector: ref, text: "x" }), notFocusable);
  await assert.rejects(f.run("task", "upload", { selector: ref, files: ["/srv/report.pdf"] }), {
    code: "element_action_failed",
    message: "Node is not a file input element",
  });
});

test("click tells an element without a box from a covered one", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  const ref = firstRef(await f.run("task", "snapshot"));
  // The page's check of the element answers hidden or covered.
  let reach = "hidden";
  reply({
    "Runtime.callFunctionOn": ({ functionDeclaration }) => ({
      result: functionDeclaration.includes("isConnected")
        ? { type: "boolean", value: true }
        : { type: "string", value: reach },
    }),
  });
  await assert.rejects(f.run("task", "click", { selector: ref }), {
    code: "element_hidden",
    message: "element is hidden: it has no box",
  });
  reach = "covered";
  await assert.rejects(f.run("task", "click", { selector: ref }), {
    code: "element_action_failed",
    message: "element is covered by another element",
  });
  // The element lost its layout box after the check.
  reach = true;
  reply({
    "DOM.getContentQuads": () => {
      throw protocolError("Could not compute content quads.");
    },
  });
  await assert.rejects(f.run("task", "hover", { selector: ref }), {
    code: "element_hidden",
    message: "element has no layout box",
  });
  assert.ok(!f.calls.some((c) => c.method === "Input.dispatchMouseEvent"), "no input is sent");
});

test("arguments are checked before page scripts run, and page errors keep their message", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  const sent = f.calls.length;
  await assert.rejects(f.run("task", "get", { selector: "#name", property: "bogus" }), {
    code: "invalid_args",
  });
  await assert.rejects(f.run("task", "storage", { cmd: "drop" }), { code: "invalid_args" });
  assert.deepEqual(
    f.calls.slice(sent).filter((c) => c.method.startsWith("Runtime.")),
    [],
    "no page script runs",
  );
  // The locator throws for a selector that is not valid CSS.
  reply({
    "Runtime.evaluate": () => ({
      result: { type: "object", subtype: "error" },
      exceptionDetails: {
        text: "Uncaught",
        exception: {
          type: "object",
          description:
            "SyntaxError: Failed to execute 'querySelectorAll' on 'Document': 'div[' is not a valid selector.\n    at <anonymous>:1:30",
        },
      },
    }),
  });
  const invalidSelector = {
    code: "invalid_args",
    message:
      "SyntaxError: Failed to execute 'querySelectorAll' on 'Document': 'div[' is not a valid selector.",
  };
  await assert.rejects(f.run("task", "get", { selector: "div[" }), invalidSelector);
  await assert.rejects(
    f.run("task", "get", { selector: "div[", property: "count" }),
    invalidSelector,
  );
});

test("release_tabs preserves deliverables and borrowed pages through cleanup and retry", async (t) => {
  const f = await borrowFixture(t, {
    stored: {
      sessions: { task: { tabs: [5, 6, 7, 8], borrowed: [9], current: 5, title: "task" } },
    },
  });
  const removed = [];
  chrome.tabs.remove = async (id) => {
    if (id === 6) throw Error("tab strip is busy");
    if (id === 7) throw Error("No tab with id: 7.");
    removed.push(id);
  };
  await assert.rejects(f.run("task", "release_tabs", { close: [9] }), { code: "borrowed_tab" });
  const first = await f.run("task", "release_tabs", { keep: [5, 9], close: [6, 7] });
  assert.deepEqual(first.kept, [5, 9]);
  assert.deepEqual(first.closed, [7]);
  assert.deepEqual(
    first.failed.map((failure) => failure.tabId),
    [6],
  );
  assert.equal(f.m.owner(8), "task");
  await f.borrow("next");
  chrome.tabs.remove = async (id) => removed.push(id);
  const retry = await f.run("task", "release_tabs", { keep: [5, 9], close: [6, 7] });
  assert.deepEqual(retry.skipped, [5, 9, 7]);
  assert.deepEqual(retry.closed, [6]);
  await f.run("task", "close_session");
  assert.deepEqual(removed, [6, 8]);
  assert.equal(f.m.owner(5), "next");
});

for (const cancel of [true, false]) {
  const reason = cancel ? "cancelled request" : "replaced session";
  test(`release_tabs preserves the next owner's debugger after a ${reason}`, async (t) => {
    const f = await borrowFixture(t);
    await f.borrow("first");
    await f.run("first", "cdp", { method: "DOM.getDocument" });
    const started = Promise.withResolvers();
    const lookup = Promise.withResolvers();
    const get = chrome.tabs.get;
    chrome.tabs.get = () => {
      started.resolve();
      return lookup.promise;
    };
    const { abort, budget } = deadlineBudget(t, 30000);
    const release = f.m.execute(
      { session: "first", action: "release_tabs", args: { keep: [f.tab.id] } },
      budget,
    );
    await started.promise;
    if (cancel) abort.abort("the session was closed");
    chrome.tabs.get = get;
    await f.run("first", "close_session");
    const next = cancel ? "next" : "first";
    await f.borrow(next);
    await f.run(next, "cdp", { method: "DOM.getDocument" });
    const before = f.calls.slice();
    lookup.resolve(f.tab);
    await assert.rejects(release, { code: "outcome_unknown" });
    assert.equal(f.m.owner(f.tab.id), next);
    assert.deepEqual(f.calls, before);
  });
}

for (const eventFirst of [true, false]) {
  const order = eventFirst ? "before" : "after";
  test(`release_tabs keeps a current tab when removal fires ${order} the reply`, async (t) => {
    const f = await borrowFixture(t, {
      stored: {
        sessions: { task: { tabs: [5, 6, 7], borrowed: [], current: 7, title: "task" } },
      },
    });
    chrome.tabs.remove = async (id) => {
      if (id === 6) throw Error("tab strip is busy");
      if (eventFirst) await f.m.removed(id);
    };
    assert.deepEqual(await f.run("task", "release_tabs", { close: [7, 6] }), {
      success: false,
      closed: [7],
      kept: [],
      released: [7],
      skipped: [],
      failed: [{ tabId: 6, code: "browser_error", message: "tab strip is busy" }],
    });
    if (!eventFirst) await f.m.removed(7);
    assert.equal(f.m.owner(6), "task");
    assert.deepEqual(f.saved.at(-1).sessions.task.tabs, [5, 6]);
    await f.run("task", "cdp", { method: "DOM.getDocument" });
    assert.equal(f.calls.findLast((c) => c.method === "DOM.getDocument").tabId, 6);
  });
}

test("release_tabs ungroups only kept pages owned in the session's task group", async (t) => {
  const f = await borrowFixture(t, {
    stored: {
      sessions: {
        task: { tabs: [5, 6, 7, 8], borrowed: [9], current: 5, group: 1, title: "task" },
      },
    },
  });
  const groups = new Map([
    [5, 1],
    [6, 2],
    [7, 1],
    [8, 1],
    [9, 1],
  ]);
  chrome.tabs.get = async (id) => ({ ...f.tab, id, groupId: groups.get(id) });
  chrome.tabs.ungroup = async (id) => {
    if (id === 5) throw Error("tab strip is busy");
    groups.delete(id);
  };
  const result = await f.run("task", "release_tabs", { keep: [5, 6, 7, 9] });
  assert.deepEqual(result.kept, [6, 7, 9]);
  assert.deepEqual(result.failed, [
    { tabId: 5, code: "browser_error", message: "tab strip is busy" },
  ]);
  assert.deepEqual(
    [...groups],
    [
      [5, 1],
      [6, 2],
      [8, 1],
      [9, 1],
    ],
  );
  assert.deepEqual(f.saved.at(-1).sessions.task, {
    tabs: [5, 8],
    borrowed: [],
    current: 5,
    group: 1,
    title: "task",
  });
});

test("close_session counts a tab that closed meanwhile as closed, and another failure keeps the session", async (t) => {
  const f = await sessionFixture(t, {}, { hold: false });
  for (let n = 0; n < 2; n++)
    await f.run("navigate", { url: "https://example.test/", newTab: true });
  // Tab 7 closed before tabs.onRemoved reached the session.
  globalThis.chrome.tabs.remove = async (id) => {
    if (id === 7) throw Error(`No tab with id: ${id}.`);
    f.removed.push(id);
  };
  assert.deepEqual(await f.run("close_session"), { success: true, closed: 2 });
  assert.deepEqual(f.removed, [8]);
  assert.equal(f.saved.at(-1).sessions.task, undefined);
  // Another failure is reported and keeps the session, so close_session can
  // run again for the tab that remains.
  await f.run("navigate", { url: "https://example.test/", newTab: true });
  globalThis.chrome.tabs.remove = async () => {
    throw Error("Tabs cannot be edited right now (user may be dragging a tab).");
  };
  await assert.rejects(f.run("close_session"), /dragging/u);
  assert.deepEqual(f.saved.at(-1).sessions.task.tabs, [9]);
  globalThis.chrome.tabs.remove = async (id) => f.removed.push(id);
  assert.deepEqual(await f.run("close_session"), { success: true, closed: 1 });
  assert.equal(f.saved.at(-1).sessions.task, undefined);
});

test("close_session releases a borrowed tab that closed meanwhile", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  await f.run("task", "evaluate", { code: "1" });
  globalThis.chrome.debugger.detach = async ({ tabId }) => {
    throw Error(`No tab with given id ${tabId}.`);
  };
  assert.deepEqual(await f.run("task", "close_session"), { success: true, closed: 0 });
  assert.equal(f.m.owner(5), undefined);
});

test("Chrome validates all batch step fields before executing commands", async (t) => {
  const f = await borrowFixture(t);
  for (const [step, message] of [
    [null, "batch step 2 of 2 must be an object with an action field"],
    [{ args: {} }, "batch step 2 of 2: action must be a non-empty string"],
    [{ action: "list_tabs", args: [] }, "batch step 2 of 2: args must be an object"],
  ]) {
    await assert.rejects(f.run("task", "batch", { steps: [{ action: "read_page" }, step] }), {
      code: "invalid_args",
      message,
    });
  }
});

test("Chrome tab lookup reports the requested scope", async (t) => {
  const f = await borrowFixture(t);
  for (const active of [false, true]) {
    await assert.rejects(f.run("task", "find_tab", { url: "missing.example", active }), {
      code: "tab_missing",
      message: active ? "the active tab does not match" : "no matching tab in this session",
    });
  }
});

test("Chrome protected-page refusals retain their reason and use restricted_tab", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  for (const message of [
    "The extensions gallery cannot be scripted.",
    "Cannot access a chrome-extension:// URL of different extension",
  ]) {
    globalThis.chrome.debugger.attach = async () => {
      throw Error(message);
    };
    await assert.rejects(f.run("task", "read_page"), { code: "restricted_tab", message });
  }
  globalThis.chrome.debugger.attach = async () => {
    throw Error("Another debugger is already attached");
  };
  await assert.rejects(f.run("task", "read_page"), { code: "debugger_unavailable" });
});

test("an attached tab reports a restricted debugger command", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  await f.run("task", "snapshot");
  const message = "Cannot access a chrome-extension:// URL of different extension";
  globalThis.chrome.debugger.sendCommand = async () => {
    throw Error(message);
  };
  await assert.rejects(f.run("task", "snapshot"), { code: "restricted_tab", message });
});

test("batch rejects a wait without a condition before clicking", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  await assert.rejects(
    f.run("task", "batch", {
      steps: [
        { action: "click", args: { x: 4, y: 5 } },
        { action: "wait", args: { timeoutMs: 1800 } },
      ],
    }),
    { code: "invalid_args", message: /batch step 2 of 2 \(wait\)/u },
  );
  assert.ok(!f.calls.some((c) => c.method === "Input.dispatchMouseEvent"));
});

test("a failed batch step keeps its code and names the step", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  const steps = [
    { action: "evaluate", args: { code: "1" } },
    { action: "get", args: { selector: "#name", property: "bogus" } },
    { action: "evaluate", args: { code: "2" } },
  ];
  await assert.rejects(f.run("task", "batch", { steps }), {
    code: "invalid_args",
    message:
      "batch step 2 of 3 (get): get property must be text/html/value/attr/box/styles/title/url/count",
  });
  reply({
    "Runtime.evaluate": () => {
      throw protocolError("Internal error", -32603);
    },
  });
  await assert.rejects(f.run("task", "batch", { steps: steps.slice(0, 1) }), {
    code: "browser_error",
    message: 'batch step 1 of 1 (evaluate): {"code":-32603,"message":"Internal error"}',
  });
});

test("Chrome snapshot drops InlineTextBox, supports compact mode, expands interactive roles and keeps refs across find and scoped snapshot", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  reply({
    "Accessibility.getFullAXTree": () => ({
      nodes: [
        {
          nodeId: "1",
          ignored: false,
          role: { value: "RootWebArea" },
          name: { value: "Settings" },
          backendDOMNodeId: 1,
          childIds: ["2", "6"],
        },
        {
          nodeId: "2",
          ignored: false,
          role: { value: "generic" },
          backendDOMNodeId: 2,
          childIds: ["3", "5"],
        },
        {
          nodeId: "3",
          ignored: false,
          role: { value: "button" },
          name: { value: "Save" },
          backendDOMNodeId: 3,
          childIds: ["4"],
        },
        {
          nodeId: "4",
          ignored: false,
          role: { value: "StaticText" },
          name: { value: "Save" },
          backendDOMNodeId: 4,
          childIds: ["4b"],
        },
        {
          nodeId: "4b",
          ignored: false,
          role: { value: "InlineTextBox" },
          name: { value: "Save" },
        },
        {
          nodeId: "5",
          ignored: false,
          role: { value: "StaticText" },
          name: { value: "Channel 40" },
          backendDOMNodeId: 5,
        },
        {
          nodeId: "6",
          ignored: false,
          role: { value: "listbox" },
          backendDOMNodeId: 6,
          childIds: ["7"],
        },
        {
          nodeId: "7",
          ignored: false,
          role: { value: "option" },
          name: { value: "80 MHz" },
          backendDOMNodeId: 7,
          properties: [{ name: "selected", value: { value: true } }],
        },
      ],
    }),
    "DOM.resolveNode": ({ backendNodeId }) => ({
      object: { type: "object", objectId: `node-${backendNodeId}` },
    }),
    "Runtime.callFunctionOn": ({ objectId, functionDeclaration }) =>
      functionDeclaration.includes("isConnected")
        ? { result: { type: "boolean", value: true } }
        : { result: { type: "string", value: objectId } },
  });

  const full = await f.run("task", "snapshot");
  assert.doesNotMatch(full.tree, /InlineTextBox/);
  const buttonLine = full.tree.split("\n").find((line) => line.includes('button "Save"'));
  const saveRef = buttonLine.trim().split(" ")[0];

  // Scoped snapshot and find keep the initial snapshot's @e references alive.
  const scoped = await f.run("task", "snapshot", { selector: saveRef, compact: true });
  assert.equal(scoped.tree.split("\n").length, 1);
  assert.match(scoped.tree, /button "Save"$/);
  const found = await f.run("task", "find", { query: "80 mhz" });
  assert.equal(found.matches.length, 1);
  const optionRef = found.matches[0].trim().split(" ")[0];
  assert.equal((await f.run("task", "get", { selector: saveRef })).value, "node-3");
  assert.equal((await f.run("task", "get", { selector: optionRef })).value, "node-7");

  // Compact full snapshot collapses bare generic wrappers, drops duplicate StaticText and keeps standalone StaticText.
  const compact = await f.run("task", "snapshot", { compact: true });
  const normalized = compact.tree.replace(/@e[0-9a-z]+\./gu, "@eG.");
  assert.equal(
    normalized,
    [
      '@eG.0 RootWebArea "Settings"',
      '  @eG.1 button "Save"',
      '  @eG.2 StaticText "Channel 40"',
      "  @eG.3 listbox",
      '    @eG.4 option "80 MHz" [selected=true]',
    ].join("\n"),
  );
  await assert.rejects(f.run("task", "get", { selector: saveRef }), { code: "stale_ref" });

  // Interactive snapshot includes ARIA option roles.
  const interactive = await f.run("task", "snapshot", { interactive: true });
  assert.match(interactive.tree, /option "80 MHz" \[selected=true\]/);
});

test("compact snapshot folds single-StaticText leaf containers, inherits child backendDOMNodeId fallback, enforces maxLines/maxChars, and reuses tab metadata", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  let tabGets = 0;
  const origGet = globalThis.chrome.tabs.get;
  globalThis.chrome.tabs.get = async (id) => {
    tabGets++;
    return origGet(id);
  };
  t.after(() => {
    if (globalThis.chrome?.tabs) globalThis.chrome.tabs.get = origGet;
  });
  reply({
    "Accessibility.getFullAXTree": () => ({
      nodes: [
        {
          nodeId: "1",
          ignored: false,
          role: { value: "RootWebArea" },
          name: { value: "Doc" },
          backendDOMNodeId: 1,
          childIds: ["2", "4"],
        },
        {
          nodeId: "2",
          ignored: false,
          role: { value: "paragraph" },
          backendDOMNodeId: 2,
          childIds: ["3"],
        },
        {
          nodeId: "3",
          ignored: false,
          role: { value: "StaticText" },
          name: { value: "Row 0" },
          backendDOMNodeId: 3,
        },
        {
          nodeId: "4",
          ignored: false,
          role: { value: "listitem" },
          childIds: ["5"],
        },
        {
          nodeId: "5",
          ignored: false,
          role: { value: "StaticText" },
          name: { value: "Item A" },
          backendDOMNodeId: 5,
        },
      ],
    }),
  });
  const snap = await f.run("task", "snapshot", { compact: true });
  assert.equal(tabGets, 1, "snapshot reuses the tab already fetched by tabFor");
  assert.equal(snap.truncated, false);
  const lines = snap.tree.split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines[1], /^  @e[0-9a-z]{3,}\.1 paragraph "Row 0"$/u);
  assert.match(lines[2], /^  @e[0-9a-z]{3,}\.2 listitem "Item A"$/u);

  const capped = await f.run("task", "snapshot", { compact: true, maxLines: 2 });
  assert.equal(capped.truncated, true);
  assert.equal(capped.tree.split("\n").length, 2);

  await assert.rejects(f.run("task", "snapshot", { maxLines: 0 }), { code: "invalid_args" });
  await assert.rejects(f.run("task", "snapshot", { maxChars: 100 }), { code: "invalid_args" });
  await assert.rejects(
    f.run("task", "batch", {
      steps: [
        { action: "evaluate", args: { code: "1" } },
        { action: "snapshot", args: { maxLines: 0 } },
      ],
    }),
    { code: "invalid_args" },
  );
});

test("Chrome same-document fragment navigate waits for the fragment update and preserves @e references", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  f.tab.url = "https://example.test/#/dashboard";
  const ref = firstRef(await f.run("task", "snapshot"));
  reply({
    "Runtime.callFunctionOn": ({ functionDeclaration }) =>
      functionDeclaration.includes("isConnected")
        ? { result: { type: "boolean", value: true } }
        : { result: { type: "string", value: "Send" } },
  });
  let currentUrl = "https://example.test/#/dashboard";
  const targetUrl = "https://example.test/#/devices";
  const debugListeners = new Set();
  globalThis.chrome.debugger.onEvent = {
    addListener: (fn) => debugListeners.add(fn),
    removeListener: (fn) => debugListeners.delete(fn),
  };
  globalThis.chrome.tabs.get = async (id) => ({ id, url: currentUrl, status: "complete" });
  globalThis.chrome.tabs.update = async (id, { url }) => {
    setTimeout(() => {
      currentUrl = url;
      for (const fn of debugListeners)
        fn({ tabId: id }, "Page.navigatedWithinDocument", { frameId: "main", url });
    }, 25);
    return { id, url: currentUrl, status: "complete" };
  };
  const res = await f.run("task", "navigate", { url: targetUrl });
  assert.deepEqual(res, { success: true, tabId: 5, url: targetUrl });
  assert.equal((await f.run("task", "get", { selector: ref })).value, "Send");
});

test("Chrome wait idle waits for in-flight network requests and DOM mutations started inside batch", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  await assert.rejects(f.run("task", "wait", { idle: 10 }), { code: "invalid_args" });
  await assert.rejects(f.run("task", "wait", { idle: true, state: "hidden" }), {
    code: "invalid_args",
  });

  let domSettled = true;
  let cleaned = false;
  let requestFinished = false;
  let disabledBeforeWait = false;
  reply({
    "Runtime.evaluate": ({ expression }) => {
      if (expression.includes("__omwIdle") && expression.includes("disconnect")) {
        cleaned = true;
        return { result: { type: "undefined" } };
      }
      if (expression.includes("__omwIdle")) {
        if (!requestFinished) {
          requestFinished = true;
          disabledBeforeWait = f.calls.some((c) => c.method === "Network.disable");
          setTimeout(() => {
            f.m.networkEvent(5, "Network.loadingFinished", { requestId: "req-1" });
          }, 40);
        }
        return { result: { type: "boolean", value: domSettled } };
      }
      if (expression === "fetch('/api/devices')") {
        f.m.networkEvent(5, "Network.requestWillBeSent", {
          requestId: "req-1",
          type: "Fetch",
          request: { url: "https://example.test/api/devices", method: "GET" },
        });
        return { result: { type: "string", value: "started" } };
      }
      return { result: { type: "boolean", value: true } };
    },
  });

  const startedAt = Date.now();
  const out = await f.run("task", "batch", {
    steps: [
      { action: "network", args: { cmd: "start" } },
      { action: "evaluate", args: { code: "fetch('/api/devices')" } },
      { action: "network", args: { cmd: "stop" } },
      { action: "wait", args: { idle: 60 } },
    ],
  });
  assert.equal(out.results.length, 4);
  assert.equal(disabledBeforeWait, false);
  assert.ok(Date.now() - startedAt >= 100);
  assert.equal(cleaned, true);
});

test("Chrome batch wait idle follows tab switches inside the batch", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  const tab6 = { id: 6, url: "https://example.test/second", status: "complete", windowId: 1 };
  chrome.tabs.get = async (id) => (id === 6 ? tab6 : f.tab);
  chrome.tabs.query = async () => [f.tab, tab6];
  let requestFinished = false;
  reply({
    "Runtime.evaluate": ({ expression }) => {
      if (expression.includes("__omwIdle") && expression.includes("disconnect")) {
        return { result: { type: "undefined" } };
      }
      if (expression.includes("__omwIdle")) {
        if (!requestFinished) {
          requestFinished = true;
          setTimeout(() => {
            f.m.networkEvent(6, "Network.loadingFinished", { requestId: "req-6" });
          }, 40);
        }
        return { result: { type: "boolean", value: true } };
      }
      if (expression === "fetch('/api/tab6')") {
        f.m.networkEvent(6, "Network.requestWillBeSent", {
          requestId: "req-6",
          type: "Fetch",
          request: { url: "https://example.test/api/tab6", method: "GET" },
        });
        return { result: { type: "string", value: "started" } };
      }
      return { result: { type: "boolean", value: true } };
    },
  });

  const startedAt = Date.now();
  const out = await f.run("task", "batch", {
    steps: [
      { action: "borrow_tab", args: { tabId: 6 } },
      { action: "evaluate", args: { code: "fetch('/api/tab6')" } },
      { action: "wait", args: { idle: 60 } },
    ],
  });
  assert.equal(out.results.length, 3);
  assert.ok(Date.now() - startedAt >= 100);
});

test("Chrome point retries transient covered elements within a short window", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  const snap = await f.run("task", "snapshot", {});
  const ref = snap.tree.match(/@e[a-z0-9]+\.\d+/u)[0];
  let checks = 0;
  reply({
    "Runtime.callFunctionOn": ({ functionDeclaration }) => {
      if (functionDeclaration.includes("isConnected"))
        return { result: { type: "boolean", value: true } };
      checks++;
      return {
        result:
          checks === 1 ? { type: "string", value: "covered" } : { type: "boolean", value: true },
      };
    },
    "DOM.getContentQuads": () => ({ quads: [[10, 10, 30, 10, 30, 30, 10, 30]] }),
  });
  await f.run("task", "click", { selector: ref });
  assert.equal(checks, 2);
  assert.ok(f.calls.some((c) => c.method === "Input.dispatchMouseEvent"));
});

test("Chrome wait respects args.timeoutMs and supports args.ms", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");

  // args.timeoutMs caps the wait step before a longer outer request deadline.
  const { budget: longBudget } = deadlineBudget(t, 5000);
  const startedAt = Date.now();
  await assert.rejects(
    f.m.execute(
      { session: "task", action: "wait", args: { url: "*nomatch*", timeoutMs: 250 } },
      longBudget,
    ),
    { code: "wait_timeout" },
  );
  assert.ok(Date.now() - startedAt < 1500);

  // args.ms waits for the requested delay and rejects invalid combinations.
  const delayStart = Date.now();
  assert.deepEqual(await f.run("task", "wait", { ms: 60 }), { success: true });
  assert.ok(Date.now() - delayStart >= 50);

  await assert.rejects(f.run("task", "wait", { ms: 60, text: "ready" }), { code: "invalid_args" });
  await assert.rejects(f.run("task", "wait", { ms: 0 }), { code: "invalid_args" });
  const { budget: shortBudget } = deadlineBudget(t, 700);
  await assert.rejects(
    f.m.execute({ session: "task", action: "wait", args: { ms: 2000 } }, shortBudget),
    { code: "wait_timeout" },
  );
});

test("CSS fill and click resolve objectId directly and re-locate SPA re-mounts on covered retry", async (t) => {
  const f = await borrowFixture(t);
  await f.borrow("task");
  const seen = [];
  let locateCount = 0;
  const origSend = globalThis.chrome.debugger.sendCommand;
  t.after(() => {
    if (globalThis.chrome?.debugger) globalThis.chrome.debugger.sendCommand = origSend;
  });
  globalThis.chrome.debugger.sendCommand = async (source, method, params) => {
    seen.push(method);
    if (method === "Runtime.evaluate") {
      locateCount++;
      return { result: { type: "object", objectId: `css-obj-${locateCount}` } };
    }
    if (method === "Runtime.callFunctionOn") {
      if (params.functionDeclaration.includes("elementFromPoint")) {
        if (params.objectId === "css-obj-3") {
          return { result: { type: "string", value: "covered" } };
        }
        return { result: { type: "boolean", value: true } };
      }
      return { result: { type: "object", value: { x: 10, y: 20, width: 100, height: 30 } } };
    }
    if (method === "DOM.getContentQuads") {
      assert.ok(params.objectId === "css-obj-2" || params.objectId === "css-obj-4");
      return { quads: [[10, 20, 110, 20, 110, 50, 10, 50]] };
    }
    return origSend(source, method, params);
  };
  await f.run("task", "fill", { selector: "#name", value: "Ada" });
  await f.run("task", "click", { selector: "#submit" });
  assert.equal(seen.includes("DOM.describeNode"), false, "CSS locator avoids DOM.describeNode");
  assert.equal(seen.includes("DOM.resolveNode"), false, "CSS locator avoids DOM.resolveNode");
  assert.equal(locateCount, 2, "one Runtime.evaluate locate for fill and one for uncovered click");

  // Transient cover + SPA re-mount: attempt 1 gets css-obj-3 ('covered'), attempt 2 re-locates css-obj-4.
  await f.run("task", "click", { selector: "#remount-btn" });
  assert.equal(locateCount, 4, "covered retry re-resolves selector cleanly after SPA re-mount");

  // @e ref click resolves DOM.resolveNode once (not twice across connected() + object()).
  globalThis.chrome.debugger.sendCommand = origSend;
  const snap = await f.run("task", "snapshot", {});
  const ref = snap.tree.match(/@e\S+/u)[0];
  let refResolves = 0;
  reply({
    "DOM.resolveNode": () => {
      refResolves++;
      return { object: { type: "object", objectId: "ref-obj-1" } };
    },
    "Runtime.callFunctionOn": () => ({ result: { type: "boolean", value: true } }),
    "DOM.getContentQuads": ({ objectId }) => {
      assert.equal(objectId, "ref-obj-1");
      return { quads: [[10, 20, 110, 20, 110, 50, 10, 50]] };
    },
  });
  await f.run("task", "click", { selector: ref });
  assert.equal(refResolves, 1, "@e action resolves backendNodeId once instead of twice");

  // Disconnected @e ref releases the resolved remote object exactly once.
  let detachedReleases = 0;
  reply({
    "DOM.resolveNode": () => ({ object: { type: "object", objectId: "ref-obj-gone" } }),
    "Runtime.callFunctionOn": () => ({ result: { type: "boolean", value: false } }),
    "Runtime.releaseObject": ({ objectId }) => {
      if (objectId === "ref-obj-gone") detachedReleases++;
      return {};
    },
  });
  await assert.rejects(f.run("task", "click", { selector: ref }), { code: "stale_ref" });
  assert.equal(detachedReleases, 1, "detached @e ref releases its remote object once");
});
