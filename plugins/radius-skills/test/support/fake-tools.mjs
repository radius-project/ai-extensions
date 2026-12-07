// Loaded through NODE_OPTIONS=--import into every Node process that a stage
// skill script test starts. The harness links Node as `rad` and `bicep`, so a
// process started under one of those names answers as that CLI and exits
// before Node loads the subcommand as a script. Any other process, such as
// the stage script itself, gets a fetch that answers only from
// FAKE_FETCH_RESPONSES, so no test reaches the network. An answer is a body,
// an HTTP status, a response object, or a list of them that the process gets
// in order, the last one again after the list ends. A response object sets
// `status`, `headers`, and a body of `size` bytes, fails the request with
// `error`: "timeout" or "network", or `redirect`s to another URL, which fails
// the request as Node's fetch does when the caller sets redirect: "error".
//
// Fake rad:
//   version             prints {"release", "commit"} from FAKE_RAD_RELEASE
//                       and FAKE_RAD_COMMIT.
//   bicep publish-extension --from-file <schema> --target <file>
//                       fails with the text after `# fake-rad-error: ` in the
//                       schema, printed on stdout as rad does, or writes the
//                       target.
// Fake Bicep:
//   build <file> [--diagnostics-format sarif] [--stdout]
//                       compiles to the `template` on the file's
//                       `// fake-bicep <json>` line, and prints each of its
//                       `diagnostics`, such as "(2,1) : Error BCP057: ...",
//                       on stderr: as a text line after the file's path, or
//                       with --diagnostics-format sarif as a SARIF result in
//                       the form that Bicep 0.42.1 writes (a warning has no
//                       level, an Info is a "note", and the file is a file
//                       URI). A `stderr` string replaces that output, such as
//                       captured SARIF. An Error fails the build, and an
//                       `exitCode` sets the exit code. A build that fails
//                       prints no template. A blank file compiles to a
//                       template without resources that records
//                       FAKE_BICEP_VERSION (0.46.1 by default) as the Bicep
//                       version, as a real compile records it.
//   restore             succeeds.

import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const MARKER = "// fake-bicep ";
const DIAGNOSTIC = /^\((\d+),(\d+)\) : (Error|Warning|Info) ([\w-]+): (.*)$/u;
const SARIF_LEVELS = { Error: "error", Info: "note" };
const RAD_ERROR = "# fake-rad-error: ";

function exit(status, stdout = "", stderr = "") {
  // process.exit can drop buffered writes to a pipe, so write synchronously.
  fs.writeSync(1, stdout);
  fs.writeSync(2, stderr);
  process.exit(status);
}

function lineAfter(text, prefix) {
  return text
    .split(/\r?\n/u)
    .find((line) => line.startsWith(prefix))
    ?.slice(prefix.length);
}

function rad(command, args) {
  if (command === "version")
    exit(
      0,
      `${JSON.stringify({
        release: process.env.FAKE_RAD_RELEASE ?? "0.60.0",
        commit: process.env.FAKE_RAD_COMMIT ?? "1".repeat(40)
      })}\n`
    );

  if (command === "bicep" && args[0] === "publish-extension") {
    const schema = args[args.indexOf("--from-file") + 1];
    const target = args[args.indexOf("--target") + 1];
    const error = lineAfter(fs.readFileSync(schema, "utf8"), RAD_ERROR);

    if (error !== undefined) exit(1, `${error}\n`);
    fs.writeFileSync(target, "fake custom types extension\n");
    exit(0);
  }
  exit(
    2,
    "",
    `fake rad: unsupported command ${[command, ...args].join(" ")}\n`
  );
}

// The diagnostics as Bicep prints them on stderr.
function diagnosticOutput(file, diagnostics, sarif) {
  if (!sarif)
    return diagnostics.map((diagnostic) => `${file}${diagnostic}\n`).join("");
  const results = diagnostics.map((diagnostic) => {
    const [, line, column, level, ruleId, text] = DIAGNOSTIC.exec(diagnostic);

    return {
      ruleId,
      ...(SARIF_LEVELS[level] ? { level: SARIF_LEVELS[level] } : {}),
      message: { text },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: pathToFileURL(file).href },
            region: { startLine: Number(line), charOffset: Number(column) }
          }
        }
      ]
    };
  });

  return `${JSON.stringify(
    {
      $schema:
        "https://schemastore.azurewebsites.net/schemas/json/sarif-2.1.0-rtm.6.json",
      version: "2.1.0",
      runs: [
        {
          tool: { driver: { name: "bicep" } },
          results,
          columnKind: "utf16CodeUnits"
        }
      ]
    },
    null,
    2
  )}\n`;
}

function build(args) {
  const file = args[0];
  const format = args.indexOf("--diagnostics-format");
  const sarif = format !== -1 && args[format + 1] === "sarif";
  const text = fs.readFileSync(file, "utf8");

  if (!text.trim())
    exit(
      0,
      JSON.stringify({
        metadata: {
          _generator: {
            name: "bicep",
            version: `${process.env.FAKE_BICEP_VERSION ?? "0.46.1"}.0`
          }
        },
        resources: {}
      }),
      diagnosticOutput(file, [], sarif)
    );
  const result = lineAfter(text, MARKER);

  if (result === undefined)
    exit(1, "", `fake bicep: ${file} has no ${MARKER.trim()} line\n`);
  const { template, diagnostics = [], exitCode, stderr } = JSON.parse(result);
  const status =
    exitCode ??
    Number(diagnostics.some((diagnostic) => diagnostic.includes(" : Error ")));

  exit(
    status,
    status === 0 ? JSON.stringify(template) : "",
    stderr ?? diagnosticOutput(file, diagnostics, sarif)
  );
}

function bicep(command, args) {
  if (command === "build") build(args);

  if (command === "restore") exit(0);
  exit(
    2,
    "",
    `fake bicep: unsupported command ${[command, ...args].join(" ")}\n`
  );
}

const role = path
  .basename(process.argv0)
  .replace(/\.exe$/iu, "")
  .toLowerCase();
// Node reads the subcommand as the script path, so only its name counts.
const command = path.basename(process.argv[1] ?? "");

if (role === "rad") rad(command, process.argv.slice(2));
else if (role === "bicep") bicep(command, process.argv.slice(2));
else {
  const calls = new Map();

  globalThis.fetch = async (url, init) => {
    const responses = JSON.parse(process.env.FAKE_FETCH_RESPONSES ?? "{}");
    const key = String(url);
    const answers = [responses[key]].flat();
    const call = calls.get(key) ?? 0;
    const answer = answers[Math.min(call, answers.length - 1)];

    calls.set(key, call + 1);

    if (answer === undefined)
      throw new Error(`fake fetch has no response for ${key}`);

    if (typeof answer === "number") return new Response("", { status: answer });
    if (typeof answer === "string")
      return new Response(answer, { status: 200 });
    if (answer.error === "timeout")
      throw new DOMException("The operation timed out.", "TimeoutError");
    if (answer.error === "network") throw new TypeError("fetch failed");
    if (answer.redirect !== undefined) {
      if (init?.redirect === "error")
        throw new TypeError("fetch failed", {
          cause: new Error("unexpected redirect")
        });
      return globalThis.fetch(answer.redirect, init);
    }
    return new Response("x".repeat(answer.size ?? 0), {
      status: answer.status ?? 200,
      headers: answer.headers
    });
  };
}
