import assert from "node:assert/strict";
import { mock, test } from "node:test";
import { setImmediate } from "node:timers/promises";
import { build } from "esbuild";

// Loads activity.ts and state.ts as one fresh module instance with a fake
// chrome API. Session 'task' owns tab 7, so the layer follows that tab. Each
// paint records whether it hid the layer and whether a capture was running.
async function activity(t, name) {
  const makeEvent = () => {
    const listeners = [];
    return {
      addListener(fn) {
        listeners.push(fn);
      },
      fire(...args) {
        for (const fn of listeners) fn(...args);
      },
    };
  };
  const sessionWrites = [];
  const onUpdated = makeEvent();
  const originalChrome = globalThis.chrome;
  const originalFetch = globalThis.fetch;
  globalThis.chrome = {
    storage: {
      local: { get: async () => ({}) },
      session: {
        get: async () => ({ sessions: { task: { tabs: [7], borrowed: [], title: "task" } } }),
        set: async (payload) => {
          sessionWrites.push(payload);
        },
      },
      onChanged: makeEvent(),
    },
    i18n: { getUILanguage: () => "en" },
    runtime: { getURL: (path) => `chrome-extension://omw/${path}` },
    tabs: { onUpdated },
    alarms: { onAlarm: makeEvent(), create: async () => {} },
  };
  globalThis.fetch = async () => new Response(new Uint8Array([137, 80, 78, 71]));
  t.after(() => {
    globalThis.chrome = originalChrome;
    globalThis.fetch = originalFetch;
  });
  const result = await build({
    stdin: {
      contents:
        'export * from "./extension/src/activity.ts"; export { initSessions } from "./extension/src/state.ts";',
      resolveDir: process.cwd(),
      loader: "ts",
    },
    bundle: true,
    format: "esm",
    platform: "browser",
    write: false,
  });
  const module = await import(
    `data:text/javascript;base64,${Buffer.from(result.outputFiles[0].text).toString("base64")}#${name}`
  );
  const paints = [];
  const captures = { running: 0 };
  let painterReady = true;
  module.startActivity(async (tabId, state) => {
    if (!painterReady) return false;
    paints.push({ tabId, hidden: state.hidden === true, capturing: captures.running > 0 });
    return true;
  });
  await module.initSessions(async () => {});
  await flush();
  assert.equal(paints.length, 1, "the controlled tab gets the layer");
  // A capture that runs until the test ends it.
  const capture = () => {
    const done = Promise.withResolvers();
    const running = module.withoutLayer(7, async () => {
      captures.running++;
      await done.promise;
      captures.running--;
    });
    return { end: () => done.resolve(), running };
  };
  return {
    module,
    paints,
    capture,
    sessionWrites,
    onUpdated,
    setPainterReady: (ready) => {
      painterReady = ready;
    },
  };
}
// Lets the worker's promise chains run to completion.
async function flush() {
  for (let i = 0; i < 20; i++) await setImmediate();
}

test("the activity layer stays hidden while a capture runs past the settle time", async (t) => {
  mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => mock.timers.reset());
  const { module, paints, capture } = await activity(t, "settle");
  assert.equal(module.actionStarted(7, "click"), true);
  module.actionFinished(7);
  const screenshot = capture();
  await flush();
  // The layer repaints without the focus frame 600 ms after the action.
  mock.timers.tick(600);
  await flush();
  const during = paints.filter((paint) => paint.capturing);
  assert.equal(during.length, 1, JSON.stringify(paints));
  assert.equal(during[0].hidden, true, "the settle repaint keeps the layer hidden");
  screenshot.end();
  await screenshot.running;
  await flush();
  assert.deepEqual(paints.at(-1), { tabId: 7, hidden: false, capturing: false });
});

test("overlapping captures keep the layer hidden until the last one ends", async (t) => {
  const { paints, capture } = await activity(t, "overlap");
  const first = capture();
  const second = capture();
  await flush();
  const before = paints.length;
  first.end();
  await first.running;
  await flush();
  // The end of the first capture repaints the tab while the second still runs.
  const repaints = paints.slice(before);
  assert.deepEqual(repaints, [{ tabId: 7, hidden: true, capturing: true }]);
  second.end();
  await second.running;
  await flush();
  assert.deepEqual(paints.at(-1), { tabId: 7, hidden: false, capturing: false });
});

test("concurrent and consecutive non-element actions deduplicate unchanged paints and storage writes", async (t) => {
  mock.timers.enable({ apis: ["setTimeout", "Date"] });
  t.after(() => mock.timers.reset());
  const { module, paints, sessionWrites, onUpdated, setPainterReady } = await activity(t, "dedup");
  const basePaints = paints.length;
  const baseWrites = sessionWrites.length;

  for (let i = 0; i < 16; i++) {
    module.actionStarted(7, "evaluate");
  }
  await flush();
  assert.equal(paints.length - basePaints, 1, "16 concurrent evaluates emit one busy paint");
  assert.equal(sessionWrites.length - baseWrites, 1, "unchanged busy controls write once");

  for (let i = 0; i < 16; i++) {
    module.actionFinished(7);
  }
  // Consecutive action inside the 600 ms settle window keeps the same busy visual state.
  module.actionStarted(7, "read_page");
  await flush();
  assert.equal(paints.length - basePaints, 1, "consecutive read_page within settle skips repaint");
  assert.equal(sessionWrites.length - baseWrites, 1, "busy controls stay deduplicated");
  module.actionFinished(7);

  // A finished navigation clears cached state and repaints the new document.
  onUpdated.fire(7, { status: "complete" });
  await flush();
  assert.equal(paints.length - basePaints, 2, "tab navigation complete forces a fresh paint");

  // Unattached debugger paint (returns false) does not poison the cache.
  onUpdated.fire(7, { status: "complete" });
  setPainterReady(false);
  module.actionStarted(7, "evaluate");
  await flush();
  const afterUnattached = paints.length;
  setPainterReady(true);
  module.actionStarted(7, "evaluate");
  await flush();
  assert.equal(paints.length, afterUnattached + 1, "subsequent call paints once debugger attaches");
  module.actionFinished(7);
  module.actionFinished(7);
});
