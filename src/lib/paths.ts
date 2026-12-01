/**
 * Display a filesystem path as just its bottom-most folder name, like Codex's
 * project picker. Avoids leaking the absolute path — and with it the user's
 * home directory / username — into the UI.
 *
 * "/workspace/cetus" -> "cetus"
 */
export function workspaceName(p: string): string {
  if (!p) return p;
  // A folder on another paired Mac (`rh:<host>:<path>`): the host shows as a
  // section header, so just the folder name here.
  const remote = /^rh:[0-9a-f]{32}:(.*)$/s.exec(p);
  if (remote) return workspaceName(remote[1]);
  const sshUrl = p.match(/^ssh:\/\/([^/]+)(\/.+)$/);
  if (sshUrl) {
    const host = sshUrl[1];
    const parts = sshUrl[2].split("/").filter(Boolean);
    return `${host}:${parts.length ? parts[parts.length - 1] : "/"}`;
  }
  if (/^[a-z]:[\\/]/i.test(p) || p.startsWith("\\\\")) {
    return p.split(/[\\/]/).filter(Boolean).pop() ?? p;
  }
  const scp = p.match(/^([^/:\s]+@?[^/:\s]+):(.+)$/);
  if (scp) {
    const parts = scp[2].split("/").filter(Boolean);
    return `${scp[1]}:${parts.length ? parts[parts.length - 1] : scp[2]}`;
  }
  const parts = p.split("/").filter(Boolean);
  return parts.length ? parts[parts.length - 1] : p;
}
