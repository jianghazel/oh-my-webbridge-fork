import assert from "node:assert/strict";
import { test } from "node:test";
import { setImmediate, setTimeout as delay } from "node:timers/promises";
import { FiltersEngine } from "@ghostery/adblocker";
import { bundle, firefoxApi } from "./fixtures/firefox-api.mjs";

async function waitFor(predicate) {
  for (let i = 0; i < 20; i++) {
    if (predicate()) return;
    await setImmediate();
  }
  const deadline = Date.now() + 2000;
  while (!predicate() && Date.now() < deadline) await delay(5);
}

const owned = {
  sessions: { task: { tabs: [5], borrowed: [], current: 5, title: "task" } },
  tabs: [{ id: 5, url: "https://example.test/", title: "Example" }],
};

test("Firefox releases the selected result and preserves borrowed pages", async (t) => {
  const f = await fixture(t, {
    sessions: { task: { tabs: [5, 6], borrowed: [7], current: 6, title: "task" } },
    tabs: [5, 6, 7].map((id) => ({ id, url: "https://example.test/" })),
  });
  const result = await f.run("release_tabs", { keep: [5], close: [6] });
  assert.deepEqual(result, {
    success: true,
    closed: [6],
    kept: [5],
    released: [5, 6],
    failed: [],
    skipped: [],
  });
  await f.run("close_session", {});
  assert.deepEqual([...f.state.tabs.keys()], [5, 7]);
});
async function fixture(t, options = owned) {
  const original = {
    chrome: globalThis.chrome,
    fetch: globalThis.fetch,
    setTimeout: globalThis.setTimeout,
  };
  const api = firefoxApi(options);
  globalThis.chrome = api.chrome;
  const bytes = FiltersEngine.parse("||tracker.test^").serialize();
  globalThis.fetch = async () => new Response(bytes);
  // The engine's idle release timer must not keep the test process alive.
  globalThis.setTimeout = (...args) => original.setTimeout(...args).unref();
  t.after(() => Object.assign(globalThis, original));
  const m = await bundle(
    'export { execute } from "./extension/src/firefox/actions.ts"; import { initSessions } from "./extension/src/state.ts"; await initSessions(async () => {});',
    t.name,
  );
  // Like bridge.ts, check fails once the request is cancelled.
  const run = (
    action,
    args,
    signal = new AbortController().signal,
    deadline = Date.now() + 30000,
  ) =>
    m.execute(
      { session: "task", action, args },
      {
        signal,
        deadline,
        check: () => {
          if (signal.aborted)
            throw {
              code: "outcome_unknown",
              message: "request deadline reached; observe before retrying",
            };
        },
      },
    );
  return { ...api, run };
}

test("Firefox borrows only the designated public tab and leaves it open", async (t) => {
  const url = "https://example.test/form";
  const f = await fixture(t, {
    tabs: [
      { id: 5, url },
      { id: 6, url, incognito: true },
      { id: 7, url: "https://addons.mozilla.org/" },
    ],
  });
  await assert.rejects(f.run("borrow_tab", { tabId: 6 }), { code: "restricted_tab" });
  await assert.rejects(f.run("borrow_tab", { tabId: 7 }), { code: "restricted_tab" });
  f.state.permissions.delete("<all_urls>");
  await assert.rejects(f.run("borrow_tab", { tabId: 5 }), { code: "restricted_tab" });
  assert.deepEqual((await f.run("list_tabs", {})).tabs, []);
  f.state.permissions.add("<all_urls>");
  assert.equal((await f.run("borrow_tab", { url })).tabId, 5);
  await f.run("close_session", {});
  assert.ok(f.state.tabs.has(5));
});

test("actions Firefox cannot perform fail as unsupported without opening a session", async (t) => {
  const f = await fixture(t, {});
  for (const action of [
    "save_as_pdf",
    "dialog",
    "drag",
    "mouse",
    "console",
    "cdp",
    "cdp_attach",
    "cdp_detach",
    "list_targets",
    "artifact_read",
  ])
    await assert.rejects(f.run(action, {}), {
      code: "unsupported",
      message: new RegExp(`^${action} is not available in Firefox: `),
    });
  assert.deepEqual(f.state.sessions, {});
});

test("page actions install page.js once per document and keep its result", async (t) => {
  const calls = [];
  const f = await fixture(t, {
    ...owned,
    page: async (op, args) => {
      calls.push({ op, args });
      return { ok: true, value: { success: true } };
    },
  });
  assert.deepEqual(await f.run("click", { selector: "#go" }), { success: true });
  assert.deepEqual(await f.run("hover", { selector: "#menu" }), { success: true });
  assert.deepEqual(calls, [
    { op: "click", args: { selector: "#go" } },
    { op: "hover", args: { selector: "#menu" } },
  ]);
  assert.deepEqual(
    f.state.executed.map((e) => (e.files ? e.files : e.args[0])),
    ["click", ["page.js"], "click", "hover"],
  );
  assert.ok(f.state.executed.every((e) => e.injectImmediately));
  assert.ok(f.state.executed.every((e) => e.target.tabId === 5 && e.target.frameIds[0] === 0));
});

test("page failures keep their error code", async (t) => {
  const f = await fixture(t, {
    ...owned,
    page: async () => ({ ok: false, code: "element_missing", message: "no element matches #x" }),
  });
  await assert.rejects(f.run("get", { selector: "#x" }), {
    code: "element_missing",
    message: "no element matches #x",
  });
});

test("snapshot adds the tab URL and title", async (t) => {
  const f = await fixture(t, {
    ...owned,
    page: async () => ({ ok: true, value: { tree: '@e1.0 button "Go"', truncated: false } }),
  });
  assert.deepEqual(await f.run("snapshot", { interactive: true }), {
    url: "https://example.test/",
    title: "Example",
    tree: '@e1.0 button "Go"',
    truncated: false,
  });
});

test("a selected frame is addressed by document until it navigates away", async (t) => {
  const frameId = 12884901889;
  const f = await fixture(t, {
    ...owned,
    page: async (op, _args, documentId) => ({
      ok: true,
      value: op === "frame" ? { frameId } : { documentId },
    }),
  });
  f.state.documents.set("doc-frame", { frameId });
  assert.deepEqual(await f.run("frame", { selector: "iframe#pay" }), { frameId: String(frameId) });
  assert.deepEqual(await f.run("get", { selector: "h1" }), { documentId: "doc-frame" });
  assert.deepEqual(f.state.executed.at(-1).target, { tabId: 5, documentIds: ["doc-frame"] });
  f.state.documents.delete("doc-frame");
  await assert.rejects(f.run("get", { selector: "h1" }), { code: "frame_unavailable" });
  assert.deepEqual(await f.run("get", { selector: "h1" }), { documentId: "doc-main" });
});

test("cookies use the selected document and stop once another site replaces it", async (t) => {
  const frameId = 12884901889;
  const urls = {
    "doc-main": "https://example.test/",
    "doc-frame": "https://pay.example.test/",
    "doc-moved": "https://login.other.test/",
  };
  // webNavigation reports the URL of the frame's current document.
  const frames = [
    { frameId: 0, parentFrameId: -1, url: urls["doc-main"] },
    { frameId, parentFrameId: 0, url: urls["doc-frame"] },
  ];
  const f = await fixture(t, {
    ...owned,
    frames,
    cookies: [
      {
        name: "sid",
        value: "1",
        domain: "login.other.test",
        path: "/",
        storeId: "firefox-default",
      },
    ],
    page: async (op, args, documentId) => ({
      ok: true,
      value:
        op === "frame"
          ? { frameId }
          : op === "get" && args.property === "url"
            ? { value: urls[documentId] }
            : {},
    }),
  });
  f.state.documents.set("doc-frame", { frameId });
  await f.run("frame", { selector: "iframe#pay" });
  await f.run("cookies", {});
  assert.deepEqual(f.state.cookieQueries, [
    { url: urls["doc-frame"], storeId: "firefox-default", partitionKey: {} },
  ]);
  // The iframe navigates to another site: its frameId stays, its document changes.
  f.state.documents.delete("doc-frame");
  f.state.documents.set("doc-moved", { frameId });
  frames[1].url = urls["doc-moved"];
  await assert.rejects(f.run("cookies", { cmd: "clear" }), { code: "frame_unavailable" });
  assert.deepEqual(f.state.cookieRemovals, []);
  assert.equal(f.state.cookieQueries.length, 1);
  // The selection has ended; the next command uses the tab's URL.
  await f.run("cookies", {});
  assert.deepEqual(f.state.cookieQueries.at(-1), {
    url: urls["doc-main"],
    storeId: "firefox-default",
    partitionKey: {},
  });
});

test("evaluate runs code in the main world only with the userScripts permission", async (t) => {
  const denied = await fixture(t);
  await assert.rejects(denied.run("evaluate", { code: "6*7" }), {
    code: "unsupported",
    message: /Allow scripts/,
  });
  const f = await fixture(t, { ...owned, permissions: ["userScripts"], evaluate: 42 });
  assert.deepEqual(await f.run("evaluate", { code: "6*7" }), { type: "value", value: 42 });
  assert.deepEqual(f.state.userScripts, [
    {
      target: { tabId: 5, frameIds: [0] },
      world: "MAIN",
      injectImmediately: true,
      js: [{ code: "6*7" }],
    },
  ]);
});

test("wait polls the page condition and honours state:hidden", async (t) => {
  const answers = [true, true, false];
  const f = await fixture(t, {
    ...owned,
    page: async () => ({ ok: true, value: { matched: answers.shift() } }),
  });
  assert.deepEqual(await f.run("wait", { selector: ".spinner", state: "hidden" }), {
    success: true,
  });
  assert.deepEqual(answers, []);
});

test("wait reports wait_timeout before the deadline and outcome_unknown when cancelled", async (t) => {
  const f = await fixture(t, {
    ...owned,
    page: async () => ({ ok: true, value: { matched: false } }),
  });
  const deadline = Date.now() + 800;
  await assert.rejects(f.run("wait", { url: "*nomatch*" }, undefined, deadline), {
    code: "wait_timeout",
  });
  assert.ok(Date.now() < deadline, "wait answers before the request deadline");
  const abort = new AbortController();
  const pending = f.run("wait", { selector: "#nope" }, abort.signal);
  await new Promise((resolve) => setTimeout(resolve, 120));
  abort.abort();
  await assert.rejects(pending, { code: "outcome_unknown" });
});

test("emulate adds request headers and reports every other field as unsupported", async (t) => {
  const f = await fixture(t);
  await assert.rejects(f.run("emulate", { width: 800, offline: true }), {
    code: "unsupported",
    message: /^emulate width, offline is not available in Firefox/,
  });
  assert.deepEqual(await f.run("emulate", { data: { "X-Test": "1" } }), { success: true });
  const [listener] = f.chrome.webRequest.onBeforeSendHeaders.listeners;
  assert.deepEqual(listener.filter, { urls: ["<all_urls>"], tabId: 5 });
  assert.deepEqual(listener.extra, ["blocking", "requestHeaders"]);
  assert.deepEqual(
    listener.fn({
      requestHeaders: [
        { name: "x-test", value: "0" },
        { name: "Accept", value: "*/*" },
      ],
    }),
    {
      requestHeaders: [
        { name: "Accept", value: "*/*" },
        { name: "X-Test", value: "1" },
      ],
    },
  );
  assert.deepEqual(f.state.sessions.task.settings, { data: { "X-Test": "1" } });
});

test("navigate filters a new task tab before loading it and waits for the commit", async (t) => {
  const f = await fixture(t, { commit: false });
  const pending = f.run("navigate", { url: "https://example.test/" });
  await waitFor(() => f.state.navigations.length);
  assert.deepEqual(f.state.navigations, [{ tabId: 7, url: "https://example.test/" }]);
  const [blocking] = f.chrome.webRequest.onBeforeRequest.listeners;
  assert.deepEqual(blocking.filter, { urls: ["<all_urls>"], tabId: 7 });
  assert.deepEqual(blocking.extra, ["blocking"]);
  let settled = false;
  void pending.then(() => {
    settled = true;
  });
  await setImmediate();
  assert.equal(settled, false, "navigate waits for the new document");
  f.state.top.before(7, "https://example.test/");
  f.state.top.commit(7, "https://example.test/");
  f.state.top.complete(7, "https://example.test/");
  assert.deepEqual(await pending, { success: true, tabId: 7, url: "https://example.test/" });
  assert.deepEqual(f.state.groups, [{ tabIds: [7], groupId: undefined }]);
  assert.deepEqual(f.state.sessions.task.tabs, [7]);
  assert.equal(f.state.sessions.task.preset.name, "anti-ad");
});

// Resolves once pending settles or after ms, reporting which came first.
async function settlesWithin(pending, ms) {
  return Promise.race([
    pending.then(() => true),
    new Promise((resolve) => setTimeout(() => resolve(false), ms)),
  ]);
}

test("navigate loads a new tab only after the tab's own about:blank document", async (t) => {
  const url = "https://example.test/";
  const f = await fixture(t, { commit: false, blank: false });
  const pending = f.run("navigate", { url });
  await waitFor(() => f.state.tabs.has(7));
  assert.equal(await settlesWithin(pending, 150), false);
  // A navigation issued now could be replaced by the late about:blank load.
  assert.deepEqual(f.state.navigations, [], "the tab is still loading about:blank");
  f.state.top.before(7, "about:blank");
  f.state.top.commit(7, "about:blank");
  f.state.top.complete(7, "about:blank");
  await waitFor(() => f.state.navigations.length);
  assert.deepEqual(f.state.navigations, [{ tabId: 7, url }]);
  // The target load then moves to another content process; the tab reads
  // complete in between.
  f.state.top.before(7, url);
  f.state.top.abort(7, url);
  f.state.tabs.get(7).status = "complete";
  assert.equal(await settlesWithin(pending, 150), false, "the target has not committed");
  f.state.top.before(7, url);
  f.state.top.commit(7, url);
  assert.equal(await settlesWithin(pending, 150), false, "the target has not loaded");
  f.state.top.complete(7, url);
  assert.deepEqual(await pending, { success: true, tabId: 7, url });
});

test("navigate creates a tab only once Firefox has attached the navigation listeners", async (t) => {
  const url = "https://example.test/";
  const f = await fixture(t, { webNavigation: "manual" });
  const pending = f.run("navigate", { url });
  assert.equal(await settlesWithin(pending, 150), false);
  // Events of a tab created now would never reach the listeners.
  assert.equal(f.state.tabs.has(7), false, "no tab before the listeners are attached");
  f.state.loadWebNavigation();
  assert.deepEqual(await pending, { success: true, tabId: 7, url });
});

test("navigate ends without a new document when the response is downloaded", async (t) => {
  const url = "https://example.test/file.bin";
  const f = await fixture(t, { ...owned, commit: false });
  const pending = f.run("navigate", { url });
  await waitFor(() => f.state.navigations.length);
  f.state.top.before(5, url);
  // A process switch also aborts the load and reads complete; it starts again.
  f.state.top.abort(5, url);
  f.state.tabs.get(5).status = "complete";
  f.chrome.tabs.onUpdated.emit(5, { status: "complete" }, { ...f.state.tabs.get(5) });
  assert.equal(await settlesWithin(pending, 150), false, "an aborted load is not the end");
  f.state.top.before(5, url);
  // Firefox completes an attachment load without committing a document.
  f.state.top.complete(5, url);
  assert.deepEqual(await pending, { success: true, tabId: 5, url: "https://example.test/" });
});

for (const statusCode of [204, 205])
  test(`navigate ends on the current document when the response is ${statusCode}`, async (t) => {
    const url = `https://example.test/empty-${statusCode}`;
    const f = await fixture(t, { ...owned, commit: false });
    const pending = f.run("navigate", { url });
    await waitFor(() => f.state.navigations.length);
    f.state.top.before(5, url);
    f.state.top.noContent(5, url, statusCode);
    assert.deepEqual(await pending, { success: true, tabId: 5, url: "https://example.test/" });
  });

// Opening a URL that answers with a download or 204 leaves the new tab on
// about:blank; the tab stays in the session like any other task tab.
for (const { label, respond } of [
  { label: "a download", respond: (f, tabId, url) => f.state.top.complete(tabId, url) },
  { label: "a 204 response", respond: (f, tabId, url) => f.state.top.noContent(tabId, url) },
])
  for (const action of ["navigate", "window_new"])
    test(`${action} into a new tab that gets ${label} keeps the blank tab in the session`, async (t) => {
      const url = "https://example.test/file";
      const f = await fixture(t, { commit: false });
      const pending = f.run(action, { url, ...(action === "navigate" ? { newTab: true } : {}) });
      await waitFor(() => f.state.navigations.length);
      assert.deepEqual(f.state.navigations, [{ tabId: 7, url }]);
      f.state.top.before(7, url);
      respond(f, 7, url);
      assert.deepEqual(
        await pending,
        action === "navigate"
          ? { success: true, tabId: 7, url: "about:blank" }
          : { tabId: 7, windowId: 3 },
      );
      assert.deepEqual(f.state.removed, []);
      assert.deepEqual(f.state.sessions.task.tabs, [7]);
      const { tabs } = await f.run("list_tabs", {});
      assert.deepEqual(
        tabs.map((tab) => [tab.tabId, tab.url]),
        [[7, "about:blank"]],
      );
    });

// The request of a navigation, as webRequest reports it.
function request(f, tabId, url, extra = {}) {
  return f.chrome.webRequest.onBeforeRequest.emit({
    tabId,
    frameId: 0,
    requestId: "9",
    type: "main_frame",
    method: "GET",
    url,
    ...extra,
  });
}

test("navigate ends on the current document when a preset blocks it", async (t) => {
  const url = "https://tracker.test/landing";
  const f = await fixture(t, { ...owned, commit: false });
  const pending = f.run("navigate", { url, preset: "anti-ad" });
  await waitFor(() => f.state.navigations.length);
  f.state.top.before(5, url);
  assert.deepEqual(request(f, 5, url), [{ cancel: true }]);
  // Firefox keeps the tab's document and reports no error for the cancelled load.
  f.state.tabs.get(5).status = "complete";
  f.chrome.tabs.onUpdated.emit(5, { status: "complete" }, { ...f.state.tabs.get(5) });
  assert.deepEqual(await pending, { success: true, tabId: 5, url: "https://example.test/" });
});

test("a preset blocking the redirect target of a new tab ends its navigation", async (t) => {
  const url = "https://example.test/out";
  const f = await fixture(t, { commit: false });
  const pending = f.run("navigate", { url });
  await waitFor(() => f.state.navigations.length);
  f.state.top.before(7, url);
  assert.deepEqual(request(f, 7, url), [undefined]);
  f.chrome.webRequest.onBeforeRedirect.emit({
    tabId: 7,
    requestId: "9",
    type: "main_frame",
    url,
    redirectUrl: "https://tracker.test/ad",
  });
  assert.equal(await settlesWithin(pending, 50), false);
  assert.deepEqual(request(f, 7, "https://tracker.test/ad"), [{ cancel: true }]);
  assert.deepEqual(await pending, { success: true, tabId: 7, url: "about:blank" });
  assert.deepEqual(f.state.sessions.task.tabs, [7]);
});

test("a request the page starts itself does not end navigate", async (t) => {
  const url = "https://example.test/next";
  const f = await fixture(t, { ...owned, commit: false });
  const pending = f.run("navigate", { url, preset: "anti-ad" });
  await waitFor(() => f.state.navigations.length);
  f.state.top.before(5, url);
  // The old document navigates to a blocked address and to a 204 response.
  request(f, 5, "https://tracker.test/pixel", { requestId: "10" });
  f.chrome.webRequest.onHeadersReceived.emit({
    tabId: 5,
    frameId: 0,
    requestId: "11",
    type: "main_frame",
    url: "https://example.test/beacon",
    statusCode: 204,
  });
  assert.equal(await settlesWithin(pending, 150), false);
  f.state.top.commit(5, url);
  f.state.top.complete(5, url);
  assert.deepEqual(await pending, { success: true, tabId: 5, url });
});

test("a 200 response after a process switch still waits for the new document", async (t) => {
  const url = "https://other.test/";
  const f = await fixture(t, { ...owned, commit: false });
  const pending = f.run("navigate", { url });
  await waitFor(() => f.state.navigations.length);
  f.state.top.before(5, url);
  f.state.top.abort(5, url);
  f.chrome.webRequest.onHeadersReceived.emit({
    tabId: 5,
    frameId: 0,
    type: "main_frame",
    url,
    statusCode: 200,
  });
  assert.equal(await settlesWithin(pending, 150), false);
  f.state.top.before(5, url);
  f.state.top.commit(5, url);
  f.state.top.complete(5, url);
  assert.deepEqual(await pending, { success: true, tabId: 5, url });
});

test("a cancelled navigation wait reports outcome_unknown and what it saw", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const f = await fixture(t, {
    ...owned,
    commit: false,
    history: { back: "https://example.test/previous" },
  });
  for (const [action, args] of [
    ["navigate", { url: "https://example.test/next" }],
    ["history", { cmd: "back" }],
    ["history", { cmd: "forward" }],
  ]) {
    const abort = new AbortController();
    const pending = f.run(action, args, abort.signal);
    for (let i = 0; i < 20; i++) await setImmediate();
    abort.abort();
    await assert.rejects(pending, { code: "outcome_unknown" }, JSON.stringify([action, args]));
  }
  assert.match(warnings.mock.calls[0].arguments[0], /^navigation of tab 5 did not finish: /);
});

test("a cancelled wait for a new tab's about:blank load reports outcome_unknown", async (t) => {
  t.mock.method(console, "warn", () => {});
  const f = await fixture(t, { commit: false, blank: false });
  for (const action of ["navigate", "window_new"]) {
    const abort = new AbortController();
    const pending = f.run(action, { url: "https://example.test/" }, abort.signal);
    for (let i = 0; i < 20; i++) await setImmediate();
    abort.abort();
    await assert.rejects(pending, { code: "outcome_unknown" }, action);
  }
});

test("window_new loads its tab only after the window's about:blank document", async (t) => {
  const url = "https://example.test/";
  const f = await fixture(t, { commit: false, blank: false });
  const pending = f.run("window_new", { url });
  await waitFor(() => f.state.tabs.has(7));
  assert.equal(await settlesWithin(pending, 150), false);
  assert.deepEqual(f.state.navigations, []);
  f.state.top.before(7, "about:blank");
  f.state.top.commit(7, "about:blank");
  f.state.top.complete(7, "about:blank");
  await waitFor(() => f.state.navigations.length);
  assert.deepEqual(f.state.navigations, [{ tabId: 7, url }]);
  f.state.top.before(7, url);
  f.state.top.commit(7, url);
  f.state.top.complete(7, url);
  assert.deepEqual(await pending, { tabId: 7, windowId: 3 });
});

test("navigate ends on a tab status update when Firefox shows an error page", async (t) => {
  const url = "http://127.0.0.1:9/";
  const f = await fixture(t, { ...owned, commit: false });
  const pending = f.run("navigate", { url });
  await waitFor(() => f.state.navigations.length);
  // A refused connection commits the error page without onCompleted.
  const tab = f.state.tabs.get(5);
  tab.url = url;
  f.chrome.webNavigation.onCommitted.emit({ tabId: 5, frameId: 0, url });
  assert.equal(await settlesWithin(pending, 150), false);
  tab.status = "complete";
  f.chrome.tabs.onUpdated.emit(5, { status: "complete", url }, { ...tab });
  assert.deepEqual(await pending, { success: true, tabId: 5, url });
});

test("navigate to a fragment of the current page ends with the same-document update", async (t) => {
  const url = "https://example.test/#part";
  const f = await fixture(t, { ...owned, commit: false });
  const pending = f.run("navigate", { url });
  await waitFor(() => f.state.navigations.length);
  const tab = f.state.tabs.get(5);
  tab.url = url;
  tab.status = "complete";
  f.chrome.webNavigation.onReferenceFragmentUpdated.emit({ tabId: 5, frameId: 0, url });
  assert.deepEqual(await pending, { success: true, tabId: 5, url });
});

test("history back across sites waits for the restarted load", async (t) => {
  const previous = "https://other.test/";
  const f = await fixture(t, { ...owned, commit: false, history: { back: previous } });
  const pending = f.run("history", { cmd: "back" });
  await waitFor(() => f.state.navigations.length);
  f.state.top.before(5, previous);
  f.state.top.abort(5, previous);
  // Between the two loads the tab reads complete.
  f.state.tabs.get(5).status = "complete";
  assert.equal(await settlesWithin(pending, 150), false, "the entry has not committed");
  f.state.top.before(5, previous);
  f.state.top.commit(5, previous);
  f.state.top.complete(5, previous);
  assert.deepEqual(await pending, { success: true, url: previous });
});

test("history back follows the previous entry and reports a missing one", async (t) => {
  const f = await fixture(t, { ...owned, history: { back: "https://example.test/previous" } });
  assert.deepEqual(await f.run("history", { cmd: "back" }), {
    success: true,
    url: "https://example.test/previous",
  });
  await assert.rejects(f.run("history", { cmd: "forward" }), { code: "history_missing" });
  await assert.rejects(f.run("history", {}), { code: "unsupported" });
});

test("screenshot captures the page rectangle with tabs.captureTab", async (t) => {
  const rect = { x: 0, y: 120, width: 300, height: 3000 };
  const f = await fixture(t, { ...owned, page: async () => ({ ok: true, value: rect }) });
  assert.deepEqual(await f.run("screenshot", { fullPage: true, format: "jpeg", quality: 80 }), {
    data: "SU1BR0U=",
    format: "jpeg",
    mimeType: "image/jpeg",
  });
  const injections = f.state.executed.length;
  assert.deepEqual(await f.run("screenshot", {}), {
    data: "SU1BR0U=",
    format: "png",
    mimeType: "image/png",
  });
  assert.deepEqual(f.state.captures, [
    { tabId: 5, format: "jpeg", quality: 80, rect },
    { tabId: 5, format: "png" },
  ]);
  assert.equal(f.state.executed.length, injections, "the viewport needs no page measurement");
});

test("upload sends the file contents the daemon read", async (t) => {
  const received = [];
  const f = await fixture(t, {
    ...owned,
    page: async (op, args) => {
      received.push({ op, args });
      return { ok: true, value: { success: true, fileCount: args.files.length } };
    },
  });
  await assert.rejects(f.run("upload", { selector: "input", files: ["/etc/hosts"] }), {
    code: "invalid_args",
  });
  const file = { name: "a.txt", mimeType: "text/plain", data: "YQ==" };
  assert.deepEqual(await f.run("upload", { selector: "input", files: [file] }), {
    success: true,
    fileCount: 1,
  });
  assert.deepEqual(received, [{ op: "upload", args: { selector: "input", files: [file] } }]);
});

// Firefox rejects downloads.cancel for an erased or a completed download.
async function refuseCancel(id) {
  throw new Error(`Download ${id} is already complete`);
}

test("a download that disappears keeps download_missing when the cancel fails", async (t) => {
  const warnings = t.mock.method(console, "warn", () => {});
  const f = await fixture(t, { ...owned, downloadItems: () => [], cancel: refuseCancel });
  await assert.rejects(f.run("download", { url: "/file.txt" }), { code: "download_missing" });
  assert.deepEqual(f.state.downloads, [
    { url: "https://example.test/file.txt", saveAs: false, cookieStoreId: "firefox-default" },
  ]);
  assert.deepEqual(f.state.cancelled, [41]);
  assert.deepEqual(warnings.mock.calls[0].arguments, [
    "cancel download 41",
    "Download 41 is already complete",
  ]);
});

test("a download cancelled at the deadline keeps outcome_unknown when it completed", async (t) => {
  t.mock.method(console, "warn", () => {});
  const f = await fixture(t, {
    ...owned,
    downloadItems: (id) => [{ id, state: "in_progress" }],
    cancel: refuseCancel,
  });
  const abort = new AbortController();
  const pending = f.run("download", { url: "/file.txt" }, abort.signal);
  await waitFor(() => f.state.downloads.length);
  abort.abort();
  await assert.rejects(pending, { code: "outcome_unknown" });
  assert.deepEqual(f.state.cancelled, [41]);
});

test("network records webRequest events and returns a captured body", async (t) => {
  const f = await fixture(t);
  assert.deepEqual(await f.run("network", { cmd: "start" }), { recording: true, capacity: 500 });
  const request = f.chrome.webRequest.onBeforeRequest.listeners[0];
  assert.deepEqual(request.filter, { urls: ["<all_urls>"], tabId: 5 });
  request.fn({
    requestId: "r1",
    url: "https://example.test/api",
    method: "GET",
    type: "xmlhttprequest",
    tabId: 5,
  });
  f.chrome.webRequest.onHeadersReceived.emit({
    requestId: "r1",
    statusCode: 200,
    responseHeaders: [{ name: "Content-Type", value: "application/json; charset=utf-8" }],
  });
  const [filter] = f.state.filters;
  const payload = new TextEncoder().encode('{"ok":true}');
  filter.ondata({ data: payload.buffer });
  filter.onstop();
  f.chrome.webRequest.onCompleted.emit({ requestId: "r1", statusCode: 200 });
  assert.deepEqual(filter.written, [payload], "the page receives the body unchanged");
  assert.equal(filter.closed, true);
  assert.deepEqual(await f.run("network", { cmd: "detail", requestId: "r1" }), {
    requestId: "r1",
    url: "https://example.test/api",
    method: "GET",
    complete: true,
    status: 200,
    mimeType: "application/json",
    body: '{"ok":true}',
    base64Encoded: false,
  });
  assert.equal((await f.run("network", { cmd: "list", filter: "/api" })).requests.length, 1);
  assert.deepEqual(await f.run("network", { cmd: "stop" }), { recording: false });
  assert.equal(f.chrome.webRequest.onBeforeRequest.listeners.length, 0);
});

test("cookies cover every partition of the page URL and map Chrome's cookie fields", async (t) => {
  const partitioned = {
    name: "sid",
    value: "1",
    domain: ".example.test",
    path: "/",
    secure: true,
    httpOnly: true,
    session: false,
    expirationDate: 1900000000,
    sameSite: "no_restriction",
    storeId: "firefox-default",
    partitionKey: { topLevelSite: "https://news.test" },
  };
  const f = await fixture(t, { ...owned, cookies: [partitioned] });
  assert.deepEqual(await f.run("cookies", {}), {
    cookies: [
      {
        name: "sid",
        value: "1",
        domain: ".example.test",
        path: "/",
        expires: 1900000000,
        httpOnly: true,
        secure: true,
        session: false,
        sameSite: "None",
        partitionKey: { topLevelSite: "https://news.test" },
      },
    ],
  });
  assert.deepEqual(f.state.cookieQueries, [
    { url: "https://example.test/", storeId: "firefox-default", partitionKey: {} },
  ]);
  await f.run("cookies", { cmd: "set", data: { name: "a", value: "b", sameSite: "Lax" } });
  assert.deepEqual(f.state.cookieWrites, [
    {
      url: "https://example.test/",
      storeId: "firefox-default",
      name: "a",
      value: "b",
      sameSite: "lax",
    },
  ]);
  await assert.rejects(f.run("cookies", { cmd: "set", data: { name: "a", sameSite: "Loose" } }), {
    code: "invalid_args",
  });
  await f.run("cookies", { cmd: "clear" });
  assert.deepEqual(f.state.cookieRemovals, [
    {
      url: "https://example.test/",
      name: "sid",
      storeId: "firefox-default",
      partitionKey: { topLevelSite: "https://news.test" },
    },
  ]);
});

test("cookies and downloads use the cookie store of the tab's container", async (t) => {
  const f = await fixture(t, {
    sessions: { task: { tabs: [], borrowed: [5], current: 5, title: "task" } },
    tabs: [{ id: 5, url: "https://example.test/", cookieStoreId: "firefox-container-2" }],
  });
  await f.run("cookies", {});
  await f.run("cookies", { cmd: "set", data: { name: "a", value: "b" } });
  await f.run("download", { url: "/file.txt" });
  assert.deepEqual(f.state.cookieQueries, [
    { url: "https://example.test/", storeId: "firefox-container-2", partitionKey: {} },
  ]);
  assert.deepEqual(f.state.cookieWrites, [
    { url: "https://example.test/", storeId: "firefox-container-2", name: "a", value: "b" },
  ]);
  assert.deepEqual(f.state.downloads, [
    {
      url: "https://example.test/file.txt",
      saveAs: false,
      cookieStoreId: "firefox-container-2",
    },
  ]);
});

// Without site access Firefox dispatches no webRequest events, so network
// capture and extra headers would report success and do nothing.
test("screenshot, cookies, network start and emulate data need access to all websites", async (t) => {
  const f = await fixture(t, { ...owned, permissions: [] });
  const listeners = () =>
    Object.values(f.chrome.webRequest)
      .filter((target) => Array.isArray(target?.listeners))
      .reduce((count, target) => count + target.listeners.length, 0);
  const before = listeners();
  for (const { action, args } of [
    { action: "screenshot", args: {} },
    { action: "cookies", args: {} },
    { action: "network", args: { cmd: "start" } },
    { action: "emulate", args: { data: { "X-Test": "1" } } },
  ])
    await assert.rejects(f.run(action, args), {
      code: "restricted_tab",
      message: new RegExp(`^${action}: .*access all websites in about:addons$`),
    });
  assert.deepEqual(f.state.captures, []);
  assert.deepEqual(f.state.cookieQueries, []);
  assert.equal(listeners(), before);
  assert.equal(f.state.sessions.task.settings, undefined);
  assert.deepEqual(await f.run("network", { cmd: "list" }), { requests: [] });
});

// Firefox's rejection when no targeted document ran the script.
const missingHost = () => new Error("Missing host permission for the tab");
// Rejects the page.js calls for op while count lasts.
function rejectPageCalls(f, op, count, error = missingHost) {
  let left = count;
  f.state.reject = (api, details) =>
    api === "scripting.executeScript" && details.args?.[0] === op && left-- > 0
      ? error()
      : undefined;
}

test("a page action cut off by a navigation fails with outcome_unknown", async (t) => {
  const f = await fixture(t, {
    ...owned,
    page: async () => ({ ok: true, value: { success: true } }),
  });
  rejectPageCalls(f, "click", 1);
  await assert.rejects(f.run("click", { selector: "#go" }), {
    code: "outcome_unknown",
    message:
      "click: the page navigated during the command; observe before retrying (Missing host permission for the tab)",
  });
  // The document unloaded as the script reached it.
  f.state.page = async () => undefined;
  await assert.rejects(f.run("click", { selector: "#go" }), {
    code: "outcome_unknown",
    message: /^click: the page navigated during the command; .*page script returned no result/,
  });
});

test("a page Firefox protects or a withdrawn site access fails with restricted_tab", async (t) => {
  const f = await fixture(t);
  f.state.reject = (api) => (api === "scripting.executeScript" ? missingHost() : undefined);
  await assert.rejects(f.run("click", { selector: "#go" }), {
    code: "restricted_tab",
    message:
      "click: Firefox does not let extensions run scripts in this page (Missing host permission for the tab)",
  });
  f.state.permissions.delete("<all_urls>");
  await assert.rejects(f.run("click", { selector: "#go" }), {
    code: "restricted_tab",
    message: /^click: Firefox does not run extension scripts in this page .*about:addons$/,
  });
});

test("a selected frame replaced during a call fails with frame_unavailable", async (t) => {
  const frameId = 12884901889;
  const f = await fixture(t, {
    ...owned,
    page: async (op, _args, documentId) => ({
      ok: true,
      value: op === "frame" ? { frameId } : { documentId },
    }),
  });
  f.state.documents.set("doc-frame", { frameId });
  await f.run("frame", { selector: "iframe#pay" });
  rejectPageCalls(f, "get", 1, () => new Error("Missing host permission for the tab or frames"));
  await assert.rejects(f.run("get", { selector: "h1" }), {
    code: "frame_unavailable",
    message: /^get: the frame navigated or was removed; commands now use the main frame/,
  });
  assert.deepEqual(await f.run("get", { selector: "h1" }), { documentId: "doc-main" });
});

test("wait keeps polling while the page navigates", async (t) => {
  const answers = [true, false];
  const f = await fixture(t, {
    ...owned,
    page: async () => ({ ok: true, value: { matched: answers.shift() } }),
  });
  rejectPageCalls(f, "wait", 2);
  // A navigation is neither visible nor hidden.
  assert.deepEqual(await f.run("wait", { selector: ".spinner", state: "hidden" }), {
    success: true,
  });
  assert.deepEqual(answers, []);
});

test("wait for an expression keeps polling while the page navigates", async (t) => {
  const f = await fixture(t, { ...owned, permissions: ["<all_urls>", "userScripts"], evaluate: 1 });
  let navigating = 1;
  f.state.reject = (api) =>
    api === "userScripts.execute" && navigating-- > 0 ? missingHost() : undefined;
  assert.deepEqual(await f.run("wait", { expression: "window.ready" }), { success: true });
  assert.equal(f.state.userScripts.length, 1);
});

test("a closed tab fails with tab_missing, also once its session has dropped it", async (t) => {
  const f = await fixture(t);
  f.state.reject = (api) =>
    api === "scripting.executeScript" ? new Error("Invalid tab ID: 5") : undefined;
  await assert.rejects(f.run("click", { selector: "#go" }), {
    code: "tab_missing",
    message: "tab 5 was closed",
  });
  f.state.reject = (api) =>
    api === "tabs.captureTab" ? new Error("Invalid tab ID: 5") : undefined;
  await assert.rejects(f.run("screenshot", {}), { code: "tab_missing" });
  f.state.tabs.delete(5);
  await assert.rejects(f.run("get", { selector: "h1" }), {
    code: "tab_missing",
    message: "tab 5 was closed",
  });
});

test("a closed tab that its session has dropped fails with tab_missing, not tab_busy", async (t) => {
  const f = await fixture(t, {
    sessions: { task: { tabs: [], borrowed: [], title: "task" } },
    tabs: [],
  });
  for (const action of ["get", "switch_tab"])
    await assert.rejects(f.run(action, { tabId: 5, selector: "h1" }), {
      code: "tab_missing",
      message: "tab 5 was closed",
    });
});

test("close_tab continues in the session's previous task tab", async (t) => {
  const f = await fixture(t, {
    sessions: { task: { tabs: [4, 5], borrowed: [], current: 5, title: "task" } },
    tabs: [
      { id: 4, url: "https://example.test/a" },
      { id: 5, url: "https://example.test/b" },
    ],
  });
  assert.deepEqual(await f.run("close_tab", {}), { success: true, closed: true });
  assert.deepEqual(f.state.removed, [5]);
  await f.run("get", { selector: "h1" });
  assert.equal(f.state.executed.at(-1).target.tabId, 4);
});

const closing = { task: { tabs: [4, 5, 6], borrowed: [], current: 6, title: "task" } };
test("close_session counts a tab that is already closed as closed", async (t) => {
  const f = await fixture(t, {
    sessions: closing,
    tabs: [
      { id: 4, url: "https://example.test/a" },
      { id: 6, url: "https://example.test/c" },
    ],
  });
  assert.deepEqual(await f.run("close_session", {}), { success: true, closed: 3 });
  assert.deepEqual(f.state.removed, [4, 6]);
  assert.deepEqual(f.state.sessions, {});
});

test("close_session keeps the session when closing a tab fails", async (t) => {
  const f = await fixture(t, {
    sessions: closing,
    tabs: [{ id: 4, url: "https://example.test/a" }],
    reject: (api) => (api === "tabs.remove" ? new Error("tab is being dragged") : undefined),
  });
  await assert.rejects(f.run("close_session", {}), { message: "tab is being dragged" });
  assert.deepEqual(Object.keys(f.state.sessions), ["task"]);
});

test("Firefox validates batch step fields and reports tab lookup scope", async (t) => {
  const f = await fixture(t);
  for (const [step, message] of [
    [null, "batch step 2 of 2 must be an object with an action field"],
    [{ args: {} }, "batch step 2 of 2: action must be a non-empty string"],
  ]) {
    await assert.rejects(f.run("batch", { steps: [{ action: "read_page" }, step] }), {
      code: "invalid_args",
      message,
    });
  }
  for (const active of [false, true]) {
    await assert.rejects(f.run("find_tab", { url: "missing.example", active }), {
      code: "tab_missing",
      message: active ? "the active tab does not match" : "no matching tab in this session",
    });
  }
});

test("a failed batch step keeps its code and names its position", async (t) => {
  const f = await fixture(t, {
    ...owned,
    page: async (op) =>
      op === "get"
        ? { ok: false, code: "element_missing", message: "no element matches #x" }
        : { ok: true, value: { success: true } },
  });
  await assert.rejects(
    f.run("batch", {
      steps: [
        { action: "click", args: { selector: "#go" } },
        { action: "get", args: { selector: "#x" } },
        { action: "click", args: { selector: "#next" } },
      ],
    }),
    { code: "element_missing", message: "batch step 2 of 3 (get): no element matches #x" },
  );
  assert.equal(f.state.executed.filter((e) => e.args?.[0] === "click").length, 2);
});

test("get properties and storage commands are checked before page.js runs", async (t) => {
  const f = await fixture(t);
  for (const [action, args] of [
    ["get", { selector: "h1", property: "bogus" }],
    ["locate", { by: "css", value: "h1", property: "bogus" }],
    ["storage", { cmd: "drop" }],
  ])
    await assert.rejects(f.run(action, args), { code: "invalid_args" }, action);
  assert.deepEqual(f.state.executed, []);
});

test("evaluate results that cannot be returned fail with evaluation_failed", async (t) => {
  const f = await fixture(t, {
    ...owned,
    permissions: ["<all_urls>", "userScripts"],
    evaluate: 10n,
  });
  await assert.rejects(f.run("evaluate", { code: "10n" }), {
    code: "evaluation_failed",
    message: /^evaluate: the code ran, but its result cannot be returned \(.*BigInt/,
  });
  // wait reads only whether the value is truthy.
  assert.deepEqual(await f.run("wait", { expression: "10n" }), { success: true });
  f.state.reject = (api) =>
    api === "userScripts.execute"
      ? new Error("Script '<anonymous code>' result is non-structured-clonable data")
      : undefined;
  await assert.rejects(f.run("evaluate", { code: "document.body" }), {
    code: "evaluation_failed",
    message: /^evaluate: the code ran, but its result cannot be returned \(Script/,
  });
});

test("URLs, download filenames and cookies that Firefox cannot use fail with invalid_args", async (t) => {
  const f = await fixture(t);
  for (const [action, args] of [
    ["navigate", { url: "example.com" }],
    ["window_new", { url: "example.com" }],
    ["download", { url: "http://[" }],
  ])
    await assert.rejects(
      f.run(action, args),
      { code: "invalid_args", message: /is not a valid URL$/ },
      action,
    );
  await assert.rejects(f.run("download", { url: "/file.txt", filename: "/etc/passwd" }), {
    code: "invalid_args",
    message: "download filename: filename must not be an absolute path",
  });
  assert.deepEqual(f.state.downloads, []);
  f.state.reject = (api) =>
    api === "cookies.set"
      ? new Error('Permission denied to set cookie {"name":"a","domain":"other.test"}')
      : undefined;
  await assert.rejects(
    f.run("cookies", { cmd: "set", data: { name: "a", domain: "other.test" } }),
    {
      code: "invalid_args",
      message: /^cookies set: Permission denied to set cookie/,
    },
  );
});

test("Firefox wait idle tracks in-flight webRequest calls across batch steps and cleans up observer state", async (t) => {
  const f = await fixture(t, owned);
  await assert.rejects(f.run("wait", { idle: 20 }), { code: "invalid_args" });
  await assert.rejects(f.run("wait", { idle: true, state: "hidden" }), { code: "invalid_args" });

  let domSettled = false;
  let stoppedHandles = 0;
  f.state.page = (op, args) => {
    if (op === "get" && args.property === "title") {
      f.chrome.webRequest.onBeforeRequest.emit({
        requestId: "r-idle",
        tabId: 5,
        url: "https://example.test/api/items",
        method: "GET",
        type: "xmlhttprequest",
      });
      setTimeout(() => {
        f.chrome.webRequest.onCompleted.emit({
          requestId: "r-idle",
          tabId: 5,
          url: "https://example.test/api/items",
          statusCode: 200,
        });
        setTimeout(() => {
          domSettled = true;
        }, 30);
      }, 40);
      return { ok: true, value: { value: "Triggered" } };
    }
    if (op === "wait") return { ok: true, value: { matched: domSettled } };
    if (op === "stop_idle") {
      stoppedHandles++;
      return { ok: true, value: { stopped: true } };
    }
    return { ok: true, value: {} };
  };

  const startedAt = Date.now();
  const batchRes = await f.run("batch", {
    steps: [
      { action: "network", args: { cmd: "start" } },
      { action: "get", args: { property: "title" } },
      { action: "network", args: { cmd: "stop" } },
      { action: "wait", args: { idle: 60 } },
    ],
  });
  assert.equal(batchRes.results.length, 4);
  assert.ok(Date.now() - startedAt >= 100);
  assert.equal(stoppedHandles, 1);
});

test("Firefox batch wait idle follows tab switches inside the batch", async (t) => {
  const f = await fixture(t, {
    sessions: { task: { tabs: [5], borrowed: [], current: 5, title: "task" } },
    tabs: [
      { id: 5, url: "https://example.test/a" },
      { id: 6, url: "https://example.test/b" },
    ],
  });
  f.state.page = (op, args) => {
    if (op === "get" && args.property === "title") {
      f.chrome.webRequest.onBeforeRequest.emit({
        requestId: "r-6",
        tabId: 6,
        url: "https://example.test/api/b",
        method: "GET",
        type: "xmlhttprequest",
      });
      setTimeout(() => {
        f.chrome.webRequest.onCompleted.emit({
          requestId: "r-6",
          tabId: 6,
          url: "https://example.test/api/b",
          statusCode: 200,
        });
      }, 40);
      return { ok: true, value: { value: "Tab 6" } };
    }
    if (op === "wait") return { ok: true, value: { matched: true } };
    return { ok: true, value: {} };
  };
  const startedAt = Date.now();
  const out = await f.run("batch", {
    steps: [
      { action: "borrow_tab", args: { tabId: 6 } },
      { action: "get", args: { property: "title" } },
      { action: "wait", args: { idle: 60 } },
    ],
  });
  assert.equal(out.results.length, 3);
  assert.ok(Date.now() - startedAt >= 100);
});

test("Firefox wait respects args.timeoutMs and supports args.ms", async (t) => {
  const f = await fixture(t, {
    ...owned,
    page: async () => ({ ok: true, value: { matched: false } }),
  });

  const startedAt = Date.now();
  await assert.rejects(
    f.run("wait", { url: "*nomatch*", timeoutMs: 250 }, undefined, Date.now() + 5000),
    {
      code: "wait_timeout",
    },
  );
  assert.ok(Date.now() - startedAt < 1500);

  const delayStart = Date.now();
  assert.deepEqual(await f.run("wait", { ms: 60 }), { success: true });
  assert.ok(Date.now() - delayStart >= 50);

  await assert.rejects(f.run("wait", { ms: 60, text: "ready" }), { code: "invalid_args" });
  await assert.rejects(f.run("wait", { ms: 2000 }, undefined, Date.now() + 700), {
    code: "wait_timeout",
  });
});
