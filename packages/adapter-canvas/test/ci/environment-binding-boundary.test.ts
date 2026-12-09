import path from "node:path";
import { readdir, readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import * as ts from "typescript/unstable/ast";
import { createVirtualFileSystem } from "typescript/unstable/fs";
import { API } from "typescript/unstable/sync";

const roots = [
  "runtime/production-environment-binding.ts",
  "runtime/environment-tools.ts"
];
const sourceRoot = fileURLToPath(new URL("../../src/", import.meta.url));

async function sources(directory = ""): Promise<Array<[string, string]>> {
  const entries = await readdir(path.join(sourceRoot, directory), {
    withFileTypes: true
  });
  return (
    await Promise.all(
      entries.map(async (entry): Promise<Array<[string, string]>> => {
        const name = path.posix.join(directory, entry.name);
        if (entry.isDirectory()) return sources(name);
        if (!/\.(ts|mjs)$/.test(name) || /\.test\.ts$/.test(name)) return [];
        return [[name, await readFile(path.join(sourceRoot, name), "utf8")]];
      })
    )
  ).flat();
}

function imports(source: ts.SourceFile): string[] {
  const result: string[] = [];
  const visit = (node: ts.Node): void => {
    const expression =
      ts.isImportDeclaration(node) || ts.isExportDeclaration(node) ?
        node.moduleSpecifier
      : ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument) ?
        node.argument.literal
      : (
        ts.isCallExpression(node) &&
        node.expression.kind === ts.SyntaxKind.ImportKeyword
      ) ?
        node.arguments[0]
      : ts.isExternalModuleReference(node) ? node.expression
      : undefined;
    if (expression && ts.isStringLiteral(expression)) {
      result.push(expression.text);
    }
    node.forEachChild(visit);
  };
  visit(source);
  return result;
}

function check(entries: Array<[string, string]>, start: string[]) {
  const root = "/environment-binding";
  const config = `${root}/tsconfig.json`;
  const files = Object.fromEntries(
    entries.map(([name, text]) => [`${root}/${name}`, text])
  );
  const api = new API({
    cwd: root,
    fs: createVirtualFileSystem({
      ...files,
      [config]: JSON.stringify({
        compilerOptions: { noLib: true, noResolve: true, allowJs: true },
        files: Object.keys(files)
      })
    })
  });
  try {
    const snapshot = api.updateSnapshot({ openProjects: [config] });
    try {
      const project = snapshot.getProject(config);
      if (!project) throw new Error("Missing environment boundary project.");
      const visited = new Set<string>();
      const violations: string[] = [];
      const scan = (name: string, chain: string[]): void => {
        if (
          name === "server.ts" ||
          name === "shared.ts" ||
          (name.startsWith("server/") &&
            !name.startsWith("server/services/")) ||
          name.startsWith("pages/")
        ) {
          violations.push(chain.join(" -> "));
          return;
        }
        if (visited.has(name)) return;
        visited.add(name);
        const source = project.program.getSourceFile(`${root}/${name}`);
        if (!source) throw new Error(`Cannot trace local dependency: ${name}`);
        for (const specifier of imports(source)) {
          if (!specifier.startsWith(".")) continue;
          const dependency = path.posix
            .join(path.posix.dirname(name), specifier)
            .replace(/\.js$/, ".ts");
          scan(dependency, [...chain, dependency]);
        }
      };
      for (const name of start) scan(name, [name]);
      return violations;
    } finally {
      snapshot.dispose();
    }
  } finally {
    api.close();
  }
}

it("keeps the production binding and tool handlers independent of Canvas HTTP and state", async () => {
  expect(check(await sources(), roots)).toEqual([]);
});

it("rejects transitive type-only, re-exported, and dynamically imported Canvas dependencies", () => {
  expect(
    check(
      [
        ["runtime/start.ts", 'import type { Entry } from "./entry.js";'],
        [
          "runtime/entry.ts",
          'export type Entry = import("../shared.js").CanvasState;\n' +
            'export type { Route } from "../server/routes/sample.js";\n' +
            'export const load = () => import("../server.js");\n' +
            'export type { Context } from "../server/request-context.js";\n' +
            'export { render } from "../pages/shell.js";'
        ]
      ],
      ["runtime/start.ts"]
    )
  ).toEqual([
    "runtime/start.ts -> runtime/entry.ts -> shared.ts",
    "runtime/start.ts -> runtime/entry.ts -> server/routes/sample.ts",
    "runtime/start.ts -> runtime/entry.ts -> server.ts",
    "runtime/start.ts -> runtime/entry.ts -> server/request-context.ts",
    "runtime/start.ts -> runtime/entry.ts -> pages/shell.ts"
  ]);
});
