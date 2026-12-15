import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Node's recursive filesystem implementations may call public fs methods with
 * Buffer paths on Node 18–22. Accept real PathLike forms, never opaque fds. */
export function localFixturePath(file: unknown): string {
  if (file instanceof URL) return fileURLToPath(file);
  if (Buffer.isBuffer(file)) return file.toString('utf8');
  if (typeof file === 'string') return file;
  throw new Error('Install fixture requires a local path');
}

export function assertFixtureMutation(home: string, file: unknown, followsFinalLink = true): void {
  const absolute = path.resolve(localFixturePath(file));
  // Removing/renaming a link changes its directory entry, never its target.
  // A linked parent is always resolved, including for a new child pathname.
  const inspected = followsFinalLink ? absolute : path.dirname(absolute);
  let parent = inspected;
  // lstat also sees dangling links. Resolving one must fail closed instead of
  // treating it as a missing child and accidentally following it on the write.
  while (!fs.lstatSync(parent, { throwIfNoEntry: false })) {
    const next = path.dirname(parent);
    if (next === parent) throw new Error('Cannot resolve install fixture path');
    parent = next;
  }
  const actual = path.join(fs.realpathSync.native(parent), path.relative(parent, absolute));
  const relative = path.relative(fs.realpathSync.native(home), actual);
  if (relative === '..' || relative.startsWith(`..${path.sep}`) || path.isAbsolute(relative)) {
    throw new Error('Write outside install fixture HOME');
  }
}
