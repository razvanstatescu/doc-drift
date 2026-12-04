// Which diff sections the relay may drop before it trims a large diff to `maxHunksBytes` (review
// 2026-12-04). No glob library: the relay has none, so these are plain name and folder rules.
// Dropping them never hides drift: the core ignores these files by default, and an exactly anchored
// one is still checked by its path (the record keeps every file in `files`).

const LOCK_FILES = new Set([
  'package-lock.json', 'npm-shrinkwrap.json', 'yarn.lock', 'pnpm-lock.yaml', 'bun.lockb', 'go.sum', 'cargo.lock',
  'poetry.lock', 'pipfile.lock', 'gemfile.lock', 'composer.lock', 'podfile.lock', 'packages.lock.json', 'mix.lock', 'flake.lock',
]);
const GENERATED_FOLDERS = new Set(['dist', 'build', 'node_modules', '__snapshots__', '.next', 'coverage']);
const GENERATED_SUFFIXES = ['.min.js', '.min.css', '.map', '.snap', '.lock'];

/** True for lock files, build output, minified bundles, source maps and test snapshots. */
export function isBulkyDiffPath(path: string): boolean {
  const parts = path.trim().replace(/^\/+/, '').split('/');
  const name = (parts.at(-1) ?? '').toLowerCase();
  if (LOCK_FILES.has(name)) return true;
  if (GENERATED_SUFFIXES.some((s) => name.endsWith(s))) return true;
  return parts.slice(0, -1).some((p) => GENERATED_FOLDERS.has(p.toLowerCase()));
}
