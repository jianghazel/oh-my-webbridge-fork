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
// aria-hidden, zero-opacity, zero-font, zero-scale, clipped, text-indented, and
// off-screen trap subtrees. Queries getBoundingClientRect() only when CSS
// clipping or absolute/fixed positioning is active.
export function visiblePageText(root: HTMLElement | null): string {
  if (!root) return "";
  if (typeof getComputedStyle !== "function" || typeof document === "undefined") {
    return root.innerText ?? "";
  }
  const skippedTags = new Set([
    "BASE",
    "CLIPPATH",
    "DATALIST",
    "DEFS",
    "HEAD",
    "LINEARGRADIENT",
    "LINK",
    "MASK",
    "META",
    "NOSCRIPT",
    "PARAM",
    "RADIALGRADIENT",
    "SCRIPT",
    "SOURCE",
    "STOP",
    "STYLE",
    "SYMBOL",
    "TEMPLATE",
    "TITLE",
    "TRACK",
  ]);
  const isZeroScaleTransform = (style: CSSStyleDeclaration): boolean => {
    const scaleProp = style.scale || "none";
    if (scaleProp !== "none" && /(?:^|\s)0(?:\.0+)?(?:%|px)?(?:\s|$)/u.test(scaleProp)) return true;
    const transform = style.transform || "none";
    if (transform === "none") return false;
    const m2d = /^matrix\(\s*([^)]+)\)/iu.exec(transform);
    if (m2d) {
      const nums = (m2d[1] ?? "").split(",").map((v) => Number.parseFloat(v.trim()));
      if (nums.length >= 4 && nums.every((n) => Number.isFinite(n))) {
        const det = nums[0]! * nums[3]! - nums[1]! * nums[2]!;
        return Math.abs(det) < 1e-9;
      }
    }
    const m3d = /^matrix3d\(\s*([^)]+)\)/iu.exec(transform);
    if (m3d) {
      const nums = (m3d[1] ?? "").split(",").map((v) => Number.parseFloat(v.trim()));
      if (nums.length === 16 && nums.every((n) => Number.isFinite(n))) {
        const xLen = Math.hypot(nums[0]!, nums[1]!, nums[2]!);
        const yLen = Math.hypot(nums[4]!, nums[5]!, nums[6]!);
        return xLen < 1e-9 || yLen < 1e-9;
      }
    }
    return false;
  };
  const insetSidePx = (token: string, basis: number): number | null => {
    const m = /^(-?\d+(?:\.\d+)?)(%|px)?$/iu.exec(token);
    if (!m) return null;
    const n = Number.parseFloat(m[1] ?? "0");
    if (n === 0 && !m[2]) return 0;
    if (m[2]?.toLowerCase() === "%") return (n / 100) * basis;
    if (m[2]?.toLowerCase() === "px") return n;
    return null;
  };
  const isInsetCollapsed = (clipPath: string, rect: DOMRect): boolean => {
    const match = /^inset\(\s*([^)]+)\)/iu.exec(clipPath);
    if (!match) return false;
    const rawBox = (match[1] ?? "").split(/\bround\b/iu)[0]?.trim() ?? "";
    const parts = rawBox.split(/\s+/u).filter(Boolean);
    if (parts.length < 1 || parts.length > 4) return false;
    const t = parts[0]!;
    const r = parts[1] ?? t;
    const b = parts[2] ?? t;
    const l = parts[3] ?? r;
    const topPx = insetSidePx(t, rect.height);
    const rightPx = insetSidePx(r, rect.width);
    const bottomPx = insetSidePx(b, rect.height);
    const leftPx = insetSidePx(l, rect.width);
    if (topPx !== null && bottomPx !== null && topPx + bottomPx >= Math.max(0, rect.height - 1))
      return true;
    if (leftPx !== null && rightPx !== null && leftPx + rightPx >= Math.max(0, rect.width - 1))
      return true;
    return false;
  };
  const isClippedOut = (
    style: CSSStyleDeclaration,
    clipsX: boolean,
    clipsOverflow: boolean,
    position: string,
    rect: DOMRect,
  ): boolean => {
    const clipPath = style.clipPath || "";
    if (clipPath && clipPath !== "none") {
      if (isInsetCollapsed(clipPath, rect)) return true;
      if (
        /^(?:circle\(\s*0|ellipse\(\s*0|polygon\(\s*0(?:px|%)?\s+0(?:px|%)?(?:\s*,\s*0(?:px|%)?\s+0(?:px|%)?)+)/iu.test(
          clipPath,
        )
      )
        return true;
    }
    const legacyClip = style.clip || "";
    if (/^rect\(\s*0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?[\s,]+0(?:px)?\s*\)/iu.test(legacyClip))
      return true;
    if (clipsOverflow && (rect.width <= 1 || rect.height <= 1)) return true;
    if (clipsX && (style.whiteSpace || "").startsWith("nowrap")) {
      const indentPx = Number.parseFloat(style.textIndent || "0");
      if (Number.isFinite(indentPx) && indentPx < 0 && -indentPx >= Math.max(100, rect.width)) {
        return true;
      }
    }
    if (position === "fixed" && (rect.right <= 0 || rect.bottom <= 0)) return true;
    if (position === "absolute") {
      // Compensates for document scroll only (not nested overflow:auto containers).
      const sx = typeof window !== "undefined" ? window.scrollX || 0 : 0;
      const sy = typeof window !== "undefined" ? window.scrollY || 0 : 0;
      if (rect.right + sx <= 0 || rect.bottom + sy <= 0) return true;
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
    if (isZeroScaleTransform(style)) return;

    const clipsX = style.overflowX === "hidden" || style.overflowX === "clip";
    const clipsOverflow = clipsX || style.overflowY === "hidden" || style.overflowY === "clip";
    const position = style.position || "static";
    const positioned = position === "absolute" || position === "fixed";
    const hasClipRule =
      (Boolean(style.clipPath) && style.clipPath !== "none") ||
      (Boolean(style.clip) && style.clip !== "auto");
    if (
      (clipsOverflow || positioned || hasClipRule) &&
      isClippedOut(style, clipsX, clipsOverflow, position, el.getBoundingClientRect())
    ) {
      return;
    }

    const shown = style.visibility !== "hidden" && style.visibility !== "collapse";
    const fontPx = Number.parseFloat(style.fontSize || "16");
    const fontVisible = !Number.isFinite(fontPx) || fontPx > 0;
    const isTableCell = style.display === "table-cell";
    const isBlock =
      !isTableCell && !style.display.startsWith("inline") && style.display !== "contents";
    if (isBlock && shown && fontVisible) chunks.push("\n");

    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
      if (isBlock && shown && fontVisible) chunks.push("\n");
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
    if (isTableCell && shown && fontVisible) chunks.push(" ");
    else if (isBlock && shown && fontVisible) chunks.push("\n");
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
  const start = offset < text.length ? boundary(offset) : text.length;
  const limit = start + size;
  const end = limit < text.length ? boundary(limit) : text.length;
  return {
    text: text.slice(start, end),
    complete: end >= text.length,
    nextOffset: end < text.length ? end : null,
  };
}
