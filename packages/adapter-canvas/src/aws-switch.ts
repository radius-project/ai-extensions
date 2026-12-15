// AWS environments are on. The switch stays so a release can be rolled back
// without a new build: start the extension with RADIUS_CANVAS_AWS=0 to turn
// AWS off. The composition root reads the switch once and injects it.
export const AWS_SWITCH_VARIABLE = "RADIUS_CANVAS_AWS";

export function readAwsSwitch(
  environment: Readonly<Record<string, string | undefined>>
): boolean {
  return environment[AWS_SWITCH_VARIABLE] !== "0";
}
