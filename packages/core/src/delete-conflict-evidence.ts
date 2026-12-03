// Match the control plane's conflict phrase, which survives CLI error wrapping.
const IN_PROGRESS_STATE = /in progress state:\s*"?([A-Za-z]+)"?/i;

export function deleteApplicationNameFromResult(value: unknown): string | null {
  if (
    !value ||
    typeof value !== "object" ||
    !("resourceType" in value) ||
    value.resourceType !== "application" ||
    !("name" in value) ||
    typeof value.name !== "string" ||
    !value.name.trim()
  )
    return null;
  return value.name.trim();
}

type DeleteConflictEvidence =
  | { state: "unreadable" }
  | { state: "wrong-application" }
  | { state: "clear" }
  | { state: "conflict"; resourceState: string; forced: boolean };

export function evaluateDeleteConflictEvidence(
  source: string | undefined,
  application: string
): DeleteConflictEvidence {
  if (typeof source !== "string" || !source.trim())
    return { state: "unreadable" };
  let payload: unknown;
  try {
    payload = JSON.parse(source);
  } catch {
    return { state: "unreadable" };
  }
  if (!payload || typeof payload !== "object" || Array.isArray(payload))
    return { state: "unreadable" };

  const name = deleteApplicationNameFromResult(payload);
  if (!name || name.toLowerCase() !== application.trim().toLowerCase())
    return { state: "wrong-application" };
  if (!("outcome" in payload) || payload.outcome !== "failed")
    return { state: "clear" };

  const output =
    "output" in payload && typeof payload.output === "string" ?
      payload.output
    : "";
  const match = IN_PROGRESS_STATE.exec(output);
  if (!match) return { state: "clear" };
  return {
    state: "conflict",
    resourceState: match[1],
    forced: "forced" in payload && payload.forced === true
  };
}
