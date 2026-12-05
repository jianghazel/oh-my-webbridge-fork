export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export type Args = {
  preset?: "anti-ad" | "zen" | "none";
  environment?: boolean;
  zen?: { images?: boolean; fonts?: boolean; css?: boolean; javascript?: boolean };
  url?: string;
  offset?: number;
  pageSize?: number;
  newTab?: boolean;
  group_title?: string;
  active?: boolean;
  tabId?: number;
  keep?: number[];
  close?: number[];
  tab?: number;
  selector?: string;
  value?: string;
  code?: string;
  method?: string;
  params?: JsonObject;
  sessionId?: string;
  format?: "png" | "jpeg";
  quality?: number;
  fullPage?: boolean;
  path?: string;
  // Absolute paths; the daemon sends Firefox the file contents instead.
  files?: string[] | { name: string; mimeType: string; data: string }[];
  paper_format?: string;
  landscape?: boolean;
  scale?: number;
  print_background?: boolean;
  cmd?: string;
  filter?: string;
  requestId?: string;
  handle?: string;
  query?: string;
  text?: string;
  keys?: string;
  key?: string;
  x?: number;
  y?: number;
  button?: "left" | "right" | "middle";
  direction?: "up" | "down" | "left" | "right";
  amount?: number;
  state?: "visible" | "hidden";
  from?: string;
  to?: string;
  accept?: boolean;
  promptText?: string;
  contextId?: number;
  by?: "role" | "text" | "label" | "placeholder" | "alt" | "title" | "testid" | "css" | "xpath";
  name?: string;
  property?: string;
  attribute?: string;
  nth?: number;
  kind?: "local" | "session";
  width?: number;
  height?: number;
  deviceScaleFactor?: number;
  mobile?: boolean;
  latitude?: number;
  longitude?: number;
  colorScheme?: "dark" | "light";
  offline?: boolean;
  filename?: string;
  frameId?: string;
  expression?: string;
  load?: "load" | "domcontentloaded";
  idle?: boolean | number;
  diff?: boolean;
  interactive?: boolean;
  compact?: boolean;
  maxDepth?: number;
  maxLines?: number;
  maxChars?: number;
  steps?: { action: string; args?: Args }[];
  data?: JsonObject;
  ms?: number;
  timeoutMs?: number;
};
export type Browser = "chrome" | "firefox";
// The first frame on /extension. sessions lists the session names the
// extension holds (at most 128) so the daemon can restore session routing.
export type Hello = {
  type: "hello";
  protocol: 1;
  browser: Browser;
  browserVersion?: string;
  sessions: string[];
  filtersSha256?: string;
  adblock?: boolean;
};
export type Command = { action: string; session: string; args?: Args; timeoutMs?: number };
export type Request = { type: "request"; id: string; command: Command; deadline: number };
// signal aborts when the request reaches its deadline or is cancelled. deadline
// is the request deadline in epoch milliseconds.
export type Budget = { signal: AbortSignal; check: () => void; deadline: number };
export type Fault = { code: string; message: string };
export function fail(code: string, message: string): never {
  throw { code, message } satisfies Fault;
}
export function fault(error: object | string | number | boolean | null | undefined): Fault {
  if (typeof error === "object" && error !== null && "code" in error && "message" in error) {
    return { code: String(error.code), message: String(error.message) };
  }
  return {
    code: "browser_error",
    message: error instanceof Error ? error.message : (JSON.stringify(error) ?? "browser error"),
  };
}
export function stringArg(value: string | undefined, name: string): string {
  if (typeof value !== "string" || !value) fail("invalid_args", `${name} is required`);
  return value;
}
export function snapshotLimits(args: Args): [number, number] {
  const { maxLines = 4000, maxChars = 192_000 } = args;
  if (!Number.isSafeInteger(maxLines) || maxLines < 1 || maxLines > 4000)
    fail("invalid_args", "maxLines must be an integer from 1 to 4000");
  if (!Number.isSafeInteger(maxChars) || maxChars < 256 || maxChars > 192_000)
    fail("invalid_args", "maxChars must be an integer from 256 to 192000");
  return [maxLines, maxChars];
}
export function idleWindow(idle: Args["idle"]): number | undefined {
  if (idle === undefined) return undefined;
  if (idle === true) return 300;
  if (typeof idle !== "number" || !Number.isFinite(idle) || idle < 50 || idle > 5000)
    fail("invalid_args", "idle must be true or 50–5000 ms");
  return idle;
}
const separateBatchActions = [
  "batch",
  "close_session",
  "screenshot",
  "save_as_pdf",
  "artifact_read",
  "artifact_close",
];

export function batchSteps(steps: Args["steps"]): NonNullable<Args["steps"]> {
  if (!Array.isArray(steps) || steps.length < 1 || steps.length > 64)
    fail("invalid_args", "batch needs an array of 1–64 steps");
  for (const [index, step] of steps.entries()) {
    const field = `batch step ${index + 1} of ${steps.length}`;
    if (!step || typeof step !== "object" || Array.isArray(step))
      fail("invalid_args", `${field} must be an object with an action field`);
    if (typeof step.action !== "string" || !step.action.trim())
      fail("invalid_args", `${field}: action must be a non-empty string`);
    if (
      step.args !== undefined &&
      (step.args === null || typeof step.args !== "object" || Array.isArray(step.args))
    )
      fail("invalid_args", `${field}: args must be an object`);
    if (separateBatchActions.includes(step.action))
      fail("invalid_args", `${field}: run ${step.action} as a separate call`);
    const args = step.args ?? {};
    try {
      switch (step.action) {
        case "wait":
          validateWaitArgs(args);
          break;
        case "click":
        case "dblclick":
        case "mouse_click":
          if (
            !(typeof args.selector === "string" && args.selector) &&
            !(Number.isFinite(args.x) && Number.isFinite(args.y))
          )
            fail("invalid_args", "selector or finite x/y coordinates required");
          break;
        case "fill":
          stringArg(args.selector, "selector");
          if (typeof args.value !== "string") fail("invalid_args", "value must be a string");
          break;
        case "check":
        case "uncheck":
        case "focus":
        case "hover":
          stringArg(args.selector, "selector");
          break;
        case "select_option":
          stringArg(args.selector, "selector");
          stringArg(args.value, "value");
          break;
        case "drag":
          stringArg(args.from, "from");
          stringArg(args.to, "to");
          break;
        case "snapshot":
          snapshotLimits(args);
          break;
        case "find":
          stringArg(args.query, "query");
          snapshotLimits(args);
          break;
        case "send_keys":
          stringArg(args.keys ?? args.key, "keys");
          break;
        case "evaluate":
          stringArg(args.code, "code");
          break;
      }
    } catch (error) {
      const problem = fault(error as Error);
      fail(problem.code, `${field} (${step.action}): ${problem.message}`);
    }
  }
  return steps;
}
// The deadline or a cancellation ended the command, and the browser may already
// have acted. reason is the abort reason that bridge.ts gives the request's
// signal, such as "the session was closed".
export function expired(reason?: unknown): never {
  const cause = typeof reason === "string" ? reason : "request deadline reached";
  fail("outcome_unknown", `${cause}; observe before retrying`);
}
// Resolves after ms, or fails with outcome_unknown when the request ends first.
export async function pause(ms: number, signal: AbortSignal): Promise<void> {
  const stop = Promise.withResolvers<boolean>();
  const timer = setTimeout(() => stop.resolve(false), ms);
  const abort = (): void => stop.resolve(true);
  if (signal.aborted) abort();
  else signal.addEventListener("abort", abort, { once: true });
  const aborted = await stop.promise;
  clearTimeout(timer);
  signal.removeEventListener("abort", abort);
  if (aborted) expired(signal.reason);
}
// wait stops polling this long before the request deadline, so that its own
// answer reaches the daemon before the daemon answers the deadline.
const waitReserve = 500;
function waitTimedOut(): never {
  fail("wait_timeout", "the wait condition did not hold before the deadline");
}
// Runs one check of a wait condition. wait does not change the page, so a
// condition that has not held when the reserve begins is a known result, even
// when a slow check is still running; that check is abandoned. Under a
// deadline of a second or less the reserve is half of the remaining time, so
// wait checks at least once.
export async function waitCheck<T>(budget: Budget, check: () => Promise<T>): Promise<T> {
  budget.check();
  const remaining = budget.deadline - Date.now();
  const left = remaining - Math.min(waitReserve, remaining / 2);
  if (left <= 0) waitTimedOut();
  const reserve = Promise.withResolvers<never>();
  const timer = setTimeout(() => {
    try {
      waitTimedOut();
    } catch (error) {
      reserve.reject(error);
    }
  }, left);
  try {
    return await Promise.race([check(), reserve.promise]);
  } finally {
    clearTimeout(timer);
  }
}
export function validateWaitArgs(args: Args): {
  quietMs: number | undefined;
  delayMs: number | undefined;
  hasOther: boolean;
} {
  if (
    args.timeoutMs !== undefined &&
    (typeof args.timeoutMs !== "number" ||
      !Number.isFinite(args.timeoutMs) ||
      args.timeoutMs < 1 ||
      args.timeoutMs > 120000)
  ) {
    fail("invalid_args", "wait timeoutMs must be 1–120000");
  }
  const quietMs = idleWindow(args.idle);
  if (quietMs !== undefined && args.state === "hidden") {
    fail("invalid_args", "wait idle does not support state: hidden");
  }
  const delayMs = args.ms;
  if (
    delayMs !== undefined &&
    (typeof delayMs !== "number" || !Number.isFinite(delayMs) || delayMs < 1 || delayMs > 30000)
  ) {
    fail("invalid_args", "wait ms must be 1–30000");
  }
  const hasOther = [args.selector, args.expression, args.load, args.text, args.url].some(
    (value) => typeof value === "string" && value.length > 0,
  );
  if (delayMs !== undefined && (hasOther || quietMs !== undefined || args.state !== undefined)) {
    fail("invalid_args", "wait ms cannot be combined with other wait conditions");
  }
  if (!hasOther && quietMs === undefined && delayMs === undefined) {
    fail("invalid_args", "wait requires selector, expression, load, text, url, idle or ms");
  }
  return { quietMs, delayMs, hasOther };
}
export function waitBudget(budget: Budget, timeoutMs: number | undefined): Budget {
  if (timeoutMs === undefined) return budget;
  return {
    signal: budget.signal,
    check: budget.check,
    deadline: Math.min(budget.deadline, Date.now() + timeoutMs),
  };
}
export async function waitPause(budget: Budget, ms: number): Promise<void> {
  budget.check();
  const left = budget.deadline - waitReserve - Date.now();
  if (left < ms) {
    if (left > 0) await pause(left, budget.signal);
    waitTimedOut();
  }
  await pause(ms, budget.signal);
}
// Sleeps until wait checks its condition again.
export async function nextPoll(budget: Budget): Promise<void> {
  const left = budget.deadline - waitReserve - Date.now();
  if (left <= 0) waitTimedOut();
  await pause(Math.min(75, left), budget.signal);
}
