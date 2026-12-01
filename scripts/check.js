import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
const root = resolve(import.meta.dirname, '..');
function walk(p) {
  return readdirSync(p, { withFileTypes: true }).flatMap((e) =>
    ['node_modules', '.git', 'data'].includes(e.name)
      ? []
      : e.isDirectory()
        ? walk(join(p, e.name))
        : [join(p, e.name)],
  );
}
const files = walk(root);
let failures = 0;
for (const file of files) {
  if (file.endsWith('.js')) {
    const r = spawnSync(process.execPath, ['--check', file], { encoding: 'utf8' });
    if (r.status) {
      console.error(file, r.stderr);
      failures++;
    }
  }
  if (file.endsWith('.json'))
    try {
      JSON.parse(readFileSync(file, 'utf8'));
    } catch (e) {
      console.error(file, e.message);
      failures++;
    }
  if (
    /\.(?:js|json|md|wxml|wxss)$/.test(file) &&
    /sk-[a-zA-Z0-9_-]{20,}/.test(readFileSync(file, 'utf8'))
  ) {
    console.error('Unexpected embedded API credential:', file);
    failures++;
  }
}
const app = JSON.parse(readFileSync(join(root, 'miniprogram/app.json'), 'utf8'));
for (const page of app.pages)
  for (const ext of ['js', 'wxml'])
    if (!files.includes(join(root, 'miniprogram', page + '.' + ext))) {
      console.error('Missing page:', page, ext);
      failures++;
    }
console.log(
  `Checked JavaScript syntax, JSON, ${app.pages.length} page entrypoints and embedded credential patterns.`,
);
process.exitCode = failures ? 1 : 0;
