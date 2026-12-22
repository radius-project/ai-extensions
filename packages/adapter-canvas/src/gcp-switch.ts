// GCP is a prototype and stays off unless the Copilot app starts with
// RADIUS_CANVAS_GCP=1. Off, the canvas offers no GCP provider, refuses to
// create, deploy to, or delete a GCP environment, and commits no GCP
// workflows. RADIUS_CANVAS_GCP_FAKE=1 also sets new GCP environments to call
// the prototype's GCP fake, and skips the gcloud setup they would need. The
// composition root reads the switch once and injects it.
export const GCP_SWITCH_VARIABLE = "RADIUS_CANVAS_GCP";
export const GCP_FAKE_SWITCH_VARIABLE = "RADIUS_CANVAS_GCP_FAKE";

export interface GcpSwitch {
  readonly enabled: boolean;
  readonly fake: boolean;
}

export const GCP_OFF: GcpSwitch = { enabled: false, fake: false };

export function readGcpSwitch(
  environment: Readonly<Record<string, string | undefined>>
): GcpSwitch {
  const enabled = environment[GCP_SWITCH_VARIABLE] === "1";
  return {
    enabled,
    fake: enabled && environment[GCP_FAKE_SWITCH_VARIABLE] === "1"
  };
}
