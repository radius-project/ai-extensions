// Canvas adapter — shared state + small presentation utilities used by both the
// page renderers and the request/route handlers.
//
// `sharedCredentials` is the adapter's persistent OIDC credential cache, keyed by
// provider; it is loaded once at module init and mutated in place (never
// reassigned by callers), so importers see a live view of the same object.

import { readFileSync, writeFileSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { isPluginCloudName } from "@radius-project/core";
import { resolvePluginRoot } from "./plugin-root.js";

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
  projectId?: unknown;
  projectNumber?: unknown;
  // Plugin clouds only: where resources go and how to sign in, never a key.
  scope?: unknown;
  credential?: unknown;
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
  projectId?: string;
  projectNumber?: string;
  scope?: Readonly<Record<string, string>>;
  credential?: string;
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

export function saveCredentials(): void {
  try {
    writeFileSync(CREDS_FILE, JSON.stringify(sharedCredentials, null, 2));
  } catch {}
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

// Upsert a profile by name (case-insensitive) for a repo, then persist.
export function saveCredentialProfile(
  repo: string,
  profile: CredentialProfileInput | null | undefined
): CredentialProfile | null {
  if (!repo || !profile) return null;
  // Trim first so a whitespace-only name (e.g. "   ") is rejected rather than
  // persisted as an empty-string profile name.
  const name = String(profile.name || "").trim();
  if (!name) return null;
  const root = profilesRoot();
  const list = listCredentialProfiles(repo);
  root[repo] = list;
  const entry: CredentialProfile = {
    name,
    provider:
      (
        profile.provider === "aws" ||
        profile.provider === "gcp" ||
        (profile.scope && isPluginCloudName(profile.provider ?? ""))
      ) ?
        profile.provider
      : "azure",
    status: "verified",
    user: profile.user || "",
    tenantId: profile.tenantId || "",
    tenantName: profile.tenantName || "",
    subscriptionId: profile.subscriptionId || "",
    subscriptionName: profile.subscriptionName || "",
    accountId: profile.accountId || "",
    region: profile.region || "",
    roleArn: profile.roleArn || "",
    projectId: profile.projectId || "",
    projectNumber: profile.projectNumber || "",
    ...(profile.scope ?
      { scope: profile.scope, credential: profile.credential || "" }
    : {}),
    updatedAt: new Date().toISOString()
  };
  const idx = list.findIndex(
    (p) => String(p.name).toLowerCase() === name.toLowerCase()
  );
  if (idx >= 0) list[idx] = { ...list[idx], ...entry };
  else list.push(entry);
  saveCredentials();
  return entry;
}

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
  root[repo] = next;
  saveCredentials();
  return deleted;
}
