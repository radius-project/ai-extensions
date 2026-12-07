// SHA-256 fingerprint of an application model, in the format that origin
// records keep. Core owns the normalization and the format, which the modeling
// skills share, but core also runs in the browser, so this adapter supplies
// `node:crypto`.

import { createHash } from "node:crypto";
import { hashAppBicepWith } from "@radius-project/core/modeling";

export function hashAppBicep(content: string): string {
  return hashAppBicepWith(createHash, content);
}
