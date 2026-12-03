export function readDispatchResponse(stdout: string) {
  const raw =
    /^HTTP\/\d+(?:\.\d+)? (\d{3})(?: [^\r\n]*)?\r?\n((?:[^\r\n]+\r?\n)*)\r?\n([\s\S]*)$/u.exec(
      stdout
    );
  if (
    !raw ||
    (raw[2] &&
      !raw[2]
        .trimEnd()
        .split(/\r?\n/u)
        .every((line) => /^[\w-]+:/u.test(line))) ||
    /^\s*HTTP\/\S+ \d{3}/u.test(raw[3])
  )
    return null;
  const [, status, headers, body] = raw;
  return { status, headers, body };
}

export function dispatchWasRejected(status: string) {
  return ["400", "401", "403", "404", "422", "429"].includes(status);
}

export function applicationDeleteRunTitle(
  target: { environment: string; application: string },
  correlation: string
) {
  return `Radius - Delete ${target.environment} [radius:v1 app=${target.application}] ${correlation}`;
}
