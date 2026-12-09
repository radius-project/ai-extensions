import {
  appendFileSync,
  existsSync,
  readFileSync,
  readdirSync,
  realpathSync
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// ncc only writes notices for the packages it resolves. Some dependencies ship
// a prebuilt file that already inlines other npm packages (glob 14 inlines
// minimatch, brace-expansion, lru-cache and others), so those notices are
// missing. This finds them through the prebuilt file's source map and appends
// them to ncc's notices file.

export interface InlinedPackage {
  label: string;
  license: string;
  text: string;
}

interface StatsModule {
  nameForCondition?: string;
  modules?: StatsModule[];
}

const PACKAGE_IN_PATH = /node_modules\/((?:@[^/]+\/)?[^/]+)/g;
const LICENSE_FILE = /^(licen[cs]e|copying)(\.|-|$)/i;

function toPosix(path: string): string {
  return path.replaceAll("\\", "/");
}

function lastPackageName(path: string): string | undefined {
  return [...toPosix(path).matchAll(PACKAGE_IN_PATH)].at(-1)?.[1];
}

function readJson(path: string): unknown {
  return JSON.parse(readFileSync(path, "utf8"));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function bundledDependencyFiles(stats: unknown, root: string): string[] {
  if (!isRecord(stats) || !Array.isArray(stats.modules)) {
    throw new Error("ncc stats do not contain a modules list");
  }
  const files = new Set<string>();
  const visit = (modules: StatsModule[]): void => {
    for (const module of modules) {
      const name = module.nameForCondition;
      if (name && toPosix(name).includes("/node_modules/")) {
        files.add(resolve(root, name));
      }
      visit(module.modules ?? []);
    }
  };
  visit(stats.modules as StatsModule[]);
  return [...files].sort();
}

function sourceMapPath(file: string): string | undefined {
  const content = readFileSync(file, "utf8");
  const url = [...content.matchAll(/\/\/# sourceMappingURL=(\S+)/g)].at(
    -1
  )?.[1];
  if (url && !url.startsWith("data:")) {
    const linked = join(dirname(file), url);
    if (existsSync(linked)) {
      return linked;
    }
  }
  return existsSync(`${file}.map`) ? `${file}.map` : undefined;
}

export function inlinedPackageNames(file: string): string[] {
  const mapPath = sourceMapPath(file);
  if (!mapPath) {
    return [];
  }
  const map = readJson(mapPath);
  if (!isRecord(map) || !Array.isArray(map.sources)) {
    throw new Error(`${mapPath} has no sources list`);
  }
  const owner = lastPackageName(file);
  const names = new Set<string>();
  for (const source of map.sources) {
    const name =
      typeof source === "string" ? lastPackageName(source) : undefined;
    if (name && name !== owner) {
      names.add(name);
    }
  }
  return [...names].sort();
}

// Keeps the input's own separators, so Windows paths stay native.
export function packageDirectory(file: string): string {
  const posix = toPosix(file);
  const name = lastPackageName(posix);
  if (!name) {
    throw new Error(`${file} is not inside node_modules`);
  }
  const marker = `node_modules/${name}`;
  return file.slice(0, posix.lastIndexOf(marker) + marker.length);
}

function readManifest(directory: string): Record<string, unknown> {
  const path = join(directory, "package.json");
  const manifest = readJson(path);
  if (!isRecord(manifest)) {
    throw new Error(`${path} is not an object`);
  }
  return manifest;
}

function resolveDependency(from: string, name: string): string | undefined {
  let directory = from;
  let parent = from;
  do {
    directory = parent;
    const candidate = join(directory, "node_modules", name);
    if (existsSync(join(candidate, "package.json"))) {
      return realpathSync(candidate);
    }
    parent = dirname(directory);
  } while (parent !== directory);
  return undefined;
}

// Breadth-first through the owner's installed dependency graph, so the
// closest installed copy of the inlined package wins.
export function findInlinedPackage(
  ownerDirectory: string,
  name: string
): string {
  const start = realpathSync(ownerDirectory);
  const queue = [start];
  const seen = new Set(queue);
  for (const directory of queue) {
    const dependencies = readManifest(directory).dependencies;
    const names =
      isRecord(dependencies) ? Object.keys(dependencies).sort() : [];
    for (const dependency of names) {
      const resolved = resolveDependency(directory, dependency);
      if (!resolved) {
        continue;
      }
      if (dependency === name) {
        return resolved;
      }
      if (!seen.has(resolved)) {
        seen.add(resolved);
        queue.push(resolved);
      }
    }
  }
  throw new Error(
    `${name} is inlined in ${start} but is not in its installed dependencies`
  );
}

function describePackage(directory: string): { id: string; license: string } {
  const manifest = readManifest(directory);
  const license =
    typeof manifest.license === "string" ? manifest.license : "UNKNOWN";
  return { id: `${manifest.name}@${manifest.version}`, license };
}

// The owner's manifest only gives a range for an inlined package, so the
// embedded release can be older than the installed one. Name the installed
// copy as the notice source rather than as the embedded version.
function noticeLabel(name: string, owner: string, installed: string): string {
  return `${name} (inlined in ${owner}; notice from installed ${installed})`;
}

function licenseText(directory: string): string {
  const file = readdirSync(directory)
    .filter((entry) => LICENSE_FILE.test(entry))
    .sort()[0];
  if (!file) {
    throw new Error(`${directory} has no license file`);
  }
  return readFileSync(join(directory, file), "utf8").trim();
}

export function collectInlinedPackages(files: string[]): InlinedPackage[] {
  const notices = new Map<string, InlinedPackage>();
  for (const file of files) {
    const names = inlinedPackageNames(file);
    if (names.length === 0) {
      continue;
    }
    const ownerDirectory = packageDirectory(file);
    const owner = describePackage(ownerDirectory).id;
    for (const name of names) {
      const directory = findInlinedPackage(ownerDirectory, name);
      const { id, license } = describePackage(directory);
      const label = noticeLabel(name, owner, id);
      notices.set(label, { label, license, text: licenseText(directory) });
    }
  }
  return [...notices.values()].sort((a, b) => a.label.localeCompare(b.label));
}

export function renderNotices(packages: InlinedPackage[]): string {
  return packages
    .map(({ label, license, text }) => `\n${label}\n${license}\n${text}\n`)
    .join("");
}

export function appendInlinedLicenses(
  statsPath: string,
  licensesPath: string,
  root: string
): number {
  const files = bundledDependencyFiles(readJson(statsPath), root);
  const packages = collectInlinedPackages(files);
  appendFileSync(licensesPath, renderNotices(packages));
  return packages.length;
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [statsPath, licensesPath] = process.argv.slice(2);
  if (!statsPath || !licensesPath) {
    throw new Error(
      "usage: licenses.ts <ncc-stats.json> <third-party-licenses.txt>"
    );
  }
  appendInlinedLicenses(statsPath, licensesPath, process.cwd());
}
