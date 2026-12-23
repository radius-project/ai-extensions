import { describe, expect, it, vi } from "vitest";
import {
  createEnvironmentProviderReader,
  createEnvironmentTargetReader,
  createRadiusEnvironmentDeletedReader,
  createRadiusEnvironmentDeletedRecorder
} from "./environment-target.js";

const VARIABLES = [
  "api",
  "/repos/octo/shop/environments/dev%20one/variables?per_page=100",
  "--jq",
  '.variables[] | .name + "\\t" + (.value // "")'
];

describe("reading the provider a dispatcher selects", () => {
  it.each([
    [
      "AZURE_CLIENT_ID\tclient\nAWS_ROLE_ARN\tarn:aws:iam::123456789012:role/d",
      "azure"
    ],
    ["AWS_ROLE_ARN\tarn:aws:iam::123456789012:role/deployer", "aws"],
    [
      "AZURE_CLIENT_ID\t\nAWS_ROLE_ARN\tarn:aws:iam::123456789012:role/d",
      "aws"
    ],
    ["AWS_ROLE_ARN\t", ""],
    ["OTHER\tvalue", ""]
  ])(
    "classifies %j as %j from the variables alone",
    async (variables, provider) => {
      const run = vi.fn(async () => variables);
      expect(
        await createEnvironmentProviderReader(run)("octo/shop", "dev one")
      ).toBe(provider);
      expect(run.mock.calls).toEqual([["gh", VARIABLES, { timeout: 15000 }]]);
    }
  );

  it("propagates a failed variable read", async () => {
    const run = vi.fn(async () => {
      throw new Error("HTTP 403");
    });
    await expect(
      createEnvironmentProviderReader(run)("octo/shop", "dev")
    ).rejects.toThrow("HTTP 403");
  });
});

describe("reading the environment a deletion targets", () => {
  // GitHub answers the variable read with `variables`, then the repository ID.
  const answers = (...variables: string[]) =>
    vi
      .fn()
      .mockResolvedValueOnce(variables.join("\n"))
      .mockResolvedValueOnce(" 42\n");

  it("returns the deploy role, cluster, and repository ID of an AWS environment", async () => {
    const run = answers(
      "AWS_ACCOUNT_ID\t123456789012",
      "AWS_ROLE_ARN\tarn:aws:iam::123456789012:role/deployer",
      "AWS_REGION\tus-west-2",
      "AWS_EKS_CLUSTER_NAME\tshop"
    );

    expect(
      await createEnvironmentTargetReader(run)("octo/shop", "dev one")
    ).toEqual({
      provider: "aws",
      clientId: "",
      tenantId: "",
      repoId: 42,
      roleArn: "arn:aws:iam::123456789012:role/deployer",
      trustSubjects: [],
      region: "us-west-2",
      cluster: "shop"
    });
    expect(run.mock.calls).toEqual([
      ["gh", VARIABLES, { timeout: 15000 }],
      ["gh", ["api", "/repos/octo/shop", "--jq", ".id"], { timeout: 15000 }]
    ]);
  });

  it("returns the project and recorded grants of a GCP environment without reading the repository", async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce(
        [
          "GCP_WORKLOAD_IDENTITY_PROVIDER\tprojects/1/locations/global/workloadIdentityPools/p/providers/g",
          "GCP_PROJECT_ID\tcontoso-dev",
          'RADIUS_GCP_ACCESS\t{"version":1,"projectBindings":[]}',
          "RADIUS_GCP_FAKE\tfalse"
        ].join("\n")
      );
    expect(
      await createEnvironmentTargetReader(run)("octo/shop", "dev one")
    ).toMatchObject({
      provider: "gcp",
      repoId: 0,
      gcpProjectId: "contoso-dev",
      gcpAccess: '{"version":1,"projectBindings":[]}',
      gcpFake: false
    });
    expect(run).toHaveBeenCalledTimes(1);
  });

  it("returns the trust subjects setup recorded", async () => {
    const subjects = [
      "repo:octo/shop:environment:dev",
      "repository_owner_id:7:repository_id:42:environment:dev"
    ];
    const run = answers(
      "AWS_ROLE_ARN\tarn:aws:iam::123456789012:role/deployer",
      `AWS_TRUST_SUBJECTS\t${JSON.stringify(subjects)}`
    );
    expect(
      (await createEnvironmentTargetReader(run)("octo/shop", "dev one"))
        .trustSubjects
    ).toEqual(subjects);
  });

  it.each([
    ["not JSON", "{"],
    ["not a list", '"repo:octo/shop:environment:dev"'],
    ["a list with a non-string", '["repo:octo/shop:environment:dev", 7]'],
    ["a list with an empty subject", '[""]'],
    ["empty", ""]
  ])(
    "reports unreadable trust subjects, which deletion refuses, when the variable is %s",
    async (_label, value) => {
      const run = answers(
        "AWS_ROLE_ARN\tarn:aws:iam::123456789012:role/deployer",
        `AWS_TRUST_SUBJECTS\t${value}`
      );
      expect(
        (await createEnvironmentTargetReader(run)("octo/shop", "dev one"))
          .trustSubjects
      ).toBeNull();
    }
  );

  it("reads the repository ID for an Azure environment", async () => {
    const run = vi
      .fn()
      .mockResolvedValueOnce("AZURE_CLIENT_ID\tclient\nAZURE_TENANT_ID\ttenant")
      .mockResolvedValueOnce(" 42\n");

    expect(
      await createEnvironmentTargetReader(run)("octo/shop", "dev one")
    ).toEqual({
      provider: "azure",
      clientId: "client",
      tenantId: "tenant",
      repoId: 42,
      roleArn: "",
      trustSubjects: [],
      region: "",
      cluster: ""
    });
    expect(run).toHaveBeenLastCalledWith(
      "gh",
      ["api", "/repos/octo/shop", "--jq", ".id"],
      { timeout: 15000 }
    );
  });

  it.each(["0", "not-a-number", ""])(
    "fails closed when GitHub returns repository ID %j",
    async (id) => {
      const run = vi
        .fn()
        .mockResolvedValueOnce("AZURE_CLIENT_ID\tclient")
        .mockResolvedValueOnce(id);
      await expect(
        createEnvironmentTargetReader(run)("octo/shop", "dev")
      ).rejects.toThrow("GitHub returned an invalid repository id.");
    }
  );

  it("returns no provider for an environment Radius did not configure", async () => {
    const run = vi.fn(async () => "OTHER\tvalue");
    expect(
      await createEnvironmentTargetReader(run)("octo/shop", "dev")
    ).toEqual({
      provider: "",
      clientId: "",
      tenantId: "",
      repoId: 0,
      roleArn: "",
      trustSubjects: [],
      region: "",
      cluster: ""
    });
    expect(run).toHaveBeenCalledOnce();
  });

  it("propagates a failed variable read so deletion fails closed", async () => {
    const run = vi.fn(async () => {
      throw new Error("HTTP 403");
    });

    await expect(
      createEnvironmentTargetReader(run)("octo/shop", "dev")
    ).rejects.toThrow("HTTP 403");
  });
});

describe("recording that the Radius environment is deleted", () => {
  const SET = [
    "variable",
    "set",
    "RADIUS_ENVIRONMENT_DELETED",
    "--body",
    "true",
    "--env",
    "dev one",
    "--repo",
    "octo/shop"
  ];
  const LIST = [
    "api",
    "--paginate",
    "-H",
    "Accept: application/vnd.github+json",
    "/repos/octo/shop/environments",
    "--jq",
    ".environments[].name"
  ];
  const NOT_FOUND = {
    code: 1,
    stderr:
      'failed to set variable "RADIUS_ENVIRONMENT_DELETED": HTTP 404: Not Found'
  };
  type Result = {
    code: string | number;
    stdout?: string;
    stderr?: string;
    timedOut?: boolean;
  };
  const record = (...results: Result[]) => {
    const runGh = vi.fn(async (_args: string[]) => {
      const next = results.shift();
      if (!next) throw new Error("unexpected gh call");
      return next;
    });
    return {
      runGh,
      done: createRadiusEnvironmentDeletedRecorder(runGh)({
        repo: "octo/shop",
        environment: "dev one"
      })
    };
  };

  it.each([0, "0"])("sets the variable (exit %j)", async (code) => {
    const { runGh, done } = record({ code });
    await expect(done).resolves.toBe("recorded");
    expect(runGh.mock.calls).toEqual([[SET]]);
  });

  it("needs no record once the environment list confirms the GitHub environment is gone", async () => {
    const { runGh, done } = record(NOT_FOUND, {
      code: 0,
      stdout: "prod\nDev\n"
    });
    await expect(done).resolves.toBe("environment_missing");
    expect(runGh.mock.calls).toEqual([[SET], [LIST]]);
  });

  it.each([
    ["still lists it", { code: 0, stdout: "prod\nDEV ONE\n" }],
    ["can't be read", { code: 1, stderr: "HTTP 403" }],
    ["times out", { code: 0, stdout: "", timedOut: true }]
  ])(
    "throws on a 404 when the environment list %s, since GitHub masks access problems as 404",
    async (_label, listing) => {
      await expect(record(NOT_FOUND, listing).done).rejects.toThrow(
        /^failed to set variable "RADIUS_ENVIRONMENT_DELETED": HTTP 404: Not Found /
      );
    }
  );

  it.each([
    [
      { code: 1, stderr: "HTTP 403: Resource not accessible\n" },
      "HTTP 403: Resource not accessible"
    ],
    [{ code: 1, stdout: "rate limited" }, "rate limited"],
    [{ code: 1 }, "gh variable set failed"]
  ])("throws GitHub's refusal %j", async (result, message) => {
    await expect(record(result).done).rejects.toThrow(message);
  });
});

describe("reading whether the Radius environment is recorded deleted", () => {
  const PATH =
    "/repos/octo/shop/environments/dev%20one/variables/RADIUS_ENVIRONMENT_DELETED";
  type Response = Awaited<
    ReturnType<Parameters<typeof createRadiusEnvironmentDeletedReader>[0]>
  >;
  type Listing = {
    code: string | number;
    stdout?: string;
    stderr?: string;
    timedOut?: boolean;
  };
  const read = (response: Response, listing?: Listing) => {
    const readJson = vi.fn(async () => response);
    const runGh = vi.fn(async (_args: string[]) => {
      if (!listing) throw new Error("unexpected gh call");
      return listing;
    });
    return {
      readJson,
      runGh,
      done: createRadiusEnvironmentDeletedReader(
        readJson,
        runGh
      )({
        repo: "octo/shop",
        environment: "dev one"
      })
    };
  };
  const NOT_FOUND: Response = {
    ok: false,
    status: 404,
    json: null,
    stderr: "HTTP 404"
  };

  it.each([
    ["true", "recorded"],
    ["false", "not_recorded"],
    ["TRUE", "not_recorded"],
    ["", "not_recorded"]
  ])("reads %j as %j", async (value, deleted) => {
    const { readJson, runGh, done } = read({
      ok: true,
      status: 200,
      json: { name: "RADIUS_ENVIRONMENT_DELETED", value }
    });
    await expect(done).resolves.toBe(deleted);
    expect(readJson).toHaveBeenCalledWith(PATH);
    expect(runGh).not.toHaveBeenCalled();
  });

  it("reads a missing variable on a listed environment as not recorded", async () => {
    await expect(
      read(NOT_FOUND, { code: 0, stdout: "prod\nDEV ONE\n" }).done
    ).resolves.toBe("not_recorded");
  });

  it("reports a GitHub environment the environment list confirms is gone", async () => {
    const { runGh, done } = read(NOT_FOUND, { code: 0, stdout: "prod\n" });
    await expect(done).resolves.toBe("environment_missing");
    expect(runGh.mock.calls).toEqual([
      [
        [
          "api",
          "--paginate",
          "-H",
          "Accept: application/vnd.github+json",
          "/repos/octo/shop/environments",
          "--jq",
          ".environments[].name"
        ]
      ]
    ]);
  });

  it.each([
    ["can't be read", { code: 1, stderr: "HTTP 403" }],
    ["times out", { code: 0, stdout: "", timedOut: true }]
  ])(
    "reads a 404 as not recorded when the environment list %s, so the workflow runs",
    async (_label, listing) => {
      await expect(read(NOT_FOUND, listing).done).resolves.toBe("not_recorded");
    }
  );

  it.each([
    [{ ok: false, status: 403, json: null, stderr: "HTTP 403" }, "HTTP 403"],
    [{ ok: false, status: 500, json: null }, "HTTP 500"],
    [{ ok: false, json: null }, "HTTP unknown"]
  ])("throws when GitHub can't be read: %j", async (response, message) => {
    await expect(read(response).done).rejects.toThrow(message);
  });
});
