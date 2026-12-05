import { fail, type Args } from "./protocol.js";

export function readRange(args: Args): [number, number] {
  const { offset = 0, pageSize = 192_000 } = args;
  if (!Number.isSafeInteger(offset) || offset < 0)
    fail("invalid_args", "offset must be a non-negative safe integer");
  if (!Number.isSafeInteger(pageSize) || pageSize < 2 || pageSize > 192_000)
    fail("invalid_args", "pageSize must be an integer from 2 to 192000");
  return [offset, pageSize];
}

// Serialized into Chrome's execution context and called directly in Firefox's
// isolated page world. Walks rendered DOM and open shadow roots while skipping
// aria-hidden, zero-opacity, zero-font, clipped, and off-screen trap subtrees.
// Only queries getBoundingClientRect() when CSS clipping or absolute/fixed
// positioning is active, avoiding layout reads on ordinary static text blocks.
export function visiblePageText(root: HTMLElement | null): string {
  if (!root) return "";
  if (typeof getComputedStyle !== "function" || typeof document === "undefined") {
    return root.innerText ?? "";
  }
  const skippedTags = new Set([
    "BASE",
    "DATALIST",
    "HEAD",
    "LINK",
    "META",
    "NOSCRIPT",
    "PARAM",
    "SCRIPT",
    "SOURCE",
    "STYLE",
    "TEMPLATE",
    "TITLE",
    "TRACK",
  ]);
  const isClippedOut = (
    style: CSSStyleDeclaration,
    clipsOverflow: boolean,
    positioned: boolean,
    rect: DOMRect,
  ): boolean => {
    const clipPath = style.clipPath || "";
    const insetMatch = /^inset\(\s*(\d+(?:\.\d+)?)(%|px)/iu.exec(clipPath);
    if (insetMatch) {
      const amount = Number.parseFloat(insetMatch[1] ?? "0");
      if (insetMatch[2] === "%" && amount >= 50) return true;
      if (insetMatch[2] === "px" && (amount * 2 >= rect.width || amount * 2 >= rect.height))
        return true;
    }
    if (
      /^(?:circle\(\s*0|ellipse\(\s*0|polygon\(\s*0(?:px|%)?\s+0(?:px|%)?(?:\s*,\s*0(?:px|%)?\s+0(?:px|%)?)+)/iu.test(
        clipPath,
      )
    )
      return true;
    const legacyClip = style.clip || "";
    if (/^rect\(\s*0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?\s*\)/iu.test(legacyClip))
      return true;
    if (clipsOverflow && (rect.width <= 1 || rect.height <= 1)) return true;
    if (
      positioned &&
      (rect.right <= 0 || rect.bottom <= 0) &&
      (rect.left <= -500 || rect.top <= -500)
    ) {
      return true;
    }
    return false;
  };
  const chunks: string[] = [];
  const walk = (node: Node, parentShown: boolean, parentFontVisible: boolean): void => {
    if (node.nodeType === 3) {
      if (!parentShown || !parentFontVisible) return;
      const raw = node.nodeValue ?? "";
      if (raw) chunks.push(raw.replace(/[\r\n\t]+/gu, " "));
      return;
    }
    if (node.nodeType !== 1) return;
    const el = node as Element;
    const tag = el.tagName.toUpperCase();
    if (skippedTags.has(tag)) return;
    if (tag === "BR") {
      if (parentShown && parentFontVisible) chunks.push("\n");
      return;
    }
    if (
      el.hasAttribute("hidden") ||
      el.hasAttribute("inert") ||
      el.getAttribute("aria-hidden") === "true" ||
      (tag === "INPUT" && (el as HTMLInputElement).type === "hidden")
    ) {
      return;
    }
    const style = getComputedStyle(el);
    if (style.display === "none" || style.contentVisibility === "hidden") return;
    if (Number.parseFloat(style.opacity || "1") === 0) return;

    const clipsOverflow =
      style.overflowX === "hidden" ||
      style.overflowX === "clip" ||
      style.overflowY === "hidden" ||
      style.overflowY === "clip";
    const positioned = style.position === "absolute" || style.position === "fixed";
    const hasClipRule =
      (Boolean(style.clipPath) && style.clipPath !== "none") ||
      (Boolean(style.clip) && style.clip !== "auto");
    if (
      (clipsOverflow || positioned || hasClipRule) &&
      isClippedOut(style, clipsOverflow, positioned, el.getBoundingClientRect())
    ) {
      return;
    }

    const shown = style.visibility !== "hidden" && style.visibility !== "collapse";
    const fontPx = Number.parseFloat(style.fontSize || "16");
    const fontVisible = !Number.isFinite(fontPx) || fontPx > 0;
    const isBlock = !style.display.startsWith("inline") && style.display !== "contents";
    if (isBlock) chunks.push("\n");

    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      if (isBlock) chunks.push("\n");
      return;
    }

    let children: Iterable<Node>;
    if (tag === "DETAILS" && !el.hasAttribute("open")) {
      const summary = Array.from(el.children).find((c) => c.tagName.toUpperCase() === "SUMMARY");
      children = summary ? [summary] : [];
    } else if (el.shadowRoot) {
      children = el.shadowRoot.childNodes;
    } else if (tag === "SLOT" && typeof (el as HTMLSlotElement).assignedNodes === "function") {
      const assigned = (el as HTMLSlotElement).assignedNodes({ flatten: true });
      children = assigned.length ? assigned : el.childNodes;
    } else {
      children = el.childNodes;
    }
    for (const child of children) walk(child, shown, fontVisible);
    if (isBlock) chunks.push("\n");
  };
  walk(root, true, true);
  return chunks
    .join("")
    .replace(/[ \t\f\v]+/gu, " ")
    .replace(/ *\n */gu, "\n")
    .replace(/\n{3,}/gu, "\n\n")
    .trim();
}

export function readChunk(text: string, offset: number, size: number) {
  const boundary = (index: number): number => {
    const left = text.charCodeAt(index - 1);
    const right = text.charCodeAt(index);
    return left >= 0xd800 && left <= 0xdbff && right >= 0xdc00 && right <= 0xdfff
      ? index - 1
      : index;
  };
  const start = boundary(offset);
  const end = boundary(Math.min(text.length, start + size));
  const complete = end === text.length;
  return { text: text.slice(start, end), complete, nextOffset: complete ? null : end };
}
