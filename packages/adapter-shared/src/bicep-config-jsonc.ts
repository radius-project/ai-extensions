import { parseTree, type Node, type ParseError } from "jsonc-parser";
import fs from "node:fs";
import path from "node:path";

/** Match JSON.parse's own-property semantics, including for "__proto__". */
function materialize(node: Node): unknown {
  if (node.type === "object") {
    const entries: Array<[string, unknown]> = [];
    for (const property of node.children ?? []) {
      const [key, value] = property.children ?? [];
      if (key && typeof key.value === "string" && value)
        entries.push([key.value, materialize(value)]);
    }
    return Object.fromEntries(entries);
  }
  if (node.type === "array") return (node.children ?? []).map(materialize);
  return node.value;
}

export function readBicepConfigJsonc(text: string): unknown {
  const errors: ParseError[] = [];
  const root = parseTree(text, errors, {
    allowTrailingComma: true,
    disallowComments: false
  });
  if (!root || errors.length) throw new SyntaxError("Not valid JSON.");
  return materialize(root);
}

/** Bicep uses the nearest config, including for a standalone model check. */
export function modelUsesGhcr(app: string): boolean {
  let directory = path.dirname(path.resolve(app));
  for (;;) {
    try {
      const config = readBicepConfigJsonc(
        fs
          .readFileSync(path.join(directory, "bicepconfig.json"), "utf8")
          .replace(/^\uFEFF/u, "")
      );
      if (!config || typeof config !== "object" || !("extensions" in config))
        return false;
      const extensions = config.extensions;
      return (
        !!extensions &&
        typeof extensions === "object" &&
        Object.values(extensions).some(
          (ref) =>
            typeof ref === "string" && /^br:ghcr\.io\//iu.test(ref.trim())
        )
      );
    } catch (error) {
      // Leave malformed configurations to the compiler's normal diagnostics.
      if (error instanceof SyntaxError) return false;
      if (!(
        error instanceof Error &&
        "code" in error &&
        error.code === "ENOENT"
      ))
        throw error;
    }
    const parent = path.dirname(directory);
    if (parent === directory) return false;
    directory = parent;
  }
}
