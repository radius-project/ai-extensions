import { describe, expect, it } from "vitest";
import {
  DEPLOY_PARAM_LOCK_POLL_MS,
  DEPLOY_PARAM_LOCK_WAIT_MS,
  deployParamSecretName,
  findDeployParamSecretCollision,
  provisionDeployParamSecrets
} from "./deployment-param-secrets.js";
import { createGitHubEnvironmentFake } from "../test/support/github-environment.js";

const LOCK = "RADIUS_PARAM_LOCK";

function setup(
  github: ReturnType<typeof createGitHubEnvironmentFake>,
  options: { id?: string; assertCurrent?: () => void } = {}
) {
  const logs: string[] = [];
  const sleeps: number[] = [];
  const provision = (
    secretParams: Record<string, string>,
    unsatisfied?: Record<string, string>
  ) =>
    provisionDeployParamSecrets(
      {
        id: () => options.id ?? "token-a",
        runGh: github.runGh,
        runGhWithStdin: github.runGhWithStdin,
        readProcessEnv: () => ({}),
        sleep: (ms) => {
          sleeps.push(ms);
          return Promise.resolve();
        }
      },
      {
        repo: "acme/widgets",
        environment: "dev",
        branch: "topic",
        parameterSecrets: true,
        secretParams,
        unsatisfied,
        log: (message) => logs.push(message),
        assertCurrent: options.assertCurrent ?? (() => {})
      }
    );
  return { logs, sleeps, provision };
}

const secretWrites = (github: ReturnType<typeof createGitHubEnvironmentFake>) =>
  github.calls.filter((args) => args[0] === "secret").map((args) => args[2]);

describe("deploy parameter secret names", () => {
  it("uses the upper-case parameter name, as GitHub stores it", () => {
    expect(deployParamSecretName("mongoDbPassword")).toBe(
      "RADIUS_PARAM_MONGODBPASSWORD"
    );
  });

  it("reports secure parameters that differ only by case", () => {
    expect(
      findDeployParamSecretCollision([
        "a",
        "mongoDbPassword",
        "mongodbPassword"
      ])
    ).toEqual({
      secret: "RADIUS_PARAM_MONGODBPASSWORD",
      parameters: ["mongoDbPassword", "mongodbPassword"]
    });
    expect(findDeployParamSecretCollision(["a", "b", "a"])).toBeNull();
  });
});

// An environment a deploy with parameter secrets has provisioned before: it
// has the RADIUS_DEPLOY_PARAMS marker.
function markedEnvironment(
  options: Parameters<typeof createGitHubEnvironmentFake>[0] = {}
) {
  return createGitHubEnvironmentFake({
    ...options,
    secrets: { RADIUS_DEPLOY_PARAMS: "{}", ...options.secrets }
  });
}

describe("provisioning deploy parameter secrets", () => {
  it("does nothing when every parameter is stored", async () => {
    const github = markedEnvironment({
      secrets: { RADIUS_PARAM_DBPASSWORD: "kept" }
    });
    const { provision } = setup(github);

    expect(await provision({ dbPassword: "new" })).toBeNull();
    expect(github.calls).toHaveLength(1);
    expect(github.secrets.get("RADIUS_PARAM_DBPASSWORD")).toBe("kept");
  });

  it("lists up to the environment's 100 secrets, not GitHub's default page of 30", async () => {
    const stored = Object.fromEntries(
      Array.from({ length: 60 }, (_, index) => [`A${index}`, "x"])
    );
    const github = markedEnvironment({
      secrets: { ...stored, RADIUS_PARAM_DBPASSWORD: "kept" }
    });
    const { provision } = setup(github);

    expect(await provision({ dbPassword: "new" })).toBeNull();
    expect(github.secrets.get("RADIUS_PARAM_DBPASSWORD")).toBe("kept");
  });

  it("lets only one of two concurrent deploys create a parameter", async () => {
    const github = markedEnvironment();
    const first = setup(github, { id: "token-a" });
    const second = setup(github, { id: "token-b" });

    const results = await Promise.all([
      first.provision({ dbPassword: "from-a" }),
      second.provision({ dbPassword: "from-b" })
    ]);

    expect(results).toEqual([null, null]);
    expect(secretWrites(github)).toEqual(["RADIUS_PARAM_DBPASSWORD"]);
    expect(github.secrets.get("RADIUS_PARAM_DBPASSWORD")).toBe("from-a");
    expect(second.logs).toContain(
      'Waiting for another deploy to "dev" to finish creating parameter secrets...'
    );
    expect(github.variables.size).toBe(0);
  });

  it("creates what another deploy left missing once its lock is released", async () => {
    // The other deploy held the lock for a different parameter and released it
    // between our create attempt and our read of the holder.
    let released = false;
    const github = markedEnvironment({
      variables: { [LOCK]: "token-other" },
      intercept: (args) => {
        if (!released && args[2] === "POST") {
          released = true;
          github.variables.delete(LOCK);
          return {
            code: 1,
            stdout: "",
            stderr: "gh: Already exists - Variable already exists (HTTP 409)"
          };
        }
        return undefined;
      }
    });
    const { provision, sleeps } = setup(github);

    expect(await provision({ dbPassword: "generated" })).toBeNull();
    expect(sleeps).toEqual([]);
    expect(github.secrets.get("RADIUS_PARAM_DBPASSWORD")).toBe("generated");
  });

  it("stops when the lock keeps disappearing before it can be read", async () => {
    const github = markedEnvironment({
      intercept: (args) =>
        args[2] === "POST" ?
          {
            code: 1,
            stdout: "",
            stderr: "gh: Already exists - Variable already exists (HTTP 409)"
          }
        : undefined
    });
    const { provision } = setup(github);

    await expect(provision({ dbPassword: "generated" })).rejects.toThrow(
      'Could not create RADIUS_PARAM_LOCK on environment "dev": gh: Already exists - Variable already exists (HTTP 409).'
    );
    expect(github.calls.filter((args) => args[2] === "POST")).toHaveLength(3);
  });

  it("stores nothing when another deploy finished just before this one took the lock", async () => {
    const github = markedEnvironment({
      intercept: (args) => {
        if (args[2] === "POST")
          github.secrets.set("RADIUS_PARAM_DBPASSWORD", "from-other");
        return undefined;
      }
    });
    const { provision } = setup(github);

    expect(await provision({ dbPassword: "generated" })).toBeNull();
    expect(secretWrites(github)).toEqual([]);
    expect(github.secrets.get("RADIUS_PARAM_DBPASSWORD")).toBe("from-other");
    expect(github.variables.size).toBe(0);
  });

  it("never takes over a lock left by a deploy that stopped", async () => {
    // GitHub can't delete a variable only if it still has a given value, so
    // two deploys taking over the same lock could both write.
    const github = markedEnvironment({
      variables: { [LOCK]: "token-dead" }
    });
    const { provision, sleeps } = setup(github);

    await expect(provision({ dbPassword: "generated" })).rejects.toThrow(
      'Another deploy to "dev" has been creating parameter secrets for over 2 minutes. If no other deploy to "dev" is running, delete the RADIUS_PARAM_LOCK variable in the environment\'s settings, then retry.'
    );
    expect(sleeps).toHaveLength(
      DEPLOY_PARAM_LOCK_WAIT_MS / DEPLOY_PARAM_LOCK_POLL_MS
    );
    expect(github.calls.some((args) => args[2] === "DELETE")).toBe(false);
    expect(github.variables.get(LOCK)).toBe("token-dead");
    expect(secretWrites(github)).toEqual([]);
  });

  it.each([
    ["after GitHub confirmed the lock", false],
    ["after a timed-out create that landed", true]
  ])(
    "removes the lock when the deploy is cancelled %s",
    async (_label, timedOut) => {
      let cancelled = false;
      const github = markedEnvironment({
        intercept: async (args) => {
          if (args[2] !== "POST" || cancelled) return undefined;
          cancelled = true;
          await github.runGh(args);
          return timedOut ?
              { code: 1, stdout: "", stderr: "", timedOut: true }
            : { code: 0, stdout: "", stderr: "" };
        }
      });
      const { provision } = setup(github, {
        assertCurrent: () => {
          if (cancelled) throw new Error("cancelled");
        }
      });

      await expect(provision({ dbPassword: "generated" })).rejects.toThrow(
        "cancelled"
      );
      expect(github.variables.size).toBe(0);
      expect(secretWrites(github)).toEqual([]);
    }
  );

  it("holds the lock when a timed-out create landed", async () => {
    let timedOut = false;
    const github = markedEnvironment({
      intercept: async (args) => {
        if (timedOut || args[2] !== "POST") return undefined;
        timedOut = true;
        await github.runGh(args);
        return { code: 1, stdout: "", stderr: "", timedOut: true };
      }
    });
    const { provision } = setup(github);

    expect(await provision({ dbPassword: "generated" })).toBeNull();
    expect(github.secrets.get("RADIUS_PARAM_DBPASSWORD")).toBe("generated");
    expect(github.variables.size).toBe(0);
  });

  it("stops when the lock can't be created", async () => {
    const github = markedEnvironment({
      intercept: (args) =>
        args[2] === "POST" ?
          { code: 1, stdout: "", stderr: "gh: Forbidden (HTTP 403)" }
        : undefined
    });
    const { provision } = setup(github);

    await expect(provision({ dbPassword: "generated" })).rejects.toThrow(
      'Could not create RADIUS_PARAM_LOCK on environment "dev": gh: Forbidden (HTTP 403).'
    );
    expect(secretWrites(github)).toEqual([]);
  });

  it("says how to make room when the environment has no free variable", async () => {
    const github = markedEnvironment({
      variables: Object.fromEntries(
        Array.from({ length: 100 }, (_, index) => [`V${index}`, "x"])
      )
    });
    const { provision } = setup(github);

    await expect(provision({ dbPassword: "generated" })).rejects.toThrow(
      "GitHub allows 100 variables per environment. If the environment is full, remove one it doesn't use, then retry."
    );
    expect(secretWrites(github)).toEqual([]);
  });

  it("stops when the lock can't be read", async () => {
    const github = markedEnvironment({
      variables: { [LOCK]: "token-other" },
      intercept: (args) =>
        args[0] === "api" && args[1].endsWith(`/variables/${LOCK}`) ?
          { code: 1, stdout: "", stderr: "gh: Server Error (HTTP 500)" }
        : undefined
    });
    const { provision } = setup(github);

    await expect(provision({ dbPassword: "generated" })).rejects.toThrow(
      'Could not read RADIUS_PARAM_LOCK on environment "dev": gh: Server Error (HTTP 500). Retry the deploy.'
    );
  });

  it("never writes after another deploy took the lock over", async () => {
    let holderReads = 0;
    const github = markedEnvironment({
      intercept: (args) => {
        // The read right before the write finds another holder.
        if (args[0] === "api" && args[1].endsWith(`/variables/${LOCK}`))
          if (++holderReads === 1) github.variables.set(LOCK, "token-b");
        return undefined;
      }
    });
    const { provision } = setup(github);

    await expect(provision({ dbPassword: "generated" })).rejects.toThrow(
      'RADIUS_PARAM_LOCK on environment "dev" changed owner before RADIUS_PARAM_DBPASSWORD was created. Retry the deploy.'
    );
    expect(secretWrites(github)).toEqual([]);
    // The lock belongs to the other deploy now, so it stays.
    expect(github.variables.get(LOCK)).toBe("token-b");
  });

  it("skips a parameter another deploy stored while this one held the lock", async () => {
    let stored = false;
    const github = markedEnvironment({
      intercept: (args) => {
        if (
          !stored &&
          args[0] === "api" &&
          args[1].endsWith(`/variables/${LOCK}`)
        ) {
          stored = true;
          github.secrets.set("RADIUS_PARAM_DBPASSWORD", "from-other");
        }
        return undefined;
      }
    });
    const { provision } = setup(github);

    expect(
      await provision({ dbPassword: "generated", apiKey: "key" })
    ).toBeNull();
    expect(secretWrites(github)).toEqual(["RADIUS_PARAM_APIKEY"]);
    expect(github.secrets.get("RADIUS_PARAM_DBPASSWORD")).toBe("from-other");
  });

  it("regenerates on the next deploy when a write failed before storing", async () => {
    let fail = true;
    const github = markedEnvironment({
      intercept: (args) =>
        fail && args[0] === "secret" ?
          {
            code: 1,
            stdout: "",
            stderr:
              'failed to set secret "RADIUS_PARAM_DBPASSWORD": HTTP 422: Validation Failed (https://api.github.com/x)'
          }
        : undefined
    });
    const { provision } = setup(github);

    expect(await provision({ dbPassword: "first" })).toContain(
      'Could not create RADIUS_PARAM_DBPASSWORD on environment "dev"'
    );
    expect(github.variables.size).toBe(0);
    fail = false;
    expect(await provision({ dbPassword: "second" })).toBeNull();
    expect(github.secrets.get("RADIUS_PARAM_DBPASSWORD")).toBe("second");
  });

  it.each([
    [
      "a timeout",
      { code: 1, stdout: "", stderr: "", timedOut: true },
      "timed out"
    ],
    [
      "a dropped connection",
      {
        code: 1,
        stdout: "",
        stderr:
          'failed to set secret "RADIUS_PARAM_DBPASSWORD": Put "https://api.github.com/x": read tcp: connection reset by peer'
      },
      "connection reset by peer"
    ],
    [
      "a server error",
      {
        code: 1,
        stdout: "",
        stderr:
          'failed to set secret "RADIUS_PARAM_DBPASSWORD": HTTP 502: Server Error (https://api.github.com/x)'
      },
      "502: Server Error"
    ],
    [
      "an exit with no reason",
      { code: 1, stdout: "", stderr: "" },
      "unknown error"
    ]
  ])(
    "keeps the lock after %s, so a late write can't replace another deploy's value",
    async (_label, result, cause) => {
      const github = markedEnvironment({
        intercept: (args) => (args[0] === "secret" ? result : undefined)
      });
      const first = setup(github, { id: "token-a" });
      const second = setup(github, { id: "token-b" });

      const failure = await first.provision({ dbPassword: "from-a" });
      expect(failure).toContain(
        'Creating RADIUS_PARAM_DBPASSWORD on environment "dev" did not finish cleanly ('
      );
      expect(failure).toContain(cause);
      expect(failure).toContain("delete the RADIUS_PARAM_LOCK variable");
      expect(github.variables.get(LOCK)).toBe("token-a");
      await expect(second.provision({ dbPassword: "from-b" })).rejects.toThrow(
        "delete the RADIUS_PARAM_LOCK variable"
      );
      expect(secretWrites(github)).toEqual(["RADIUS_PARAM_DBPASSWORD"]);
    }
  );

  it("keeps the lock when the write call itself throws", async () => {
    const github = markedEnvironment({
      intercept: (args) => {
        if (args[0] === "secret") throw new Error("spawn failed");
        return undefined;
      }
    });
    const { provision } = setup(github);

    await expect(provision({ dbPassword: "generated" })).rejects.toThrow(
      "spawn failed"
    );
    expect(github.variables.get(LOCK)).toBe("token-a");
  });

  it("keeps the lock when an accepted write isn't listed yet", async () => {
    const github = markedEnvironment({
      intercept: (args) =>
        args[0] === "secret" ? { code: 0, stdout: "", stderr: "" } : undefined
    });
    const { provision } = setup(github);

    expect(await provision({ dbPassword: "generated" })).toContain(
      "did not finish cleanly (GitHub accepted the write but does not list the secret yet)"
    );
    expect(github.variables.get(LOCK)).toBe("token-a");
  });

  it("releases the lock when the deploy is cancelled while holding it", async () => {
    let cancelled = false;
    const github = markedEnvironment({
      intercept: (args) => {
        if (args[0] === "secret") cancelled = true;
        return undefined;
      }
    });
    const { provision } = setup(github, {
      assertCurrent: () => {
        if (cancelled) throw new Error("cancelled");
      }
    });

    await expect(provision({ dbPassword: "generated" })).rejects.toThrow(
      "cancelled"
    );
    expect(github.variables.size).toBe(0);
  });

  it("warns when the lock can't be released", async () => {
    const github = markedEnvironment({
      intercept: (args) =>
        args[2] === "DELETE" ?
          { code: 1, stdout: "", stderr: "gh: Forbidden (HTTP 403)" }
        : undefined
    });
    const { provision, logs } = setup(github);

    expect(await provision({ dbPassword: "generated" })).toBeNull();
    expect(logs).toContain(
      '⚠ Could not remove RADIUS_PARAM_LOCK on "dev": gh: Forbidden (HTTP 403). Delete it in the environment\'s settings, or later deploys that add a parameter will wait for it.'
    );
  });

  it("warns when releasing the lock fails unexpectedly", async () => {
    const github = markedEnvironment({
      intercept: (args) => {
        if (args[2] === "DELETE") throw "connection reset";
        return undefined;
      }
    });
    const { provision, logs } = setup(github);

    expect(await provision({ dbPassword: "generated" })).toBeNull();
    expect(logs).toContain(
      '⚠ Could not remove RADIUS_PARAM_LOCK on "dev": connection reset'
    );
  });

  it("warns when the lock can't be read for release", async () => {
    let reads = 0;
    const github = markedEnvironment({
      intercept: (args) =>
        (
          args[0] === "api" &&
          args[1].endsWith(`/variables/${LOCK}`) &&
          ++reads === 2
        ) ?
          { code: 1, stdout: "", stderr: "gh: Server Error (HTTP 500)" }
        : undefined
    });
    const { provision, logs } = setup(github);

    expect(await provision({ dbPassword: "generated" })).toBeNull();
    expect(logs).toContain(
      '⚠ Could not remove RADIUS_PARAM_LOCK on "dev": Could not read RADIUS_PARAM_LOCK on environment "dev": gh: Server Error (HTTP 500). Retry the deploy.'
    );
  });
});

describe("secure parameters deploy can't generate", () => {
  const credsKey = {
    credsKey:
      "hex needs a length that is a multiple of 2, and its @minLength(33) and @maxLength(33) allows none"
  };

  it("stops before taking the lock or writing anything when the environment doesn't store one", async () => {
    const github = markedEnvironment();
    const { provision } = setup(github);

    expect(await provision({ dbPassword: "generated" }, credsKey)).toBe(
      `Deploy can't generate a value for the secure parameter "credsKey": ${credsKey.credsKey}. Store a value that meets its rules as the environment secret RADIUS_PARAM_CREDSKEY (gh secret set RADIUS_PARAM_CREDSKEY --env dev --repo acme/widgets), or fix the parameter's rules in the model, then retry. The deploy was not started.`
    );
    expect(github.calls).toHaveLength(1);
    expect(github.secrets.has("RADIUS_PARAM_DBPASSWORD")).toBe(false);
    expect(github.variables.size).toBe(0);
  });

  it("names every missing one", async () => {
    const github = markedEnvironment();
    const { provision } = setup(github);

    const message = await provision(
      {},
      {
        ...credsKey,
        credsIv: "its @minLength(40) is greater than its @maxLength(32)"
      }
    );

    expect(message).toMatch(
      /"credsKey".*RADIUS_PARAM_CREDSKEY.*"credsIv".*RADIUS_PARAM_CREDSIV.*The deploy was not started\.$/u
    );
  });

  it("uses a value the user stored and still creates the others", async () => {
    const github = markedEnvironment({
      secrets: { RADIUS_PARAM_CREDSKEY: "stored-by-hand" }
    });
    const { provision } = setup(github);

    expect(await provision({ dbPassword: "generated" }, credsKey)).toBeNull();
    expect(secretWrites(github)).toEqual(["RADIUS_PARAM_DBPASSWORD"]);
    expect(github.secrets.get("RADIUS_PARAM_CREDSKEY")).toBe("stored-by-hand");
    expect(github.variables.size).toBe(0);
  });

  it("writes the marker when only a stored value is needed", async () => {
    const github = createGitHubEnvironmentFake({
      secrets: { RADIUS_PARAM_CREDSKEY: "stored-by-hand" }
    });
    const { provision } = setup(github);

    expect(await provision({}, credsKey)).toBeNull();
    expect(Object.fromEntries(github.secrets)).toEqual({
      RADIUS_DEPLOY_PARAMS: "{}",
      RADIUS_PARAM_CREDSKEY: "stored-by-hand"
    });
  });

  it("stops if the stored value disappears while another deploy holds the lock", async () => {
    const github = markedEnvironment({
      secrets: { RADIUS_PARAM_CREDSKEY: "stored-by-hand" },
      variables: { [LOCK]: "token-other" },
      intercept: (args) => {
        if (args[2] === "POST") github.secrets.delete("RADIUS_PARAM_CREDSKEY");
        return undefined;
      }
    });
    const { provision, sleeps } = setup(github);

    expect(await provision({ dbPassword: "generated" }, credsKey)).toMatch(
      /^Deploy can't generate a value for the secure parameter "credsKey"/u
    );
    expect(sleeps).toEqual([]);
    expect(secretWrites(github)).toEqual([]);
    expect(github.variables.get(LOCK)).toBe("token-other");
  });
});

describe("the RADIUS_DEPLOY_PARAMS marker for Canvas versions from before parameter secrets", () => {
  it("is written as {} before any parameter secret on a new environment", async () => {
    const github = createGitHubEnvironmentFake();
    const { provision, logs } = setup(github);

    expect(await provision({ dbPassword: "generated" })).toBeNull();
    expect(secretWrites(github)).toEqual([
      "RADIUS_DEPLOY_PARAMS",
      "RADIUS_PARAM_DBPASSWORD"
    ]);
    expect(github.secrets.get("RADIUS_DEPLOY_PARAMS")).toBe("{}");
    expect(logs).toContain(
      'Creating parameter secrets on "dev" (RADIUS_DEPLOY_PARAMS marker, dbPassword)...'
    );
    expect(github.variables.size).toBe(0);
  });

  it("is added to an environment that has every parameter secret but no marker", async () => {
    const github = createGitHubEnvironmentFake({
      secrets: { RADIUS_PARAM_DBPASSWORD: "kept" }
    });
    const { provision } = setup(github);

    expect(await provision({ dbPassword: "new" })).toBeNull();
    expect(secretWrites(github)).toEqual(["RADIUS_DEPLOY_PARAMS"]);
    expect(github.secrets.get("RADIUS_PARAM_DBPASSWORD")).toBe("kept");
  });

  it("never replaces an existing RADIUS_DEPLOY_PARAMS", async () => {
    const github = createGitHubEnvironmentFake({
      secrets: { RADIUS_DEPLOY_PARAMS: '{"dbPassword":"from-main"}' }
    });
    const { provision } = setup(github);

    expect(await provision({ dbPassword: "new" })).toBeNull();
    expect(secretWrites(github)).toEqual(["RADIUS_PARAM_DBPASSWORD"]);
    expect(github.secrets.get("RADIUS_DEPLOY_PARAMS")).toBe(
      '{"dbPassword":"from-main"}'
    );
  });

  it("stops before any parameter secret when the marker can't be written", async () => {
    const github = createGitHubEnvironmentFake({
      intercept: (args) =>
        args[2] === "RADIUS_DEPLOY_PARAMS" ?
          {
            code: 1,
            stdout: "",
            stderr: "HTTP 403: Forbidden (https://api.github.com/x)"
          }
        : undefined
    });
    const { provision } = setup(github);

    expect(await provision({ dbPassword: "generated" })).toBe(
      'Could not create RADIUS_DEPLOY_PARAMS on environment "dev": HTTP 403: Forbidden (https://api.github.com/x). Without it, a Radius version from before parameter secrets would replace this environment\'s stored values, so the deploy was not started.'
    );
    expect(github.secrets.size).toBe(0);
    expect(github.variables.size).toBe(0);
  });
});

describe("provisioning RADIUS_DEPLOY_PARAMS for workflows from before parameter secrets", () => {
  function legacy(
    github: ReturnType<typeof createGitHubEnvironmentFake>,
    env: NodeJS.ProcessEnv = {}
  ) {
    const logs: string[] = [];
    const provision = (
      secretParams: Record<string, string>,
      unsatisfied?: Record<string, string>
    ) =>
      provisionDeployParamSecrets(
        {
          id: () => "token-a",
          runGh: github.runGh,
          runGhWithStdin: github.runGhWithStdin,
          readProcessEnv: () => env,
          sleep: () => Promise.resolve()
        },
        {
          repo: "acme/widgets",
          environment: "dev",
          branch: "topic",
          parameterSecrets: false,
          secretParams,
          unsatisfied,
          log: (message) => logs.push(message),
          assertCurrent: () => {}
        }
      );
    return { logs, provision };
  }

  it("writes every parameter into RADIUS_DEPLOY_PARAMS when it is absent", async () => {
    const github = createGitHubEnvironmentFake();
    const { provision, logs } = legacy(github);

    expect(
      await provision({ dbPassword: "generated", apiKey: "key" })
    ).toBeNull();
    expect(Object.fromEntries(github.secrets)).toEqual({
      RADIUS_DEPLOY_PARAMS: '{"dbPassword":"generated","apiKey":"key"}'
    });
    expect(github.variables.size).toBe(0);
    expect(logs).toEqual([
      'Creating RADIUS_DEPLOY_PARAMS on "dev" (dbPassword, apiKey)...',
      '✅ RADIUS_DEPLOY_PARAMS is set on "dev".'
    ]);
  });

  it("leaves an existing RADIUS_DEPLOY_PARAMS alone and warns", async () => {
    const github = createGitHubEnvironmentFake({
      secrets: { RADIUS_DEPLOY_PARAMS: '{"dbPassword":"kept"}' }
    });
    const { provision, logs } = legacy(github);

    expect(await provision({ dbPassword: "new" })).toBeNull();
    expect(github.secrets.get("RADIUS_DEPLOY_PARAMS")).toBe(
      '{"dbPassword":"kept"}'
    );
    expect(secretWrites(github)).toEqual([]);
    expect(logs).toEqual([
      '⚠ The deploy workflows on branch "topic" read secure parameters only from RADIUS_DEPLOY_PARAMS, which can\'t be changed here. If the deploy fails for a missing parameter (dbPassword), update the Radius deploy workflows on branch "topic" (commit the current templates, using a pull request if the branch is protected), then retry.'
    ]);
  });

  it("refuses to create RADIUS_DEPLOY_PARAMS without a parameter deploy can't generate", async () => {
    const github = createGitHubEnvironmentFake();
    const { provision } = legacy(github);

    expect(
      await provision(
        { dbPassword: "generated" },
        {
          credsKey:
            "its @maxLength(0) allows only an empty value, which deploy can't store"
        }
      )
    ).toBe(
      'Deploy can\'t generate a value for the secure parameter "credsKey": its @maxLength(0) allows only an empty value, which deploy can\'t store. The deploy workflows on branch "topic" read secure parameters only from RADIUS_DEPLOY_PARAMS, so fix the parameter\'s rules in the model, or update the Radius deploy workflows on branch "topic" (commit the current templates, using a pull request if the branch is protected), then retry. The deploy was not started.'
    );
    expect(github.secrets.size).toBe(0);
    expect(github.variables.size).toBe(0);
  });

  it("names a parameter deploy can't generate when RADIUS_DEPLOY_PARAMS exists", async () => {
    const github = createGitHubEnvironmentFake({
      secrets: { RADIUS_DEPLOY_PARAMS: '{"credsKey":"kept"}' }
    });
    const { provision, logs } = legacy(github);

    expect(
      await provision({ dbPassword: "new" }, { credsKey: "unused" })
    ).toBeNull();
    expect(secretWrites(github)).toEqual([]);
    expect(logs[0]).toContain("for a missing parameter (dbPassword, credsKey)");
  });

  it("refuses rather than give a parameter a second value", async () => {
    // A new RADIUS_DEPLOY_PARAMS value would win over the stored secret in
    // every later deploy.
    const github = createGitHubEnvironmentFake({
      secrets: { RADIUS_PARAM_DBPASSWORD: "stored" }
    });
    const { provision } = legacy(github);

    expect(await provision({ dbPassword: "new", apiKey: "key" })).toBe(
      'The deploy workflows on branch "topic" can\'t read the secrets this environment stores for dbPassword. To deploy, update the Radius deploy workflows on branch "topic" (commit the current templates, using a pull request if the branch is protected), then retry.'
    );
    expect(secretWrites(github)).toEqual([]);
  });

  it("stops when the secrets can't be listed", async () => {
    const github = createGitHubEnvironmentFake({
      intercept: (args) =>
        args[0] === "api" ?
          { code: 1, stdout: "", stderr: "gh: Server Error (HTTP 502)" }
        : undefined
    });
    const { provision } = legacy(github);

    await expect(provision({ dbPassword: "new" })).rejects.toThrow(
      'Could not list the secrets on environment "dev": gh: Server Error (HTTP 502). Retry the deploy.'
    );
    expect(secretWrites(github)).toEqual([]);
  });

  it.each([
    [{}, ""],
    [
      { GH_TOKEN: "t" },
      " The Copilot session token may not be allowed to write this repository's environment secrets and variables"
    ]
  ])("reports a refused write (env %j)", async (env, hint) => {
    const github = createGitHubEnvironmentFake({
      intercept: (args) =>
        args[0] === "secret" ?
          { code: 1, stdout: "", stderr: "HTTP 403: Forbidden" }
        : undefined
    });
    const { provision } = legacy(github, env);

    expect(await provision({ dbPassword: "new" })).toBe(
      'Could not create RADIUS_DEPLOY_PARAMS on environment "dev": HTTP 403: Forbidden. The deploy would fail for a missing required parameter (dbPassword), so it was not started.' +
        (hint ?
          hint +
          "; pick the GitHub account to act as in the Create Environment dialog, then retry."
        : "")
    );
  });

  it("keeps the lock when the accepted secret is not listed yet", async () => {
    const github = createGitHubEnvironmentFake({
      intercept: (args) =>
        args[0] === "secret" ? { code: 0, stdout: "", stderr: "" } : undefined
    });
    const { provision } = legacy(github);

    expect(await provision({ dbPassword: "new" })).toContain(
      'Creating RADIUS_DEPLOY_PARAMS on environment "dev" did not finish cleanly'
    );
    expect(github.variables.get(LOCK)).toBe("token-a");
  });

  it("proceeds without writing when RADIUS_DEPLOY_PARAMS already exists beside a parameter secret", async () => {
    // A current branch created the parameter secret, but RADIUS_DEPLOY_PARAMS
    // still wins, so the old branch keeps the value it used before.
    const github = createGitHubEnvironmentFake({
      secrets: {
        RADIUS_DEPLOY_PARAMS: '{"dbPassword":"kept"}',
        RADIUS_PARAM_DBPASSWORD: "unused"
      }
    });
    const { provision } = legacy(github);

    expect(await provision({ dbPassword: "new" })).toBeNull();
    expect(secretWrites(github)).toEqual([]);
  });

  it("refuses when a current deploy stores the parameter while this one waits for the lock", async () => {
    let raced = false;
    const github = createGitHubEnvironmentFake({
      intercept: (args) => {
        if (!raced && args[2] === "POST") {
          raced = true;
          github.secrets.set("RADIUS_PARAM_DBPASSWORD", "from-current");
        }
        return undefined;
      }
    });
    const { provision } = legacy(github);

    expect(await provision({ dbPassword: "new" })).toContain(
      "can't read the secrets this environment stores for dbPassword"
    );
    expect(secretWrites(github)).toEqual([]);
    expect(github.variables.size).toBe(0);
  });

  it("waits for a current deploy's lock, then writes nothing over its values", async () => {
    // The current deploy writes the RADIUS_DEPLOY_PARAMS marker, so this one
    // leaves both formats alone. Its old workflow then stops for the missing
    // parameter instead of deploying with a new value.
    const github = createGitHubEnvironmentFake();
    const current = setup(github, { id: "token-current" });
    const old = legacy(github);

    const [fromCurrent, fromOld] = await Promise.all([
      current.provision({ dbPassword: "from-current" }),
      old.provision({ dbPassword: "from-old" })
    ]);

    expect(fromCurrent).toBeNull();
    expect(fromOld).toBeNull();
    expect(Object.fromEntries(github.secrets)).toEqual({
      RADIUS_DEPLOY_PARAMS: "{}",
      RADIUS_PARAM_DBPASSWORD: "from-current"
    });
    expect(
      old.logs.some((line) =>
        line.startsWith(
          '⚠ The deploy workflows on branch "topic" read secure parameters only from RADIUS_DEPLOY_PARAMS'
        )
      )
    ).toBe(true);
  });
});
