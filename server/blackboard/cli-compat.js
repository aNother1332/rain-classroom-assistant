import { readFileSync, writeFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';

// Pinned campus CLI fixture: accept Blackboard's alternative Chinese title.
// Keep every identity, attempt, draft, nonce and form check in the upstream code.
export function patchAssignmentForm(source) {
  const before = 'Upload Assignment|上传作业';
  const after = 'Upload Assignment|上传作业|上载作业';
  if (source.includes(after)) return source;
  if (source.split(before).length !== 2)
    throw new Error('Pinned Blackboard title compatibility patch no longer matches upstream');
  return source.replace(before, after);
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const target = resolve(process.argv[2], 'dist/services/blackboard-assignment-form.js');
  writeFileSync(target, patchAssignmentForm(readFileSync(target, 'utf8')));
}
