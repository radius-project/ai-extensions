// Marks a page rendered while a restored panel is still resolving its
// repository, so the heartbeat reloads it once the restore finishes. Kept
// behavior-free, like browser-state-ids.ts, so the browser entry can import it
// without pulling page renderers into its bundle.
export const RESTORING_REPOSITORY_NOTICE_ID = "radius-restoring-repository";
