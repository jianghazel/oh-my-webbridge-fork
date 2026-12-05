import {
  configurePreset,
  clearPreset,
  forgetPreset,
  presetConfig,
  presetCurrent,
  presetStatus,
} from "./presets.js";
import {
  attach,
  cause,
  clearRefs,
  closedTabId,
  countNodes,
  detach,
  detached,
  enablePageEvents,
  evaluate,
  nodeCommand,
  onNode,
  withObject,
  pageEventsDisabled,
  send,
  sendRoot,
  rawEventTabs,
} from "./cdp.js";
import { actionTarget, releaseLayer } from "./activity.js";
import type { Rect } from "./overlay.js";
import { feature, forgetObservations } from "./features.js";
import {
  forgetFrames,
  resetScope,
  runtimeDisabled,
  selectedScope,
  sessionEnded,
  topDocument,
} from "./frames.js";
import { snowflake } from "./id.js";
import { forget as forgetNetwork, network, watchNetworkIdle } from "./network.js";
import {
  batchSteps,
  fail,
  fault,
  nextPoll,
  pause,
  stringArg,
  validateWaitArgs,
  waitBudget,
  waitCheck,
  waitPause,
  type Args,
  type Budget,
  type Command,
  type JsonObject,
} from "./protocol.js";
import { releaseTabs } from "./release-tabs.js";
import { quadRect } from "./layer.js";
import { readChunk, readRange, visiblePageText } from "./page-read.js";
import { snapshot } from "./snapshot.js";
import {
  assertOwner,
  borrowTab,
  claim,
  closedTab,
  getSession,
  leaveTab,
  persist,
  release,
  tabURL,
  takePageClients,
  webTab,
  type Session,
} from "./state.js";

const streams = new Map<string, { tabId: number; session: string; handle: string }>();
// Task tabs whose current debugger session carries the session's emulation
// settings. Chrome drops the overrides with the debugger session, so forgetTab
// removes the tab, a restarted worker starts without any, and tabFor applies
// the settings again before the tab's next command.
const emulated = new Set<number>();
function forgetStreams(tabId: number): void {
  for (const [key, stream] of streams) if (stream.tabId === tabId) streams.delete(key);
}
// Drops what the worker keeps for a tab's debugger session: preset, streams,
// frame selection, network and console recordings, element references and the
// raw event subscription. Chrome reports a session it ends through
// chrome.debugger.onDetach, but not a detach the extension requests, so a
// released tab needs the same cleanup before another session uses it.
export function forgetTab(tabId: number): void {
  forgetPreset(tabId);
  forgetStreams(tabId);
  forgetFrames(tabId);
  forgetObservations(tabId);
  clearRefs(tabId);
  forgetNetwork(tabId);
  rawEventTabs.delete(tabId);
  emulated.delete(tabId);
}
// Chrome ended the tab's debugger session: the user cancelled the debugging
// bar, DevTools took the tab, or the tab closed. The worker forgets the tab's
// state, and a frame selection, or the pending report of a lost one, is
// reported to the next command, which attaches a new session.
export function debuggerDetached(tabId: number): void {
  const selected = !topDocument(tabId);
  forgetTab(tabId);
  if (selected) sessionEnded(tabId);
}
// Chrome rejects a detach once the tab is gone ("No tab with given id 5.") or
// the debugger is no longer attached ("Debugger is not attached to the tab
// with id: 5."). Neither leaves a debugger session to end; other failures
// propagate.
async function detachIfAttached(tabId: number, label: string): Promise<void> {
  try {
    await detach(tabId);
  } catch (error) {
    const reason = cause(error as Error);
    if (reason !== "tab" && reason !== "detached") throw error;
    detached(tabId);
    console.warn(`${label} tab ${tabId}: ${(error as Error).message}`);
  }
}

async function groupTaskTab(options: chrome.tabs.GroupOptions): Promise<number> {
  try {
    return await chrome.tabs.group(options);
  } catch (error) {
    const tabId = closedTabId(error as Error);
    if (tabId !== undefined) closedTab(tabId);
    fail("window_failed", `chrome.tabs.group: ${(error as Error).message}`);
  }
}
// Lets a step on a tab that has closed count as done; other failures propagate.
function unlessClosed(error: Error): void {
  if (closedTabId(error) === undefined && fault(error).code !== "tab_missing") throw error;
}
// Releases the tabs of page CDP clients after the daemon connection that serves
// them has closed, since the daemon can no longer send their cdp_detach. The
// sessions are removed before the first await, so clients of the next
// connection can attach to the same tabs.
export async function releasePageClients(): Promise<void> {
  const tabs = takePageClients().flatMap((s) => [...s.tabs, ...s.borrowed]);
  if (!tabs.length) return;
  for (const tabId of tabs) forgetTab(tabId);
  try {
    await Promise.all(tabs.map((tabId) => detachIfAttached(tabId, "release page CDP client")));
  } finally {
    await persist();
  }
}

// Whether the condition of a wait holds now. An element that goes away between
// the lookup and the visibility check is not visible, and a document that has
// no body yet does not contain the text.
async function waitCondition(tabId: number, args: Args): Promise<boolean> {
  if (args.selector) {
    try {
      if (!(await countNodes(tabId, args.selector))) return false;
      return await onNode<boolean>(
        tabId,
        args.selector,
        "function(){return !!this.getClientRects().length&&getComputedStyle(this).visibility!=='hidden'}",
      );
    } catch (error) {
      // A removed element whose @e reference has expired is hidden too; a wait
      // for it to show needs a new snapshot.
      const code = fault(error as Error).code;
      if (code === "element_missing" || (code === "stale_ref" && args.state === "hidden"))
        return false;
      throw error;
    }
  }
  if (args.expression) return !!(await evaluate(tabId, args.expression));
  if (args.load)
    return evaluate<boolean>(
      tabId,
      args.load === "load" ? "document.readyState==='complete'" : "document.readyState!=='loading'",
    );
  if (args.text)
    return evaluate<boolean>(
      tabId,
      `(document.body?.innerText??"").includes(${JSON.stringify(args.text)})`,
    );
  const pattern =
    "^" +
    (args.url ?? "")
      .split("*")
      .map((part) => part.replace(/[.*+?^${}()|[\]\\]/gu, "\\$&"))
      .join(".*") +
    "$";
  return new RegExp(pattern, "u").test(await evaluate<string>(tabId, "location.href"));
}
async function tabFor(
  name: string,
  s: Session,
  args: Args,
  budget: Budget,
): Promise<{ tabId: number; tab: chrome.tabs.Tab }> {
  const tabId = args.tabId ?? args.tab ?? s.current;
  if (!tabId) fail("no_tab", "navigate or find_tab before using a page action");
  // A closed tab has left its session already; its read fails with tab_missing.
  const tab = await chrome.tabs.get(tabId);
  assertOwner(name, tabId);
  if (!webTab(tab)) fail("restricted_tab", "only non-incognito HTTP(S) pages are supported");
  if (s.tabs.includes(tabId) && !emulated.has(tabId)) {
    if (s.settings) await feature("emulate", tabId, s.settings, budget);
    emulated.add(tabId);
  }
  return { tabId, tab };
}
function validURL(value: string | undefined): string {
  const url = new URL(stringArg(value, "url"));
  if (!["http:", "https:"].includes(url.protocol) && url.href !== "about:blank")
    fail("invalid_args", "url must use HTTP(S) or about:blank");
  return url.href;
}
// Resolves on the tab's next update, on a stopped load in its root session,
// after ms, or on cancellation. On a busy macOS host the worker's timers can
// lag by many seconds while another renderer spins; these events still arrive
// and end the wait.
function tabUpdate(
  tabId: number,
  ms: number,
  signal: AbortSignal,
): { next: Promise<void>; stop: () => void } {
  let stop = (): void => {};
  const next = new Promise<void>((resolve) => {
    const updated = (id: number): void => {
      if (id === tabId) stop();
    };
    const stopped = (source: chrome.debugger.DebuggerSession, method: string): void => {
      if (
        source.tabId === tabId &&
        !source.sessionId &&
        (method === "Page.frameStoppedLoading" || method === "Page.navigatedWithinDocument")
      )
        stop();
    };
    const timer = setTimeout(() => stop(), ms);
    stop = (): void => {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(updated);
      chrome.debugger.onEvent.removeListener(stopped);
      signal.removeEventListener("abort", stop);
      resolve();
    };
    chrome.tabs.onUpdated.addListener(updated);
    chrome.debugger.onEvent.addListener(stopped);
    signal.addEventListener("abort", stop, { once: true });
  });
  return { next, stop };
}
type Navigation = {
  sameDocument: boolean;
  targetUrl: string;
  seen: (tab?: chrome.tabs.Tab) => void;
  started: () => boolean;
  stop: () => void;
};
// Navigates a tab and records once Chrome reports the navigation started: the
// tabs.update result carries it as the pending URL, and the root session as
// Page.frameStartedNavigating. Listening starts before the update, so a
// navigation that ends at once is still seen.
async function navigateTo(tabId: number, url: string, sameDocument = false): Promise<Navigation> {
  // Without Page events the wait still ends on tab state, read on each tab
  // update and poll.
  await enablePageEvents(tabId).catch((error: Error) =>
    console.warn(`page events for tab ${tabId}`, error.message),
  );
  let started = false;
  const seen = (tab?: chrome.tabs.Tab): void => {
    if (sameDocument ? tab?.url === url : tab?.pendingUrl || tab?.status === "loading")
      started = true;
  };
  const updated = (id: number, _change: object, tab: chrome.tabs.Tab): void => {
    if (id === tabId) seen(tab);
  };
  const navigating = (
    source: chrome.debugger.DebuggerSession,
    method: string,
    params?: { url?: unknown },
  ): void => {
    if (
      source.tabId === tabId &&
      !source.sessionId &&
      (method === "Page.frameStartedNavigating" || method === "Page.navigatedWithinDocument") &&
      params?.url === url
    )
      started = true;
  };
  const stop = (): void => {
    chrome.tabs.onUpdated.removeListener(updated);
    chrome.debugger.onEvent.removeListener(navigating);
  };
  chrome.tabs.onUpdated.addListener(updated);
  chrome.debugger.onEvent.addListener(navigating);
  try {
    seen(await chrome.tabs.update(tabId, { url }));
  } catch (error) {
    stop();
    throw error;
  }
  return { sameDocument, targetUrl: url, seen, started: () => started, stop };
}
// A navigation ends when the tab is complete with no pending URL, once Chrome
// has reported it started or the tab shows a page other than about:blank. A
// download or a 204 No Content response ends it without a new document, so a
// new tab stays on about:blank. Chrome then sends no tab update; the main
// frame's Page.frameStoppedLoading wakes the wait, and the tab state read
// after it is final.
async function waitReady(tabId: number, budget: Budget, navigation?: Navigation): Promise<void> {
  for (;;) {
    budget.check();
    // Listen before reading so an update between the two is not missed.
    const update = tabUpdate(tabId, 50, budget.signal);
    try {
      const tab = await chrome.tabs.get(tabId);
      navigation?.seen(tab);
      if (
        tab.status === "complete" &&
        !tab.pendingUrl &&
        (!navigation ||
          navigation.started() ||
          (navigation.sameDocument
            ? tab.url === navigation.targetUrl
            : !!tab.url && tab.url !== "about:blank"))
      )
        break;
      await update.next;
    } finally {
      update.stop();
    }
  }
  if (navigation?.sameDocument) {
    await evaluate(tabId, "new Promise(resolve => setTimeout(resolve, 0))").catch(() => {});
  }
}
async function point(
  tabId: number,
  selector: string,
  action: string,
  budget: Budget,
): Promise<{ x: number; y: number }> {
  await sendRoot(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
  try {
    // An element without a box has no point to act on; at a covered element's
    // center another element would receive the input. Transient reflows or
    // transitions in SPAs can briefly cover a target, so retry within a short
    // bounded window before failing.
    const reachFn = `async function(){
      const before=this.getBoundingClientRect();
      this.scrollIntoView({block:'nearest',inline:'nearest',behavior:'instant'});
      const after=this.getBoundingClientRect();
      if(before.x!==after.x||before.y!==after.y)
        await new Promise(resolve=>requestAnimationFrame(()=>requestAnimationFrame(resolve)));
      const r=this.getBoundingClientRect();
      const cx=(Math.max(0,r.left)+Math.min(r.right,innerWidth))/2;
      const cy=(Math.max(0,r.top)+Math.min(r.bottom,innerHeight))/2;
      const hit=this.getRootNode().elementFromPoint?.(cx,cy) ?? document.elementFromPoint(cx,cy);
      if(!r.width||!r.height) return 'hidden';
      if(!hit||!(hit===this||this.contains(hit))) return 'covered';
      return true;
    }`;
    let reach: "hidden" | "covered" | true = "covered";
    let quad: number[] | undefined;
    for (let attempt = 0; attempt <= 6; attempt++) {
      budget.check();
      const step = await withObject(tabId, selector, async ({ send: sendNode, callFunction }) => {
        const state = await callFunction<"hidden" | "covered" | true>(reachFn);
        if (state !== true) return { state, quad: undefined };
        const result = await sendNode<{ quads: number[][] }>("DOM.getContentQuads");
        return { state, quad: result.quads[0] };
      });
      reach = step.state;
      quad = step.quad;
      if (reach !== "covered") break;
      if (attempt === 6 || budget.deadline - Date.now() <= 50) break;
      await pause(50, budget.signal);
    }
    if (reach === "hidden") fail("element_hidden", "element is hidden: it has no box");
    if (reach === "covered") fail("element_action_failed", "element is covered by another element");
    if (!quad || quad.length !== 8) fail("element_hidden", "element has no content quad");
    const target = quadRect(tabId, quad);
    if (target) actionTarget(tabId, target, action);
    return {
      x: (quad[0]! + quad[2]! + quad[4]! + quad[6]!) / 4,
      y: (quad[1]! + quad[3]! + quad[5]! + quad[7]!) / 4,
    };
  } finally {
    await sendRoot(tabId, "Emulation.setFocusEmulationEnabled", { enabled: false });
  }
}
async function mouse(
  tabId: number,
  type: string,
  p: { x: number; y: number },
  button = "left",
  buttons?: number,
): Promise<void> {
  await send(tabId, "Input.dispatchMouseEvent", {
    type,
    ...p,
    button,
    ...(buttons === undefined ? {} : { buttons }),
    clickCount: type === "mouseMoved" ? 0 : 1,
  });
}

// Runs a command. chrome.tabs and chrome.debugger name a closed tab in the
// errors they report, also from presets.ts; the command fails with tab_missing.
export async function execute(command: Command, budget: Budget): Promise<object> {
  try {
    return await run(command, budget);
  } catch (error) {
    const tabId = closedTabId(error as Error);
    if (tabId !== undefined) closedTab(tabId);
    throw error;
  }
}
async function run(command: Command, budget: Budget): Promise<object> {
  budget.check();
  const { action, session: name } = command;
  const args = command.args ?? {};
  if (action === "batch") {
    const steps = batchSteps(args.steps);
    const hasIdleWait = steps.some(
      (step) => step.action === "wait" && step.args?.idle !== undefined,
    );
    const batchIdles = new Map<string, Awaited<ReturnType<typeof watchNetworkIdle>>>();
    const watchCurrentTab = async (): Promise<void> => {
      if (!hasIdleWait) return;
      const s = await getSession(name);
      if (s.current === undefined) return;
      const sessionId = selectedScope(s.current)?.sessionId ?? "";
      const key = `${s.current}:${sessionId}`;
      if (!batchIdles.has(key)) batchIdles.set(key, await watchNetworkIdle(s.current));
    };
    const results: object[] = [];
    const count = steps.length;
    try {
      for (const [index, step] of steps.entries()) {
        // A failed step keeps its code; the message says which step it was, so
        // the steps before it completed.
        try {
          budget.check();
          await watchCurrentTab();
          results.push(await execute({ ...command, action: step.action, args: step.args }, budget));
        } catch (error) {
          const { code, message } = fault(error as Error);
          fail(code, `batch step ${index + 1} of ${count} (${step.action}): ${message}`);
        }
      }
      return { results };
    } finally {
      for (const watcher of batchIdles.values()) await watcher.stop();
    }
  }
  if (action === "locate") {
    if (
      ![
        "get",
        "is",
        "click",
        "dblclick",
        "fill",
        "check",
        "uncheck",
        "focus",
        "hover",
        "scroll",
        "key_type",
      ].includes(args.cmd ?? "get")
    )
      fail("invalid_args", "locate cmd must be an element action");
    const by = args.by ?? "css";
    let selector =
      by === "role"
        ? `role=${stringArg(args.value, "value")}${args.name ? `[name=${JSON.stringify(args.name)}]` : ""}`
        : `${by}=${stringArg(args.value, "value")}`;
    if (args.nth !== undefined) {
      if (!Number.isInteger(args.nth)) fail("invalid_args", "nth must be an integer");
      selector += ` >>nth=${args.nth}`;
    }
    return execute(
      {
        ...command,
        action: args.cmd ?? "get",
        args: { ...args, selector, value: args.text, property: args.property ?? "text" },
      },
      budget,
    );
  }
  if (action === "list_targets")
    return (await chrome.tabs.query({}))
      .filter(webTab)
      .map((tab) => ({ tabId: tab.id, url: tabURL(tab), title: tab.title }));
  const s = await getSession(name);
  budget.check();
  if (action === "preset") {
    if (args.cmd !== undefined && args.cmd !== "status")
      fail("invalid_args", "preset cmd must be status or omitted");
    if (args.cmd === "status")
      return s.current ? presetStatus(s.current) : { config: s.preset ?? presetConfig() };
    const config = presetConfig(args, s.preset);
    for (const tabId of s.tabs) {
      budget.check();
      await attach(tabId);
      const tab = await chrome.tabs.get(tabId);
      budget.check();
      await configurePreset(tabId, config, tab.url ?? "about:blank");
    }
    budget.check();
    s.preset = config;
    await persist();
    return {
      config,
      tabs: s.tabs.map((tabId) => ({ tabId, ...presetStatus(tabId) })),
      appliesOn: "immediate; environment on next navigation",
      borrowedTabsExcluded: true,
    };
  }
  if (action === "switch_tab") {
    const tabId = args.tabId;
    if (!tabId) fail("invalid_args", "tabId required");
    const tab = await chrome.tabs.get(tabId);
    assertOwner(name, tabId);
    if (tab.discarded) {
      await chrome.tabs.reload(tabId);
      await waitReady(tabId, budget);
    }
    s.current = tabId;
    await persist();
    return { tabId, revived: !!tab.discarded };
  }
  if (action === "window_new") {
    if (s.tabs.length + s.borrowed.length >= 32) fail("busy", "32 tabs per session maximum");
    const url = validURL(args.url ?? "about:blank");
    const config = presetConfig(args, s.preset);
    const window = await chrome.windows
      .create({
        url: "about:blank",
        focused: false,
        type: "normal",
      })
      .catch((error: Error) => {
        fail("window_failed", `chrome.windows.create: ${error.message}`);
      });
    const tabId = window?.tabs?.[0]?.id;
    if (!tabId || window?.id === undefined) fail("window_failed", "new window has no tab or ID");
    try {
      budget.check();
      claim(name, s, tabId, false);
      // A restarted worker releases debugger sessions only on persisted tabs.
      await persist();
      budget.check();
      await attach(tabId);
      await configurePreset(tabId, config, url);
      if (s.settings) await feature("emulate", tabId, s.settings, budget);
      emulated.add(tabId);
      budget.check();
      const navigation = await navigateTo(tabId, url);
      try {
        // Session settings change only once the request has started navigating.
        s.preset = config;
        await waitReady(tabId, budget, navigation);
      } finally {
        navigation.stop();
      }
      s.group = await groupTaskTab({ tabIds: [tabId], createProperties: { windowId: window.id } });
      await chrome.tabGroups.update(s.group, { title: s.title, collapsed: true });
      await persist();
      await waitReady(tabId, budget);
      return { tabId, windowId: window?.id };
    } catch (error) {
      await chrome.tabs
        .remove(tabId)
        .catch((cause: Error) => console.warn("clean up new window", cause.message));
      throw error;
    }
  }
  if (action === "navigate") {
    const url = validURL(args.url ?? "about:blank");
    const config = presetConfig(args, s.preset);
    let tabId: number;
    let navigation: Navigation | undefined;
    if (args.newTab || !s.current) {
      if (s.tabs.length + s.borrowed.length >= 32) fail("busy", "32 tabs per session maximum");
      const groupId = s.group;
      const targetWindow =
        groupId === undefined
          ? chrome.windows.getLastFocused({ windowTypes: ["normal"] }).then((window) => window?.id)
          : chrome.tabGroups.get(groupId).then((group) => group.windowId);
      const windowId = await targetWindow.catch((error: Error) => {
        const operation =
          groupId === undefined
            ? "chrome.windows.getLastFocused (normal windows)"
            : "chrome.tabGroups.get";
        fail("window_failed", `${operation}: ${error.message}`);
      });
      if (windowId === undefined) fail("window_failed", "no normal Chrome window for a task tab");
      budget.check();
      const tab = await chrome.tabs
        .create({
          url: "about:blank",
          active: false,
          windowId,
        })
        .catch((error: Error) => {
          fail("window_failed", `chrome.tabs.create: ${error.message}`);
        });
      tabId = tab.id!;
      try {
        budget.check();
        claim(name, s, tabId, false);
        await persist();
        budget.check();
        // Establish the controller before the background tab can be frozen.
        await attach(tabId);
        await configurePreset(tabId, config, url);
        if (s.settings) await feature("emulate", tabId, s.settings, budget);
        emulated.add(tabId);
        budget.check();
        const opened = await navigateTo(tabId, url);
        try {
          s.preset = config;
          // A newly loading page must not enter an already collapsed group: Chrome
          // can defer its first renderer/navigation while the group is collapsed.
          await waitReady(tabId, budget, opened);
        } finally {
          opened.stop();
        }
        s.group = await groupTaskTab({
          tabIds: [tabId],
          ...(groupId === undefined ? { createProperties: { windowId } } : { groupId }),
        });
        s.title = args.group_title ?? s.title;
        await chrome.tabGroups.update(s.group, { title: s.title, collapsed: true });
      } catch (error) {
        await chrome.tabs
          .remove(tabId)
          .catch((cause: Error) => console.warn("clean up new navigation", cause.message));
        throw error;
      }
    } else {
      const target = await tabFor(name, s, args, budget);
      tabId = target.tabId;
      const beforeUrl = target.tab.url;
      const sameDocument =
        !!beforeUrl && beforeUrl !== url && beforeUrl.split("#")[0] === url.split("#")[0];
      const owned = s.tabs.includes(tabId);
      if (owned) {
        await attach(tabId);
        budget.check();
        if (!presetCurrent(tabId, config)) await configurePreset(tabId, config, url);
      } else if (args.preset || args.zen || args.environment !== undefined) {
        fail("borrowed_tab", "presets apply only to task-owned tabs; open a new task tab");
      }
      if (!sameDocument) {
        clearRefs(tabId);
        resetScope(tabId);
      }
      budget.check();
      navigation = await navigateTo(tabId, url, sameDocument);
      if (owned) s.preset = config;
    }
    try {
      budget.check();
      await persist();
      // A new tab has finished its navigation above; this waits for it to settle.
      await waitReady(tabId, budget, navigation);
    } finally {
      navigation?.stop();
    }
    return { success: true, tabId, url: (await chrome.tabs.get(tabId)).url };
  }
  if (action === "borrow_tab") return await borrowTab(name, s, args, "chrome", budget);
  if (action === "find_tab") {
    const query = stringArg(args.url, "url");
    const tabs = await chrome.tabs.query(
      args.active ? { active: true, lastFocusedWindow: true } : {},
    );
    const match = tabs.find((tab) => {
      if (
        !tab.id ||
        !webTab(tab) ||
        (!args.active && !s.tabs.includes(tab.id) && !s.borrowed.includes(tab.id))
      )
        return false;
      const url = tabURL(tab);
      return url === query || new URL(url).hostname === query;
    });
    if (!match?.id)
      fail(
        "tab_missing",
        args.active ? "the active tab does not match" : "no matching tab in this session",
      );
    claim(name, s, match.id, !s.tabs.includes(match.id));
    await persist();
    return {
      success: true,
      tabId: match.id,
      url: tabURL(match),
      borrowed: s.borrowed.includes(match.id),
    };
  }
  if (action === "cdp_attach") {
    const tabId = args.tabId;
    const previous = { borrowed: [...s.borrowed], current: s.current };
    let claimed = false;
    try {
      if (!tabId || !webTab(await chrome.tabs.get(tabId)))
        fail("restricted_tab", "normal HTTP(S) tab required");
      claim(name, s, tabId, true);
      claimed = true;
      await attach(tabId);
      // The daemon sends no cdp_detach for an attach that outlives the request
      // deadline or the daemon connection, so that attach must not keep the tab.
      budget.check();
    } catch (error) {
      s.borrowed = previous.borrowed;
      s.current = previous.current;
      // An unclaimed tab may belong to another session and stays attached.
      if (claimed && tabId) {
        await detach(tabId).catch((cause: Error) =>
          console.error(`detach tab ${tabId} after an unfinished page CDP attach`, cause.message),
        );
        forgetTab(tabId);
      }
      // Each page CDP connection has its own session, so a failed attach leaves none.
      if (!s.tabs.length && !s.borrowed.length) await release(name);
      else await persist();
      throw error;
    }
    await persist();
    rawEventTabs.add(tabId);
    return { attached: true };
  }
  if (action === "cdp_detach") {
    // A closed tab has already left the session through tabs.onRemoved; the
    // session still ends once it holds no other tab.
    const tabId = args.tabId ?? args.tab ?? s.current;
    if (tabId && (s.tabs.includes(tabId) || s.borrowed.includes(tabId))) {
      await clearPreset(tabId);
      // Chrome answers Page.close before it removes the tab, so the tab can
      // close while the client's disconnect is handled here.
      await detachIfAttached(tabId, "end page CDP client");
      forgetTab(tabId);
      leaveTab(s, tabId);
      s.tabs = s.tabs.filter((id) => id !== tabId);
      s.borrowed = s.borrowed.filter((id) => id !== tabId);
      if (!s.tabs.length) s.group = undefined;
    }
    if (s.tabs.length || s.borrowed.length) await persist();
    else await release(name);
    return { detached: true };
  }
  if (action === "list_tabs") {
    const tabs = (await chrome.tabs.query({})).filter(
      (t) => t.id && (s.tabs.includes(t.id) || s.borrowed.includes(t.id)),
    );
    return {
      success: true,
      tabs: tabs.map((t) => ({
        tabId: t.id,
        url: t.url,
        title: t.title,
        active: t.active,
        borrowed: s.borrowed.includes(t.id!),
        groupTitle: s.title,
      })),
    };
  }
  if (action === "release_tabs") {
    return await releaseTabs(
      s,
      args,
      budget,
      async (id, check) => {
        await clearPreset(id);
        check();
        await releaseLayer(id);
        check();
        await detachIfAttached(id, "release tab");
        check();
        forgetTab(id);
      },
      closedTabId,
    );
  }
  if (action === "close_session") {
    const owned = [...s.tabs];
    // A tab that closed meanwhile, before tabs.onRemoved reached the session,
    // counts as closed. Another failure keeps the session, so that
    // close_session can run again for the tabs that remain.
    for (const [key, stream] of streams)
      if (stream.session === name) {
        streams.delete(key);
        await sendRoot(stream.tabId, "IO.close", { handle: stream.handle }).catch(unlessClosed);
      }
    for (const tabId of owned) {
      budget.check();
      await chrome.tabs.remove(tabId).catch(unlessClosed);
    }
    for (const tabId of s.borrowed) {
      await releaseLayer(tabId);
      await detachIfAttached(tabId, "release borrowed");
      forgetTab(tabId);
    }
    await release(name);
    return { success: true, closed: owned.length };
  }
  if (action === "artifact_read" || action === "artifact_close") {
    const handle = stringArg(args.handle, "handle");
    const stream = streams.get(handle);
    if (!stream || stream.session !== name)
      fail("invalid_args", "stream belongs to another session or is closed");
    assertOwner(name, stream.tabId);
    if (action === "artifact_close") {
      await sendRoot(stream.tabId, "IO.close", { handle: stream.handle });
      streams.delete(handle);
      return { closed: true };
    }
    return sendRoot(stream.tabId, "IO.read", { handle: stream.handle, size: 65536 });
  }
  const { tabId, tab } = await tabFor(name, s, args, budget);
  const extra = await feature(action, tabId, args, budget);
  if (extra !== undefined) {
    if (action === "emulate") {
      const previous = s.settings;
      const keys = [
        "width",
        "height",
        "deviceScaleFactor",
        "mobile",
        "colorScheme",
        "latitude",
        "longitude",
        "offline",
        "data",
      ] as const;
      const settings = Object.fromEntries(
        keys.filter((key) => args[key] !== undefined).map((key) => [key, args[key]]),
      ) as Args;
      s.settings = { ...previous, ...settings };
      try {
        await persist();
      } catch (error) {
        s.settings = previous;
        throw error;
      }
    }
    return extra;
  }
  switch (action) {
    case "close_tab": {
      if (!s.tabs.includes(tabId))
        fail("borrowed_tab", "borrowed tabs are never closed; use close_session to release");
      leaveTab(s, tabId);
      await chrome.tabs.remove(tabId);
      return { success: true, closed: true };
    }
    case "cdp": {
      const method = stringArg(args.method, "method");
      const result = await sendRoot(tabId, method, args.params, args.sessionId);
      if (method === "Page.disable" && !args.sessionId) pageEventsDisabled(tabId);
      if (method === "Runtime.disable") runtimeDisabled(tabId, args.sessionId);
      return result;
    }
    case "evaluate":
      return {
        type: "value",
        value: await evaluate(tabId, stringArg(args.code, "code"), args.contextId),
      };
    case "snapshot":
      return {
        url: tab.url,
        title: tab.title,
        ...(await snapshot(tabId, args)),
      };
    case "read_page": {
      const [offset, size] = readRange(args);
      return evaluate(
        tabId,
        `({url:location.href,title:document.title,...(${readChunk.toString()})((${visiblePageText.toString()})(document.body),${offset},${size})})`,
      );
    }
    case "find": {
      const query = stringArg(args.query, "query").toLocaleLowerCase();
      const snap = await snapshot(tabId, args, true);
      return {
        matches: snap.tree
          .split("\n")
          .filter((line) => line.toLocaleLowerCase().includes(query))
          .slice(0, 100),
        truncated: snap.truncated,
      };
    }
    case "click":
    case "dblclick":
    case "mouse_click": {
      const p = args.selector
        ? await point(tabId, args.selector, action, budget)
        : { x: args.x!, y: args.y! };
      if (!Number.isFinite(p.x) || !Number.isFinite(p.y))
        fail("invalid_args", "selector or finite x/y coordinates required");
      budget.check();
      await mouse(tabId, "mousePressed", p, args.button);
      await mouse(tabId, "mouseReleased", p, args.button);
      if (action === "dblclick") {
        await send(tabId, "Input.dispatchMouseEvent", {
          type: "mousePressed",
          ...p,
          button: args.button ?? "left",
          clickCount: 2,
        });
        await send(tabId, "Input.dispatchMouseEvent", {
          type: "mouseReleased",
          ...p,
          button: args.button ?? "left",
          clickCount: 2,
        });
      }
      return { success: true };
    }
    case "hover": {
      const p = await point(tabId, stringArg(args.selector, "selector"), action, budget);
      budget.check();
      await mouse(tabId, "mouseMoved", p, "none");
      return { success: true };
    }
    case "fill": {
      const selector = stringArg(args.selector, "selector");
      if (typeof args.value !== "string") fail("invalid_args", "value must be a string");
      const rect = await onNode<Rect | boolean>(
        tabId,
        selector,
        `function(){this.focus();if(this.isContentEditable){const r=document.createRange();r.selectNodeContents(this);const s=getSelection();s.removeAllRanges();s.addRange(r);}else if(typeof this.select==='function'){this.select();}else{throw Error('element is not editable');}const b=this.getBoundingClientRect();return {x:b.left,y:b.top,width:b.width,height:b.height};}`,
      );
      if (typeof rect === "object" && rect !== null && "x" in rect && topDocument(tabId))
        actionTarget(tabId, rect, "fill");
      budget.check();
      // Chrome emits trusted beforeinput/input; no synthetic JS value setter is needed.
      if (args.value === "") {
        await send(tabId, "Input.dispatchKeyEvent", {
          type: "keyDown",
          key: "Backspace",
          code: "Backspace",
          windowsVirtualKeyCode: 8,
        });
        await send(tabId, "Input.dispatchKeyEvent", {
          type: "keyUp",
          key: "Backspace",
          code: "Backspace",
          windowsVirtualKeyCode: 8,
        });
      } else await send(tabId, "Input.insertText", { text: args.value });
      return { success: true };
    }
    case "key_type": {
      if (args.selector) await nodeCommand(tabId, args.selector, "DOM.focus");
      await send(tabId, "Input.insertText", { text: stringArg(args.text, "text") });
      return { success: true };
    }
    case "send_keys": {
      const key = stringArg(args.keys ?? args.key, "keys");
      const parts = key.split("+");
      const name = parts.at(-1)!;
      const modifiers = parts
        .slice(0, -1)
        .reduce((mask, part) => mask | ({ Alt: 1, Control: 2, Meta: 4, Shift: 8 }[part] ?? 0), 0);
      const codes: Record<string, number> = {
        Enter: 13,
        Tab: 9,
        Escape: 27,
        Backspace: 8,
        Delete: 46,
        ArrowLeft: 37,
        ArrowUp: 38,
        ArrowRight: 39,
        ArrowDown: 40,
        Home: 36,
        End: 35,
        PageUp: 33,
        PageDown: 34,
        Space: 32,
      };
      const vk = codes[name] ?? (name.length === 1 ? name.toUpperCase().charCodeAt(0) : 0);
      if (!vk)
        fail(
          "invalid_args",
          "unsupported key name; use cdp Input.dispatchKeyEvent for advanced keys",
        );
      const params: JsonObject = {
        key: name === "Space" ? " " : name,
        windowsVirtualKeyCode: vk,
        modifiers,
      };
      await send(tabId, "Input.dispatchKeyEvent", {
        type: "keyDown",
        ...params,
        ...(name === "Enter" ? { text: "\r" } : {}),
      });
      await send(tabId, "Input.dispatchKeyEvent", { type: "keyUp", ...params });
      return { success: true };
    }
    case "scroll": {
      if (args.selector)
        return onNode(
          tabId,
          args.selector,
          "function(){this.scrollIntoView({block:'center',behavior:'instant'});return {success:true};}",
        );
      const amount = args.amount ?? 600;
      if (!Number.isFinite(amount) || amount < 0 || amount > 100000)
        fail("invalid_args", "amount must be 0–100000");
      const direction = args.direction ?? "down";
      await send(tabId, "Input.dispatchMouseEvent", {
        type: "mouseWheel",
        x: args.x ?? 200,
        y: args.y ?? 200,
        deltaX: direction === "right" ? amount : direction === "left" ? -amount : 0,
        deltaY: direction === "down" ? amount : direction === "up" ? -amount : 0,
      });
      return { success: true };
    }
    case "select_option":
      return onNode(
        tabId,
        stringArg(args.selector, "selector"),
        `async function(value){
          if(this.tagName==='SELECT'){
            const o=Array.from(this.options).find(o=>o.value===value||o.text===value);
            if(!o)throw Error('option not found');
            this.value=o.value;
            this.dispatchEvent(new Event('input',{bubbles:true}));
            this.dispatchEvent(new Event('change',{bubbles:true}));
            return {success:true,value:this.value};
          }
          const role=(this.getAttribute('role')??'').trim().toLowerCase().split(/\\s+/)[0]??'';
          if(role!=='combobox')throw Error('expected select');
          const shown=(el)=>{const b=el.getBoundingClientRect();return !!b.width&&!!b.height&&!['hidden','collapse'].includes(getComputedStyle(el).visibility);};
          const options=()=>{
            const ids=((this.getAttribute('aria-controls')??'')+' '+(this.getAttribute('aria-owns')??'')).trim().split(/\\s+/).filter(Boolean);
            const root=this.getRootNode() instanceof ShadowRoot?this.getRootNode():document;
            const scoped=ids.flatMap(id=>{const box=root.getElementById?.(id)??document.getElementById(id);return box?Array.from(box.querySelectorAll('[role="option"]')):[];}).filter(shown);
            return ids.length?scoped:Array.from(this.querySelectorAll('[role="option"]')).filter(shown);
          };
          let list=options();
          if(!list.length){
            if(this instanceof HTMLElement)this.click();
            else this.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,composed:true}));
            await new Promise(r=>setTimeout(r,50));
            list=options();
          }
          const collapse=(s)=>(s??'').replace(/\\s+/g,' ').trim();
          const match=list.find(o=>o.getAttribute('data-value')===value||o.getAttribute('value')===value||collapse(o.textContent)===value);
          if(!match)throw Error('option not found');
          const picked=match.getAttribute('data-value')??match.getAttribute('value')??collapse(match.textContent);
          if(match instanceof HTMLElement)match.click();
          else match.dispatchEvent(new MouseEvent('click',{bubbles:true,cancelable:true,composed:true}));
          return {success:true,value:picked};
        }`,
        [stringArg(args.value, "value")],
      );
    case "dialog":
      // A recovery command. Chrome answers the dialogs of every frame, including
      // cross-process ones, only through the tab's top-level session.
      await sendRoot(tabId, "Page.handleJavaScriptDialog", {
        accept: args.accept ?? false,
        ...(args.promptText === undefined ? {} : { promptText: args.promptText }),
      });
      return { success: true };
    case "drag": {
      const from = await point(tabId, stringArg(args.from, "from"), action, budget);
      const to = await point(tabId, stringArg(args.to, "to"), action, budget);
      budget.check();
      await mouse(tabId, "mouseMoved", from, "none");
      await mouse(tabId, "mousePressed", from);
      try {
        for (let step = 1; step <= 10; step++) {
          budget.check();
          await mouse(
            tabId,
            "mouseMoved",
            {
              x: from.x + ((to.x - from.x) * step) / 10,
              y: from.y + ((to.y - from.y) * step) / 10,
            },
            "left",
            1,
          );
        }
      } finally {
        await mouse(tabId, "mouseReleased", to);
      }
      return { success: true };
    }
    case "wait": {
      const { quietMs, delayMs, hasOther } = validateWaitArgs(args);
      const stepBudget = waitBudget(budget, args.timeoutMs);
      if (delayMs !== undefined) {
        await waitPause(stepBudget, delayMs);
        return { success: true };
      }
      if (quietMs === undefined) {
        for (;;) {
          const matched = await waitCheck(stepBudget, () => waitCondition(tabId, args));
          if (matched !== (args.state === "hidden")) return { success: true };
          await nextPoll(stepBudget);
        }
      }
      const netIdle = await watchNetworkIdle(tabId);
      const token = snowflake();
      const installExpr = `(() => {
        const store = (globalThis.__omwIdle ??= new Map());
        if (!store.has(${JSON.stringify(token)})) {
          const entry = { at: performance.now(), obs: null, observing: false };
          const obs = new MutationObserver(() => { entry.at = performance.now(); });
          entry.obs = obs;
          store.set(${JSON.stringify(token)}, entry);
        }
        const cur = store.get(${JSON.stringify(token)});
        if (!cur.observing && document.documentElement) {
          cur.obs.observe(document.documentElement, { childList: true, subtree: true, attributes: true, characterData: true });
          cur.observing = true;
          cur.at = performance.now();
        }
        return document.readyState === 'complete' && performance.now() - cur.at >= ${quietMs};
      })()`;
      const cleanupExpr = `(() => {
        const store = globalThis.__omwIdle;
        const cur = store?.get(${JSON.stringify(token)});
        cur?.obs?.disconnect();
        store?.delete(${JSON.stringify(token)});
      })()`;
      try {
        for (;;) {
          const settled = await waitCheck(stepBudget, async () => {
            if (!(await evaluate<boolean>(tabId, installExpr))) return false;
            if (hasOther) {
              const cond = await waitCondition(tabId, args);
              if (cond === (args.state === "hidden")) return false;
            }
            const net = netIdle.state();
            return net.inflight === 0 && Date.now() - net.lastActivity >= quietMs;
          });
          if (settled) return { success: true };
          await nextPoll(stepBudget);
        }
      } finally {
        await evaluate(tabId, cleanupExpr).catch(() => {});
        await netIdle.stop();
      }
    }
    case "network":
      return network(tabId, args.cmd, args.filter, args.requestId);
    case "upload": {
      if (
        !Array.isArray(args.files) ||
        !args.files.length ||
        args.files.some((file) => typeof file !== "string" || !file.startsWith("/"))
      )
        fail("invalid_args", "files must be non-empty absolute paths on Chrome's host");
      // Chrome answers DOM.setFileInputFiles with "Not allowed" unless the
      // extension's "Allow access to file URLs" switch is on, which it is not
      // by default for a store installation.
      if (!(await chrome.extension.isAllowedFileSchemeAccess()))
        fail(
          "file_access_required",
          'turn on "Allow access to file URLs" for oh-my-webbridge in chrome://extensions to upload local files',
        );
      await nodeCommand(tabId, stringArg(args.selector, "selector"), "DOM.setFileInputFiles", {
        files: args.files,
      });
      return { success: true, fileCount: args.files.length };
    }
    case "screenshot": {
      const format = args.format ?? "png";
      if (!["png", "jpeg"].includes(format)) fail("invalid_args", "format must be png or jpeg");
      if (
        args.quality !== undefined &&
        (!Number.isInteger(args.quality) || args.quality < 0 || args.quality > 100)
      )
        fail("invalid_args", "quality must be 0–100");
      let clip: JsonObject | undefined;
      if (args.selector)
        clip = await onNode(
          tabId,
          args.selector,
          "function(){const r=this.getBoundingClientRect();return {x:r.x+scrollX,y:r.y+scrollY,width:r.width,height:r.height,scale:1};}",
        );
      else if (args.fullPage) {
        const metrics = await send<{
          cssContentSize: { x: number; y: number; width: number; height: number };
        }>(tabId, "Page.getLayoutMetrics");
        clip = { ...metrics.cssContentSize, scale: 1 };
      }
      if (!clip) {
        const { cssVisualViewport: viewport } = await send<{
          cssVisualViewport: {
            pageX: number;
            pageY: number;
            clientWidth: number;
            clientHeight: number;
          };
        }>(tabId, "Page.getLayoutMetrics");
        clip = {
          x: viewport.pageX,
          y: viewport.pageY,
          width: viewport.clientWidth,
          height: viewport.clientHeight,
          scale: 1,
        };
      }
      // Focus emulation requests rendering without activating a Chrome tab.
      // Release it immediately so idle task pages can be throttled normally.
      await sendRoot(tabId, "Emulation.setFocusEmulationEnabled", { enabled: true });
      try {
        budget.check();
        const result = await sendRoot<{ data: string }>(tabId, "Page.captureScreenshot", {
          format,
          fromSurface: true,
          captureBeyondViewport: true,
          ...(format === "jpeg" && args.quality !== undefined ? { quality: args.quality } : {}),
          clip,
        });
        return { ...result, format, mimeType: `image/${format}` };
      } finally {
        await sendRoot(tabId, "Emulation.setFocusEmulationEnabled", { enabled: false });
      }
    }
    case "save_as_pdf": {
      const sizes: Record<string, number[]> = {
        letter: [8.5, 11],
        legal: [8.5, 14],
        a4: [8.27, 11.69],
        a3: [11.69, 16.54],
        tabloid: [11, 17],
      };
      const size = sizes[args.paper_format ?? "letter"];
      if (!size) fail("invalid_args", "unsupported paper_format");
      const scale = args.scale ?? 1;
      if (scale < 0.1 || scale > 2) fail("invalid_args", "scale must be 0.1–2");
      const result = await sendRoot<{ stream: string }>(tabId, "Page.printToPDF", {
        transferMode: "ReturnAsStream",
        printBackground: args.print_background ?? true,
        landscape: args.landscape ?? false,
        scale,
        paperWidth: size[0]!,
        paperHeight: size[1]!,
        preferCSSPageSize: true,
      });
      const handle = snowflake();
      streams.set(handle, { tabId, session: name, handle: result.stream });
      return {
        stream: handle,
        mimeType: "application/pdf",
        pageTitle: tab.title,
      };
    }
    default:
      fail("invalid_args", `unsupported action: ${action}`);
  }
}
