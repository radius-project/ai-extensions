import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi
} from "vitest";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createApplicationDeleteRecovery,
  createDeploymentMutationClaims
} from "@radius-project/adapter-shared";
import { bindDeploymentMutationReservation } from "./server/services/guarded-application-delete.js";
import { providerMutationOutcomeUnknown } from "./server/services/provider-mutation-recovery.js";

const childProcess = vi.hoisted(() => ({
  execFile: vi.fn(),
  execFileSync: vi.fn()
}));

vi.mock("node:child_process", () => childProcess);

const platformDescriptor = Object.getOwnPropertyDescriptor(process, "platform");

interface LoadGhOptions {
  withToken?: string;
  keyring?: string;
  token?: string | null;
  githubToken?: string | null;
  packagesToken?: string | null;
  packagesUser?: string | null;
  userTokens?: Record<string, string>;
  userTokenErrors?: Record<string, Error>;
  apiLogin?: string;
  apiUserError?: string;
  commandResult?: {
    error?: string;
    stdout?: string;
    stderr?: string;
  };
  ghVersion?: string;
  prime?: boolean;
}

function restorePlatform(): void {
  if (platformDescriptor) {
    Object.defineProperty(process, "platform", platformDescriptor);
  }
}

// Realistic `gh auth status` fixtures. gh reports the env-token account with a
// `GITHUB_TOKEN`/`GH_TOKEN` source, a keyring account with a `keyring` source,
// and a credential stored in hosts.yml (secure storage disabled) with an
// `oauth_token` source.
const STATUS = {
  empty: "",
  tokenNoWorkflow: `github.com
  ✓ Logged in to github.com account tokuser (GITHUB_TOKEN)
    - Active account: true
    - Token scopes: 'repo', 'read:org'`,
  tokenWithWorkflow: `github.com
  ✓ Logged in to github.com account tokuser (GITHUB_TOKEN)
    - Active account: true
    - Token scopes: 'repo', 'read:org', 'workflow'`,
  keyringWithWorkflow: `github.com
  ✓ Logged in to github.com account keyuser (keyring)
    - Active account: true
    - Token scopes: 'repo', 'read:org', 'workflow'`,
  // Multi-account machine: the injected token is the public account, which is
  // ALSO present in the keyring, while a different (enterprise/EMU) keyring
  // account is the active one. Mirrors the reported GHCR-denial setup.
  tokenPubActive: `github.com
  ✓ Logged in to github.com account pubuser (GITHUB_TOKEN)
    - Active account: true
    - Token scopes: 'repo', 'read:org', 'workflow'`,
  keyringPubAndEmu: `github.com
  ✓ Logged in to github.com account pubuser (keyring)
    - Active account: false
    - Token scopes: 'repo', 'read:org', 'workflow', 'read:packages', 'write:packages'
  ✓ Logged in to github.com account emuuser (keyring)
    - Active account: true
    - Token scopes: 'repo', 'read:org', 'workflow', 'read:packages', 'write:packages'`,
  // An injected GH_TOKEN for `pubuser` minted WITHOUT workflow, shadowing a
  // keyring credential for the SAME login that DOES have workflow. gh switch/
  // refresh mutate the keyring credential; the env token can't be changed.
  tokenPubNoWorkflow: `github.com
  ✓ Logged in to github.com account pubuser (GITHUB_TOKEN)
    - Active account: true
    - Token scopes: 'gist', 'repo', 'user'`,
  keyringPubWithWorkflow: `github.com
  ✓ Logged in to github.com account pubuser (keyring)
    - Active account: true
    - Token scopes: 'gist', 'read:org', 'repo', 'workflow', 'write:packages'`,
  // Mirror of the above: the injected GH_TOKEN for `pubuser` HAS workflow, but
  // its same-login keyring credential does NOT. The strategy keeps the token
  // (token-has-workflow), so the acting credential already has the scope —
  // scope reporting must not read the keyring credential and warn.
  tokenPubWithWorkflow: `github.com
  ✓ Logged in to github.com account pubuser (GITHUB_TOKEN)
    - Active account: true
    - Token scopes: 'gist', 'repo', 'workflow'`,
  keyringPubNoWorkflow: `github.com
  ✓ Logged in to github.com account pubuser (keyring)
    - Active account: true
    - Token scopes: 'gist', 'repo'`,
  tokenPubFull: `github.com
  ✓ Logged in to github.com account pubuser (GITHUB_TOKEN)
    - Active account: true
    - Token scopes: 'repo', 'workflow', 'write:packages'`,
  keyringPubFull: `github.com
  ✓ Logged in to github.com account pubuser (keyring)
    - Active account: true
    - Token scopes: 'repo', 'workflow', 'write:packages'`,
  // One login signed in TWICE: once as the host-injected session token and once
  // as a stored keyring credential, each with its own scopes. gh prints both
  // blocks under the same host, so the two credentials are indistinguishable by
  // login alone — only the source says which scopes belong to which.
  tokenDuplicateLogin: `github.com
  ✓ Logged in to github.com account dupuser (GITHUB_TOKEN)
    - Active account: true
    - Git operations protocol: https
    - Token: ghu_************************************
    - Token scopes: 'repo', 'read:org'
  ✓ Logged in to github.com account dupuser (keyring)
    - Active account: false
    - Git operations protocol: https
    - Token: gho_************************************
    - Token scopes: 'repo', 'read:org', 'workflow', 'read:packages', 'write:packages'`,
  keyringDuplicateLogin: `github.com
  ✓ Logged in to github.com account dupuser (keyring)
    - Active account: true
    - Git operations protocol: https
    - Token: gho_************************************
    - Token scopes: 'repo', 'read:org', 'workflow', 'read:packages', 'write:packages'`,
  // The same duplicated login, but this time the injected token is the one that
  // carries `workflow` and the stored credential is the narrower of the two.
  tokenDuplicateLoginTokenWins: `github.com
  ✓ Logged in to github.com account dupuser (GITHUB_TOKEN)
    - Active account: true
    - Token scopes: 'repo', 'read:org', 'workflow'
  ✓ Logged in to github.com account dupuser (keyring)
    - Active account: false
    - Token scopes: 'repo'`,
  keyringDuplicateLoginNarrow: `github.com
  ✓ Logged in to github.com account dupuser (keyring)
    - Active account: true
    - Token scopes: 'repo'`,
  // Secure storage disabled: the stored credential is reported as `oauth_token`
  // and gh lists it BEFORE the injected env-token account.
  tokenAfterStoredOauth: `github.com
  ✓ Logged in to github.com account storeduser (oauth_token)
    - Active account: false
    - Token scopes: 'repo', 'read:org', 'workflow', 'read:packages', 'write:packages'
  ✓ Logged in to github.com account tokuser (GH_TOKEN)
    - Active account: true
    - Token scopes: 'repo', 'read:org', 'workflow'`,
  keyringStoredOauth: `github.com
  ✓ Logged in to github.com account storeduser (oauth_token)
    - Active account: true
    - Token scopes: 'repo', 'read:org', 'workflow', 'read:packages', 'write:packages'`,
  oauthBeforeSameLoginToken: `github.com
  ✓ Logged in to github.com account dupuser (oauth_token)
    - Active account: false
    - Token scopes: 'repo', 'workflow', 'write:packages'
  ✓ Logged in to github.com account dupuser (GH_TOKEN)
    - Active account: true
    - Token scopes: 'repo', 'workflow'`
};

function setPlatform(platform: NodeJS.Platform): void {
  Object.defineProperty(process, "platform", {
    configurable: true,
    value: platform
  });
}

// Load gh.ts with a controlled environment. `withToken`/`keyring` are the
// `gh auth status` texts returned for the injected-token vs token-stripped
// probes; `token` sets the ambient injected GH_TOKEN the strategy evaluates.
// `userTokens` maps a login to the token `gh auth token --user <login>` yields.
// `prime: true` awaits the async identity probe (so the token-stripping strategy
// is resolved) and clears the recorded probe calls, leaving the next spawn as
// mock.calls[0] — mirroring gh commands that run after identity resolution.
async function loadGh(platform: NodeJS.Platform, opts: LoadGhOptions = {}) {
  const {
    withToken = "",
    keyring = "",
    token = null,
    githubToken,
    packagesToken,
    packagesUser,
    userTokens = {},
    userTokenErrors = {},
    apiLogin = "",
    apiUserError,
    commandResult,
    ghVersion = "gh version 2.96.0",
    prime = false
  } = opts;
  setPlatform(platform);
  if (token === null) {
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
  } else {
    process.env.GH_TOKEN = token;
  }
  if (githubToken === null) delete process.env.GITHUB_TOKEN;
  else if (githubToken !== undefined) process.env.GITHUB_TOKEN = githubToken;
  if (packagesToken === null || packagesToken === undefined)
    delete process.env.GH_PACKAGES_TOKEN;
  else process.env.GH_PACKAGES_TOKEN = packagesToken;
  if (packagesUser === null || packagesUser === undefined)
    delete process.env.GH_PACKAGES_USER;
  else process.env.GH_PACKAGES_USER = packagesUser;
  // The identity layer now drives `gh auth status` and `gh auth token` through
  // async execFile (the read-only probes used to be synchronous execFileSync),
  // so one router serves them all.
  childProcess.execFile.mockImplementation((_file, args, options, cb) => {
    const a = args || [];
    const done = (err: Error | null, out: string, errOut = "") => {
      cb(
        err,
        out || "",
        errOut || (err ? String((err && err.message) || err) : "")
      );
      return { stdin: { end() {} } };
    };
    if (a[0] === "auth" && a[1] === "token") {
      const ui = a.indexOf("--user");
      if (ui !== -1) {
        const login = a[ui + 1];
        if (Object.prototype.hasOwnProperty.call(userTokenErrors, login))
          return done(userTokenErrors[login], "");
        if (Object.prototype.hasOwnProperty.call(userTokens, login))
          return done(null, userTokens[login]);
        return done(new Error("no token for user"), "");
      }
    }
    if (a[0] === "auth" && a[1] === "status") {
      const env = (options && options.env) || {};
      const hasTok = !!(env.GH_TOKEN || env.GITHUB_TOKEN);
      return done(null, hasTok ? withToken : keyring);
    }
    if (a[0] === "--version") {
      return done(null, ghVersion);
    }
    if (a[0] === "api" && a[1] === "user" && a[2] === "--jq") {
      if (apiUserError) return done(new Error(apiUserError), "", apiUserError);
      return done(null, apiLogin);
    }
    if (commandResult) {
      return done(
        commandResult.error ? new Error(commandResult.error) : null,
        commandResult.stdout || "",
        commandResult.stderr || ""
      );
    }
    return done(null, "");
  });
  vi.resetModules();
  const gh = await import("./gh.js");
  if (prime) {
    await gh.primeGhIdentity();
    childProcess.execFile.mockClear();
  }
  return gh;
}

function stubChild(end: (value?: string) => void = vi.fn()) {
  return { stdin: { end } };
}

describe("cliExec", { concurrent: false }, () => {
  // Real directories because the adapter resolves a bare Windows command name
  // through the filesystem. Supplying PATH and PATHEXT explicitly keeps the
  // resolution independent of whichever CLIs the host machine has installed.
  //
  // Windows reports PATHEXT in upper case and resolves paths case-insensitively,
  // so a real lower-case `aws.exe` satisfies its `.EXE` entry. These tests only
  // pretend to be Windows and run against the host filesystem, which is
  // case-sensitive on Linux CI, so the fixture names are built from the same
  // entries the test supplies instead of relying on the host to fold case. Real
  // case folding is covered where it genuinely happens, by the native Windows
  // process integration suite, whose lower-case fixtures resolve against the
  // machine's own upper-case PATHEXT.
  const NATIVE_EXTENSION = ".EXE";
  const SHIM_EXTENSION = ".CMD";
  const WINDOWS_PATHEXT = `.COM;${NATIVE_EXTENSION};.BAT;${SHIM_EXTENSION}`;

  let nativeDir: string;
  let shimDir: string;
  let emptyDir: string;
  let pathRoot: string;

  const pathEnv = (searchPath: string): NodeJS.ProcessEnv => ({
    PATH: searchPath,
    PATHEXT: WINDOWS_PATHEXT
  });

  beforeAll(() => {
    pathRoot = mkdtempSync(join(tmpdir(), "gh-cliexec-path-"));
    nativeDir = join(pathRoot, "native");
    shimDir = join(pathRoot, "shim");
    emptyDir = join(pathRoot, "empty");
    for (const dir of [nativeDir, shimDir, emptyDir]) mkdirSync(dir);
    for (const command of ["aws", "kubectl"]) {
      writeFileSync(join(nativeDir, `${command}${NATIVE_EXTENSION}`), "");
      writeFileSync(join(shimDir, `${command}${SHIM_EXTENSION}`), "");
    }
  });

  afterAll(() => {
    rmSync(pathRoot, { recursive: true, force: true });
  });

  beforeEach(() => {
    childProcess.execFile.mockReset();
    childProcess.execFileSync.mockReset();
  });

  afterEach(() => {
    restorePlatform();
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_PACKAGES_TOKEN;
    delete process.env.GH_PACKAGES_USER;
  });

  it.each([
    ["win32", "gh.exe"],
    ["linux", "gh"],
    ["darwin", "gh"]
  ] as const)(
    "invokes gh by bare name on %s so the inherited PATH resolves it",
    async (platform, expected) => {
      const { cliExec } = await loadGh(platform);

      cliExec("gh", ["auth", "status"], {}, vi.fn());

      const [file] = childProcess.execFile.mock.calls[0];
      expect(file).toBe(expected);
    }
  );

  it("keeps an explicit non-Windows gh path instead of rewriting it to a bare name", async () => {
    const { cliExec } = await loadGh("linux");

    cliExec("/usr/local/bin/gh", ["auth", "status"], {}, vi.fn());

    const [file] = childProcess.execFile.mock.calls[0];
    expect(file).toBe("/usr/local/bin/gh");
  });

  it("adds the inherited search path to a caller env that omits it", async () => {
    const { cliExec } = await loadGh("linux");

    cliExec("gh", ["auth", "status"], { env: { KEEP_ME: "yes" } }, vi.fn());

    const [, , options] = childProcess.execFile.mock.calls[0];
    expect(options.env.PATH).toBe(process.env.PATH);
    expect(options.env.KEEP_ME).toBe("yes");
  });

  it("does not overwrite a search path the caller supplied", async () => {
    const { cliExec } = await loadGh("linux");

    cliExec("gh", ["auth", "status"], { env: { PATH: "/only/here" } }, vi.fn());

    const [, , options] = childProcess.execFile.mock.calls[0];
    expect(options.env.PATH).toBe("/only/here");
  });

  it.each([
    ["linux", "Path"],
    ["darwin", "path"]
  ] as const)(
    "inherits uppercase PATH when a %s caller supplies unrelated %s",
    async (platform, key) => {
      const { cliExec } = await loadGh(platform);

      cliExec(
        "gh",
        ["auth", "status"],
        { env: { [key]: "/caller-only" } },
        vi.fn()
      );

      const [, , options] = childProcess.execFile.mock.calls[0];
      expect(options.env.PATH).toBe(process.env.PATH);
      expect(options.env[key]).toBe("/caller-only");
    }
  );

  it("matches a caller's Windows search path key case-insensitively", async () => {
    const { cliExec } = await loadGh("win32");

    cliExec(
      "gh",
      ["auth", "status"],
      { env: { Path: "C:\\caller-only" } },
      vi.fn()
    );

    const [, , options] = childProcess.execFile.mock.calls[0];
    const searchPaths = Object.entries(options.env).filter(
      ([key]) => key.toLowerCase() === "path"
    );
    expect(searchPaths).toEqual([["Path", "C:\\caller-only"]]);
  });

  it("does not re-add unrelated ambient variables to a caller-supplied env", async () => {
    const { cliExec } = await loadGh("linux");
    process.env.RADIUS_AMBIENT_PROBE = "leak";
    try {
      cliExec("gh", ["auth", "status"], { env: { KEEP_ME: "yes" } }, vi.fn());
    } finally {
      delete process.env.RADIUS_AMBIENT_PROBE;
    }

    const [, , options] = childProcess.execFile.mock.calls[0];
    expect(options.env.RADIUS_AMBIENT_PROBE).toBeUndefined();
  });

  it("passes a Windows gh query string containing an ampersand as one literal argument", async () => {
    const { cliExec } = await loadGh("win32");
    const callback = vi.fn();
    const apiPath =
      "/repos/acme/widgets/deployments?environment=test&per_page=10";

    cliExec("gh", ["api", apiPath, "--jq", ".[].id"], {}, callback);

    expect(childProcess.execFile).toHaveBeenCalledOnce();
    const [file, args, options, receivedCallback] =
      childProcess.execFile.mock.calls[0];
    expect(file).toBe("gh.exe");
    expect(args).toEqual(["api", apiPath, "--jq", ".[].id"]);
    expect(args[1]).toBe(apiPath);
    expect(options.windowsHide).toBe(true);
    expect(receivedCallback).toBe(callback);
  });

  it("keeps normal non-Windows gh invocation behavior", async () => {
    const { cliExec } = await loadGh("linux");
    const callback = vi.fn();

    cliExec(
      "gh",
      ["repo", "view", "acme/widgets"],
      { timeout: 1000 },
      callback
    );

    expect(childProcess.execFile).toHaveBeenCalledWith(
      "gh",
      ["repo", "view", "acme/widgets"],
      expect.objectContaining({ timeout: 1000, windowsHide: true }),
      callback
    );
  });

  it("treats 'gh.exe' as a gh invocation on Windows (no cmd.exe wrapper)", async () => {
    const { cliExec } = await loadGh("win32");
    const callback = vi.fn();
    const apiPath =
      "/repos/acme/widgets/deployments?environment=test&per_page=10";

    cliExec("gh.exe", ["api", apiPath, "--jq", ".[].id"], {}, callback);

    const [file, args] = childProcess.execFile.mock.calls[0];
    expect(file).toBe("gh.exe");
    expect(args).toEqual(["api", apiPath, "--jq", ".[].id"]);
  });

  it("treats a full path to gh.exe as a gh invocation on Windows (no cmd.exe wrapper)", async () => {
    const { cliExec } = await loadGh("win32");
    const callback = vi.fn();

    cliExec(
      "C:\\Program Files\\gh\\bin\\gh.exe",
      ["auth", "status"],
      {},
      callback
    );

    const [file, args] = childProcess.execFile.mock.calls[0];
    expect(file).toBe("gh.exe");
    expect(args).toEqual(["auth", "status"]);
  });

  it("strips ambient tokens for a full-path gh invocation when the token lacks workflow and a keyring login has it", async () => {
    const { cliExec } = await loadGh("linux", {
      prime: true,
      token: "tok",
      withToken: STATUS.tokenNoWorkflow,
      keyring: STATUS.keyringWithWorkflow
    });
    const callback = vi.fn();

    cliExec(
      "/usr/local/bin/gh",
      ["auth", "status"],
      {
        env: { GH_TOKEN: "tok", KEEP_ME: "yes" }
      },
      callback
    );

    const [file, , options] = childProcess.execFile.mock.calls[0];
    expect(file).toBe("/usr/local/bin/gh");
    expect(options.env).toEqual(
      expect.objectContaining({
        PATH: process.env.PATH,
        KEEP_ME: "yes"
      })
    );
    expect(options.env.GH_TOKEN).toBeUndefined();
    expect(options.env.GITHUB_TOKEN).toBeUndefined();
  });

  it("quotes Windows CLI arguments while leaving a simple executable unquoted", async () => {
    const { cliExec } = await loadGh("win32");
    const callback = vi.fn();

    cliExec("az", ["account", "show"], {}, callback);

    expect(childProcess.execFile).toHaveBeenCalledWith(
      "cmd.exe",
      ["/c", 'az "account" "show"'],
      expect.objectContaining({
        windowsHide: true,
        windowsVerbatimArguments: true
      }),
      callback
    );
  });

  it("keeps a parenthesized Graph URL and JSON body inside separate quoted arguments", async () => {
    const { cliExec } = await loadGh("win32");
    const callback = vi.fn();
    const url =
      "https://graph.microsoft.com/v1.0/applications(appId='11111111-2222-3333-4444-555555555555')";
    const body = '{"tags":["radius-managed","radius-repo:octo/app"]}';

    cliExec(
      "az",
      ["rest", "--method", "PATCH", "--url", url, "--body", body],
      {},
      callback
    );

    expect(childProcess.execFile).toHaveBeenCalledWith(
      "cmd.exe",
      [
        "/c",
        `az "rest" "--method" "PATCH" "--url" "${url}" "--body" "{\\"tags\\":[\\"radius-managed\\",\\"radius-repo:octo/app\\"]}"`
      ],
      expect.objectContaining({ windowsVerbatimArguments: true }),
      callback
    );
  });

  it("wraps a quoted Windows executable path in an outer pair of quotes", async () => {
    const { cliExec } = await loadGh("win32");
    const callback = vi.fn();
    const executable =
      "C:\\Program Files\\Microsoft SDKs\\Azure\\CLI2\\wbin\\az.cmd";

    cliExec(executable, ["version", "-o", "json"], {}, callback);

    expect(childProcess.execFile).toHaveBeenCalledWith(
      "cmd.exe",
      ["/c", `""${executable}" "version" "-o" "json""`],
      expect.objectContaining({ windowsVerbatimArguments: true }),
      callback
    );
  });

  it.each(["aws", "kubectl"])(
    "runs the native Windows %s CLI directly",
    async (command) => {
      const { cliExec } = await loadGh("win32");
      const callback = vi.fn();
      const args = ["two words", 'say "hello"', "C:\\temp\\"];

      cliExec(command, args, { env: pathEnv(nativeDir) }, callback);

      expect(childProcess.execFile).toHaveBeenCalledOnce();
      const [file, receivedArgs, options, receivedCallback] =
        childProcess.execFile.mock.calls[0];
      expect(file).toBe(command);
      expect(receivedArgs).toEqual(args);
      expect(options.windowsVerbatimArguments).toBeUndefined();
      expect(receivedCallback).toBe(callback);
    }
  );

  it("delivers native Windows CLI output straight from the single child", async () => {
    const { cliExec } = await loadGh("win32");
    const callback = vi.fn();
    childProcess.execFile.mockImplementationOnce(
      (_file, _args, _options, cb) => {
        cb(null, "default kube-system", "");
        return { stdin: { end() {} } };
      }
    );

    cliExec(
      "kubectl",
      ["get", "namespaces"],
      { env: pathEnv(nativeDir) },
      callback
    );

    expect(childProcess.execFile).toHaveBeenCalledOnce();
    expect(callback).toHaveBeenCalledWith(null, "default kube-system", "");
  });

  // CreateProcess resolves a bare name by appending .exe only, so a CLI present
  // solely as a PATHEXT-resolved batch shim (AWS CLI v1 from pip ships aws.cmd)
  // must stay reachable through cmd.exe.
  it("routes a bare Windows name through cmd.exe when PATH holds only a batch shim", async () => {
    const { cliExec } = await loadGh("win32");
    const callback = vi.fn();

    cliExec(
      "aws",
      ["eks", "list-clusters"],
      { env: pathEnv(shimDir) },
      callback
    );

    expect(childProcess.execFile).toHaveBeenCalledOnce();
    const [file, args, options] = childProcess.execFile.mock.calls[0];
    expect(file).toBe("cmd.exe");
    expect(args).toEqual(["/c", 'aws "eks" "list-clusters"']);
    expect(options.windowsVerbatimArguments).toBe(true);
  });

  // cmd.exe stops at the first directory that yields a match, so an earlier
  // native install wins over a later batch shim and vice versa.
  it.each([
    ["native", () => `${nativeDir};${shimDir}`, "aws"],
    ["batch shim", () => `${shimDir};${nativeDir}`, "cmd.exe"]
  ])(
    "resolves a bare Windows name against the first PATH directory holding a %s",
    async (_label, buildPath, expectedFile) => {
      const { cliExec } = await loadGh("win32");

      cliExec("aws", ["sts"], { env: pathEnv(buildPath()) }, vi.fn());

      expect(childProcess.execFile.mock.calls[0][0]).toBe(expectedFile);
    }
  );

  // Handing an unresolvable name to cmd.exe would let its implicit
  // current-directory search run a batch file committed to the open repository,
  // so an absent CLI must fail as a direct spawn instead.
  it("spawns directly rather than through cmd.exe when PATH holds no match", async () => {
    const { cliExec } = await loadGh("win32");

    cliExec(
      "kubectl",
      ["get", "namespaces"],
      { env: pathEnv(emptyDir) },
      vi.fn()
    );

    expect(childProcess.execFile).toHaveBeenCalledOnce();
    expect(childProcess.execFile.mock.calls[0][0]).toBe("kubectl");
  });

  it("ignores a batch shim that the caller's PATHEXT does not make executable", async () => {
    const { cliExec } = await loadGh("win32");

    cliExec(
      "aws",
      ["sts"],
      { env: { PATH: shimDir, PATHEXT: `.COM;${NATIVE_EXTENSION}` } },
      vi.fn()
    );

    expect(childProcess.execFile.mock.calls[0][0]).toBe("aws");
  });

  // Exercises the production default, which lists its entries in the same upper
  // case Windows itself uses, so the fixture extension matches it exactly.
  it("falls back to the default PATHEXT when the child environment omits it", async () => {
    const { cliExec } = await loadGh("win32");

    cliExec("aws", ["sts"], { env: { PATH: shimDir, PATHEXT: "" } }, vi.fn());

    expect(childProcess.execFile.mock.calls[0][0]).toBe("cmd.exe");
  });

  it.each([
    ["quoted", () => `"${shimDir}"`],
    ["empty and whitespace", () => `;   ;${shimDir}`]
  ])(
    "tolerates %s PATH entries while resolving a bare Windows name",
    async (_label, buildPath) => {
      const { cliExec } = await loadGh("win32");

      cliExec("aws", ["sts"], { env: pathEnv(buildPath()) }, vi.fn());

      expect(childProcess.execFile.mock.calls[0][0]).toBe("cmd.exe");
    }
  );

  it("does not search PATH for a bare command name off Windows", async () => {
    const { cliExec } = await loadGh("linux");

    cliExec(
      "aws",
      ["eks", "list-clusters"],
      { env: pathEnv(shimDir) },
      vi.fn()
    );

    expect(childProcess.execFile).toHaveBeenCalledOnce();
    expect(childProcess.execFile.mock.calls[0][0]).toBe("aws");
  });

  it("skips the PATH search for an absolute Windows executable path", async () => {
    const { cliExec } = await loadGh("win32");

    cliExec(
      join(shimDir, "aws.exe"),
      ["sts"],
      { env: pathEnv(shimDir) },
      vi.fn()
    );

    expect(childProcess.execFile.mock.calls[0][0]).toBe(
      join(shimDir, "aws.exe")
    );
  });

  it("routes an explicitly named Windows batch file through cmd.exe", async () => {
    const { cliExec } = await loadGh("win32");
    const callback = vi.fn();

    cliExec("C:\\tools\\cloud-login.bat", ["two words"], {}, callback);

    expect(childProcess.execFile).toHaveBeenCalledWith(
      "cmd.exe",
      ["/c", 'C:\\tools\\cloud-login.bat "two words"'],
      expect.objectContaining({ windowsVerbatimArguments: true }),
      callback
    );
  });

  it("removes ambient GitHub tokens when the token lacks workflow and a keyring login has it", async () => {
    const { cliExec } = await loadGh("win32", {
      prime: true,
      token: "ambient-gh",
      withToken: STATUS.tokenNoWorkflow,
      keyring: STATUS.keyringWithWorkflow
    });
    const callback = vi.fn();

    cliExec(
      "gh",
      ["auth", "status"],
      {
        env: {
          GH_TOKEN: "ambient-gh",
          GITHUB_TOKEN: "ambient-github",
          KEEP_ME: "yes"
        }
      },
      callback
    );

    expect(childProcess.execFile).toHaveBeenCalledWith(
      "gh.exe",
      ["auth", "status"],
      expect.objectContaining({
        env: expect.objectContaining({
          PATH: process.env.PATH,
          KEEP_ME: "yes"
        })
      }),
      callback
    );
    const [, , options] = childProcess.execFile.mock.calls[0];
    expect(options.env.GH_TOKEN).toBeUndefined();
    expect(options.env.GITHUB_TOKEN).toBeUndefined();
  });

  it.each([
    {
      label:
        "the injected token when the same-login keyring token has more scopes",
      withToken: STATUS.tokenPubWithWorkflow,
      keyring: STATUS.keyringPubWithWorkflow,
      expected: "ambient-gh"
    },
    {
      label: "the keyring when the displayed token lacks workflow scope",
      withToken: STATUS.tokenNoWorkflow,
      keyring: STATUS.keyringWithWorkflow,
      expected: undefined
    }
  ])(
    "reserves on an older CLI with $label",
    async ({ withToken, keyring, expected }) => {
      const gh = await loadGh("linux", {
        ghVersion: "gh version 2.86.0",
        token: "ambient-gh",
        withToken,
        keyring,
        commandResult: {
          stdout: '{"id":5,"full_name":"octo/private","default_branch":"main"}'
        }
      });
      const reserve = bindDeploymentMutationReservation({
        recovery: createApplicationDeleteRecovery(
          createDeploymentMutationClaims(join(shimDir, "deployment-claims"))
        ),
        prepareCredential: gh.primeGhIdentity,
        execute: gh.cliExec,
        redact: gh.redactGhCredentials
      });
      const release = await reserve({
        repo: "octo/private",
        environment: "dev"
      });
      try {
        expect(release).not.toBeNull();
        const read = childProcess.execFile.mock.calls.find(
          ([, args]) => args.join(" ") === "api /repos/octo/private"
        );
        expect(read).toBeDefined();
        expect(read?.[2].env.GH_TOKEN).toBe(expected);
        expect(
          childProcess.execFile.mock.calls.some(([, args]) =>
            args.includes("--version")
          )
        ).toBe(false);
      } finally {
        release?.();
      }
      await expect(gh.createSelectedGhExecutor("pubuser")).rejects.toThrow(
        "2.87"
      );
    }
  );

  it("preserves an explicitly selected GitHub token when keyring fallback is active", async () => {
    const { cliExec } = await loadGh("win32", {
      prime: true,
      token: "ambient-gh",
      withToken: STATUS.tokenNoWorkflow,
      keyring: STATUS.keyringWithWorkflow
    });
    const callback = vi.fn();

    cliExec(
      "gh",
      ["api", "user"],
      {
        env: {
          GH_TOKEN: "dedicated-token",
          GITHUB_TOKEN: "dedicated-token"
        },
        preserveGitHubToken: true
      },
      callback
    );

    const [, , options] = childProcess.execFile.mock.calls[0];
    expect(options).not.toHaveProperty("preserveGitHubToken");
    expect(options.env).toEqual(
      expect.objectContaining({
        GH_TOKEN: "dedicated-token",
        GITHUB_TOKEN: "dedicated-token"
      })
    );
  });

  it("keeps ambient GitHub tokens when the injected token already has workflow (even with a keyring login)", async () => {
    const { cliExec } = await loadGh("win32", {
      prime: true,
      token: "ambient-gh",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.keyringWithWorkflow
    });
    const callback = vi.fn();

    cliExec(
      "gh",
      ["auth", "status"],
      {
        env: {
          GH_TOKEN: "ambient-gh",
          GITHUB_TOKEN: "ambient-github"
        }
      },
      callback
    );

    expect(childProcess.execFile).toHaveBeenCalledWith(
      "gh.exe",
      ["auth", "status"],
      expect.objectContaining({
        env: expect.objectContaining({
          PATH: process.env.PATH,
          GH_TOKEN: "ambient-gh",
          GITHUB_TOKEN: "ambient-github"
        })
      }),
      callback
    );
  });

  it("preserves ambient GitHub tokens when no keyring login exists", async () => {
    const { cliExec } = await loadGh("win32", {
      prime: true,
      token: "ambient-gh",
      withToken: STATUS.tokenNoWorkflow,
      keyring: STATUS.empty
    });
    const callback = vi.fn();

    cliExec(
      "gh",
      ["auth", "status"],
      {
        env: {
          GH_TOKEN: "ambient-gh",
          GITHUB_TOKEN: "ambient-github"
        }
      },
      callback
    );

    expect(childProcess.execFile).toHaveBeenCalledWith(
      "gh.exe",
      ["auth", "status"],
      expect.objectContaining({
        env: expect.objectContaining({
          PATH: process.env.PATH,
          GH_TOKEN: "ambient-gh",
          GITHUB_TOKEN: "ambient-github"
        })
      }),
      callback
    );
  });

  it("strips COPILOT_AGENT_SESSION_ID from a non-gh (az) child env while preserving PATH", async () => {
    const { cliExec } = await loadGh("linux");
    const callback = vi.fn();
    const saved = process.env.COPILOT_AGENT_SESSION_ID;
    process.env.COPILOT_AGENT_SESSION_ID = "test-session-id";
    try {
      cliExec("az", ["account", "show"], {}, callback);
    } finally {
      if (saved === undefined) delete process.env.COPILOT_AGENT_SESSION_ID;
      else process.env.COPILOT_AGENT_SESSION_ID = saved;
    }

    const [, , options] = childProcess.execFile.mock.calls[0];
    expect(options.env.COPILOT_AGENT_SESSION_ID).toBeUndefined();
    expect(options.env.PATH).toBe(process.env.PATH);
  });

  it("strips COPILOT_AGENT_SESSION_ID on the gh path (on top of ghChildEnv)", async () => {
    const { cliExec } = await loadGh("linux", {
      prime: true,
      token: "ambient-gh",
      withToken: STATUS.tokenNoWorkflow,
      keyring: STATUS.keyringWithWorkflow
    });
    const callback = vi.fn();

    cliExec(
      "gh",
      ["auth", "status"],
      {
        env: {
          GH_TOKEN: "ambient-gh",
          COPILOT_AGENT_SESSION_ID: "test-session-id",
          KEEP_ME: "yes"
        }
      },
      callback
    );

    const [, , options] = childProcess.execFile.mock.calls[0];
    // ghChildEnv strips GH_TOKEN (token lacks workflow, keyring has it) and
    // withoutAgentSession strips the agent session var; KEEP_ME survives.
    expect(options.env).toEqual(
      expect.objectContaining({
        PATH: process.env.PATH,
        KEEP_ME: "yes"
      })
    );
    expect(options.env.GH_TOKEN).toBeUndefined();
    expect(options.env.COPILOT_AGENT_SESSION_ID).toBeUndefined();
  });

  it("merges keyring-only overrides with the inherited app environment", async () => {
    const { runGhKeyringCommand } = await loadGh("linux", {
      token: "ambient-gh",
      githubToken: "ambient-github"
    });

    await runGhKeyringCommand(["auth", "token"], {
      env: { GH_CONFIG_DIR: "isolated-config" }
    });

    const options = childProcess.execFile.mock.calls.at(-1)?.[2];
    expect(options?.env).toEqual(
      expect.objectContaining({
        PATH: process.env.PATH,
        GH_CONFIG_DIR: "isolated-config"
      })
    );
    expect(options?.env.GH_TOKEN).toBeUndefined();
    expect(options?.env.GITHUB_TOKEN).toBeUndefined();
  });

  it("produces a valid env with PATH when COPILOT_AGENT_SESSION_ID is unset", async () => {
    const { cliExec } = await loadGh("linux");
    const callback = vi.fn();
    const saved = process.env.COPILOT_AGENT_SESSION_ID;
    delete process.env.COPILOT_AGENT_SESSION_ID;
    try {
      cliExec("az", ["account", "show"], {}, callback);
    } finally {
      if (saved !== undefined) process.env.COPILOT_AGENT_SESSION_ID = saved;
    }

    const [, , options] = childProcess.execFile.mock.calls[0];
    expect(options.env).toBeTypeOf("object");
    expect(options.env.PATH).toBe(process.env.PATH);
    expect(options.env.COPILOT_AGENT_SESSION_ID).toBeUndefined();
  });
});

describe("commitFileToRepo", { concurrent: false }, () => {
  beforeEach(() => {
    childProcess.execFile.mockReset();
    childProcess.execFileSync.mockReset();
  });

  afterEach(() => {
    restorePlatform();
  });

  const HEAD = "1".repeat(40);
  const COMMITTED = JSON.stringify({
    data: { createCommitOnBranch: { commit: { oid: "3".repeat(40) } } }
  });

  function answer(blob: { sha: string } | "absent") {
    const bodies: string[] = [];
    childProcess.execFile.mockImplementation((_file, args, _opts, callback) => {
      if (args?.[1] === "graphql") callback(null, COMMITTED, "");
      else if (args?.[1]?.includes("/git/ref/heads/")) callback(null, HEAD, "");
      else if (blob === "absent")
        callback(new Error("not found"), "", "gh: Not Found (HTTP 404)");
      else callback(null, blob.sha, "");
      return {
        stdin: {
          end(value?: string) {
            if (value) bodies.push(value);
          }
        }
      };
    });
    return bodies;
  }

  it("commits missing files with a GitHub-signed commit", async () => {
    const { commitFileToRepo } = await loadGh("linux");
    const bodies = answer("absent");

    await expect(
      commitFileToRepo(
        "octo/app",
        ".github/workflows/radius.yml",
        "on: workflow_dispatch",
        "main",
        "Update Radius workflow"
      )
    ).resolves.toBe(true);

    expect(childProcess.execFile.mock.calls.at(-1)?.[1]).toEqual([
      "api",
      "graphql",
      "--input",
      "-"
    ]);
    expect(JSON.parse(bodies.at(-1) ?? "").variables.input).toEqual({
      branch: { repositoryNameWithOwner: "octo/app", branchName: "main" },
      message: { headline: "Update Radius workflow" },
      expectedHeadOid: HEAD,
      fileChanges: {
        additions: [
          {
            path: ".github/workflows/radius.yml",
            contents: Buffer.from("on: workflow_dispatch").toString("base64")
          }
        ]
      }
    });
  });

  it("does not commit a workflow whose content already matches", async () => {
    const { commitFileToRepo } = await loadGh("linux");
    answer({ sha: "0ed39ed01473b7fb142b9b1d2fb06bb03b7791b2" });

    await expect(
      commitFileToRepo(
        "octo/app",
        ".github/workflows/radius.yml",
        "on: workflow_dispatch",
        "main",
        "Update Radius workflow"
      )
    ).resolves.toBe(false);
    expect(childProcess.execFile).toHaveBeenCalledTimes(2);
  });

  it("updates a workflow when its existing content has drifted", async () => {
    const { commitFileToRepo } = await loadGh("linux");
    const bodies = answer({ sha: "2".repeat(40) });

    await expect(
      commitFileToRepo(
        "octo/app",
        ".github/workflows/radius.yml",
        "current",
        "main",
        "Update Radius workflow"
      )
    ).resolves.toBe(true);
    expect(JSON.parse(bodies.at(-1) ?? "").variables.input).toMatchObject({
      expectedHeadOid: HEAD,
      fileChanges: {
        additions: [{ contents: Buffer.from("current").toString("base64") }]
      }
    });
  });
});

describe("ghApiJson", { concurrent: false }, () => {
  beforeEach(() => {
    childProcess.execFile.mockReset();
    childProcess.execFileSync.mockReset();
  });

  afterEach(() => {
    restorePlatform();
  });

  const stubChild = () => ({ stdin: { end() {} } });

  it("parses a successful JSON body as ok/200", async () => {
    const { ghApiJson } = await loadGh("linux");
    childProcess.execFile.mockImplementation((_file, _args, _opts, cb) => {
      cb(null, '{"full_name":"o/r"}', "");
      return stubChild();
    });
    const res = await ghApiJson("/repos/o/r");
    expect(res).toEqual({
      ok: true,
      status: 200,
      json: { full_name: "o/r" },
      stderr: ""
    });
  });

  it("extracts an HTTP status from gh stderr on failure", async () => {
    const { ghApiJson } = await loadGh("linux");
    childProcess.execFile.mockImplementation((_file, _args, _opts, cb) => {
      cb(new Error("gh: exit 1"), "", "gh: Not Found (HTTP 404)");
      return stubChild();
    });
    const res = await ghApiJson("/repos/o/missing");
    expect(res.ok).toBe(false);
    expect(res.status).toBe(404);
    expect(res.stderr).toContain("404");
  });

  it("returns a null status when no HTTP code is present (transport error)", async () => {
    const { ghApiJson } = await loadGh("linux");
    childProcess.execFile.mockImplementation((_file, _args, _opts, cb) => {
      cb(new Error("ECONNRESET"), "", "ECONNRESET");
      return stubChild();
    });
    const res = await ghApiJson("/x");
    expect(res.status).toBe(null);
    expect(res.ok).toBe(false);
  });

  it("reports a JSON parse failure as not-ok with status 200", async () => {
    const { ghApiJson } = await loadGh("linux");
    childProcess.execFile.mockImplementation((_file, _args, _opts, cb) => {
      cb(null, "not json", "");
      return stubChild();
    });
    const res = await ghApiJson("/x");
    expect(res.ok).toBe(false);
    expect(res.status).toBe(200);
    expect(res.stderr).toMatch(/failed to parse/);
  });

  it("passes custom headers through as -H args", async () => {
    const { ghApiJson } = await loadGh("linux");
    childProcess.execFile.mockImplementation((_file, _args, _opts, cb) => {
      cb(null, "null", "");
      return stubChild();
    });
    await ghApiJson("/x", {
      headers: { "X-GitHub-Api-Version": "2022-11-28" }
    });
    const [, args] = childProcess.execFile.mock.calls[0];
    expect(args).toEqual([
      "api",
      "/x",
      "-H",
      "X-GitHub-Api-Version: 2022-11-28"
    ]);
  });
});

describe("parseGhAuthStatus", () => {
  it("parses login, source, active flag, and scopes for multiple accounts", async () => {
    const { parseGhAuthStatus } = await import("./gh.js");
    const text = `github.com
  ✓ Logged in to github.com account tokuser (GITHUB_TOKEN)
    - Active account: true
    - Token scopes: 'repo', 'read:org', 'workflow'
  ✓ Logged in to github.com account keyuser (keyring)
    - Active account: false
    - Token scopes: 'repo'`;
    expect(parseGhAuthStatus(text)).toEqual([
      {
        login: "tokuser",
        source: "GITHUB_TOKEN",
        active: true,
        scopes: ["repo", "read:org", "workflow"]
      },
      { login: "keyuser", source: "keyring", active: false, scopes: ["repo"] }
    ]);
  });

  it("returns an empty array for empty or unrecognized text", async () => {
    const { parseGhAuthStatus } = await import("./gh.js");
    expect(parseGhAuthStatus("")).toEqual([]);
    expect(parseGhAuthStatus("not logged in")).toEqual([]);
    expect(parseGhAuthStatus(null)).toEqual([]);
  });
});

describe("decideGhTokenStrategy", () => {
  let decide: typeof import("./gh.js").decideGhTokenStrategy;
  beforeEach(async () => {
    ({ decideGhTokenStrategy: decide } = await import("./gh.js"));
  });

  it("keeps the token when it already has workflow", () => {
    expect(
      decide({
        hasToken: true,
        tokenHasWorkflow: true,
        keyringLogin: "b",
        keyringHasWorkflow: true
      })
    ).toEqual({
      useKeyring: false,
      reason: "token-has-workflow"
    });
  });

  it("strips the token only when it lacks workflow and a keyring login has it", () => {
    expect(
      decide({
        hasToken: true,
        tokenHasWorkflow: false,
        keyringLogin: "b",
        keyringHasWorkflow: true
      })
    ).toEqual({
      useKeyring: true,
      reason: "token-missing-workflow"
    });
  });

  it("keeps the token when it lacks workflow but no keyring login has it", () => {
    expect(
      decide({
        hasToken: true,
        tokenHasWorkflow: false,
        keyringLogin: "",
        keyringHasWorkflow: false
      })
    ).toEqual({
      useKeyring: false,
      reason: "no-workflow-scope-available"
    });
  });

  it("falls back to the keyring when there is no injected token", () => {
    expect(
      decide({ hasToken: false, keyringLogin: "b", keyringHasWorkflow: true })
    ).toEqual({
      useKeyring: true,
      reason: "no-injected-token"
    });
  });
});

describe("isInjectedTokenSource", () => {
  it.each([["GH_TOKEN"], ["GITHUB_TOKEN"], [" GH_TOKEN "]])(
    "treats %s as the host-injected credential",
    async (source) => {
      const { isInjectedTokenSource } = await import("./gh.js");
      expect(isInjectedTokenSource(source)).toBe(true);
    }
  );

  it.each([
    ["oauth_token", "a credential stored in hosts.yml"],
    ["keyring", "a credential in the OS keyring"],
    ["GH_ENTERPRISE_TOKEN", "an unrelated token variable"],
    ["", "an absent source"]
  ])("does not treat %s (%s) as injected", async (source) => {
    const { isInjectedTokenSource } = await import("./gh.js");
    expect(isInjectedTokenSource(source)).toBe(false);
  });
});

describe("getInjectedGhToken", () => {
  it.each([
    [{ GH_TOKEN: "gh-token" }, "gh-token"],
    [{ GITHUB_TOKEN: "github-token" }, "github-token"],
    [{ GH_TOKEN: "gh-token", GITHUB_TOKEN: "github-token" }, "gh-token"],
    [{ GH_TOKEN: "  ", GITHUB_TOKEN: "github-token" }, "github-token"],
    [{ GH_TOKEN: " gh-token ", GITHUB_TOKEN: "github-token" }, "gh-token"],
    [{}, ""]
  ])(
    "selects the documented injected-token precedence for %o",
    async (env, expected) => {
      const { getInjectedGhToken } = await import("./gh.js");
      expect(getInjectedGhToken(env)).toBe(expected);
    }
  );
});

describe("ghCommandCredentialSource", { concurrent: false }, () => {
  it("reports the injected credential when the resolved strategy keeps it", async () => {
    const gh = await loadGh("linux", {
      token: "session-token",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.keyringWithWorkflow,
      prime: true
    });

    expect(gh.ghCommandCredentialSource()).toBe("injected");
  });

  it("reports the stored credential when strategy strips an ambient token", async () => {
    const gh = await loadGh("linux", {
      token: "session-token",
      withToken: STATUS.tokenNoWorkflow,
      keyring: STATUS.keyringWithWorkflow,
      prime: true
    });

    expect(gh.ghCommandCredentialSource()).toBe("keyring");
  });

  it("reports the stored credential when no injected token exists", async () => {
    const gh = await loadGh("linux", {
      token: null,
      withToken: STATUS.empty,
      keyring: STATUS.keyringWithWorkflow,
      prime: true
    });

    expect(gh.ghCommandCredentialSource({})).toBe("keyring");
  });
});

describe("GitHub diagnostic redaction", () => {
  it("redacts injected and credential-shaped tokens from surfaced errors", async () => {
    const { redactGhCredentials } = await import("./gh.js");
    expect(
      redactGhCredentials(
        "gh failed with placeholder-token, package-token, and ghp_fixture_secret",
        {
          GH_TOKEN: "  placeholder-token  ",
          GH_PACKAGES_TOKEN: "package-token"
        }
      )
    ).toBe("gh failed with [REDACTED], [REDACTED], and [REDACTED]");
  });

  it("does not replace incidental text matching a short injected value", async () => {
    const { redactGhCredentials } = await import("./gh.js");
    expect(
      redactGhCredentials("authentication token unavailable", {
        GH_TOKEN: "token"
      })
    ).toBe("authentication token unavailable");
  });
});

describe("GitHub CLI version compatibility", () => {
  it.each([
    ["gh version 2.39.1 (2024-01-01)", [2, 39]],
    ["gh version 2.40.0 (2024-01-01)", [2, 40]],
    ["gh version 3.0.0", [3, 0]],
    ["unexpected", null]
  ] as const)("parses %s", async (text, parsed) => {
    const { parseGhVersion } = await import("./gh.js");
    expect(parseGhVersion(text)).toEqual(parsed);
  });

  it.each([
    [[2, 86], false],
    [[2, 87], true],
    [[3, 0], true]
  ] as const)(
    "classifies workflow dispatch support for %j",
    async (version, supported) => {
      const { supportsWorkflowDispatchRunDetails } = await import("./gh.js");
      expect(supportsWorkflowDispatchRunDetails([...version])).toBe(supported);
    }
  );
});

describe("selected GitHub executor", { concurrent: false }, () => {
  it.each([
    "shutdown",
    "target",
    "identity-error",
    "issued-success",
    "issued-error",
    "active"
  ] as const)(
    "binds bypass to the real executor's final identity fence: %s",
    async (boundary) => {
      const gh = await loadGh("linux", {
        token: "fixture-injected-value",
        withToken: STATUS.tokenWithWorkflow,
        apiLogin: "tokuser"
      });
      const real = await gh.createSelectedGhExecutor("tokuser");
      const { verificationBypass } =
        await import("./server/services/verification-bypass.js");
      const { createWorkflowObservationScope } =
        await import("./server/services/workflow-observation-scope.js");
      const scope = createWorkflowObservationScope(() => {
        throw new Error("Unexpected artifact read");
      });
      // Status evidence uses the read port; the final mutation uses the real executor.
      const executor = {
        ...real,
        run: (
          args: string[],
          options?: import("./gh.js").SelectedGhCommandOptions
        ) =>
          args[0] === "variable" ?
            real.run(args, options)
          : Promise.resolve({ code: 0, stdout: "RADIUS_MANAGED", stderr: "" })
      };
      const op = {
        repo: "fixture/app",
        environment: "dev",
        context: { githubLogin: "tokuser" },
        verification: { runId: "42" }
      };
      let entered = () => {};
      const identityEntered = new Promise<void>((resolve) => {
        entered = resolve;
      });
      let releaseIdentity = () => {};
      let releaseWrite = () => {};
      let issued = () => {};
      const writeIssued = new Promise<void>((resolve) => {
        issued = resolve;
      });
      childProcess.execFile.mockReset();
      childProcess.execFile.mockImplementation(
        (_file, args, options, callback) => {
          if (args.join(" ") === "api user --jq .login") {
            entered();
            releaseIdentity = () =>
              callback(
                boundary === "identity-error" ?
                  new Error("identity unavailable")
                : null,
                "tokuser",
                ""
              );
          } else {
            expect(args).toEqual([
              "variable",
              "set",
              "RADIUS_VERIFICATION_BYPASSED",
              "--body",
              "42",
              "--env",
              "dev",
              "--repo",
              "fixture/app"
            ]);
            expect(options).not.toHaveProperty("beforeExecute");
            issued();
            releaseWrite = () =>
              callback(
                boundary === "issued-error" ? new Error("write denied") : null,
                "",
                boundary === "issued-error" ? "write denied" : ""
              );
          }
          return { stdin: { end() {} } };
        }
      );
      const invalidate = vi.fn();
      try {
        const pending = verificationBypass(
          {
            data: {
              operationId: "op",
              repo: op.repo,
              environment: op.environment,
              runId: "42"
            },
            scope,
            isCurrent: () => true
          },
          {
            getOperation: () => op,
            hasCompleteVerificationIdentity: () => true,
            getSelectedGitHubExecutor: () => executor,
            getRunDetail: async () => ({
              status: "completed",
              conclusion: "failure",
              steps: [{ name: "Verify AKS Access", conclusion: "failure" }]
            }),
            fetchRunLog: async () =>
              "Error from server (Forbidden): cannot list resource",
            extractGitHubActionsStepLog: () => "",
            explainOidcEnterpriseClaim: () => "",
            explainNoSubscriptions: () => "",
            envListCacheDelete: invalidate,
            errorMessage: (error) =>
              error instanceof Error ? error.message : String(error)
          }
        );
        await identityEntered;
        if (boundary === "shutdown" || boundary === "identity-error")
          scope.stop();
        if (boundary === "target") op.verification.runId = "43";
        releaseIdentity();
        const preissue = ["shutdown", "target", "identity-error"].includes(
          boundary
        );
        if (!preissue) {
          await writeIssued;
          if (boundary.startsWith("issued")) scope.stop();
          releaseWrite();
        }
        expect(await pending).toMatchObject({
          status:
            preissue ? 503
            : boundary === "issued-error" ? 500
            : 200
        });
        expect(childProcess.execFile).toHaveBeenCalledTimes(preissue ? 1 : 2);
        expect(invalidate).toHaveBeenCalledTimes(
          !preissue && boundary !== "issued-error" ? 1 : 0
        );
      } finally {
        releaseIdentity();
        releaseWrite();
        scope.stop();
      }
    }
  );

  it.each([false, true])(
    "checks command authority after held identity verification (stale=%s)",
    async (stale) => {
      const gh = await loadGh("linux", {
        token: "selected-injected-token",
        withToken: STATUS.tokenWithWorkflow,
        apiLogin: "tokuser",
        commandResult: { stdout: "{}" }
      });
      const executor = await gh.createSelectedGhExecutor("tokuser");
      childProcess.execFile.mockClear();
      let completeIdentity = () => {};
      childProcess.execFile.mockImplementationOnce(
        (_file, args, _options, callback) => {
          expect(args).toEqual(["api", "user", "--jq", ".login"]);
          completeIdentity = () => callback(null, "tokuser", "");
          return { stdin: { end() {} } };
        }
      );
      const beforeExecute = vi.fn(() => {
        if (stale) throw new Error("Authorization expired");
      });
      const pending = executor.run(
        ["api", "--method", "POST", "repos/fixture/app/actions/runs/42/cancel"],
        { beforeExecute }
      );
      expect(beforeExecute).not.toHaveBeenCalled();
      expect(childProcess.execFile).toHaveBeenCalledTimes(1);
      completeIdentity();
      if (stale) await expect(pending).rejects.toThrow("Authorization expired");
      else await expect(pending).resolves.toMatchObject({ code: 0 });
      expect(beforeExecute).toHaveBeenCalledOnce();
      expect(childProcess.execFile).toHaveBeenCalledTimes(stale ? 1 : 2);
      if (!stale)
        expect(childProcess.execFile.mock.calls[1][2]).not.toHaveProperty(
          "beforeExecute"
        );
    }
  );

  it.each(["identity", "response", "rejection", "active"] as const)(
    "guards selected JSON reads at final command and settlement: %s",
    async (boundary) => {
      const gh = await loadGh("linux", {
        token: "selected-injected-token",
        withToken: STATUS.tokenWithWorkflow,
        apiLogin: "tokuser",
        commandResult: { stdout: "{}" }
      });
      const executor = await gh.createSelectedGhExecutor("tokuser");
      let stopped = false;
      const assertActive = () => {
        if (stopped) throw new Error("read interrupted");
      };
      childProcess.execFile.mockClear();
      childProcess.execFile.mockImplementation(
        (_file, args, options, callback) => {
          expect(options).not.toHaveProperty("beforeExecute");
          if (args.join(" ") === "api user --jq .login") {
            if (boundary === "identity") stopped = true;
            callback(null, "tokuser", "");
          } else {
            if (boundary !== "active") stopped = true;
            callback(
              boundary === "rejection" ? new Error("denied") : null,
              "{}",
              ""
            );
          }
          return { stdin: { end() {} } };
        }
      );
      const result = gh.selectedGhApiJson(
        executor,
        "/repos/fixture/app",
        assertActive
      );
      if (boundary === "active")
        await expect(result).resolves.toMatchObject({ ok: true, json: {} });
      else await expect(result).rejects.toThrow("read interrupted");
      expect(childProcess.execFile).toHaveBeenCalledTimes(
        boundary === "identity" ? 1 : 2
      );
    }
  );

  beforeEach(() => {
    childProcess.execFile.mockReset();
    childProcess.execFileSync.mockReset();
  });

  afterEach(() => {
    restorePlatform();
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_HOST;
    delete process.env.GH_PACKAGES_TOKEN;
    delete process.env.GH_PACKAGES_USER;
  });

  it("pins the injected credential after removing ambient alternatives", async () => {
    process.env.GITHUB_TOKEN = "lower-priority-token";
    process.env.GH_HOST = "example.test";
    const gh = await loadGh("linux", {
      token: "selected-injected-token",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.keyringWithWorkflow,
      apiLogin: "tokuser"
    });

    const executor = await gh.createSelectedGhExecutor("tokuser");
    childProcess.execFile.mockClear();
    await executor.verifyIdentity();

    const [, args, options] = childProcess.execFile.mock.calls[0];
    expect(args).toEqual(["api", "user", "--jq", ".login"]);
    expect(options.env.GH_TOKEN).toBe("selected-injected-token");
    expect(options.env.GITHUB_TOKEN).toBeUndefined();
    expect(options.env.GH_HOST).toBeUndefined();
    expect(options.env.PATH).toBe(process.env.PATH);
    expect(executor.credentialSource).toBe("injected");
  });

  it("verifies an injected GitHub App token through its installation identity", async () => {
    const gh = await loadGh("linux", {
      token: "installation-token",
      withToken: `github.com
  ✓ Logged in to github.com account radius-cloud-e2e[bot] (GH_TOKEN)
    - Active account: true`,
      apiUserError: "gh: Resource not accessible by integration (HTTP 403)"
    });

    const executor = await gh.createSelectedGhExecutor("radius-cloud-e2e[bot]");

    await expect(executor.verifyIdentity()).resolves.toBeUndefined();
    expect(childProcess.execFile.mock.calls.at(-1)?.[1]).toEqual([
      "api",
      "user",
      "--jq",
      ".login"
    ]);
  });

  it("keeps the dedicated package credential separate from the selected GitHub App token", async () => {
    const gh = await loadGh("linux", {
      token: "installation-token",
      packagesToken: "package-token",
      packagesUser: "package-publisher",
      withToken: `github.com
  ✓ Logged in to github.com account radius-cloud-e2e[bot] (GH_TOKEN)
    - Active account: true`
    });

    const executor = await gh.createSelectedGhExecutor("radius-cloud-e2e[bot]");

    expect(executor.packageCredentials()).toEqual({
      username: "package-publisher",
      token: "package-token",
      source: "injected-token",
      scopes: ["read:packages", "write:packages", "delete:packages"]
    });
  });

  it("surfaces an incomplete dedicated package credential instead of falling back to the App token", async () => {
    const gh = await loadGh("linux", {
      token: "installation-token",
      packagesToken: "package-token",
      withToken: `github.com
  ✓ Logged in to github.com account radius-cloud-e2e[bot] (GH_TOKEN)
    - Active account: true`
    });

    const executor = await gh.createSelectedGhExecutor("radius-cloud-e2e[bot]");

    expect(() => executor.packageCredentials()).toThrow(
      "GH_PACKAGES_USER is required"
    );
  });

  it("preserves the original identity failure for a non-App account", async () => {
    const gh = await loadGh("linux", {
      token: "installation-token",
      withToken: `github.com
  ✓ Logged in to github.com account radius-cloud-e2e (GH_TOKEN)
    - Active account: true`,
      apiUserError: "gh: Resource not accessible by integration (HTTP 403)"
    });
    const executor = await gh.createSelectedGhExecutor("radius-cloud-e2e");

    await expect(executor.verifyIdentity()).rejects.toThrow(
      "Resource not accessible by integration"
    );
  });

  it("uses an account-qualified keyring token without falling through to ambient credentials", async () => {
    process.env.GITHUB_TOKEN = "lower-priority-token";
    process.env.GH_HOST = "example.test";
    const gh = await loadGh("linux", {
      token: "selected-injected-token",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.keyringWithWorkflow,
      userTokens: { keyuser: "opaque-keyring-secret" },
      apiLogin: "keyuser"
    });

    const executor = await gh.createSelectedGhExecutor("keyuser");
    const tokenLookup = childProcess.execFile.mock.calls.find(
      ([, args]) => args[0] === "auth" && args[1] === "token"
    );
    expect(tokenLookup?.[1]).toEqual([
      "auth",
      "token",
      "--hostname",
      "github.com",
      "--user",
      "keyuser"
    ]);
    expect(tokenLookup?.[2].env.GH_TOKEN).toBeUndefined();
    expect(tokenLookup?.[2].env.GITHUB_TOKEN).toBeUndefined();
    expect(tokenLookup?.[2].env.GH_HOST).toBeUndefined();
    expect(tokenLookup?.[2].timeout).toBe(8000);

    childProcess.execFile.mockClear();
    await executor.verifyIdentity();
    const [, , options] = childProcess.execFile.mock.calls[0];
    expect(options.env.GH_TOKEN).toBe("opaque-keyring-secret");
    expect(options.env.GITHUB_TOKEN).toBeUndefined();
    expect(executor.credentialSource).toBe("keyring");
  });

  it("pins the injected credential when the selected keyring lookup times out", async () => {
    const gh = await loadGh("linux", {
      token: "selected-injected-token",
      withToken: STATUS.tokenDuplicateLogin,
      keyring: STATUS.keyringDuplicateLogin,
      userTokenErrors: {
        dupuser: Object.assign(new Error("timed out"), {
          code: null,
          killed: true,
          signal: "SIGTERM"
        })
      },
      apiLogin: "dupuser"
    });

    const executor = await gh.createSelectedGhExecutor("dupuser");
    childProcess.execFile.mockClear();
    await executor.verifyIdentity();

    expect(executor.credentialSource).toBe("injected");
    expect(childProcess.execFile.mock.calls[0]?.[2].env.GH_TOKEN).toBe(
      "selected-injected-token"
    );
  });

  it("reports an actionable error when GitHub CLI predates dispatch run details", async () => {
    const gh = await loadGh("linux", {
      token: "selected-injected-token",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.keyringWithWorkflow,
      ghVersion: "gh version 2.86.1"
    });

    await expect(gh.createSelectedGhExecutor("keyuser")).rejects.toThrow(
      "GitHub CLI 2.87 or newer"
    );
  });

  it("fails closed when the GitHub CLI version is unreadable", async () => {
    const gh = await loadGh("linux", {
      token: "selected-injected-token",
      withToken: STATUS.tokenWithWorkflow,
      ghVersion: "unexpected output"
    });

    await expect(gh.createSelectedGhExecutor("tokuser")).rejects.toThrow(
      "could not determine the installed GitHub CLI version"
    );
  });

  it("reports a missing account token on a modern multi-account GitHub CLI", async () => {
    const gh = await loadGh("linux", {
      token: "selected-injected-token",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.keyringWithWorkflow,
      ghVersion: "gh version 2.96.0"
    });

    await expect(gh.createSelectedGhExecutor("keyuser")).rejects.toThrow(
      "Could not obtain a GitHub credential for @keyuser"
    );
  });

  it("uses a stronger same-login keyring credential when the injected token lacks required access", async () => {
    const gh = await loadGh("linux", {
      token: "limited-injected-token",
      withToken: STATUS.tokenPubNoWorkflow,
      keyring: STATUS.keyringPubWithWorkflow,
      userTokens: { pubuser: "full-keyring-token" },
      apiLogin: "pubuser"
    });

    const executor = await gh.createSelectedGhExecutor("pubuser");
    childProcess.execFile.mockClear();
    await executor.verifyIdentity();

    expect(executor.credentialSource).toBe("keyring");
    expect(childProcess.execFile.mock.calls[0]?.[2].env.GH_TOKEN).toBe(
      "full-keyring-token"
    );
  });

  it("prefers the injected credential when same-login scope metadata ties", async () => {
    const gh = await loadGh("linux", {
      token: "injected-token",
      withToken: STATUS.tokenPubFull,
      keyring: STATUS.keyringPubFull,
      userTokens: { pubuser: "same-scope-keyring-token" },
      apiLogin: "pubuser"
    });

    const executor = await gh.createSelectedGhExecutor("pubuser");
    childProcess.execFile.mockClear();
    await executor.verifyIdentity();

    expect(executor.credentialSource).toBe("injected");
    expect(executor.requiresKeyringSwitch).toBe(false);
    expect(childProcess.execFile.mock.calls[0]?.[2].env.GH_TOKEN).toBe(
      "injected-token"
    );
  });

  it("uses the injected account entry rather than a same-login oauth_token entry", async () => {
    const gh = await loadGh("linux", {
      token: "injected-token",
      withToken: STATUS.oauthBeforeSameLoginToken,
      keyring: STATUS.keyringDuplicateLoginNarrow,
      userTokens: { dupuser: "narrow-keyring-token" },
      apiLogin: "dupuser"
    });

    const executor = await gh.createSelectedGhExecutor("dupuser");

    expect(executor.credentialSource).toBe("injected");
    expect(executor.scopes).toEqual(["repo", "workflow"]);
  });

  it("treats a hosts.yml oauth_token as a stored credential", async () => {
    const gh = await loadGh("linux", {
      token: "host-injected-token",
      withToken: STATUS.tokenAfterStoredOauth,
      keyring: STATUS.keyringStoredOauth,
      userTokens: { storeduser: "stored-oauth-secret" },
      apiLogin: "storeduser"
    });

    const executor = await gh.createSelectedGhExecutor("storeduser");

    expect(executor.credentialSource).toBe("keyring");
    expect(executor.scopes).toContain("write:packages");
  });

  it("fails closed when the selected login has no matching credential", async () => {
    const gh = await loadGh("linux", {
      token: "selected-injected-token",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.keyringWithWorkflow
    });

    await expect(gh.createSelectedGhExecutor("missinguser")).rejects.toThrow(
      "Could not obtain a GitHub credential for @missinguser"
    );
  });

  it("fails closed when the pinned command resolves to another login", async () => {
    const gh = await loadGh("linux", {
      token: "selected-injected-token",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.keyringWithWorkflow,
      apiLogin: "someone-else"
    });

    const executor = await gh.createSelectedGhExecutor("tokuser");

    await expect(executor.verifyIdentity()).rejects.toThrow(
      "expected @tokuser, received @someone-else"
    );
  });

  it("verifies the selected identity once before all executor commands", async () => {
    const gh = await loadGh("linux", {
      token: "selected-injected-token",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.keyringWithWorkflow,
      apiLogin: "tokuser",
      commandResult: { stdout: "{}" }
    });
    const executor = await gh.createSelectedGhExecutor("tokuser");
    childProcess.execFile.mockClear();

    await executor.run([
      "api",
      "--method",
      "PUT",
      "repos/octo/app/environments/dev"
    ]);
    await executor.run(["api", "repos/octo/app"]);

    expect(childProcess.execFile.mock.calls.map(([, args]) => args)).toEqual([
      ["api", "user", "--jq", ".login"],
      ["api", "--method", "PUT", "repos/octo/app/environments/dev"],
      ["api", "repos/octo/app"]
    ]);
  });

  it("prepares the real selected executor before starting Canvas's shared run/jobs allowance", async () => {
    const gh = await loadGh("linux", {
      token: "selected-injected-token",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.keyringWithWorkflow,
      apiLogin: "tokuser"
    });
    const executor = await gh.createSelectedGhExecutor("tokuser");
    const { getRunDetail } = await import("./deploy.js");
    childProcess.execFile.mockClear();
    childProcess.execFile.mockImplementation(
      (_file, args, options, callback) => {
        expect(options.env.GH_TOKEN).toBe("selected-injected-token");
        expect(options.env.GITHUB_TOKEN).toBeUndefined();
        expect(options.env.GH_HOST).toBeUndefined();
        let stdout: string;
        let delay: number;
        if (args[1] === "user") {
          stdout = "tokuser";
          delay = 6000;
        } else if (args[1] === "repos/org/app/actions/runs/41") {
          stdout =
            'HTTP/2.0 200 OK\n\r\n{"status":"completed","conclusion":"success"}';
          delay = 8000;
          expect(options.timeout).toBe(15000);
        } else if (
          args[1] === "repos/org/app/actions/runs/41/jobs?per_page=100&page=1"
        ) {
          stdout = 'HTTP/2.0 200 OK\n\r\n{"jobs":[],"total_count":0}';
          delay = 4000;
          expect(options.timeout).toBe(7000);
        } else throw new Error(`Unscripted selected read: ${args.join(" ")}`);
        setTimeout(() => callback(null, stdout, ""), delay);
        return { stdin: { end() {} } };
      }
    );
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
    try {
      const detail = getRunDetail("org/app", 41, executor);
      await vi.advanceTimersByTimeAsync(18000);
      expect(await detail).toMatchObject({
        status: "completed",
        conclusion: "success",
        steps: []
      });
      await executor.verifyIdentity();
      expect(childProcess.execFile.mock.calls.map(([, args]) => args)).toEqual([
        ["api", "user", "--jq", ".login"],
        [
          "api",
          "repos/org/app/actions/runs/41",
          "--include",
          "--method",
          "GET"
        ],
        [
          "api",
          "repos/org/app/actions/runs/41/jobs?per_page=100&page=1",
          "--include",
          "--method",
          "GET"
        ]
      ]);
    } finally {
      vi.useRealTimers();
    }
  });

  it("preserves timeout state from selected-account commands", async () => {
    const gh = await loadGh("linux", {
      token: "selected-injected-token",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.keyringWithWorkflow,
      apiLogin: "tokuser"
    });
    const executor = await gh.createSelectedGhExecutor("tokuser");
    await executor.verifyIdentity();
    const timeout = Object.assign(new Error("terminated"), {
      code: null,
      killed: true,
      signal: "SIGTERM"
    });
    childProcess.execFile.mockImplementationOnce(
      (_file, _args, _options, callback) => {
        callback(timeout, "", "terminated");
        return { stdin: { end() {} } };
      }
    );

    const result = await executor.run(["api", "/repos/octo/app"]);
    expect(result).toEqual({
      code: 1,
      stdout: "",
      stderr: "terminated",
      timedOut: true
    });
    expect(providerMutationOutcomeUnknown(result)).toBe(true);
  });

  it("redacts a materialized non-prefixed keyring token from results and errors", async () => {
    const gh = await loadGh("linux", {
      token: "selected-injected-token",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.keyringWithWorkflow,
      userTokens: { keyuser: "opaque-keyring-secret" },
      apiLogin: "keyuser",
      commandResult: {
        error: "failed with opaque-keyring-secret",
        stderr: "denied opaque-keyring-secret"
      }
    });
    const executor = await gh.createSelectedGhExecutor("keyuser");

    await expect(executor.run(["api", "repos/octo/app"])).resolves.toEqual({
      code: 1,
      stdout: "",
      stderr: "denied [REDACTED]"
    });
    await expect(
      executor.runOrThrow(["api", "repos/octo/app"], "Repository check failed")
    ).rejects.toThrow("Repository check failed: denied [REDACTED]");
  });

  it("keeps the selected credential out of serialized executor state", async () => {
    const gh = await loadGh("linux", {
      token: "selected-injected-token",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.keyringWithWorkflow,
      userTokens: { keyuser: "opaque-selected-credential" }
    });
    const executor = await gh.createSelectedGhExecutor("keyuser");

    expect(JSON.stringify(executor)).not.toContain(
      "opaque-selected-credential"
    );
  });

  it.each([
    [new Error("opaque-selected-credential failed"), "[REDACTED] failed"],
    ["opaque-selected-credential failed", "[REDACTED] failed"]
  ])(
    "redacts selected credentials from arbitrary errors",
    async (error, expected) => {
      const gh = await loadGh("linux", {
        token: "selected-injected-token",
        withToken: STATUS.tokenWithWorkflow,
        keyring: STATUS.keyringWithWorkflow,
        userTokens: { keyuser: "opaque-selected-credential" }
      });
      const executor = await gh.createSelectedGhExecutor("keyuser");

      expect(executor.errorMessage(error)).toBe(expected);
    }
  );

  it("preserves bounded timeouts on selected-account repository reads", async () => {
    const gh = await loadGh("linux", {
      token: "selected-injected-token",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.keyringWithWorkflow,
      apiLogin: "tokuser",
      commandResult: { stdout: "bWFpbg==" }
    });
    const executor = await gh.createSelectedGhExecutor("tokuser");
    childProcess.execFile.mockClear();

    await expect(
      gh.selectedFetchFileFromRepo(executor, "octo/app", "app.bicep", "main")
    ).resolves.toBe("main");
    await expect(
      gh.selectedFetchFileFromRepoResult(
        executor,
        "octo/app",
        "app.bicep",
        "main"
      )
    ).resolves.toEqual({
      content: "main",
      error: null,
      status: 200
    });
    await gh.selectedGetDefaultBranch(executor, "octo/app");
    await gh.selectedGetBranchHeadSha(executor, "octo/app", "main");

    expect(
      childProcess.execFile.mock.calls.map(([, , options]) => options.timeout)
    ).toEqual([15000, 15000, 15000, 15000, 15000]);
  });

  it.each([
    ["stderr", { error: "HTTP 404", stderr: "HTTP 404: Not Found" }],
    ["stdout", { error: "HTTP 404", stdout: "HTTP 404: Not Found" }]
  ])(
    "reports an explicit 404 from %s for a missing selected-account repository file",
    async (_channel, commandResult) => {
      const missing = await loadGh("linux", {
        token: "selected-injected-token",
        withToken: STATUS.tokenWithWorkflow,
        keyring: STATUS.keyringWithWorkflow,
        apiLogin: "tokuser",
        commandResult
      });
      const missingExecutor = await missing.createSelectedGhExecutor("tokuser");

      await expect(
        missing.selectedFetchFileFromRepoResult(
          missingExecutor,
          "octo/app",
          "missing.yml",
          "main"
        )
      ).resolves.toMatchObject({ content: null, status: 404 });
    }
  );

  it("fails closed on an empty selected-account repository file response", async () => {
    const gh = await loadGh("linux", {
      token: "selected-injected-token",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.keyringWithWorkflow,
      apiLogin: "tokuser",
      commandResult: { stdout: "" }
    });
    const executor = await gh.createSelectedGhExecutor("tokuser");

    await expect(
      gh.selectedFetchFileFromRepoResult(
        executor,
        "octo/app",
        "workflow.yml",
        "main"
      )
    ).resolves.toEqual({
      content: null,
      error: "GitHub returned an empty repository file.",
      status: 200
    });
  });

  it("preserves success and failure status on default-account repository reads", async () => {
    const success = await loadGh("linux", {
      commandResult: {
        stdout: '{"content":"bWFpbg==","encoding":"base64","size":4}'
      }
    });
    await expect(
      success.fetchFileFromRepoResult("octo/app", "workflow.yml", "main")
    ).resolves.toEqual({
      content: "main",
      error: null,
      status: 200,
      encoding: "base64",
      size: 4
    });

    const denied = await loadGh("linux", {
      commandResult: {
        error: "HTTP 403",
        stderr: "HTTP 403: Resource not accessible"
      }
    });
    await expect(
      denied.fetchFileFromRepoResult("octo/app", "workflow.yml", "main")
    ).resolves.toEqual({
      content: null,
      error: "HTTP 403: Resource not accessible",
      status: 403
    });
  });
});

function fakeSelectedExecutor(
  result: import("./gh.js").SelectedGhCommandResult
): import("./gh.js").SelectedGhExecutor {
  return {
    login: "octocat",
    credentialSource: "injected",
    requiresKeyringSwitch: false,
    scopes: ["repo", "workflow"],
    run: vi.fn(async () => result),
    runOrThrow: vi.fn(async () => result),
    verifyIdentity: vi.fn(async () => {}),
    packageCredentials: () => ({
      token: "fixture-token",
      username: "octocat",
      source: "injected-token",
      scopes: ["repo"]
    }),
    redact: (value) => value.replaceAll("fixture-token", "[REDACTED]"),
    errorMessage: (error) =>
      String(error instanceof Error ? error.message : error).replaceAll(
        "fixture-token",
        "[REDACTED]"
      )
  };
}

describe("selected GitHub API helpers", () => {
  it.each([
    [
      "successful JSON",
      { code: 0, stdout: '{"default_branch":"main"}', stderr: "" },
      {
        ok: true,
        status: 200,
        json: { default_branch: "main" },
        stderr: ""
      }
    ],
    [
      "empty success",
      { code: 0, stdout: "  ", stderr: "" },
      { ok: true, status: 200, json: null, stderr: "" }
    ],
    [
      "HTTP failure",
      { code: 1, stdout: "", stderr: "gh: denied (HTTP 403)" },
      {
        ok: false,
        status: 403,
        json: null,
        stderr: "gh: denied (HTTP 403)"
      }
    ],
    [
      "transport failure",
      { code: 1, stdout: "", stderr: "connection reset" },
      {
        ok: false,
        status: null,
        json: null,
        stderr: "connection reset"
      }
    ],
    [
      "malformed JSON",
      { code: 0, stdout: "{", stderr: "" },
      {
        ok: false,
        status: null,
        json: null,
        stderr: "GitHub returned an invalid JSON response."
      }
    ]
  ] as const)("reports %s", async (_name, result, expected) => {
    const { selectedGhApiJson } = await import("./gh.js");
    const executor = fakeSelectedExecutor(result);

    await expect(
      selectedGhApiJson(executor, "/repos/octo/app")
    ).resolves.toEqual(expected);
    expect(executor.run).toHaveBeenCalledWith(["api", "/repos/octo/app"], {
      timeout: 15000
    });
  });

  it.each([
    ["success", { code: 0, stdout: "main\n", stderr: "" }, "main"],
    ["failure", { code: 1, stdout: "ignored", stderr: "denied" }, ""]
  ] as const)(
    "gets the default branch on %s",
    async (_name, result, expected) => {
      const { selectedGetDefaultBranch } = await import("./gh.js");
      const executor = fakeSelectedExecutor(result);

      await expect(
        selectedGetDefaultBranch(executor, "octo/app")
      ).resolves.toBe(expected);
    }
  );

  it.each([
    ["success", { code: 0, stdout: "abc123\n", stderr: "" }, "abc123"],
    ["failure", { code: 1, stdout: "ignored", stderr: "missing" }, ""]
  ] as const)(
    "gets an encoded branch head on %s",
    async (_name, result, expected) => {
      const { selectedGetBranchHeadSha } = await import("./gh.js");
      const executor = fakeSelectedExecutor(result);

      await expect(
        selectedGetBranchHeadSha(executor, "octo/app", "feature/a b")
      ).resolves.toBe(expected);
      expect(executor.run).toHaveBeenCalledWith(
        [
          "api",
          "/repos/octo/app/git/ref/heads/feature%2Fa%20b",
          "--jq",
          ".object.sha"
        ],
        { timeout: 15000 }
      );
    }
  );

  it.each([
    [
      "stderr",
      { code: 1, stdout: "fallback", stderr: "denied", timedOut: true },
      "denied"
    ],
    [
      "stdout fallback",
      { code: 1, stdout: "fallback", stderr: "", timedOut: false },
      "fallback"
    ],
    ["empty failure", { code: 1, stdout: "", stderr: "" }, ""],
    ["success", { code: 0, stdout: "", stderr: "" }, ""]
  ] as const)(
    "creates a branch ref with %s reporting",
    async (_name, result, expectedError) => {
      const { selectedCreateBranchRef } = await import("./gh.js");
      const executor = fakeSelectedExecutor(result);

      await expect(
        selectedCreateBranchRef(executor, "octo/app", "feature/test", "abc123")
      ).resolves.toEqual({
        ok: result.code === 0,
        stderr: expectedError,
        timedOut: "timedOut" in result ? result.timedOut : undefined
      });
      expect(executor.run).toHaveBeenCalledWith(
        ["api", "--method", "POST", "/repos/octo/app/git/refs", "--input", "-"],
        {
          timeout: 20000,
          stdin: JSON.stringify({
            ref: "refs/heads/feature/test",
            sha: "abc123"
          })
        }
      );
    }
  );

  it.each([
    [
      "complete success",
      {
        code: 0,
        stdout: '{"html_url":"https://example.test/pr/7","number":7}',
        stderr: ""
      },
      { ok: true, url: "https://example.test/pr/7", number: 7 }
    ],
    [
      "partial success",
      { code: 0, stdout: '{"html_url":7,"number":"7"}', stderr: "" },
      { ok: true, url: undefined, number: undefined }
    ],
    [
      "stderr failure",
      { code: 1, stdout: "fallback", stderr: "denied", timedOut: true },
      { ok: false, stderr: "denied", timedOut: true }
    ],
    [
      "stdout failure",
      { code: 1, stdout: "fallback", stderr: "" },
      { ok: false, stderr: "fallback", timedOut: undefined }
    ]
  ] as const)(
    "creates a pull request with %s",
    async (_name, result, expected) => {
      const { selectedCreatePullRequest } = await import("./gh.js");
      const executor = fakeSelectedExecutor(result);

      await expect(
        selectedCreatePullRequest(
          executor,
          "octo/app",
          "feature/test",
          "main",
          "Test PR",
          ""
        )
      ).resolves.toEqual(expected);
      expect(executor.run).toHaveBeenCalledWith(
        ["api", "--method", "POST", "/repos/octo/app/pulls", "--input", "-"],
        {
          timeout: 20000,
          stdin: JSON.stringify({
            title: "Test PR",
            head: "feature/test",
            base: "main",
            body: ""
          })
        }
      );
    }
  );

  it("redacts malformed pull request response details", async () => {
    const { selectedCreatePullRequest } = await import("./gh.js");
    const executor = fakeSelectedExecutor({
      code: 0,
      stdout: "fixture-token",
      stderr: ""
    });

    await expect(
      selectedCreatePullRequest(
        executor,
        "octo/app",
        "feature/test",
        "main",
        "Test PR",
        "body"
      )
    ).resolves.toEqual({
      ok: false,
      stderr: expect.stringContaining("[REDACTED]")
    });
  });
});

describe("default GitHub process helpers", { concurrent: false }, () => {
  beforeEach(() => {
    childProcess.execFile.mockReset();
    childProcess.execFileSync.mockReset();
  });

  afterEach(() => {
    restorePlatform();
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_HOST;
    delete process.env.COPILOT_AGENT_SESSION_ID;
  });

  it("runs a command, trims output, writes stdin, and strips the agent session", async () => {
    process.env.COPILOT_AGENT_SESSION_ID = "agent-session";
    const { runCommand } = await loadGh("linux");
    const end = vi.fn();
    childProcess.execFile.mockImplementation((_file, _args, options, cb) => {
      expect(options.env.COPILOT_AGENT_SESSION_ID).toBeUndefined();
      cb(null, " result \n", "");
      return stubChild(end);
    });

    await expect(
      runCommand("az", ["account", "show"], { stdin: "fixture-input" })
    ).resolves.toBe("result");
    expect(end).toHaveBeenCalledWith("fixture-input");
  });

  it.each([
    ["stderr", "fixture-secret denied", "fallback", "fixture-secret denied"],
    ["message fallback", "", "fixture-secret failed", "fixture-secret failed"]
  ])(
    "rejects a command using redacted %s",
    async (_name, stderr, message, expected) => {
      const { runCommand } = await loadGh("linux", {
        token: "fixture-secret"
      });
      childProcess.execFile.mockImplementation((_file, _args, _options, cb) => {
        cb(new Error(message), "", stderr);
        return stubChild();
      });

      await expect(runCommand("gh", ["api", "user"])).rejects.toThrow(
        expected.replace("fixture-secret", "[REDACTED]")
      );
    }
  );

  it("keeps the redacted subprocess cause, exit status, signal and timeout flag", async () => {
    const { runCommand } = await loadGh("linux");
    const cause = Object.assign(new Error("timed out"), {
      code: null,
      killed: true,
      signal: "SIGTERM"
    });
    childProcess.execFile.mockImplementation((_file, _args, _options, cb) => {
      cb(cause, "unused stdout", "");
      return stubChild();
    });
    await expect(
      runCommand("kubectl", ["get", "namespaces"], { timeout: 10000 })
    ).rejects.toMatchObject({
      cause,
      code: null,
      signal: "SIGTERM",
      timedOut: true,
      stderr: ""
    });
  });

  it("runs keyring-only commands without GitHub host or token overrides", async () => {
    process.env.GH_TOKEN = "ambient-gh";
    process.env.GITHUB_TOKEN = "ambient-github";
    process.env.GH_HOST = "enterprise.example";
    const { runGhKeyringCommand } = await loadGh("linux");
    childProcess.execFile.mockImplementation((_file, _args, _options, cb) => {
      cb(null, " keyring-token \n", "");
      return stubChild();
    });

    await expect(
      runGhKeyringCommand(["auth", "token"], {
        env: { PATH: "/fixture", GH_TOKEN: "override" }
      })
    ).resolves.toBe("keyring-token");
    const options = childProcess.execFile.mock.calls[0]?.[2];
    expect(options?.env?.GH_TOKEN).toBeUndefined();
    expect(options?.env?.GITHUB_TOKEN).toBeUndefined();
    expect(options?.env?.GH_HOST).toBeUndefined();
  });

  it.each([
    [
      "success",
      null,
      '{"content":"bWFpbg==","encoding":"base64","size":4}',
      "main"
    ],
    ["command failure", new Error("denied"), "bWFpbg==", null],
    ["empty response", null, "  ", null]
  ])(
    "reads repository text content on %s",
    async (_name, error, stdout, expected) => {
      const { ghApiGetContent } = await loadGh("linux");
      childProcess.execFile.mockImplementation((_file, _args, _options, cb) => {
        cb(error, stdout, "");
        return stubChild();
      });

      await expect(ghApiGetContent("/contents/file")).resolves.toBe(expected);
      const call = childProcess.execFile.mock.calls[0];
      expect(call?.[1]).toEqual(["api", "/contents/file"]);
      expect(call?.[2]?.timeout).toBe(15000);
    }
  );

  it.each([
    [
      "base64 bytes",
      null,
      JSON.stringify({ encoding: "base64", content: "AAEC" }),
      Buffer.from([0, 1, 2])
    ],
    [
      "oversized response",
      null,
      JSON.stringify({ encoding: "none", content: "" }),
      { tooLarge: true }
    ],
    ["malformed response", null, "{", null],
    ["command failure", new Error("denied"), "{}", null],
    ["empty response", null, "", null]
  ])(
    "reads repository byte content for %s",
    async (_name, error, stdout, expected) => {
      const { ghApiGetContentBytes } = await loadGh("linux");
      childProcess.execFile.mockImplementation((_file, _args, _options, cb) => {
        cb(error, stdout, "");
        return stubChild();
      });

      await expect(ghApiGetContentBytes("/contents/archive")).resolves.toEqual(
        expected
      );
      const call = childProcess.execFile.mock.calls[0];
      expect(call?.[1]).toEqual([
        "api",
        "/contents/archive",
        "--jq",
        "{content: .content, encoding: .encoding}"
      ]);
      expect(call?.[2]?.timeout).toBe(20000);
    }
  );

  it.each([
    ["success", null, '["a","b"]', ["a", "b"]],
    ["command failure", new Error("denied"), '["ignored"]', []],
    ["malformed response", null, "{", []]
  ])("lists repository names on %s", async (_name, error, stdout, expected) => {
    const { ghApiListNames } = await loadGh("linux");
    childProcess.execFile.mockImplementation((_file, _args, _options, cb) => {
      cb(error, stdout, "");
      return stubChild();
    });

    await expect(ghApiListNames("/contents")).resolves.toEqual(expected);
    const call = childProcess.execFile.mock.calls[0];
    expect(call?.[1]).toEqual(["api", "/contents", "--jq", "[.[].name]"]);
    expect(call?.[2]?.timeout).toBe(15000);
  });

  it("routes repository file and github facade calls through their public behavior", async () => {
    const gh = await loadGh("linux");
    const responses = [
      '{"content":"ZmlsZQ==","encoding":"base64","size":4}',
      '{"content":"ZmlsZQ==","encoding":"base64","size":4}',
      JSON.stringify({ encoding: "base64", content: "AAE=" }),
      '["one"]',
      JSON.stringify({ truncated: false, paths: ["src/index.ts"] }),
      "trunk"
    ];
    childProcess.execFile.mockImplementation((_file, _args, _options, cb) => {
      cb(null, responses.shift() || "", "");
      return stubChild();
    });

    await expect(
      gh.fetchFileFromRepo("octo/app", "README.md", "trunk")
    ).resolves.toBe("file");
    await expect(gh.github.getContent("/contents/readme")).resolves.toBe(
      "file"
    );
    await expect(gh.github.getContentBytes("/contents/bin")).resolves.toEqual(
      Buffer.from([0, 1])
    );
    await expect(gh.github.listNames("/contents")).resolves.toEqual(["one"]);
    await expect(gh.github.treePaths("octo/app")).resolves.toEqual([
      "src/index.ts"
    ]);
    await expect(gh.github.getDefaultBranch("octo/app")).resolves.toBe("trunk");
    expect(childProcess.execFile.mock.calls[0]?.[1][1]).toContain("?ref=trunk");
  });

  it.each([
    ["default branch success", "default", null, "main\n", "main"],
    ["default branch failure", "default", new Error("denied"), "main", ""],
    ["branch head success", "head", null, "abc123\n", "abc123"],
    ["branch head failure", "head", new Error("missing"), "abc123", ""]
  ])("reports %s", async (_name, operation, error, stdout, expected) => {
    const gh = await loadGh("linux");
    childProcess.execFile.mockImplementation((_file, _args, _options, cb) => {
      cb(error, stdout, "");
      return stubChild();
    });

    const result =
      operation === "default" ?
        gh.getDefaultBranch("octo/app")
      : gh.getBranchHeadSha("octo/app", "feature/a b");
    await expect(result).resolves.toBe(expected);
    const call = childProcess.execFile.mock.calls[0];
    expect(call?.[2]?.timeout).toBe(15000);
    if (operation === "head")
      expect(call?.[1]?.[1]).toContain("feature%2Fa%20b");
  });

  it.each([
    ["success", null, "", undefined, { ok: true, stderr: "", timedOut: false }],
    [
      "killed timeout",
      Object.assign(new Error("fixture-secret killed"), { killed: true }),
      "",
      true,
      { ok: false, stderr: "[REDACTED] killed", timedOut: true }
    ],
    [
      "timeout code",
      Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
      "fixture-secret denied",
      false,
      { ok: false, stderr: "[REDACTED] denied", timedOut: true }
    ],
    [
      "ordinary failure",
      new Error("fixture-secret failed"),
      "",
      false,
      { ok: false, stderr: "[REDACTED] failed", timedOut: false }
    ]
  ])(
    "creates a branch ref on %s",
    async (_name, error, stderr, throwsOnEnd, expected) => {
      const { createBranchRef } = await loadGh("linux", {
        token: "fixture-secret"
      });
      const end = vi.fn(() => {
        if (throwsOnEnd) throw new Error("closed");
      });
      childProcess.execFile.mockImplementation((_file, args, options, cb) => {
        cb(error, "", stderr);
        expect(args).toEqual([
          "api",
          "--method",
          "POST",
          "/repos/octo/app/git/refs",
          "--input",
          "-"
        ]);
        expect(options.timeout).toBe(20000);
        return stubChild(end);
      });

      await expect(
        createBranchRef("octo/app", "feature/test", "abc123")
      ).resolves.toEqual(expected);
      expect(end).toHaveBeenCalledWith(
        JSON.stringify({ ref: "refs/heads/feature/test", sha: "abc123" })
      );
    }
  );

  it.each([
    [
      "success",
      null,
      '{"html_url":"https://example.test/pr/7","number":7}',
      "",
      false,
      { ok: true, url: "https://example.test/pr/7", number: 7 }
    ],
    [
      "killed timeout",
      Object.assign(new Error("fixture-secret killed"), { killed: true }),
      "",
      "",
      true,
      { ok: false, timedOut: true, stderr: "[REDACTED] killed" }
    ],
    [
      "timeout code",
      Object.assign(new Error("timed out"), { code: "ETIMEDOUT" }),
      "",
      "fixture-secret denied",
      false,
      { ok: false, timedOut: true, stderr: "[REDACTED] denied" }
    ],
    [
      "ordinary failure",
      new Error("fixture-secret failed"),
      "",
      "",
      false,
      { ok: false, timedOut: false, stderr: "[REDACTED] failed" }
    ]
  ])(
    "creates a pull request on %s",
    async (_name, error, stdout, stderr, throwsOnEnd, expected) => {
      const { createPullRequestApi } = await loadGh("linux", {
        token: "fixture-secret"
      });
      const end = vi.fn(() => {
        if (throwsOnEnd) throw new Error("closed");
      });
      childProcess.execFile.mockImplementation((_file, args, options, cb) => {
        cb(error, stdout, stderr);
        expect(args).toEqual([
          "api",
          "--method",
          "POST",
          "/repos/octo/app/pulls",
          "--input",
          "-"
        ]);
        expect(options.timeout).toBe(20000);
        return stubChild(end);
      });

      await expect(
        createPullRequestApi("octo/app", "feature/test", "main", "Test PR", "")
      ).resolves.toEqual(expected);
      expect(end).toHaveBeenCalledWith(
        JSON.stringify({
          title: "Test PR",
          head: "feature/test",
          base: "main",
          body: ""
        })
      );
    }
  );

  it("reports a redacted malformed pull request response", async () => {
    const { createPullRequestApi } = await loadGh("linux", {
      token: "fixture-secret"
    });
    childProcess.execFile.mockImplementation((_file, _args, _options, cb) => {
      cb(null, "fixture-secret", "");
      return stubChild();
    });

    const result = await createPullRequestApi(
      "octo/app",
      "feature/test",
      "main",
      "Test PR",
      "body"
    );
    expect(result.ok).toBe(false);
    expect(result.stderr).toContain("[REDACTED]");
    expect(result.stderr).not.toContain("fixture-secret");
  });
});

describe("GitHub account switching", { concurrent: false }, () => {
  beforeEach(() => {
    childProcess.execFile.mockReset();
    childProcess.execFileSync.mockReset();
  });

  afterEach(() => {
    restorePlatform();
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_HOST;
  });

  it.each([
    [STATUS.keyringWithWorkflow, "keyuser"],
    [STATUS.empty, ""]
  ])("reports the active stored login", async (keyring, expected) => {
    const { getActiveKeyringLogin } = await loadGh("linux", {
      token: null,
      keyring
    });

    await expect(getActiveKeyringLogin()).resolves.toBe(expected);
  });

  it("rejects an empty account selection without spawning", async () => {
    const { switchGhKeyringAccount } = await loadGh("linux");

    await expect(switchGhKeyringAccount("  ")).resolves.toEqual({
      ok: false,
      error: "A GitHub account login is required."
    });
    expect(childProcess.execFile).not.toHaveBeenCalled();
  });

  it.each([
    ["success", null, "", { ok: true }],
    [
      "stderr failure",
      new Error("fallback"),
      "fixture-secret denied",
      { ok: false, error: "[REDACTED] denied" }
    ],
    [
      "message failure",
      new Error("fixture-secret failed"),
      "",
      { ok: false, error: "[REDACTED] failed" }
    ]
  ])(
    "switches the stored account on %s",
    async (_name, error, stderr, expected) => {
      process.env.GH_TOKEN = "fixture-secret";
      process.env.GITHUB_TOKEN = "other-token";
      process.env.GH_HOST = "enterprise.example";
      const { switchGhKeyringAccount } = await loadGh("linux", {
        token: "fixture-secret",
        githubToken: "other-token"
      });
      childProcess.execFile.mockImplementation((_file, _args, _options, cb) => {
        cb(error, "", stderr);
        return stubChild();
      });

      await expect(switchGhKeyringAccount(" octocat ")).resolves.toEqual(
        expected
      );
      const call = childProcess.execFile.mock.calls[0];
      expect(call?.[1]).toEqual([
        "auth",
        "switch",
        "--hostname",
        "github.com",
        "--user",
        "octocat"
      ]);
      expect(call?.[2]?.env?.GH_TOKEN).toBeUndefined();
      expect(call?.[2]?.env?.GITHUB_TOKEN).toBeUndefined();
      expect(call?.[2]?.env?.GH_HOST).toBeUndefined();
    }
  );
});

describe("remaining GitHub boundary fallbacks", { concurrent: false }, () => {
  beforeEach(() => {
    childProcess.execFile.mockReset();
    childProcess.execFileSync.mockReset();
  });

  afterEach(() => {
    restorePlatform();
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_HOST;
    delete process.env.GH_PACKAGES_TOKEN;
    delete process.env.GH_PACKAGES_USER;
  });

  it("rejects an empty selected-account login before probing GitHub CLI", async () => {
    const { createSelectedGhExecutor } = await loadGh("linux");

    await expect(createSelectedGhExecutor("  ")).rejects.toThrow(
      "A GitHub account login is required."
    );
    expect(childProcess.execFile).not.toHaveBeenCalled();
  });

  it.each([
    [
      "stdout fallback",
      new Error("command failed"),
      "stdout denied",
      "",
      "GitHub identity verification failed for @tokuser: stdout denied"
    ],
    [
      "empty diagnostic",
      new Error(""),
      "",
      "",
      "GitHub identity verification failed for @tokuser."
    ],
    [
      "empty successful login",
      null,
      "",
      "",
      "GitHub identity verification failed: expected @tokuser, received @unknown."
    ]
  ])(
    "fails identity verification with %s",
    async (_name, error, stdout, stderr, expected) => {
      const gh = await loadGh("linux", {
        token: "selected-token",
        withToken: STATUS.tokenWithWorkflow
      });
      const executor = await gh.createSelectedGhExecutor("tokuser");
      childProcess.execFile.mockImplementation(
        (_file, _args, _options, callback) => {
          callback(error, stdout, stderr);
          return stubChild();
        }
      );

      await expect(executor.verifyIdentity()).rejects.toThrow(expected);
    }
  );

  it("allows a successful runOrThrow result and preserves an empty failure message", async () => {
    const gh = await loadGh("linux", {
      token: "selected-token",
      withToken: STATUS.tokenWithWorkflow,
      apiLogin: "tokuser"
    });
    const executor = await gh.createSelectedGhExecutor("tokuser");
    await executor.verifyIdentity();
    childProcess.execFile
      .mockImplementationOnce((_file, _args, _options, callback) => {
        callback(null, "ok", "");
        return stubChild();
      })
      .mockImplementationOnce((_file, _args, _options, callback) => {
        callback(new Error(""), "", "");
        return stubChild();
      });

    await expect(
      executor.runOrThrow(["api", "/success"], "Request failed")
    ).resolves.toMatchObject({ code: 0, stdout: "ok" });
    await expect(
      executor.runOrThrow(["api", "/failure"], "Request failed")
    ).rejects.toThrow("Request failed");
  });

  it.each([
    [new Error("selected-token failed"), new Error("selected-token cause")],
    [new Error("selected-token failed"), "selected-token cause"]
  ])(
    "redacts selected credentials from process error metadata",
    async (commandError, cause) => {
      commandError.stack = "stack selected-token";
      commandError.cause = cause;
      const gh = await loadGh("linux", {
        token: "selected-token",
        withToken: STATUS.tokenWithWorkflow,
        apiLogin: "tokuser"
      });
      const executor = await gh.createSelectedGhExecutor("tokuser");
      await executor.verifyIdentity();
      childProcess.execFile.mockImplementation(
        (_file, _args, _options, callback) => {
          callback(commandError, "", "");
          return stubChild();
        }
      );

      await expect(executor.run(["api", "/failure"])).resolves.toMatchObject({
        code: 1,
        stderr: ""
      });
    }
  );

  it("uses the explicit selected-API fallback for an empty command failure", async () => {
    const { selectedFetchFileFromRepoResult } = await import("./gh.js");
    const executor = fakeSelectedExecutor({
      code: 1,
      stdout: "",
      stderr: ""
    });

    await expect(
      selectedFetchFileFromRepoResult(
        executor,
        "octo/app",
        "missing.yml",
        "main"
      )
    ).resolves.toEqual({
      content: null,
      error: "GitHub API failed.",
      status: null
    });
  });

  it.each([
    [
      "injected token without a matching status account",
      {
        token: "unrecognized-token",
        withToken: STATUS.keyringWithWorkflow,
        keyring: STATUS.keyringWithWorkflow
      },
      { actingLogin: "keyuser", displayLogin: "keyuser" }
    ],
    [
      "no recognized accounts",
      {
        token: "unrecognized-token",
        withToken: STATUS.empty,
        keyring: STATUS.empty
      },
      { actingLogin: "", displayLogin: "" }
    ]
  ])("reports identity fallback for %s", async (_name, options, expected) => {
    const { getGitHubIdentity } = await loadGh("linux", options);

    await expect(getGitHubIdentity()).resolves.toMatchObject(expected);
  });

  it("uses the final account-switch fallback when gh supplies no diagnostic", async () => {
    const { switchGhKeyringAccount } = await loadGh("linux");
    childProcess.execFile.mockImplementation(
      (_file, _args, _options, callback) => {
        callback(new Error(""), "", "");
        return stubChild();
      }
    );

    await expect(switchGhKeyringAccount("octocat")).resolves.toEqual({
      ok: false,
      error: "gh auth switch failed"
    });
  });

  it.each([
    [
      "an error without message text",
      new Error(""),
      "",
      {
        content: null,
        error: "The repository file could not be read.",
        status: null
      }
    ],
    [
      "an empty successful response",
      null,
      "",
      {
        content: null,
        error: "Invalid repository file metadata.",
        status: 200
      }
    ]
  ])(
    "reports repository content fallback for %s",
    async (_name, error, stdout, expected) => {
      const { ghApiGetContentResult } = await loadGh("linux");
      childProcess.execFile.mockImplementation(
        (_file, _args, _options, callback) => {
          callback(error, stdout, "");
          return stubChild();
        }
      );

      await expect(
        ghApiGetContentResult("/repos/octo/app/contents/file")
      ).resolves.toEqual(expected);
    }
  );

  it("rejects a failed repository commit and tolerates a closed stdin", async () => {
    const { commitFileToRepo } = await loadGh("linux", {
      token: "fixture-secret"
    });
    childProcess.execFile.mockImplementation(
      (_file, args, _options, callback) => {
        if (args?.[1] !== "graphql") {
          if (args?.[1]?.includes("/git/ref/heads/"))
            callback(null, "1".repeat(40), "");
          else callback(new Error("missing"), "", "gh: Not Found (HTTP 404)");
          return stubChild();
        }
        callback(new Error("fixture-secret failed"), "", "");
        return stubChild(() => {
          throw new Error("stdin closed");
        });
      }
    );

    await expect(
      commitFileToRepo(
        "octo/app",
        "workflow.yml",
        "content",
        "main",
        "Update workflow"
      )
    ).rejects.toThrow("[REDACTED] failed");
  });

  it.each([
    ["default branch", "default", "main"],
    ["branch head", "head", "abc123"]
  ])(
    "treats missing stdout as empty for %s",
    async (_name, operation, ignored) => {
      const gh = await loadGh("linux");
      childProcess.execFile.mockImplementation(
        (_file, _args, _options, callback) => {
          callback(null, undefined, "");
          return stubChild();
        }
      );

      const result =
        operation === "default" ?
          gh.getDefaultBranch("octo/app")
        : gh.getBranchHeadSha("octo/app", ignored);
      await expect(result).resolves.toBe("");
    }
  );

  it("completes mutation helpers when the child exposes no stdin stream", async () => {
    const gh = await loadGh("linux");
    childProcess.execFile.mockImplementation(
      (_file, args, _options, callback) => {
        callback(
          null,
          args?.some((arg: string) => arg.endsWith("/pulls")) ?
            '{"html_url":"https://example.test/pr/1","number":1}'
          : "",
          ""
        );
        return {};
      }
    );

    await expect(
      gh.createBranchRef("octo/app", "feature/test", "abc123")
    ).resolves.toMatchObject({ ok: true });
    await expect(
      gh.createPullRequestApi(
        "octo/app",
        "feature/test",
        "main",
        "Test PR",
        "body"
      )
    ).resolves.toMatchObject({ ok: true, number: 1 });
  });

  it.each([
    ["empty success", null, "", "", { ok: true, json: null, status: 200 }],
    [
      "error-message fallback",
      new Error("connection reset"),
      "",
      "",
      {
        ok: false,
        json: null,
        status: null,
        stderr: "connection reset"
      }
    ],
    [
      "empty failure",
      new Error(""),
      "",
      "",
      { ok: false, json: null, status: null, stderr: "" }
    ]
  ])("reports JSON API %s", async (_name, error, stdout, stderr, expected) => {
    const { ghApiJson } = await loadGh("linux");
    childProcess.execFile.mockImplementation(
      (_file, _args, _options, callback) => {
        callback(error, stdout, stderr);
        return {};
      }
    );

    await expect(ghApiJson("/repos/octo/app")).resolves.toMatchObject(expected);
  });
});

describe("getGitHubIdentity", { concurrent: false }, () => {
  beforeEach(() => {
    childProcess.execFile.mockReset();
    childProcess.execFileSync.mockReset();
  });

  afterEach(() => {
    restorePlatform();
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_PACKAGES_TOKEN;
    delete process.env.GH_PACKAGES_USER;
  });

  it("refreshes the acting and displayed accounts when the session credential disappears", async () => {
    const { getGitHubIdentity } = await loadGh("linux", {
      token: "fixture-token",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.keyringWithWorkflow
    });
    await expect(getGitHubIdentity()).resolves.toMatchObject({
      actingLogin: "tokuser",
      displayLogin: "tokuser"
    });
    delete process.env.GH_TOKEN;
    await expect(getGitHubIdentity({ fresh: true })).resolves.toMatchObject({
      actingLogin: "keyuser",
      displayLogin: "keyuser"
    });
  });

  it("uses the established keyring strategy until a shared refresh is complete", async () => {
    const { cliExec, getGitHubIdentity } = await loadGh("linux", {
      token: "fixture-token",
      withToken: STATUS.tokenNoWorkflow,
      keyring: STATUS.keyringWithWorkflow,
      prime: true
    });
    let finishProbe!: () => void;
    childProcess.execFile.mockImplementationOnce(
      (_file, _args, _options, cb) => {
        finishProbe = () => cb(null, STATUS.tokenWithWorkflow, "");
        return {};
      }
    );

    const refresh = getGitHubIdentity({ fresh: true });
    const joined = getGitHubIdentity({ fresh: true });
    expect(childProcess.execFile).toHaveBeenCalledTimes(2);
    cliExec("gh", ["api", "repos/octo/app"], {}, vi.fn());
    expect(
      childProcess.execFile.mock.lastCall?.[2].env.GH_TOKEN
    ).toBeUndefined();

    finishProbe();
    for (const result of [refresh, joined])
      await expect(result).resolves.toMatchObject({ actingLogin: "tokuser" });
    cliExec("gh", ["api", "repos/octo/app"], {}, vi.fn());
    expect(childProcess.execFile.mock.lastCall?.[2].env.GH_TOKEN).toBe(
      "fixture-token"
    );
  });

  it("does not restore a superseded strategy when an old probe finishes after reset", async () => {
    const { cliExec, getGitHubIdentity, resetGhIdentityCache } = await loadGh(
      "linux",
      {
        token: "fixture-token",
        withToken: STATUS.tokenWithWorkflow,
        keyring: STATUS.keyringWithWorkflow,
        prime: true
      }
    );
    let finishProbe!: () => void;
    childProcess.execFile.mockImplementationOnce(
      (_file, _args, _options, cb) => {
        finishProbe = () => cb(null, STATUS.tokenNoWorkflow, "");
        return {};
      }
    );
    const obsolete = getGitHubIdentity({ fresh: true });
    resetGhIdentityCache();
    await expect(getGitHubIdentity()).resolves.toMatchObject({
      actingLogin: "tokuser"
    });
    finishProbe();
    await expect(obsolete).resolves.toMatchObject({ actingLogin: "tokuser" });
    cliExec("gh", ["api", "repos/octo/app"], {}, vi.fn());
    expect(childProcess.execFile.mock.lastCall?.[2].env.GH_TOKEN).toBe(
      "fixture-token"
    );
  });
  it("reports acting == display with no mismatch when the token keeps its identity", async () => {
    const { getGitHubIdentity } = await loadGh("linux", {
      token: "tok",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.keyringWithWorkflow
    });
    const id = await getGitHubIdentity();
    expect(id.actingLogin).toBe("tokuser");
    expect(id.displayLogin).toBe("tokuser");
    expect(id.mismatch).toBe(false);
    expect(id.actingHasWorkflow).toBe(true);
    expect(id.accounts.map((a) => a.login).sort()).toEqual([
      "keyuser",
      "tokuser"
    ]);
  });

  it("reports actingHasPackages=false and per-account hasPackages when no account holds write:packages", async () => {
    const { getGitHubIdentity } = await loadGh("linux", {
      token: "tok",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.keyringWithWorkflow
    });

    const id = await getGitHubIdentity();
    expect(id.actingHasPackages).toBe(false);
    expect(id.packagesHasWrite).toBe(false);
    expect(id.packagesCredentialSource).toBe("injected-token");
    expect(id.accounts.every((a) => a.hasPackages === false)).toBe(true);
  });

  it("reports package readiness from a dedicated package token", async () => {
    const { getGitHubIdentity } = await loadGh("linux", {
      token: "repository-app-token",
      packagesToken: "workflow-package-token",
      packagesUser: "github-actions[bot]",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.empty
    });

    await expect(getGitHubIdentity()).resolves.toMatchObject({
      actingLogin: "tokuser",
      actingHasWorkflow: true,
      actingHasPackages: false,
      packagesLogin: "github-actions[bot]",
      packagesHasWrite: true,
      packagesCredentialSource: "injected-token"
    });
  });

  it("reads the packages scope keyring-first, matching the credential GHCR pushes use", async () => {
    // pubuser's INJECTED token lacks write:packages, but its KEYRING entry
    // has it. getGhPackageCredentials pins the keyring token, so the identity
    // must report the keyring scope — not the token account's — or the
    // dialog and preflight would wrongly block a push that would succeed.
    // `userTokens` supplies the keyring token that pinning actually returns:
    // without it the resolved credential would be the injected token, which is
    // its own (separately covered) case.
    const { getGitHubIdentity } = await loadGh("linux", {
      token: "tok",
      withToken: STATUS.tokenPubActive,
      keyring: STATUS.keyringPubAndEmu,
      userTokens: {
        pubuser: "keyring-pub-token",
        emuuser: "keyring-emu-token"
      }
    });
    const id = await getGitHubIdentity();
    expect(id.actingLogin).toBe("pubuser");
    expect(id.actingHasPackages).toBe(true);
    expect(id.packagesLogin).toBe("pubuser");
    expect(id.packagesHasWrite).toBe(true);
    expect(id.packagesCredentialSource).toBe("keyring");
    const pub = id.accounts.find((a) => a.login === "pubuser");
    expect(pub).toBeDefined();
    if (!pub) throw new Error("pubuser account missing");
    expect(pub.hasPackages).toBe(true);
  });

  it("reads the workflow scope keyring-first when an injected token shadows a same-login keyring credential", async () => {
    // pubuser's INJECTED token was minted without workflow, but its KEYRING
    // credential has it. gh auth switch/refresh mutate the keyring credential,
    // so the identity must report workflow from the keyring entry — reading the
    // shadowing env token (which no gh command can change) would leave the
    // Create Environment warning permanently stuck. Regression test for #213.
    const { getGitHubIdentity } = await loadGh("linux", {
      token: "tok",
      withToken: STATUS.tokenPubNoWorkflow,
      keyring: STATUS.keyringPubWithWorkflow
    });
    const id = await getGitHubIdentity();
    expect(id.actingLogin).toBe("pubuser");
    // Pin the configuration under test: pubuser is the active keyring account,
    // so the strategy falls back to it (reporting and the acting credential
    // agree here). Guards against the fixture drifting into a case where they
    // diverge without the test noticing.
    expect(id.reason).toBe("token-missing-workflow");
    expect(id.actingHasWorkflow).toBe(true);
    const pub = id.accounts.find((a) => a.login === "pubuser");
    expect(pub).toBeDefined();
    if (!pub) throw new Error("pubuser account missing");
    expect(pub.hasWorkflow).toBe(true);
  });

  it("reports workflow from the injected token when it has the scope but its same-login keyring credential does not", async () => {
    // Mirror of #213: the injected token HAS workflow, its same-login keyring
    // credential does NOT. decideGhTokenStrategy keeps the token
    // (token-has-workflow), so gh acts as the token and setup would succeed.
    // Reporting must follow the acting credential (the token) — a blanket
    // keyring-first read would wrongly warn that workflow is missing and tell
    // the user to run a refresh the acting credential does not need.
    const { getGitHubIdentity } = await loadGh("linux", {
      token: "tok",
      withToken: STATUS.tokenPubWithWorkflow,
      keyring: STATUS.keyringPubNoWorkflow
    });
    const id = await getGitHubIdentity();
    expect(id.actingLogin).toBe("pubuser");
    expect(id.reason).toBe("token-has-workflow");
    expect(id.actingHasWorkflow).toBe(true);
    const pub = id.accounts.find((a) => a.login === "pubuser");
    expect(pub).toBeDefined();
    if (!pub) throw new Error("pubuser account missing");
    expect(pub.hasWorkflow).toBe(true);
  });

  it("flags a mismatch when setup falls back to a different keyring account", async () => {
    const { getGitHubIdentity } = await loadGh("linux", {
      token: "tok",
      withToken: STATUS.tokenNoWorkflow,
      keyring: STATUS.keyringWithWorkflow
    });
    const id = await getGitHubIdentity();
    expect(id.displayLogin).toBe("tokuser");
    expect(id.actingLogin).toBe("keyuser");
    expect(id.mismatch).toBe(true);
  });
});

describe("getGhPackageCredentials", { concurrent: false }, () => {
  beforeEach(() => {
    childProcess.execFile.mockReset();
    childProcess.execFileSync.mockReset();
  });

  afterEach(() => {
    restorePlatform();
    delete process.env.GH_TOKEN;
    delete process.env.GITHUB_TOKEN;
    delete process.env.GH_PACKAGES_TOKEN;
    delete process.env.GH_PACKAGES_USER;
  });

  it("uses the acting login's keyring token, not the active (EMU) keyring account", async () => {
    const { getGhPackageCredentials } = await loadGh("linux", {
      token: "injected-pub",
      withToken: STATUS.tokenPubActive,
      keyring: STATUS.keyringPubAndEmu,
      userTokens: {
        pubuser: "keyring-pub-token",
        emuuser: "keyring-emu-token"
      }
    });
    // Acting identity is pubuser (token has workflow → token kept). GHCR
    // creds must pin to pubuser's keyring token, never the active EMU one.
    expect(await getGhPackageCredentials()).toEqual({
      token: "keyring-pub-token",
      username: "pubuser",
      source: "keyring",
      scopes: [
        "repo",
        "read:org",
        "workflow",
        "read:packages",
        "write:packages"
      ]
    });
  });

  it("reloads a refreshed keyring token for a destructive retry", async () => {
    const userTokens = { pubuser: "stale-package-token" };
    const { getGhPackageCredentials } = await loadGh("linux", {
      token: "injected-pub",
      withToken: STATUS.tokenPubActive,
      keyring: STATUS.keyringPubAndEmu,
      userTokens
    });

    expect(await getGhPackageCredentials()).toMatchObject({
      token: "stale-package-token",
      username: "pubuser"
    });
    userTokens.pubuser = "refreshed-package-token";
    expect(await getGhPackageCredentials()).toMatchObject({
      token: "stale-package-token"
    });
    expect(await getGhPackageCredentials({ fresh: true })).toMatchObject({
      token: "refreshed-package-token",
      username: "pubuser"
    });
  });

  it("falls back to the injected token when the acting login has no keyring entry", async () => {
    const { getGhPackageCredentials } = await loadGh("linux", {
      token: "injected-solo",
      withToken: STATUS.tokenNoWorkflow, // tokuser, no keyring counterpart
      keyring: STATUS.empty,
      userTokens: {}
    });

    expect(await getGhPackageCredentials()).toEqual({
      token: "injected-solo",
      username: "tokuser",
      source: "injected-token",
      scopes: ["repo", "read:org"]
    });
  });

  it("uses a dedicated package token ahead of keyring and repository tokens", async () => {
    const { getGhPackageCredentials } = await loadGh("linux", {
      token: "repository-app-token",
      packagesToken: "workflow-package-token",
      packagesUser: "github-actions[bot]",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.keyringPubAndEmu,
      userTokens: { tokuser: "keyring-token" }
    });

    await expect(getGhPackageCredentials()).resolves.toEqual({
      token: "workflow-package-token",
      username: "github-actions[bot]",
      source: "injected-token",
      scopes: ["read:packages", "write:packages", "delete:packages"]
    });
    expect(
      childProcess.execFile.mock.calls.some(
        ([, args]) => args[0] === "auth" && args[1] === "token"
      )
    ).toBe(false);
  });

  it("uses a self-contained dedicated package credential without a GitHub CLI login", async () => {
    const { getGhPackageCredentials } = await loadGh("linux", {
      packagesToken: "workflow-package-token",
      packagesUser: "workflow-actor",
      withToken: STATUS.empty,
      keyring: STATUS.empty
    });

    await expect(getGhPackageCredentials()).resolves.toMatchObject({
      token: "workflow-package-token",
      username: "workflow-actor",
      source: "injected-token"
    });
    expect(childProcess.execFile).not.toHaveBeenCalled();
  });

  it("rejects a dedicated package token without its owning login", async () => {
    const { getGhPackageCredentials } = await loadGh("linux", {
      token: "repository-app-token",
      packagesToken: "workflow-package-token",
      withToken: STATUS.tokenWithWorkflow,
      keyring: STATUS.empty
    });

    await expect(getGhPackageCredentials()).rejects.toThrow(
      "GH_PACKAGES_USER is required"
    );
  });

  it("reports injected credential source when keyring lookup times out", async () => {
    const { getGhPackageCredentials } = await loadGh("linux", {
      token: "injected-pub",
      withToken: STATUS.tokenPubActive,
      keyring: STATUS.keyringPubAndEmu,
      userTokenErrors: {
        pubuser: Object.assign(new Error("timed out"), {
          code: null,
          killed: true,
          signal: "SIGTERM"
        })
      }
    });

    await expect(getGhPackageCredentials()).resolves.toEqual({
      token: "injected-pub",
      username: "pubuser",
      source: "injected-token",
      scopes: ["repo", "read:org", "workflow"]
    });
    const tokenLookup = childProcess.execFile.mock.calls.find(
      ([, args]) => args[0] === "auth" && args[1] === "token"
    );
    expect(tokenLookup?.[2].timeout).toBe(8000);
  });

  it("does not relabel another account's injected token when keyring lookup fails", async () => {
    const { getGhPackageCredentials } = await loadGh("linux", {
      token: "injected-token-for-tokuser",
      withToken: STATUS.tokenNoWorkflow,
      keyring: STATUS.keyringWithWorkflow,
      userTokenErrors: {
        keyuser: new Error("keyring unavailable")
      }
    });

    await expect(getGhPackageCredentials()).rejects.toThrow(
      "Could not obtain a GitHub token for @keyuser"
    );
  });

  it("ignores a whitespace-only GH_TOKEN when GITHUB_TOKEN is usable", async () => {
    const { getGhPackageCredentials } = await loadGh("linux", {
      token: "   ",
      githubToken: "github-fallback-token",
      withToken: STATUS.tokenNoWorkflow,
      keyring: STATUS.empty,
      userTokens: {}
    });

    await expect(getGhPackageCredentials()).resolves.toEqual({
      token: "github-fallback-token",
      username: "tokuser",
      source: "injected-token",
      scopes: ["repo", "read:org"]
    });
  });

  it("discovers a repaired keyring credential after an injected-token failure", async () => {
    const userTokens: Record<string, string> = {};
    const gh = await loadGh("linux", {
      token: "injected-solo",
      withToken: STATUS.tokenNoWorkflow,
      keyring: STATUS.empty,
      userTokens
    });

    await expect(gh.getGhPackageCredentials()).resolves.toMatchObject({
      source: "injected-token",
      token: "injected-solo"
    });

    userTokens.tokuser = "repaired-keyring-token";
    const originalExec = childProcess.execFile.getMockImplementation();
    if (!originalExec) throw new Error("execFile mock is not configured");
    childProcess.execFile.mockImplementation(
      (file, args, options, callback) => {
        if (
          args?.[0] === "auth" &&
          args?.[1] === "status" &&
          !options?.env?.GH_TOKEN &&
          !options?.env?.GITHUB_TOKEN
        ) {
          callback(
            null,
            STATUS.keyringPubFull.replaceAll("pubuser", "tokuser"),
            ""
          );
          return { stdin: { end() {} } };
        }
        return originalExec(file, args, options, callback);
      }
    );

    await expect(
      gh.getGhPackageCredentials({ fresh: true })
    ).resolves.toMatchObject({
      source: "keyring",
      token: "repaired-keyring-token",
      username: "tokuser"
    });
  });

  it("throws when no GitHub account can be resolved", async () => {
    const { getGhPackageCredentials } = await loadGh("linux", {
      token: null,
      withToken: STATUS.empty,
      keyring: STATUS.empty,
      userTokens: {}
    });
    await expect(getGhPackageCredentials()).rejects.toThrow(
      /No GitHub account/
    );
  });
});

// A branch's file listing is the evidence the modeling gate refuses on, so it
// must contain only real files and must never present a partial answer as a
// complete one. Every failure resolves to an empty array, which callers read as
// "could not establish" rather than "the repository has nothing".
describe("fetchRepoTree", { concurrent: false }, () => {
  afterEach(() => {
    restorePlatform();
    vi.clearAllMocks();
  });

  it("requests blobs only and carries the truncation flag", async () => {
    const { fetchRepoTree } = await loadGh("linux", {
      commandResult: {
        stdout: JSON.stringify({
          truncated: false,
          paths: ["Dockerfile", "src/index.ts"]
        })
      }
    });

    expect(await fetchRepoTree("acme/widgets", "main")).toEqual([
      "Dockerfile",
      "src/index.ts"
    ]);
    const args = childProcess.execFile.mock.calls.at(-1)?.[1] as string[];
    expect(args.join(" ")).toContain('select(.type == "blob")');
    expect(args.join(" ")).toContain("/repos/acme/widgets/git/trees/main");
  });

  it("discards a truncated listing rather than reporting a partial tree", async () => {
    const { fetchRepoTree } = await loadGh("linux", {
      commandResult: {
        stdout: JSON.stringify({ truncated: true, paths: ["src/index.ts"] })
      }
    });

    expect(await fetchRepoTree("acme/widgets", "main")).toEqual([]);
  });

  it.each([
    ["a command failure", { error: "gh unavailable" }],
    ["unparsable output", { stdout: "not json" }],
    ["a non-object payload", { stdout: "[]" }],
    ["a null payload", { stdout: "null" }],
    ["a missing paths field", { stdout: JSON.stringify({ truncated: false }) }]
  ])("resolves empty for %s", async (_label, commandResult) => {
    const { fetchRepoTree } = await loadGh("linux", { commandResult });

    expect(await fetchRepoTree("acme/widgets", "main")).toEqual([]);
  });

  it("drops non-string entries", async () => {
    const { fetchRepoTree } = await loadGh("linux", {
      commandResult: {
        stdout: JSON.stringify({ truncated: false, paths: ["a.ts", 7, null] })
      }
    });

    expect(await fetchRepoTree("acme/widgets", "main")).toEqual(["a.ts"]);
  });
});
