import path from "node:path";
import { modelUsesGhcr } from "../../../../../packages/adapter-shared/src/bicep-config-jsonc.ts";
import {
  ensureManagedBicep,
  MANAGED_RAD_BIN,
  isRunnableBinary
} from "../../../../../packages/adapter-shared/src/managed-bicep.ts";

export async function prepareGhcrBicep(app) {
  if (!modelUsesGhcr(app)) return;
  const override = process.env.RADIUS_RAD_BINARY;
  const rad =
    override && isRunnableBinary(override) ?
      path.resolve(override)
    : path.join(
        MANAGED_RAD_BIN,
        process.platform === "win32" ? "rad.exe" : "rad"
      );
  await ensureManagedBicep(rad, { requireOci: true });
}
