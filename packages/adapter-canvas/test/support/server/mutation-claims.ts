import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createApplicationDeleteRecovery,
  createDeploymentMutationClaims
} from "@radius-project/adapter-shared";
import { afterAll } from "vitest";

const directories: string[] = [];

afterAll(() => {
  for (const directory of directories.splice(0))
    rmSync(directory, { recursive: true, force: true });
});

export function createTestMutationClaims() {
  const directory = mkdtempSync(join(tmpdir(), "radius-test-mutations-"));
  directories.push(directory);
  const claims = createDeploymentMutationClaims(directory);
  const recovery = createApplicationDeleteRecovery(claims);
  const repositoryIds = new Map<string, number>();
  const repositoryIdFor = (repo: string) => {
    const key = repo.toLowerCase();
    const id = repositoryIds.get(key) ?? 5 + repositoryIds.size;
    repositoryIds.set(key, id);
    return id;
  };
  return {
    claims,
    repositoryIdFor,
    applicationDeleteRecovery: recovery,
    async reserveDeploymentMutation(target: {
      repo: string;
      environment: string;
    }) {
      return claims.acquireTransient({
        host: "github.com",
        repositoryId: repositoryIdFor(target.repo),
        environment: target.environment
      });
    }
  };
}
