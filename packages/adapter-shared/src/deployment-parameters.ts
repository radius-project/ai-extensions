import { randomBytes } from "node:crypto";
import {
  resolveDeployParams as resolveParameters,
  type BicepParam,
  type GeneratedValuePlan
} from "@radius-project/core";

export function autogenValue(type: unknown): string {
  const normalized = String(type || "").toLowerCase();
  if (normalized === "int") return String(Math.floor(Math.random() * 1e6));
  if (normalized === "bool") return "false";
  return randomBytes(18).toString("base64url");
}

// A random value in the planned encoding and length.
export function generatePlannedValue(plan: GeneratedValuePlan): string {
  const encoding = plan.encoding === "text" ? "base64url" : plan.encoding;
  return randomBytes(plan.bytes).toString(encoding).slice(0, plan.length);
}

export function resolveDeployParams(
  params: readonly BicepParam[],
  userValues: Readonly<Record<string, unknown>> = {}
): Record<string, string> {
  return resolveParameters(params, userValues, (param, plan) =>
    plan === null ? autogenValue(param.type) : generatePlannedValue(plan)
  );
}
