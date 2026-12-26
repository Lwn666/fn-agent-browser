import { realpathSync, statSync } from "node:fs";
import path from "node:path";

export function canonicalFolder(dir) {
  try {
    return /^\/vol[1-9]\d*\/[^/]/.test(dir) && path.resolve(dir) === dir &&
      realpathSync(dir) === dir && statSync(dir).isDirectory();
  } catch {
    return false;
  }
}

// Require an exact existing grant. An app ACL is not a user's ACL.
export async function allowedFolder(api, uid, dir, grants = null, canonical = canonicalFolder) {
  if (!api || !Number.isSafeInteger(uid) || uid < 0 || !dir) return false;
  const listed = grants || await api.listSharedFolders();
  if (!listed.ok || !Array.isArray(listed.paths) || !listed.paths.includes(dir) || !canonical(dir)) return false;
  const acl = await api.call("trim.file.checkUserACL", { uid, path: dir });
  return acl.ok && Array.isArray(acl.data) && acl.data.some((row) =>
    row?.path === dir && row.readable === true && row.writable === true) && canonical(dir);
}
