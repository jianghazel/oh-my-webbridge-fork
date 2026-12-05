import { releaseTabs } from "../release-tabs.js";
import { releaseLayer } from "../activity.js";
import { presetConfig, type Preset } from "../filters.js";
import { snowflake } from "../id.js";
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
  type Json,
  type JsonObject,
} from "../protocol.js";
import {
  assertOwner,
  borrowTab,
  claim,
  closedTab,
  getSession,
  leaveTab,
  persist,
  release,
  webTab,
  type Session,
} from "../state.js";
import { requireSiteAccess } from "./access.js";
import { cookies } from "./cookies.js";
import { forgetHeaders, setExtraHeaders } from "./headers.js";
import {
  callPage,
  evaluate,
  evaluateCondition,
  forgetPage,
  resetScope,
  scopeOf,
  selectFrame,
} from "./inject.js";
import { createBlank, load, reload, traverse } from "./navigation.js";
import { forgetNetwork, network, watchNetworkIdle } from "./network.js";
import { checkGetProperty, checkStorageCommand, type PageArgs, type PageFile } from "./page-api.js";
import { configurePreset, forgetPreset, presetCurrent, presetStatus } from "./presets.js";
import { closedTabId } from "./tabs.js";

// Actions Firefox extensions cannot perform, with the reason reported to callers.
const unavailable: Record<string, string> = {
  save_as_pdf: "tabs.saveAsPDF opens a save dialog and returns no PDF bytes",
  dialog: "extensions cannot answer alert, confirm or prompt dialogs",
  drag: "extension pointer events are untrusted and do not start HTML drag and drop",
  mouse: "extension pointer events are untrusted; low-level mouse input needs browser input",
  console: "extensions cannot observe page console messages",
  cdp: "Firefox has no Chrome DevTools Protocol",
  cdp_attach: "Firefox has no Chrome DevTools Protocol",
  cdp_detach: "Firefox has no Chrome DevTools Protocol",
  list_targets: "Firefox has no Chrome DevTools Protocol targets",
  artifact_read: "Firefox actions return no artifact streams",
  artifact_close: "Firefox actions return no artifact streams",
};
// Element actions that page.js performs in the selected frame.
const pageActions = new Set([
  "read_page",
  "find",
  "locate",
  "get",
  "is",
  "focus",
  "check",
  "uncheck",
  "select_option",
  "storage",
  "fill",
  "key_type",
  "send_keys",
  "click",
  "dblclick",
  "mouse_click",
  "hover",
  "scroll",
]);
const emulation = [
  "width",
  "height",
  "deviceScaleFactor",
  "mobile",
  "colorScheme",
  "latitude",
  "longitude",
  "offline",
] as const;
function unsupported(what: string, reason: string): never {
  fail("unsupported", `${what} is not available in Firefox: ${reason}`);
}
function record(value: Json, op: string): JsonObject {
  if (value === null || typeof value !== "object" || Array.isArray(value))
    fail("browser_error", `${op}: page returned ${JSON.stringify(value)}`);
  return value;
}
function numberOf(value: JsonObject, key: string, op: string): number {
  const found = value[key];
  if (typeof found !== "number" || !Number.isFinite(found))
    fail("browser_error", `${op}: page returned no numeric ${key}`);
  return found;
}
function pageArgs(args: Args): PageArgs {
  const { files: _files, ...rest } = args;
  return rest;
}
// The daemon replaces upload paths with file contents for Firefox.
function uploads(files: Args["files"]): PageFile[] {
  if (!Array.isArray(files) || !files.length)
    fail("invalid_args", "files must be a non-empty list");
  const result: PageFile[] = [];
  for (const file of files) {
    if (typeof file === "string")
      fail("invalid_args", `Firefox receives file contents from the daemon, not the path ${file}`);
    result.push(file);
  }
  return result;
}
export function forgetTab(tabId: number): void {
  forgetPreset(tabId);
  forgetNetwork(tabId);
  forgetHeaders(tabId);
  forgetPage(tabId);
}
// The tab is read before its owner is checked, so a closed tab fails with
// tab_missing also once its session has dropped it.
async function tabFor(name: string, s: Session, args: Args): Promise<number> {
  const tabId = args.tabId ?? args.tab ?? s.current;
  if (!tabId) fail("no_tab", "navigate or find_tab before using a page action");
  const tab = await chrome.tabs.get(tabId);
  assertOwner(name, tabId);
  if (!webTab(tab)) fail("restricted_tab", "only non-incognito HTTP(S) pages are supported");
  return tabId;
}
function parseURL(value: string, base?: string): URL {
  const url = URL.parse(value, base);
  if (!url) fail("invalid_args", `url ${JSON.stringify(value)} is not a valid URL`);
  return url;
}
function validURL(value: string | undefined): string {
  const url = parseURL(stringArg(value, "url"));
  if (!["http:", "https:"].includes(url.protocol) && url.href !== "about:blank")
    fail("invalid_args", "url must use HTTP(S) or about:blank");
  return url.href;
}
// URL of the selected frame's document, or of the tab. The selected document
// reports its own URL, so once it is replaced or removed the call fails with
// frame_unavailable and later commands use the main frame, as page actions do.
async function frameUrl(tabId: number): Promise<string> {
  if (!scopeOf(tabId)) return stringArg((await chrome.tabs.get(tabId)).url, "tab url");
  const { value } = record(await callPage(tabId, "get", { property: "url" }), "frame url");
  if (typeof value !== "string") fail("browser_error", "frame url: the page returned no URL");
  return value;
}
// The cookie store of the tab, which Firefox reports for every tab: the
// default store or the store of the tab's container.
async function cookieStore(tabId: number): Promise<string> {
  const { cookieStoreId } = await chrome.tabs.get(tabId);
  if (!cookieStoreId) fail("browser_error", `tab ${tabId} reports no cookie store`);
  return cookieStoreId;
}
// Resolves the frame that selector names, in the selected frame or, once that
// frame navigated or was removed, in the main frame.
async function frameOf(tabId: number, selector: string): Promise<number> {
  const find = async () =>
    numberOf(record(await callPage(tabId, "frame", { selector }), "frame"), "frameId", "frame");
  try {
    return await find();
  } catch (error) {
    if (fault(error as Error).code !== "frame_unavailable" || scopeOf(tabId)) throw error;
    return find();
  }
}
// One check of a wait condition, or undefined when the page navigated during
// the check. callPage and evaluate fail with outcome_unknown only then; wait
// does not act, so the next check runs in the next document.
async function waitCondition(tabId: number, args: Args): Promise<boolean | undefined> {
  try {
    if (!args.selector && args.expression) return await evaluateCondition(tabId, args.expression);
    return record(await callPage(tabId, "wait", pageArgs(args)), "wait").matched === true;
  } catch (error) {
    if (fault(error as Error).code === "outcome_unknown") return undefined;
    throw error;
  }
}
// Firefox checks the filename of a download and rejects a name it cannot use.
async function startDownload(options: chrome.downloads.DownloadOptions): Promise<number> {
  try {
    return await chrome.downloads.download(options);
  } catch (error) {
    const { message } = fault(error as Error);
    if (message.startsWith("filename must not"))
      fail("invalid_args", `download filename: ${message}`);
    throw error;
  }
}
// Takes a new task tab, filters it and loads url in it once the tab's own
// about:blank document has loaded.
async function open(
  name: string,
  s: Session,
  tabId: number,
  blank: (budget: Budget) => Promise<void>,
  url: string,
  config: Preset,
  budget: Budget,
): Promise<void> {
  budget.check();
  claim(name, s, tabId, false);
  await persist();
  budget.check();
  await configurePreset(tabId, config);
  if (s.settings?.data) setExtraHeaders(tabId, s.settings.data);
  await blank(budget);
  budget.check();
  // Session settings change only once the request has started navigating.
  await load(tabId, url, budget, () => {
    s.preset = config;
  });
}

// A Firefox call that names a closed tab fails with tab_missing.
export async function execute(command: Command, budget: Budget): Promise<object> {
  try {
    return await act(command, budget);
  } catch (error) {
    const tabId = closedTabId(error as Error);
    if (tabId !== undefined) closedTab(tabId);
    throw error;
  }
}
async function act(command: Command, budget: Budget): Promise<object> {
  budget.check();
  const { action, session: name } = command;
  const args = command.args ?? {};
  const reason = unavailable[action];
  if (reason) unsupported(action, reason);
  if (action === "batch") {
    const steps = batchSteps(args.steps);
    const hasIdleWait = steps.some(
      (step) => step.action === "wait" && step.args?.idle !== undefined,
    );
    const batchIdles = new Map<number, ReturnType<typeof watchNetworkIdle>>();
    const watchCurrentTab = async (): Promise<void> => {
      if (!hasIdleWait) return;
      const s = await getSession(name);
      if (s.current !== undefined && !batchIdles.has(s.current))
        batchIdles.set(s.current, watchNetworkIdle(s.current));
    };
    // A failed step keeps its code and names its position: the steps before
    // it completed.
    const results: object[] = [];
    try {
      for (const [index, step] of steps.entries()) {
        try {
          budget.check();
          await watchCurrentTab();
          results.push(await execute({ ...command, action: step.action, args: step.args }, budget));
        } catch (error) {
          const { code, message } = fault(error as Error);
          fail(code, `batch step ${index + 1} of ${steps.length} (${step.action}): ${message}`);
        }
      }
      return { results };
    } finally {
      for (const watcher of batchIdles.values()) watcher.stop();
    }
  }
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
      await chrome.tabs.get(tabId);
      budget.check();
      await configurePreset(tabId, config);
    }
    budget.check();
    s.preset = config;
    await persist();
    return {
      config,
      tabs: s.tabs.map((tabId) => ({ tabId, ...presetStatus(tabId) })),
      appliesOn: "immediate",
      borrowedTabsExcluded: true,
    };
  }
  if (action === "switch_tab") {
    const tabId = args.tabId;
    if (!tabId) fail("invalid_args", "tabId required");
    const tab = await chrome.tabs.get(tabId);
    assertOwner(name, tabId);
    if (tab.discarded) {
      await reload(tabId, budget);
    }
    s.current = tabId;
    await persist();
    return { tabId, revived: !!tab.discarded };
  }
  if (action === "window_new") {
    if (s.tabs.length + s.borrowed.length >= 32) fail("busy", "32 tabs per session maximum");
    const url = validURL(args.url ?? "about:blank");
    const config = presetConfig(args, s.preset);
    // Firefox focuses the new window; windows.create ignores focused:false.
    const blank = await createBlank(
      () => chrome.windows.create({ url: "about:blank", focused: false }),
      (created) => created?.tabs?.[0]?.id,
      ["window_failed", "new window has no tab"],
      budget,
    );
    const { tabId } = blank;
    try {
      await open(name, s, tabId, blank.loaded, url, config, budget);
      s.group = await chrome.tabs.group({ tabIds: [tabId] });
      await chrome.tabGroups.update(s.group, { title: s.title, collapsed: true });
      await persist();
      return { tabId, windowId: blank.created?.id };
    } catch (error) {
      await chrome.tabs
        .remove(tabId)
        .catch((cause: Error) => console.warn("clean up new window", cause.message));
      throw error;
    } finally {
      blank.dispose();
    }
  }
  if (action === "navigate") {
    const url = validURL(args.url ?? "about:blank");
    const config = presetConfig(args, s.preset);
    let tabId: number;
    if (args.newTab || !s.current) {
      if (s.tabs.length + s.borrowed.length >= 32) fail("busy", "32 tabs per session maximum");
      const blank = await createBlank(
        () => chrome.tabs.create({ url: "about:blank", active: false }),
        (created) => created.id,
        ["browser_error", "new tab has no id"],
        budget,
      );
      tabId = blank.tabId;
      try {
        await open(name, s, tabId, blank.loaded, url, config, budget);
        s.group = await chrome.tabs.group({
          tabIds: [tabId],
          ...(s.group === undefined ? {} : { groupId: s.group }),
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
      tabId = await tabFor(name, s, args);
      const owned = s.tabs.includes(tabId);
      if (owned) {
        budget.check();
        if (!presetCurrent(tabId, config)) await configurePreset(tabId, config);
      } else if (args.preset || args.zen || args.environment !== undefined) {
        fail("borrowed_tab", "presets apply only to task-owned tabs; open a new task tab");
      }
      resetScope(tabId);
      budget.check();
      await load(tabId, url, budget, () => {
        if (owned) s.preset = config;
      });
    }
    budget.check();
    await persist();
    return { success: true, tabId, url: (await chrome.tabs.get(tabId)).url };
  }
  if (action === "borrow_tab") {
    await requireSiteAccess(action);
    return await borrowTab(name, s, args, "firefox", budget);
  }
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
      return tab.url === query || new URL(tab.url!).hostname === query;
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
      url: match.url,
      borrowed: s.borrowed.includes(match.id),
    };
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
        await releaseLayer(id);
        check();
        forgetTab(id);
      },
      closedTabId,
    );
  }
  if (action === "close_session") {
    const owned = [...s.tabs];
    // A tab that is already closed counts as closed. Another failure keeps the
    // session, so that close_session can run again for the tabs that remain.
    for (const tabId of owned) {
      budget.check();
      try {
        await chrome.tabs.remove(tabId);
      } catch (error) {
        if (closedTabId(error as Error) !== tabId) throw error;
      }
    }
    // Borrowed tabs stay open; only the session's recording, headers and
    // activity layer end.
    for (const tabId of s.borrowed) {
      await releaseLayer(tabId);
      forgetTab(tabId);
    }
    await release(name);
    return { success: true, closed: owned.length };
  }
  const tabId = await tabFor(name, s, args);
  if (pageActions.has(action)) {
    if (action === "get" || (action === "locate" && (args.cmd ?? "get") === "get"))
      checkGetProperty(args.property ?? "text");
    if (action === "storage") checkStorageCommand(args.cmd ?? "list");
    return record(await callPage(tabId, action, pageArgs(args)), action);
  }
  switch (action) {
    case "close_tab": {
      if (!s.tabs.includes(tabId))
        fail("borrowed_tab", "borrowed tabs are never closed; use close_session to release");
      // tabs.onRemoved can arrive before tabs.remove resolves.
      leaveTab(s, tabId);
      await chrome.tabs.remove(tabId);
      return { success: true, closed: true };
    }
    case "snapshot": {
      const tab = await chrome.tabs.get(tabId);
      return {
        url: tab.url,
        title: tab.title,
        ...record(await callPage(tabId, "snapshot", pageArgs(args)), action),
      };
    }
    case "evaluate":
      if (args.contextId !== undefined)
        unsupported("evaluate contextId", "select the frame with the frame action instead");
      return { type: "value", value: await evaluate(tabId, stringArg(args.code, "code")) };
    case "wait": {
      const { quietMs, delayMs } = validateWaitArgs(args);
      const stepBudget = waitBudget(budget, args.timeoutMs);
      if (delayMs !== undefined) {
        await waitPause(stepBudget, delayMs);
        return { success: true };
      }
      if (quietMs === undefined) {
        for (;;) {
          const matched = await waitCheck(stepBudget, () => waitCondition(tabId, args));
          if (matched !== undefined && matched !== (args.state === "hidden"))
            return { success: true };
          await nextPoll(stepBudget);
        }
      }
      const netIdle = watchNetworkIdle(tabId);
      const token = snowflake();
      try {
        for (;;) {
          const settled = await waitCheck(stepBudget, async () => {
            if (args.expression) {
              const ok = await waitCondition(tabId, { expression: args.expression });
              if (!ok) return false;
            }
            const domOk = await waitCondition(tabId, {
              ...args,
              expression: undefined,
              handle: token,
            });
            const net = netIdle.state();
            return domOk === true && net.inflight === 0 && Date.now() - net.lastActivity >= quietMs;
          });
          if (settled) return { success: true };
          await nextPoll(stepBudget);
        }
      } finally {
        await callPage(tabId, "stop_idle", { handle: token }).catch(() => {});
        netIdle.stop();
      }
    }
    case "keyboard": {
      if (args.cmd === "insertText") {
        if (typeof args.text !== "string") fail("invalid_args", "text must be a string");
        if (args.text) await callPage(tabId, "key_type", { text: args.text });
        return { success: true };
      }
      if (args.cmd === "down" || args.cmd === "up")
        unsupported(
          `keyboard ${args.cmd}`,
          "extension key events are untrusted and have no default action",
        );
      fail("invalid_args", "keyboard cmd must be down/up/insertText");
    }
    case "history": {
      const cmd = args.cmd ?? "list";
      if (cmd === "reload") {
        resetScope(tabId);
        await chrome.tabs.reload(tabId);
        return { success: true };
      }
      if (cmd === "list")
        unsupported("history list", "extensions cannot read a tab's session history entries");
      if (cmd !== "back" && cmd !== "forward")
        fail("invalid_args", "history cmd must be list/back/forward/reload");
      resetScope(tabId);
      return { success: true, url: await traverse(tabId, cmd, budget) };
    }
    case "emulate": {
      const fields = emulation.filter((key) => args[key] !== undefined);
      if (fields.length)
        unsupported(
          `emulate ${fields.join(", ")}`,
          "Firefox extensions can only add request headers (data)",
        );
      if (args.data) {
        await requireSiteAccess(action);
        setExtraHeaders(tabId, args.data);
        const previous = s.settings;
        s.settings = { ...previous, data: args.data };
        try {
          await persist();
        } catch (error) {
          s.settings = previous;
          throw error;
        }
      }
      return { success: true };
    }
    case "dialog_status": {
      // Firefox only marks that a tab shows a modal dialog, without its kind or text.
      const tab = await chrome.tabs.get(tabId);
      return { dialog: tab.attention ? { url: tab.url } : null };
    }
    case "frame": {
      if (args.selector === "main" || args.cmd === "main") {
        resetScope(tabId);
        return { frame: "main" };
      }
      const frames = (await chrome.webNavigation.getAllFrames({ tabId })) ?? [];
      if (args.cmd === "list")
        return {
          frames: frames.map((f) => ({
            id: String(f.frameId),
            ...(f.parentFrameId >= 0 ? { parentId: String(f.parentFrameId) } : {}),
            url: f.url,
          })),
        };
      let frameId: number | undefined;
      if (args.selector) frameId = await frameOf(tabId, args.selector);
      else if (args.frameId !== undefined)
        frameId = frames.find((f) => String(f.frameId) === args.frameId)?.frameId;
      else if (args.name) {
        const name = CSS.escape(args.name);
        frameId = await frameOf(tabId, `iframe[name="${name}"], frame[name="${name}"]`);
      } else if (args.url) frameId = frames.find((f) => f.url === args.url)?.frameId;
      if (frameId === undefined) fail("frame_missing", "select frame by selector/frameId/name/url");
      resetScope(tabId);
      await selectFrame(tabId, frameId);
      return { frameId: String(frameId) };
    }
    case "cookies":
      // Without site access cookies.getAll answers with an empty list.
      await requireSiteAccess(action);
      return cookies(await frameUrl(tabId), await cookieStore(tabId), args);
    case "download": {
      const url = parseURL(stringArg(args.url, "url"), await frameUrl(tabId));
      if (!["http:", "https:"].includes(url.protocol))
        fail("invalid_args", "download URL must use HTTP(S)");
      const id = await startDownload({
        url: url.href,
        saveAs: false,
        // The request carries the cookies of the tab's container.
        cookieStoreId: await cookieStore(tabId),
        ...(args.filename ? { filename: args.filename } : {}),
      });
      try {
        for (;;) {
          budget.check();
          const item = (await chrome.downloads.search({ id }))[0];
          if (!item) fail("download_missing", "download disappeared");
          if (item.state === "complete")
            return { path: item.filename, sizeBytes: item.fileSize, mimeType: item.mime, id };
          if (item.state === "interrupted") fail("download_failed", item.error ?? "interrupted");
          await pause(50, budget.signal);
        }
      } catch (error) {
        // Firefox refuses to cancel a completed or erased download; the
        // original failure still describes the outcome.
        try {
          await chrome.downloads.cancel(id);
        } catch (cause) {
          console.warn(`cancel download ${id}`, fault(cause as Error).message);
        }
        throw error;
      }
    }
    case "network":
      if (args.cmd === "start") await requireSiteAccess(action);
      return network(tabId, args.cmd, args.filter, args.requestId);
    case "upload":
      return record(
        await callPage(tabId, "upload", {
          selector: stringArg(args.selector, "selector"),
          files: uploads(args.files),
        }),
        action,
      );
    case "screenshot": {
      const format = args.format ?? "png";
      if (!["png", "jpeg"].includes(format)) fail("invalid_args", "format must be png or jpeg");
      if (
        args.quality !== undefined &&
        (!Number.isInteger(args.quality) || args.quality < 0 || args.quality > 100)
      )
        fail("invalid_args", "quality must be 0–100");
      await requireSiteAccess(action);
      // captureTab takes a rectangle of the top-level document, and page.js
      // measures in the document it runs in.
      if ((args.selector || args.fullPage) && scopeOf(tabId))
        unsupported(
          "screenshot of an element or full page in a selected frame",
          "select the main frame first",
        );
      let rect: chrome.tabs.CaptureTabOptions["rect"];
      if (args.selector || args.fullPage) {
        const box = record(
          await callPage(tabId, "rect", {
            ...(args.selector ? { selector: args.selector } : {}),
            ...(args.fullPage ? { fullPage: true } : {}),
          }),
          action,
        );
        rect = {
          x: numberOf(box, "x", action),
          y: numberOf(box, "y", action),
          width: numberOf(box, "width", action),
          height: numberOf(box, "height", action),
        };
      }
      // Without a rectangle, captureTab takes the visible viewport.
      const image = await chrome.tabs.captureTab(tabId, {
        format,
        ...(format === "jpeg" && args.quality !== undefined ? { quality: args.quality } : {}),
        ...(rect ? { rect } : {}),
      });
      return { data: image.slice(image.indexOf(",") + 1), format, mimeType: `image/${format}` };
    }
    default:
      fail("invalid_args", `unsupported action: ${action}`);
  }
}
