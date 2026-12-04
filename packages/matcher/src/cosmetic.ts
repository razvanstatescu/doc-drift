import type { FileDiff } from './diff.js';

/** Languages where `#` starts a comment. Elsewhere `#define`, CSS `#id {` and Rust `#[derive]` are code. */
const HASH_COMMENT_EXT = new Set([
  'sh', 'bash', 'zsh', 'fish', 'ksh', 'py', 'pyi', 'rb', 'pl', 'pm', 'r', 'yaml', 'yml', 'toml', 'conf', 'cfg', 'ini',
  'env', 'properties', 'tf', 'tfvars', 'hcl', 'ps1', 'psm1', 'nix', 'cmake', 'mk', 'dockerfile', 'gitignore', 'dockerignore',
  'editorconfig', 'graphql', 'gql', 'coffee', 'cr', 'ex', 'exs', 'jl', 'tcl', 'awk', 'sed',
]);
/** File names (no extension) whose comments start with `#`. */
const HASH_COMMENT_NAMES = new Set(['dockerfile', 'makefile', 'gemfile', 'rakefile', 'procfile', 'vagrantfile', 'brewfile', 'pipfile', 'caddyfile', 'codeowners']);
/** Languages with C-style `//`, `/*` and ` * ` comment lines. */
const SLASH_COMMENT_EXT = new Set([
  'c', 'h', 'cc', 'cpp', 'cxx', 'hpp', 'hh', 'cs', 'java', 'kt', 'kts', 'scala', 'groovy', 'gradle', 'go', 'rs', 'swift', 'm', 'mm',
  'js', 'jsx', 'mjs', 'cjs', 'ts', 'tsx', 'mts', 'cts', 'php', 'dart', 'css', 'scss', 'sass', 'less', 'proto', 'json5', 'jsonc', 'zig', 'v',
  'sol', 'vue', 'svelte',
]);
/** Languages with `-- ` comment lines. */
const DASH_COMMENT_EXT = new Set(['sql', 'lua', 'hs', 'elm', 'ada', 'vhd', 'vhdl']);
/** Languages with `<!-- -->` comment lines. */
const MARKUP_COMMENT_EXT = new Set(['html', 'htm', 'xml', 'xhtml', 'svg', 'md', 'markdown', 'vue', 'svelte', 'jsp', 'erb', 'hbs', 'njk']);

const MARKERS = {
  // `#` followed by a space or the end of the line: a comment in an unknown language.
  hashLoose: /^#(?:\s|$)/,
  hash: /^#(?!!)/,
  slash: /^(?:\/\/|\/\*|\*(?:\s|\/|$))/,
  dash: /^--(?:\s|$)/,
  markup: /^<!--/,
};

/** The comment markers for a file, chosen by its extension or name. Unknown types get the cautious set. */
export function commentMarkers(path: string): RegExp[] {
  const name = (path.split('/').at(-1) ?? '').toLowerCase();
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1) : '';
  const out: RegExp[] = [];
  const known = HASH_COMMENT_NAMES.has(name) || HASH_COMMENT_EXT.has(ext) || SLASH_COMMENT_EXT.has(ext) || DASH_COMMENT_EXT.has(ext) || MARKUP_COMMENT_EXT.has(ext);
  if (!known) return [MARKERS.hashLoose, MARKERS.slash, MARKERS.dash, MARKERS.markup];
  if (HASH_COMMENT_NAMES.has(name) || HASH_COMMENT_EXT.has(ext) || name.startsWith('dockerfile') || name.startsWith('.env')) out.push(MARKERS.hash);
  if (SLASH_COMMENT_EXT.has(ext)) out.push(MARKERS.slash);
  if (DASH_COMMENT_EXT.has(ext)) out.push(MARKERS.dash);
  if (MARKUP_COMMENT_EXT.has(ext)) out.push(MARKERS.markup);
  return out;
}

function squash(line: string): string {
  return line.replace(/\s+/g, '');
}

/**
 * True when every changed line in a complete file diff is blank, a comment, or the same code with
 * different whitespace (reformatting). Such a change rarely invalidates a page.
 *
 * Compared change group by change group, in order: a line moved elsewhere in the file (two steps of a
 * script swapped) is a real change, even though the same lines are removed and added overall.
 */
export function isCosmeticOnly(diff: FileDiff): boolean {
  if (!diff.complete || diff.removed.length + diff.added.length === 0) return false;
  const markers = commentMarkers(diff.path);
  const isCommentOrBlank = (line: string) => {
    const t = line.trim();
    return t === '' || markers.some((m) => m.test(t));
  };
  const code = (lines: string[]) => lines.filter((l) => !isCommentOrBlank(l)).map(squash);
  const groups = diff.groups && diff.groups.length > 0 ? diff.groups : [{ removed: diff.removed, added: diff.added }];
  // Joined per group: a formatter that wraps one long line into three (or joins them) is still cosmetic.
  return groups.every((g) => code(g.removed).join('') === code(g.added).join(''));
}
