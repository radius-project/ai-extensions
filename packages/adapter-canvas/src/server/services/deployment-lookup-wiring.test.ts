import { expect, it } from "vitest";
import { deploymentLookupFor } from "./deployment-lookup-wiring.js";

it("propagates deployment history read errors from the selected executor", async () => {
  const failure = { code: 1, message: "Could not read deployment history." };
  const lookup = deploymentLookupFor(
    (command, args, options, callback) => {
      expect(command).toBe("gh");
      expect(options.timeout).toBe(12000);
      switch (args[1]) {
        case "/repos/fixture/demo/environments/dev/variables?per_page=100":
          callback(null, "AZURE_CLIENT_ID", "");
          break;
        case "/repos/fixture/demo/deployments?per_page=100&environment=dev":
          callback(failure, "", "");
          break;
        default:
          throw new Error(`Unexpected GitHub read: ${args.join(" ")}`);
      }
      return {};
    },
    (value) => value
  );

  await expect(
    lookup.resolveEnvDeployment("fixture/demo", "dev", "app")
  ).rejects.toBe(failure);
});
