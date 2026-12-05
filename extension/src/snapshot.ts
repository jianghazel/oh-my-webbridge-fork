import { addRef, clearFrameRefs, enablePageEvents, node, send } from "./cdp.js";
import { fail, snapshotLimits, type Args } from "./protocol.js";
import { scopes } from "./frames.js";
import { snapshotGeneration } from "./id.js";

type AXNode = {
  nodeId: string;
  ignored: boolean;
  role?: { value: string };
  name?: { value: string };
  value?: { value: string | number | boolean };
  backendDOMNodeId?: number;
  childIds?: string[];
  properties?: { name: string; value: { value: string | number | boolean } }[];
};
const interactiveRoles = new Set([
  "button",
  "link",
  "textbox",
  "searchbox",
  "combobox",
  "option",
  "checkbox",
  "radio",
  "slider",
  "spinbutton",
  "menuitem",
  "menuitemcheckbox",
  "menuitemradio",
  "tab",
  "switch",
  "treeitem",
]);
const wrapperRoles = new Set(["generic", "none", "presentation"]);
const compactTextRoles = new Set([
  "paragraph",
  "listitem",
  "blockquote",
  "caption",
  "code",
  "definition",
  "term",
  "time",
  "status",
]);

function hasSemanticProps(n: AXNode): boolean {
  return Boolean(
    n.properties?.some((p) =>
      ["checked", "selected", "expanded", "disabled", "required"].includes(p.name),
    ),
  );
}

function visibleChildren(byId: Map<string, AXNode>, ids: string[] = [], depth = 0): AXNode[] {
  if (depth > 8) return [];
  const out: AXNode[] = [];
  for (const childId of ids) {
    const child = byId.get(childId);
    if (!child) continue;
    const childRole = child.role?.value ?? "generic";
    if (childRole === "InlineTextBox") continue;
    const isTrivialWrapper =
      wrapperRoles.has(childRole) &&
      !(child.name?.value ?? "") &&
      !child.value &&
      !hasSemanticProps(child);
    if (child.ignored || isTrivialWrapper) {
      out.push(...visibleChildren(byId, child.childIds, depth + 1));
    } else {
      out.push(child);
    }
  }
  return out;
}

export async function snapshot(
  tabId: number,
  options: Args = {},
  keepRefs = false,
): Promise<{ tree: string; truncated: boolean }> {
  const [lineLimit, charLimit] = snapshotLimits(options);
  const scope = scopes.get(tabId);
  // The references expire on the main frame's Page.frameNavigated (refEvent).
  await enablePageEvents(tabId);
  const selected = options.selector ? await node(tabId, options.selector) : undefined;
  const result = await send<{ nodes: AXNode[] }>(
    tabId,
    "Accessibility.getFullAXTree",
    scope ? { frameId: scope.frameId } : {},
  );
  const root = selected
    ? result.nodes.find((n) => n.backendDOMNodeId === selected.backendNodeId)
    : result.nodes[0];
  if (selected && !root)
    fail("element_missing", "snapshot root is absent from the accessibility tree");
  if (!options.selector && !keepRefs) clearFrameRefs(tabId, scope);
  const generation = snapshotGeneration();
  const byId = new Map(result.nodes.map((n) => [n.nodeId, n]));
  const lines: string[] = [];
  let count = 0;
  let size = 0;
  let truncated = false;
  const visit = (id: string, depth: number, parentName = ""): void => {
    const n = byId.get(id);
    if (!n || depth > Math.min(64, options.maxDepth ?? 64) || truncated) return;
    const role = n.role?.value ?? "generic";
    if (role === "InlineTextBox") return;
    if (n.ignored) {
      for (const child of n.childIds ?? []) visit(child, depth, parentName);
      return;
    }
    let name = (n.name?.value ?? "").slice(0, 1000);
    const props =
      n.properties
        ?.filter((p) =>
          ["checked", "selected", "expanded", "disabled", "required"].includes(p.name),
        )
        .map((p) => `${p.name}=${String(p.value.value)}`)
        .join(" ") ?? "";
    let skipChildren = false;
    let foldedBackendId: number | undefined;
    if (options.compact) {
      if (wrapperRoles.has(role) && !name && !n.value && !props) {
        for (const child of n.childIds ?? []) visit(child, depth, parentName);
        return;
      }
      if (role === "StaticText" && parentName && name.trim() === parentName.trim()) return;
      if (compactTextRoles.has(role) && !name && !n.value && !props) {
        const direct = visibleChildren(byId, n.childIds);
        const only = direct.length === 1 ? direct[0] : undefined;
        if (
          only &&
          (only.role?.value ?? "generic") === "StaticText" &&
          !only.value &&
          (only.name?.value ?? "").trim()
        ) {
          name = (only.name?.value ?? "").slice(0, 1000);
          skipChildren = true;
          foldedBackendId = only.backendDOMNodeId;
        }
      }
    }
    if (!options.interactive || interactiveRoles.has(role)) {
      if (count >= lineLimit || size >= charLimit) {
        truncated = true;
        return;
      }
      const backendId = n.backendDOMNodeId ?? foldedBackendId;
      const ref = backendId !== undefined ? `@e${generation}.${count}` : "";
      if (ref && backendId !== undefined) addRef(tabId, backendId, ref, scope);
      const line = `${"  ".repeat(Math.min(depth, 20))}${ref} ${role}${name ? ` ${JSON.stringify(name)}` : ""}${n.value ? ` value=${JSON.stringify(n.value.value).slice(0, 1000)}` : ""}${props ? ` [${props}]` : ""}`;
      lines.push(line);
      size += line.length;
      count++;
    }
    if (!skipChildren) {
      for (const child of n.childIds ?? []) visit(child, depth + 1, name);
    }
  };
  if (root) visit(root.nodeId, 0);
  return { tree: lines.join("\n"), truncated };
}
