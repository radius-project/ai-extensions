// Canvas adapter — shared state + small presentation utilities used by both the
// page renderers and the request/route handlers.
//
// `sharedCredentials` is the adapter's persistent OIDC credential cache, keyed by
// provider; it is loaded once at module init and mutated in place (never
// reassigned by callers), so importers see a live view of the same object.

import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { resolvePluginRoot } from "./plugin-root.js";
import { errorMessage } from "./runtime/util.js";

export interface CredentialProfile {
  [key: string]: unknown;
  name?: unknown;
  provider?: unknown;
  status?: unknown;
  user?: unknown;
  tenantId?: unknown;
  tenantName?: unknown;
  subscriptionId?: unknown;
  subscriptionName?: unknown;
  accountId?: unknown;
  region?: unknown;
  roleArn?: unknown;
  updatedAt?: unknown;
}

export interface CredentialProfileInput {
  name?: string;
  provider?: string;
  user?: string;
  tenantId?: string;
  tenantName?: string;
  subscriptionId?: string;
  subscriptionName?: string;
  accountId?: string;
  region?: string;
  roleArn?: string;
}

export interface CloudCredential {
  [key: string]: unknown;
  message?: unknown;
  tenantId?: unknown;
  tenantName?: unknown;
  subscriptionId?: unknown;
  subscriptionName?: unknown;
  clientId?: unknown;
  clientName?: unknown;
  accountId?: unknown;
  accountName?: unknown;
  region?: unknown;
}

export interface SharedCredentials {
  [key: string]: unknown;
  azure?: unknown;
  aws?: unknown;
  profiles?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function cloudCredential(value: unknown): CloudCredential {
  return isRecord(value) ? value : {};
}

const __dirname_ext =
  typeof import.meta.url !== "undefined" ?
    dirname(fileURLToPath(import.meta.url))
  : ".";

export function resolveCredentialsFilePath(
  environment: NodeJS.ProcessEnv = process.env,
  moduleDirectory = __dirname_ext
): string {
  const configured = environment.RADIUS_CREDENTIALS_FILE?.trim();
  return (
    configured ||
    join(resolvePluginRoot(moduleDirectory), ".radius-credentials.json")
  );
}

const CREDS_FILE = resolveCredentialsFilePath();

export let sharedCredentials: SharedCredentials = {};
try {
  const stored: unknown = JSON.parse(readFileSync(CREDS_FILE, "utf8"));
  if (isRecord(stored)) sharedCredentials = stored;
} catch {}

function writeCredentialsFile(credentials: SharedCredentials): void {
  try {
    writeFileSync(CREDS_FILE, JSON.stringify(credentials, null, 2));
  } catch (error) {
    throw new Error(
      `Could not write the Radius credentials file: ${errorMessage(error)}`,
      { cause: error }
    );
  }
}

// Throws when the file cannot be written, so that no caller reports a change
// that is not on disk.
export function saveCredentials(): void {
  writeCredentialsFile(sharedCredentials);
}

// ── Credential profiles ──────────────────────────────────────────────────────
// Reusable per-repo credential profiles backing the Environments → Credentials
// tab. Each profile captures a verified cloud account (provider + tenant/
// subscription or AWS account/region) that environment creation then references.
// Persisted alongside the OIDC cache in `.radius-credentials.json` under a
// `profiles` map keyed by "owner/repo".
function profilesRoot(): Record<string, unknown> {
  const profiles = sharedCredentials.profiles;
  if (isRecord(profiles)) return profiles;
  const empty: Record<string, unknown> = {};
  sharedCredentials.profiles = empty;
  return empty;
}

export function listCredentialProfiles(repo: string): CredentialProfile[] {
  const root = profilesRoot();
  const list = root[repo];
  return Array.isArray(list) ? list.filter(isRecord) : [];
}

// Writes the repo's new profile list to the file first, and changes memory
// only after the write succeeds. A failed write throws and leaves the stored
// profile lists as they were, so the list never shows a change that the file
// does not have.
function storeProfiles(repo: string, profiles: unknown[]): void {
  const root = profilesRoot();
  writeCredentialsFile({
    ...sharedCredentials,
    profiles: { ...root, [repo]: profiles }
  });
  root[repo] = profiles;
}

// Upsert a profile by name (case-insensitive) for a repo and write it to the
// credentials file. Throws if the write fails.
export function saveCredentialProfile(
  repo: string,
  profile: CredentialProfileInput | null | undefined
): CredentialProfile | null {
  if (!repo || !profile) return null;
  // Trim first so a whitespace-only name (e.g. "   ") is rejected rather than
  // persisted as an empty-string profile name.
  const name = String(profile.name || "").trim();
  if (!name) return null;
  // A copy, so the edits below do not reach memory before the write succeeds.
  const list = listCredentialProfiles(repo);
  const entry: CredentialProfile = {
    name,
    provider: profile.provider === "aws" ? "aws" : "azure",
    status: "verified",
    user: profile.user || "",
    tenantId: profile.tenantId || "",
    tenantName: profile.tenantName || "",
    subscriptionId: profile.subscriptionId || "",
    subscriptionName: profile.subscriptionName || "",
    accountId: profile.accountId || "",
    region: profile.region || "",
    roleArn: profile.roleArn || "",
    updatedAt: new Date().toISOString()
  };
  const idx = list.findIndex(
    (p) => String(p.name).toLowerCase() === name.toLowerCase()
  );
  if (idx >= 0) list[idx] = { ...list[idx], ...entry };
  else list.push(entry);
  storeProfiles(repo, list);
  return entry;
}

// Throws if the credentials file write fails.
export function deleteCredentialProfile(repo: string, name: unknown): boolean {
  const root = profilesRoot();
  const list = root[repo];
  if (!Array.isArray(list)) return false;
  const lower = String(name || "").toLowerCase();
  let deleted = false;
  const next = list.filter((profile) => {
    if (!isRecord(profile)) return false;
    const matches = String(profile.name).toLowerCase() === lower;
    if (matches) deleted = true;
    return !matches;
  });
  // No match and no malformed entry to drop: nothing changes, so there is
  // nothing to write.
  if (next.length === list.length) return false;
  storeProfiles(repo, next);
  return deleted;
}
