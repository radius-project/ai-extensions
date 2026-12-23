import { Readable } from "node:stream";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { isUuid } from "../../azure-oidc.js";
import {
  azureDiscoveryContract,
  commandLine,
  TEST_KUBECONFIG_PATH,
  temporaryKubeconfigDouble
} from "../../../test/support/azure-discovery-contract.js";
import { createRequestContext } from "../request-context.js";
import {
  createAzureDiscoveryRoutes,
  handleDiscoverGke,
  handleAzureAppServesRepos,
  handleDiscover,
  handleListAzureAppRegistrations,
  type AzureCommandResult,
  type AzureDiscoveryDependencies
} from "./azure-discovery.js";
import type { CanvasServerEntry } from "../types.js";

interface Recording {
  contentType: string | undefined;
  headers: Array<[string, string]>;
  status: number;
  body: string;
}

function recorder() {
  const recording: Recording = {
    contentType: undefined,
    headers: [],
    status: 0,
    body: ""
  };
  const target = {
    setHeader(name: string, value: string) {
      recording.headers.push([name, value]);
      if (name === "Content-Type") recording.contentType = value;
      return this;
    },
    writeHead(status: number) {
      recording.status = status;
      return this;
    },
    end(value = "") {
      recording.body += value;
      return this;
    }
  };
  return {
    recording,
    response: target as unknown as ServerResponse<IncomingMessage>
  };
}

function request(url: string, body?: string): IncomingMessage {
  return Object.assign(Readable.from(body === undefined ? [] : [body]), {
    url,
    method: body === undefined ? "GET" : "POST",
    headers: {}
  }) as unknown as IncomingMessage;
}

// Exact argv vectors these two routes are allowed to issue. The fake keys on the
// full joined command line and throws on anything else, so a dropped
// `--show-mine`, a changed `--query` projection, or one route issuing the
// other's invocation fails loudly instead of matching a looser key.
const ARGV = {
  list:
    "az ad app list --show-mine --query " +
    "[].{appId:appId,displayName:displayName,createdDateTime:createdDateTime} -o json",
  fic: (appId: string) =>
    `az ad app federated-credential list --id ${appId} --query [].subject -o json`
};

interface AzScript {
  [commandLine: string]: Partial<AzureCommandResult> | { throws: unknown };
}

function azFake(script: AzScript) {
  const calls: string[] = [];
  const runAz: AzureDiscoveryDependencies["runAz"] = (command, args) => {
    const line = [command, ...args].join(" ");
    calls.push(line);
    const scripted = script[line];
    if (!scripted) throw new Error(`unscripted az call: ${line}`);
    if ("throws" in scripted) return Promise.reject(scripted.throws);
    return Promise.resolve({
      code: scripted.code ?? 0,
      stdout: scripted.stdout ?? "",
      stderr: scripted.stderr ?? ""
    });
  };
  return { calls, runAz };
}

// Fakes throw on anything the route is not supposed to reach, so an accidental
// widening of the dependency surface fails loudly. `isUuid` is the exception:
// it is the real pure `azure-oidc` predicate, injected exactly as the
// composition root injects it, because a double for a pure function controls
// nothing and could only diverge from production.
function dependencies(
  overrides: Partial<AzureDiscoveryDependencies> = {}
): AzureDiscoveryDependencies {
  return {
    runAz: () => {
      throw new Error("runAz not stubbed");
    },
    runCli: () => {
      throw new Error("runCli not stubbed");
    },
    isUuid,
    createTemporaryKubeconfig: () => temporaryKubeconfigDouble(),
    parseServedReposFromSubjects: () => {
      throw new Error("parseServedReposFromSubjects not stubbed");
    },
    ...overrides
  };
}

type Handler = (
  context: ReturnType<typeof createRequestContext>,
  deps: AzureDiscoveryDependencies
) => Promise<void>;

async function run(
  url: string,
  handler: Handler,
  deps: AzureDiscoveryDependencies,
  body?: string
): Promise<Recording> {
  const { recording, response } = recorder();
  const context = createRequestContext(
    request(url, body),
    response,
    "panel-a",
    new Map<string, CanvasServerEntry>()
  );
  await handler(context, deps);
  return recording;
}

describe("azure-discovery routes (SU-08)", () => {
  it("declares exactly the four routes it owns", () => {
    expect(Object.keys(createAzureDiscoveryRoutes(dependencies()))).toEqual([
      "GET /api/list-azure-app-registrations",
      "GET /api/azure-app-serves-repos",
      "POST /api/discover",
      "POST /api/discover-gke"
    ]);
  });

  describe("GET /api/list-azure-app-registrations", () => {
    it("projects only the three picker fields and drops entries without an appId", async () => {
      const az = azFake({
        [ARGV.list]: {
          stdout: JSON.stringify([
            {
              appId: "a1",
              displayName: "App One",
              createdDateTime: "2024-01-01",
              extra: "dropped"
            },
            { displayName: "no app id" },
            null,
            "not an object",
            ["nested", "array"],
            { appId: "", displayName: "empty app id" },
            { appId: "a2" }
          ])
        }
      });
      const recording = await run(
        "/api/list-azure-app-registrations",
        handleListAzureAppRegistrations,
        dependencies({ runAz: az.runAz })
      );

      expect(az.calls).toEqual([ARGV.list]);
      expect(recording.status).toBe(200);
      expect(recording.contentType).toBe("application/json");
      // `displayName` and `createdDateTime` are absent rather than null when the
      // CLI omits them, because JSON.stringify drops undefined properties.
      expect(recording.body).toBe(
        '{"apps":[{"appId":"a1","displayName":"App One","createdDateTime":"2024-01-01"},{"appId":"a2"}]}'
      );
    });

    it("reports a non-zero az exit as 400 and echoes stderr twice", async () => {
      const az = azFake({
        [ARGV.list]: { code: 1, stderr: "az: not logged in" }
      });
      const recording = await run(
        "/api/list-azure-app-registrations",
        handleListAzureAppRegistrations,
        dependencies({ runAz: az.runAz })
      );

      expect(recording.status).toBe(400);
      expect(recording.contentType).toBe("application/json");
      // stderr reaches the caller both interpolated into the message and raw in
      // `azError`; the picker renders the first and diagnoses on the second.
      expect(JSON.parse(recording.body)).toEqual({
        error: "Failed to list App Registrations: az: not logged in",
        code: "app-list-failed",
        azError: "az: not logged in"
      });
    });

    it("treats a string exit code as a failure", async () => {
      // The runner reports a spawn errno as a string, and `!== 0` is strict, so
      // "ENOENT" is a failure. Pinned because the success path is the one that
      // would silently swallow it.
      const az = azFake({
        [ARGV.list]: { code: "ENOENT", stdout: "[]", stderr: "az missing" }
      });
      const recording = await run(
        "/api/list-azure-app-registrations",
        handleListAzureAppRegistrations,
        dependencies({ runAz: az.runAz })
      );

      expect(recording.status).toBe(400);
      expect((JSON.parse(recording.body) as { code: string }).code).toBe(
        "app-list-failed"
      );
    });

    it("reports unparsable and non-array output alike as app-list-parse", async () => {
      for (const stdout of ["not json", '{"apps":[]}', '"a string"', "null"]) {
        const az = azFake({ [ARGV.list]: { stdout } });
        const recording = await run(
          "/api/list-azure-app-registrations",
          handleListAzureAppRegistrations,
          dependencies({ runAz: az.runAz })
        );

        expect(recording.status, stdout).toBe(400);
        expect(JSON.parse(recording.body), stdout).toEqual({
          error: "The App Registration list returned an unexpected result.",
          code: "app-list-parse"
        });
      }
    });

    it("answers an empty list when az returns an empty array", async () => {
      const az = azFake({ [ARGV.list]: { stdout: "[]" } });
      const recording = await run(
        "/api/list-azure-app-registrations",
        handleListAzureAppRegistrations,
        dependencies({ runAz: az.runAz })
      );

      expect(recording.status).toBe(200);
      expect(recording.body).toBe('{"apps":[]}');
    });

    it("turns a rejecting runner into a 400 carrying the failure text", async () => {
      const az = azFake({
        [ARGV.list]: { throws: new Error("spawn ENOENT") }
      });
      const recording = await run(
        "/api/list-azure-app-registrations",
        handleListAzureAppRegistrations,
        dependencies({ runAz: az.runAz })
      );

      expect(recording.status).toBe(400);
      // The failure text is deliberately serialized into the response body, so
      // it is caller-visible content rather than incidental exception prose.
      expect(JSON.parse(recording.body)).toEqual({
        error: "spawn ENOENT",
        code: "app-list-failed"
      });
    });

    it("coerces a non-Error rejection into the same 400 body", async () => {
      const az = azFake({ [ARGV.list]: { throws: "az exploded" } });
      const recording = await run(
        "/api/list-azure-app-registrations",
        handleListAzureAppRegistrations,
        dependencies({ runAz: az.runAz })
      );

      expect(recording.status).toBe(400);
      expect(JSON.parse(recording.body)).toEqual({
        error: "az exploded",
        code: "app-list-failed"
      });
    });
  });

  describe("GET /api/azure-app-serves-repos", () => {
    const APP_ID = "11111111-2222-3333-4444-555555555555";

    it("rejects a missing or malformed appId without spawning az", async () => {
      for (const url of [
        "/api/azure-app-serves-repos",
        "/api/azure-app-serves-repos?appId=",
        "/api/azure-app-serves-repos?appId=not-a-uuid"
      ]) {
        const recording = await run(
          url,
          handleAzureAppServesRepos,
          // `runAz` stays unstubbed: reaching it at all throws.
          dependencies()
        );

        expect(recording.status, url).toBe(400);
        expect(recording.contentType, url).toBe("application/json");
        expect(JSON.parse(recording.body), url).toEqual({
          error: "A valid appId is required.",
          code: "app-serves-bad-id"
        });
      }
    });

    it("returns the parsed repo labels for a valid appId", async () => {
      const az = azFake({
        [ARGV.fic(APP_ID)]: {
          stdout: JSON.stringify(["repo:octo/app:ref:refs/heads/main"])
        }
      });
      const subjects: unknown[] = [];
      const recording = await run(
        `/api/azure-app-serves-repos?appId=${APP_ID}`,
        handleAzureAppServesRepos,
        dependencies({
          runAz: az.runAz,
          parseServedReposFromSubjects: (value) => {
            subjects.push(value);
            return ["octo/app"];
          }
        })
      );

      expect(az.calls).toEqual([ARGV.fic(APP_ID)]);
      // The raw `az` stdout is parsed once here and handed to the helper as a
      // value, so the helper never sees the JSON text.
      expect(subjects).toEqual([["repo:octo/app:ref:refs/heads/main"]]);
      expect(recording.status).toBe(200);
      expect(recording.contentType).toBe("application/json");
      expect(recording.body).toBe('{"servesRepos":["octo/app"]}');
    });

    it("keeps an empty result as an empty array rather than collapsing it to null", async () => {
      const az = azFake({ [ARGV.fic(APP_ID)]: { stdout: "[]" } });
      const recording = await run(
        `/api/azure-app-serves-repos?appId=${APP_ID}`,
        handleAzureAppServesRepos,
        dependencies({
          runAz: az.runAz,
          parseServedReposFromSubjects: () => []
        })
      );

      // `[] || null` keeps the array: "this app serves no repos" is a different
      // answer from "the label could not be computed", and the picker renders
      // them differently.
      expect(recording.status).toBe(200);
      expect(recording.body).toBe('{"servesRepos":[]}');
    });

    it("falls back to null when the parser yields no list at all", async () => {
      const az = azFake({ [ARGV.fic(APP_ID)]: { stdout: "[]" } });
      const recording = await run(
        `/api/azure-app-serves-repos?appId=${APP_ID}`,
        handleAzureAppServesRepos,
        dependencies({
          runAz: az.runAz,
          // The production helper always returns an array, so this drives the
          // defensive `|| null` arm the legacy route carried. The cast is the
          // point: only a parser outside its declared contract reaches it.
          parseServedReposFromSubjects: () => undefined as unknown as string[]
        })
      );

      expect(recording.status).toBe(200);
      expect(recording.body).toBe('{"servesRepos":null}');
    });

    it("degrades a failed az call to a null label without parsing stdout", async () => {
      for (const code of [1, "ENOENT"] as const) {
        const az = azFake({
          [ARGV.fic(APP_ID)]: {
            code,
            stdout: '["repo:octo/app:ref:refs/heads/main"]',
            stderr: "az: forbidden"
          }
        });
        const recording = await run(
          `/api/azure-app-serves-repos?appId=${APP_ID}`,
          handleAzureAppServesRepos,
          // `parseServedReposFromSubjects` stays unstubbed: a non-zero exit must
          // short-circuit before it, even though stdout would have parsed.
          dependencies({ runAz: az.runAz })
        );

        expect(recording.status, String(code)).toBe(200);
        expect(recording.body, String(code)).toBe('{"servesRepos":null}');
      }
    });

    it("degrades unparsable stdout and a throwing parser to a null label", async () => {
      for (const [stdout, parse] of [
        ["not json", () => ["octo/app"]],
        [
          '["ok"]',
          (): string[] => {
            throw new Error("bad subjects");
          }
        ]
      ] as const) {
        const az = azFake({ [ARGV.fic(APP_ID)]: { stdout } });
        const recording = await run(
          `/api/azure-app-serves-repos?appId=${APP_ID}`,
          handleAzureAppServesRepos,
          dependencies({
            runAz: az.runAz,
            parseServedReposFromSubjects: parse
          })
        );

        expect(recording.status, stdout).toBe(200);
        expect(recording.body, stdout).toBe('{"servesRepos":null}');
      }
    });

    it("propagates a rejecting runner instead of answering 400", async () => {
      const az = azFake({
        [ARGV.fic(APP_ID)]: { throws: new Error("spawn ENOENT") }
      });

      // Unlike the list route, this one has no surrounding try/catch, so the
      // request fails rather than degrading to an error response.
      await expect(
        run(
          `/api/azure-app-serves-repos?appId=${APP_ID}`,
          handleAzureAppServesRepos,
          dependencies({ runAz: az.runAz })
        )
      ).rejects.toThrow();
    });
  });

  describe("POST /api/discover", () => {
    const SUB = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee";
    const AWS_FALLBACK_NAMESPACES = ["default"];
    // The shape every failing arm answers with. Pinned once so each refusal
    // below asserts the whole body rather than only its `error` field.
    const REFUSAL = {
      clusters: [],
      resourceGroups: [],
      namespaces: ["default"],
      vpcs: [],
      subnets: []
    };

    // Exact argv vectors, keyed on the joined command line exactly as the `az`
    // fake above is, and built from the shared discovery contract so a change to
    // `discovery.ts` cannot leave this script matching a stale command line.
    // Passing a subscription id adds the `--subscription` pair the azure arm
    // appends only when one was supplied.
    const CLI = {
      accountSet: (id: string) =>
        commandLine(azureDiscoveryContract({ subscriptionId: id }).accountSet!),
      aks: (subscriptionId?: string) =>
        commandLine(azureDiscoveryContract({ subscriptionId }).aksList),
      groups: (subscriptionId?: string) =>
        commandLine(azureDiscoveryContract({ subscriptionId }).groupList),
      credentials: (cluster: string, rg: string, subscriptionId?: string) =>
        commandLine(
          azureDiscoveryContract({ cluster, resourceGroup: rg, subscriptionId })
            .getCredentials!
        ),
      namespaces: commandLine(
        azureDiscoveryContract({ cluster: "c", resourceGroup: "rg" })
          .namespaces!
      ),
      eks: "aws eks list-clusters --query clusters --region us-west-2 --output json",
      describe: (name: string) =>
        `aws eks describe-cluster --name ${name} --region us-west-2 --output json`,
      vpcs: "aws ec2 describe-vpcs --vpc-ids vpc-1 --region us-west-2 --output json",
      subnets:
        "aws ec2 describe-subnets --filters Name=vpc-id,Values=vpc-1 --region us-west-2 --output json",
      routeTables:
        "aws ec2 describe-route-tables --filters Name=vpc-id,Values=vpc-1 --region us-west-2 --output json",
      zones:
        "aws ec2 describe-availability-zones --region us-west-2 --output json",
      kubeconfig: (name: string) =>
        `aws eks update-kubeconfig --name ${name} --region us-west-2 --kubeconfig ${TEST_KUBECONFIG_PATH}`,
      eksNamespaces: `kubectl --kubeconfig ${TEST_KUBECONFIG_PATH} get namespaces -o jsonpath={.items[*].metadata.name}`
    };
    const AWS_BODY = { provider: "aws", region: "us-west-2" };

    interface CliCall {
      line: string;
      timeout: number;
    }

    // Same discipline as `azFake`: the runner is scripted on the full command
    // line and throws on anything unscripted, so a dropped `--subscription`, a
    // changed `--query` projection, or a call the arm should have skipped fails
    // loudly instead of matching a looser key.
    function cliFake(script: Record<string, string | { throws: unknown }>) {
      const calls: CliCall[] = [];
      const runCli: AzureDiscoveryDependencies["runCli"] = (
        command,
        args,
        options
      ) => {
        const line = [command, ...args].join(" ");
        calls.push({ line, timeout: options.timeout });
        const scripted = script[line];
        if (scripted === undefined) {
          throw new Error(`unscripted cli call: ${line}`);
        }
        if (typeof scripted !== "string") {
          return Promise.reject(scripted.throws);
        }
        return Promise.resolve(scripted);
      };
      return { calls, runCli };
    }

    function discover(
      body: string,
      overrides: Partial<AzureDiscoveryDependencies> = {}
    ): Promise<Recording> {
      return run(
        "/api/discover",
        handleDiscover,
        dependencies(overrides),
        body
      );
    }

    it("answers 200 with the refusal shape when the body is not JSON", async () => {
      // `runCli` stays unstubbed: the parse failure must land before any spawn.
      const recording = await discover("not json");

      expect(recording.status).toBe(200);
      expect(recording.contentType).toBe("application/json");
      const parsed = JSON.parse(recording.body) as { error: string };
      expect(parsed.error.length).toBeGreaterThan(0);
      expect(parsed).toMatchObject(REFUSAL);
    });

    it("answers the same refusal for an empty body and for a null body", async () => {
      // An empty body fails in `JSON.parse`; `null` parses cleanly and then
      // throws out of the `data.subscriptionId` read. Both are the same answer.
      for (const body of ["", "null"]) {
        const recording = await discover(body);

        expect(recording.status, body).toBe(200);
        const parsed = JSON.parse(recording.body) as { error: string };
        expect(parsed.error.length, body).toBeGreaterThan(0);
        expect(parsed, body).toMatchObject(REFUSAL);
      }
    });

    it("lets a scalar body fall through to the aws arm, which refuses its missing region", async () => {
      // Only `null` and `undefined` throw on a property read: reading
      // `.subscriptionId` off a number or a string boxes the primitive and
      // yields `undefined`, so the request proceeds as a provider-less
      // discovery. The aws arm then refuses it for lacking a region, before
      // any CLI call (`runCli` stays unstubbed).
      for (const body of ["42", '"a string"']) {
        const recording = await discover(body);

        expect(recording.status, body).toBe(200);
        expect(JSON.parse(recording.body), body).toEqual({
          error:
            'Invalid AWS region "". Select a credential profile with a region such as us-west-2.',
          clusters: [],
          resourceGroups: [],
          namespaces: [],
          vpcs: [],
          subnets: []
        });
      }
    });

    it("refuses a non-GUID subscriptionId before it reaches the az argv", async () => {
      for (const bad of ["x&calc", "not-a-guid", "  ", "sub with space"]) {
        // `runCli` stays unstubbed: reaching a spawn at all throws, which is
        // the point of the guard.
        const recording = await discover(
          JSON.stringify({ provider: "azure", subscriptionId: bad })
        );

        expect(recording.status, bad).toBe(200);
        expect(recording.contentType, bad).toBe("application/json");
        expect(JSON.parse(recording.body), bad).toEqual({
          error: `Invalid subscriptionId "${bad}" (expected a GUID).`,
          ...REFUSAL,
          namespaces: []
        });
      }
    });

    it("accepts a padded GUID but forwards the untrimmed value to az", async () => {
      // The guard trims before validating and the argv does not, so the raw
      // value is what reaches the CLI. Pinned because collapsing the two would
      // look like a harmless cleanup.
      const padded = ` ${SUB} `;
      const cli = cliFake({
        [CLI.accountSet(padded)]: "",
        [CLI.aks(padded)]: "[]",
        [CLI.groups(padded)]: "[]"
      });
      const recording = await discover(
        JSON.stringify({ provider: "azure", subscriptionId: padded }),
        { runCli: cli.runCli }
      );

      expect(recording.status).toBe(200);
      expect(cli.calls.map((call) => call.line)).toEqual([
        CLI.accountSet(padded),
        CLI.aks(padded),
        CLI.groups(padded)
      ]);
      expect(JSON.parse(recording.body)).toEqual({
        clusters: [],
        resourceGroups: [],
        namespaces: [],
        vpcs: [],
        subnets: []
      });
    });

    it("omits the subscription arguments entirely when none is supplied", async () => {
      // An empty subscriptionId is falsy, so the guard allows it and both the
      // `account set` call and the `--subscription` pair are skipped: the CLI
      // runs in its ambient context.
      for (const body of [
        { provider: "azure" },
        { provider: "azure", subscriptionId: "" }
      ]) {
        const cli = cliFake({ [CLI.aks()]: "[]", [CLI.groups()]: "[]" });
        const recording = await discover(JSON.stringify(body), {
          runCli: cli.runCli
        });

        expect(recording.status).toBe(200);
        expect(cli.calls.map((call) => call.line)).toEqual([
          CLI.aks(),
          CLI.groups()
        ]);
      }
    });

    it("swallows an account-set failure and still queries with an explicit subscription", async () => {
      const cli = cliFake({
        [CLI.accountSet(SUB)]: { throws: new Error("no such subscription") },
        [CLI.aks(SUB)]: "[]",
        [CLI.groups(SUB)]: "[]"
      });
      const recording = await discover(
        JSON.stringify({ provider: "azure", subscriptionId: SUB }),
        { runCli: cli.runCli }
      );

      expect(recording.status).toBe(200);
      // The failure is deliberately not surfaced: it produces no `errors` entry
      // and does not stop the enumeration.
      expect(JSON.parse(recording.body)).toEqual({
        clusters: [],
        resourceGroups: [],
        namespaces: [],
        vpcs: [],
        subnets: []
      });
    });

    it("projects resources and reads namespaces from the explicitly selected cluster", async () => {
      const cli = cliFake({
        [CLI.aks()]: JSON.stringify([
          { id: "aks-first", name: "aks-first", resourceGroup: "rg-first" },
          {
            id: "aks-selected",
            name: "aks-selected",
            resourceGroup: "rg-selected"
          },
          { id: 7, name: null },
          null,
          7,
          []
        ]),
        [CLI.groups()]: JSON.stringify([
          { id: "rg-first", name: "rg-first" },
          { id: "rg-selected", name: "rg-selected" }
        ]),
        [CLI.credentials("aks-selected", "rg-selected")]: "",
        [CLI.namespaces]: '"default" "radius-system"  '
      });
      const recording = await discover(
        JSON.stringify({
          provider: "azure",
          resourceGroup: "rg-selected",
          cluster: "aks-selected"
        }),
        { runCli: cli.runCli }
      );

      expect(recording.status).toBe(200);
      expect(recording.contentType).toBe("application/json");
      // Non-string projection fields collapse to "" rather than being dropped,
      // and the kubectl jsonpath output is de-quoted, split, and compacted.
      expect(JSON.parse(recording.body)).toEqual({
        clusters: [
          { id: "aks-first", name: "aks-first", resourceGroup: "rg-first" },
          {
            id: "aks-selected",
            name: "aks-selected",
            resourceGroup: "rg-selected"
          },
          { id: "", name: "", resourceGroup: "" },
          { id: "", name: "", resourceGroup: "" },
          { id: "", name: "", resourceGroup: "" },
          { id: "", name: "", resourceGroup: "" }
        ],
        resourceGroups: [
          { id: "rg-first", name: "rg-first", resourceGroup: "" },
          { id: "rg-selected", name: "rg-selected", resourceGroup: "" }
        ],
        namespaces: ["default", "radius-system"],
        vpcs: [],
        subnets: []
      });
      // The per-call timeouts are part of the contract with the runner. Every
      // `az` query shares one Windows-sized budget; kubectl is a native binary.
      expect(cli.calls).toEqual([
        { line: CLI.aks(), timeout: 45000 },
        { line: CLI.groups(), timeout: 45000 },
        {
          line: CLI.credentials("aks-selected", "rg-selected"),
          timeout: 45000
        },
        { line: CLI.namespaces, timeout: 10000 }
      ]);
    });

    it("records a per-facet error for each failing azure query without failing the request", async () => {
      const cli = cliFake({
        [CLI.aks()]: { throws: new Error("aks denied") },
        [CLI.groups()]: { throws: "groups exploded" }
      });
      const recording = await discover(JSON.stringify({ provider: "azure" }), {
        runCli: cli.runCli
      });

      expect(recording.status).toBe(200);
      expect(JSON.parse(recording.body)).toEqual({
        clusters: [],
        resourceGroups: [],
        namespaces: [],
        vpcs: [],
        subnets: [],
        errors: { clusters: "aks denied", resourceGroups: "groups exploded" }
      });
    });

    it("truncates a long failure message to 800 characters", async () => {
      const cli = cliFake({
        [CLI.aks()]: { throws: new Error("x".repeat(1000)) },
        [CLI.groups()]: "[]"
      });
      const recording = await discover(JSON.stringify({ provider: "azure" }), {
        runCli: cli.runCli
      });

      const parsed = JSON.parse(recording.body) as {
        errors: { clusters: string };
      };
      expect(parsed.errors.clusters).toBe("x".repeat(800));
    });

    it("does not infer a namespace target from a discovered cluster", async () => {
      const cli = cliFake({
        [CLI.aks()]: JSON.stringify([{ name: "unnamed" }]),
        [CLI.groups()]: JSON.stringify([{ id: "rg-1", name: "rg-1" }])
      });
      const recording = await discover(JSON.stringify({ provider: "azure" }), {
        runCli: cli.runCli
      });

      expect(recording.status).toBe(200);
      expect(cli.calls.map((call) => call.line)).toEqual([
        CLI.aks(),
        CLI.groups()
      ]);
      expect(
        (JSON.parse(recording.body) as { namespaces: string[] }).namespaces
      ).toEqual([]);
    });

    it("does not infer a namespace target from discovered resource groups", async () => {
      const cli = cliFake({
        [CLI.aks()]: JSON.stringify([{ id: "aks-1", name: "aks-1" }]),
        [CLI.groups()]: "[]"
      });
      const recording = await discover(JSON.stringify({ provider: "azure" }), {
        runCli: cli.runCli
      });

      expect(cli.calls.map((call) => call.line)).toEqual([
        CLI.aks(),
        CLI.groups()
      ]);
      expect(
        (JSON.parse(recording.body) as { namespaces: string[] }).namespaces
      ).toEqual([]);
    });

    it("reports namespace discovery failures without a static fallback", async () => {
      for (const { failing, label } of [
        {
          failing: CLI.credentials("aks-1", "rg-1"),
          label: "az aks get-credentials failed: kube down"
        },
        {
          failing: CLI.namespaces,
          label: "kubectl get namespaces failed: kube down"
        }
      ]) {
        const cli = cliFake({
          [CLI.aks()]: JSON.stringify([
            { id: "aks-1", name: "aks-1", resourceGroup: "rg-1" }
          ]),
          [CLI.groups()]: JSON.stringify([{ id: "rg-1", name: "rg-1" }]),
          [CLI.credentials("aks-1", "rg-1")]: "",
          [CLI.namespaces]: "ns-a",
          [failing]: { throws: new Error("kube down") }
        });
        const recording = await discover(
          JSON.stringify({
            provider: "azure",
            resourceGroup: "rg-1",
            cluster: "aks-1"
          }),
          {
            runCli: cli.runCli
          }
        );

        expect(recording.status, failing).toBe(200);
        const parsed = JSON.parse(recording.body) as {
          namespaces: string[];
          errors?: Record<string, string>;
        };
        expect(parsed.namespaces, failing).toEqual([]);
        // The step label and its limit are what tell a user whose call was
        // killed with no output which stage ran out of budget.
        expect(parsed.errors?.namespaces, failing).toBe(label);
      }
    });

    it("treats unparsable az output as an empty facet rather than an error", async () => {
      // `JSON.parse` throws inside the same try as the spawn, so bad stdout
      // takes the identical arm a failed spawn does -- but the message is the
      // parse failure, not a CLI failure.
      const cli = cliFake({ [CLI.aks()]: "not json", [CLI.groups()]: "null" });
      const recording = await discover(JSON.stringify({ provider: "azure" }), {
        runCli: cli.runCli
      });

      const parsed = JSON.parse(recording.body) as {
        clusters: unknown[];
        resourceGroups: unknown[];
        errors: Record<string, string>;
      };
      expect(parsed.clusters).toEqual([]);
      // A non-array parses fine and projects to an empty list with no error.
      expect(parsed.resourceGroups).toEqual([]);
      expect(Object.keys(parsed.errors)).toEqual(["clusters"]);
    });

    it("delegates every provider other than azure to the region-scoped aws discovery", async () => {
      for (const provider of [undefined, "aws", "AZURE", ""]) {
        const cli = cliFake({
          [CLI.eks]: '["eks-1", 7, null, "eks-2"]',
          [CLI.describe("eks-1")]: JSON.stringify({
            cluster: {
              status: "ACTIVE",
              resourcesVpcConfig: { vpcId: "vpc-1" },
              accessConfig: { authenticationMode: "API" }
            }
          }),
          [CLI.describe("eks-2")]: JSON.stringify({
            cluster: {
              status: "ACTIVE",
              resourcesVpcConfig: { vpcId: "vpc-2" }
            }
          }),
          [CLI.vpcs]: JSON.stringify({ Vpcs: [{ VpcId: "vpc-1" }] }),
          [CLI.subnets]: JSON.stringify({
            Subnets: [
              {
                SubnetId: "sn-1",
                VpcId: "vpc-1",
                AvailabilityZone: "us-west-2a"
              }
            ]
          }),
          [CLI.routeTables]: JSON.stringify({ RouteTables: [] }),
          [CLI.zones]: JSON.stringify({
            AvailabilityZones: [
              { ZoneName: "us-west-2a", ZoneType: "availability-zone" }
            ]
          }),
          [CLI.kubeconfig("eks-1")]: "",
          [CLI.eksNamespaces]: "default eks-1-dev"
        });
        const recording = await discover(
          JSON.stringify({ provider, region: "us-west-2" }),
          { runCli: cli.runCli }
        );

        expect(recording.status, String(provider)).toBe(200);
        // EKS returns bare cluster names, so non-strings are filtered out, and
        // a cluster with no access config defaults to CONFIG_MAP, which cannot
        // take an access entry. EC2 reads cover only the usable cluster's VPC,
        // and namespaces come from the only usable cluster.
        expect(JSON.parse(recording.body), String(provider)).toEqual({
          clusters: [
            {
              id: "eks-1",
              name: "eks-1",
              vpcId: "vpc-1",
              authenticationMode: "API",
              status: "ACTIVE",
              usable: true
            },
            {
              id: "eks-2",
              name: "eks-2",
              vpcId: "vpc-2",
              authenticationMode: "CONFIG_MAP",
              status: "ACTIVE",
              usable: false,
              unusableReason: "config-map"
            }
          ],
          resourceGroups: [],
          namespaces: ["default", "eks-1-dev"],
          vpcs: [{ id: "vpc-1", name: "vpc-1" }],
          subnets: [
            {
              id: "sn-1",
              name: "",
              vpcId: "vpc-1",
              availabilityZone: "us-west-2a",
              routing: "unknown",
              zoneKind: "standard"
            }
          ]
        });
        expect(cli.calls, String(provider)).toEqual([
          { line: CLI.eks, timeout: 20000 },
          { line: CLI.describe("eks-1"), timeout: 20000 },
          { line: CLI.describe("eks-2"), timeout: 20000 },
          { line: CLI.vpcs, timeout: 20000 },
          { line: CLI.subnets, timeout: 20000 },
          { line: CLI.routeTables, timeout: 20000 },
          { line: CLI.zones, timeout: 20000 },
          { line: CLI.kubeconfig("eks-1"), timeout: 20000 },
          { line: CLI.eksNamespaces, timeout: 10000 }
        ]);
      }
    });

    it("refuses an aws discovery with an invalid region before any cli call", async () => {
      // `runCli` stays unstubbed: the region is passed to argv, so a malformed
      // one must never reach a spawn.
      const recording = await discover(
        JSON.stringify({ provider: "aws", region: "us-west-2 --profile x" })
      );

      expect(JSON.parse(recording.body)).toEqual({
        error:
          'Invalid AWS region "us-west-2 --profile x". Select a credential profile with a region such as us-west-2.',
        clusters: [],
        resourceGroups: [],
        namespaces: [],
        vpcs: [],
        subnets: []
      });
    });

    it("still refuses a bad subscriptionId on the aws arm", async () => {
      // The guard runs before the provider split, so it applies even where no
      // subscription is ever used.
      const recording = await discover(
        JSON.stringify({ provider: "aws", subscriptionId: "x&calc" })
      );

      expect(JSON.parse(recording.body)).toEqual({
        error: 'Invalid subscriptionId "x&calc" (expected a GUID).',
        ...REFUSAL,
        namespaces: []
      });
    });

    it("records a failed aws cluster list with its error kind and makes no other call", async () => {
      const cli = cliFake({
        [CLI.eks]: {
          throws: new Error(
            "An error occurred (AccessDeniedException) when calling the ListClusters operation"
          )
        }
      });
      const recording = await discover(JSON.stringify(AWS_BODY), {
        runCli: cli.runCli
      });

      expect(recording.status).toBe(200);
      expect(JSON.parse(recording.body)).toEqual({
        clusters: [],
        resourceGroups: [],
        namespaces: AWS_FALLBACK_NAMESPACES,
        vpcs: [],
        subnets: [],
        errors: {
          clusters:
            "An error occurred (AccessDeniedException) when calling the ListClusters operation"
        },
        errorKinds: { clusters: "denied" }
      });
      expect(cli.calls.map((call) => call.line)).toEqual([CLI.eks]);
    });

    it("answers an aws cluster list that needs a session with the discovery sign-in", async () => {
      const cli = cliFake({
        [CLI.eks]: { throws: new Error("Unable to locate credentials.") }
      });
      const recording = await discover(JSON.stringify(AWS_BODY), {
        runCli: cli.runCli
      });

      const parsed = JSON.parse(recording.body) as {
        errorKinds: unknown;
        remediation: { id: string; params: unknown };
      };
      expect(parsed.errorKinds).toEqual({ clusters: "credentials" });
      expect(parsed.remediation).toMatchObject({
        id: "aws-cli-login",
        params: { nextStep: "refresh-discovery" }
      });
    });

    it("creates the errors bag on whichever facet fails first", async () => {
      // `result.errors = result.errors || {}` has two arms per facet, and a
      // suite where the first query always fails only ever exercises the
      // creating arm on clusters. These two cases fail a *later* facet with the
      // earlier ones succeeding, so each facet is pinned as able to create the
      // bag on its own.
      const azure = cliFake({
        [CLI.aks()]: "[]",
        [CLI.groups()]: { throws: new Error("groups denied") }
      });
      const azureRecording = await discover(
        JSON.stringify({ provider: "azure" }),
        { runCli: azure.runCli }
      );
      expect(
        (JSON.parse(azureRecording.body) as { errors: unknown }).errors
      ).toEqual({ resourceGroups: "groups denied" });

      const aws = cliFake({
        [CLI.eks]: '["eks-1"]',
        [CLI.describe("eks-1")]: JSON.stringify({
          cluster: {
            status: "ACTIVE",
            resourcesVpcConfig: { vpcId: "vpc-1" },
            accessConfig: { authenticationMode: "API" }
          }
        }),
        [CLI.vpcs]: "{}",
        [CLI.subnets]: "{}",
        [CLI.routeTables]: { throws: new Error("route tables denied") },
        [CLI.zones]: "{}",
        [CLI.kubeconfig("eks-1")]: "",
        [CLI.eksNamespaces]: ""
      });
      const awsRecording = await discover(JSON.stringify(AWS_BODY), {
        runCli: aws.runCli
      });
      expect(JSON.parse(awsRecording.body)).toMatchObject({
        errors: { routeTables: "route tables denied" },
        errorKinds: { routeTables: "other" }
      });
    });

    it("keeps a non-array eks payload as an empty cluster list with no error", async () => {
      const cli = cliFake({
        [CLI.eks]: '{"clusters":[]}'
      });
      const recording = await discover(JSON.stringify(AWS_BODY), {
        runCli: cli.runCli
      });

      expect(JSON.parse(recording.body)).toEqual({
        clusters: [],
        resourceGroups: [],
        namespaces: AWS_FALLBACK_NAMESPACES,
        vpcs: [],
        subnets: []
      });
    });
  });

  describe("POST /api/discover-gke", () => {
    const gcpOn = { enabled: true, fake: false };
    const body = JSON.stringify({
      projectId: "contoso-dev",
      region: "us-central1"
    });

    it("lists the region's clusters with gcloud", async () => {
      const calls: string[][] = [];
      const recording = await run(
        "/api/discover-gke",
        handleDiscoverGke,
        dependencies({
          gcp: gcpOn,
          runGcloud: async (args) => {
            calls.push(args);
            return {
              code: 0,
              stderr: "",
              stdout: JSON.stringify([
                {
                  name: "demo",
                  location: "us-central1",
                  status: "RUNNING",
                  autopilot: { enabled: true },
                  endpoint: "34.1.2.3",
                  masterAuth: { clusterCaCertificate: "Q0E=" },
                  workloadIdentityConfig: {
                    workloadPool: "contoso-dev.svc.id.goog"
                  }
                }
              ])
            };
          }
        }),
        body
      );
      expect(recording.status).toBe(200);
      expect(JSON.parse(recording.body)).toMatchObject({
        simulated: false,
        clusters: [{ name: "demo", mode: "Autopilot", usable: true }]
      });
      expect(calls[0]).toContain("--project=contoso-dev");
    });

    it("answers the simulated cluster in fake mode", async () => {
      const recording = await run(
        "/api/discover-gke",
        handleDiscoverGke,
        dependencies({
          gcp: { enabled: true, fake: true },
          runGcloud: async () => {
            throw new Error("gcloud called in fake mode");
          }
        }),
        body
      );
      expect(JSON.parse(recording.body)).toMatchObject({
        simulated: true,
        clusters: [{ name: "radius-demo" }]
      });
    });

    it.each([
      ["the GCP switch is off", { gcp: { enabled: false, fake: false } }, body],
      ["no gcloud runner", { gcp: gcpOn }, body]
    ])("refuses when %s", async (_label, overrides, requestBody) => {
      const recording = await run(
        "/api/discover-gke",
        handleDiscoverGke,
        dependencies(overrides),
        requestBody
      );
      expect(recording.status).toBe(400);
      expect(JSON.parse(recording.body).code).toBe("provider-unsupported");
    });

    it("refuses a body that isn't JSON", async () => {
      const recording = await run(
        "/api/discover-gke",
        handleDiscoverGke,
        dependencies({
          gcp: gcpOn,
          runGcloud: async () => {
            throw new Error("not called");
          }
        }),
        "{"
      );
      expect(recording.status).toBe(400);
      expect(JSON.parse(recording.body).code).toBe("invalid-json");
    });

    it("reads an empty body as no project", async () => {
      const recording = await run(
        "/api/discover-gke",
        handleDiscoverGke,
        dependencies({
          gcp: gcpOn,
          runGcloud: async () => {
            throw new Error("not called");
          }
        }),
        ""
      );
      expect(JSON.parse(recording.body).code).toBe(
        "invalid-gcp-discovery-input"
      );
    });
  });
});
