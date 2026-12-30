// Worker keys that a person revoked on purpose. Only these may tell a computer
// to forget its pairing. A key that is merely unknown may belong to a newer or
// older state of the workspace.
import type { Workspace } from "./documents";

const YEAR = 365 * 86400000;
// The workspace is saved as a whole, so this may not grow without end. A key
// that was dropped from here is unknown, and its computer keeps the pairing
// until its person disconnects it.
const MOST = 1000;

/** Remember digests of keys that have just been revoked. */
export function retire(s: Workspace, keys: string[], now = Date.now()) {
  if (!keys.length) return;
  s.revoked = [
    ...(s.revoked ?? []).filter((r) => r.at > now - YEAR),
    ...keys.map((key) => ({ key, at: now })),
  ].slice(-MOST);
}
export const retired = (s: Workspace, key: string) =>
  !!s.revoked?.some((r) => r.key === key);
