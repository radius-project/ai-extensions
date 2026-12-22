// The developer's gcloud session, checked against a GCP credential profile:
// gcloud has a signed-in account, and the project ID names the project number
// the profile records. Only reads.

export interface GcloudResult {
  code: number | string;
  stdout: string;
  stderr: string;
  timedOut?: boolean;
}

export type GcloudRunner = (args: string[]) => Promise<GcloudResult>;

export type GcloudSessionResult =
  | { ok: true; user: string; projectNumber: string }
  | { ok: false; code: string; message: string };

export function gcloudSucceeded(result: GcloudResult): boolean {
  return result.code === 0 || result.code === "0";
}

export function gcloudError(result: GcloudResult): string {
  if (result.timedOut) return "gcloud timed out.";
  const text = (result.stderr || result.stdout).trim();
  return text.slice(0, 600) || `gcloud exited with ${result.code}.`;
}

export async function verifyGcloudSession(
  input: { projectId: string; projectNumber: string },
  runGcloud: GcloudRunner
): Promise<GcloudSessionResult> {
  const account = await runGcloud([
    "config",
    "get-value",
    "account",
    "--quiet"
  ]);
  if (!gcloudSucceeded(account))
    return {
      ok: false,
      code: "gcloud-unavailable",
      message: `Could not run gcloud: ${gcloudError(account)} Install the Google Cloud CLI, then retry.`
    };
  const user = account.stdout.trim();
  if (!user)
    return {
      ok: false,
      code: "gcloud-login-required",
      message:
        'gcloud has no signed-in account. Run "gcloud auth login", then verify again.'
    };
  const project = await runGcloud([
    "projects",
    "describe",
    input.projectId,
    "--format=json",
    "--quiet"
  ]);
  if (!gcloudSucceeded(project))
    return {
      ok: false,
      code: "gcp-project-unreadable",
      message: `gcloud could not read project ${input.projectId} as ${user}: ${gcloudError(project)}`
    };
  let number = "";
  try {
    const parsed: unknown = JSON.parse(project.stdout);
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      "projectNumber" in parsed
    )
      number = String(parsed.projectNumber);
  } catch {
    number = "";
  }
  if (number !== input.projectNumber)
    return {
      ok: false,
      code: "gcp-project-mismatch",
      message: `Project ${input.projectId} has project number ${number || "unknown"}, not ${input.projectNumber}. Correct the project number, then verify again.`
    };
  return { ok: true, user, projectNumber: number };
}
