// Detection fixes from the 2026-12-04 review (detection and backend reviewers). Each case reproduces
// a reported miss or false alarm through the real scorer.
import { describe, expect, it } from 'vitest';
import type { Binding, ChangedFile } from '@dds/shared';
import { indexPages, parseUnifiedDiff, scoreChange } from '../src/index.js';
import { commentMarkers, isCosmeticOnly } from '../src/cosmetic.js';
import { isExcluded, GlobCache } from '../src/paths.js';
import { binding, change, modified } from './helpers.js';

const page = (pageId: string, storage: string) => indexPages([{ pageId, storage }]);
const flagged = (r: ReturnType<typeof scoreChange>) => (r.kind === 'scored' ? r.events.map((e) => [e.pageId, e.score, e.severity]) : r);

describe('identifiers', () => {
  it('a rename read through process.env flags the page that documents the variable', () => {
    const hunks = [
      'diff --git a/src/config.ts b/src/config.ts',
      '--- a/src/config.ts',
      '+++ b/src/config.ts',
      '@@ -1,1 +1,1 @@',
      '-export const timeout = Number(process.env.ROLLBACK_TIMEOUT ?? 300);',
      '+export const timeout = Number(process.env.ROLLBACK_TIMEOUT_SECS ?? 300);',
      '',
    ].join('\n');
    const r = scoreChange(
      change([modified('src/config.ts', 1, 1)], { hunks }),
      [binding('b', 'path', 'src/config.ts')],
      page('page-b', '<p>Set <code>ROLLBACK_TIMEOUT</code> to change the wait.</p>'),
    );
    expect(flagged(r)).toEqual([['page-b', 0.73, 'medium']]);
  });

  it('a reworded comment that drops "on-call" does not flag a runbook that says on-call in prose', () => {
    const hunks = [
      'diff --git a/scripts/rollback.sh b/scripts/rollback.sh',
      '--- a/scripts/rollback.sh',
      '+++ b/scripts/rollback.sh',
      '@@ -2,1 +2,1 @@',
      '-# Tell the on-call engineer before you run this.',
      '+# Tell the engineer on call before you run this.',
      '',
    ].join('\n');
    const r = scoreChange(
      change([modified('scripts/rollback.sh', 1, 1)], { hunks }),
      [binding('b', 'path', 'scripts/rollback.sh', { weight: 'critical' })],
      page('page-b', '<p>Page the on-call engineer before a rollback.</p>'),
    );
    expect(flagged(r)).toEqual([]);
  });
});

describe('cosmetic changes', () => {
  const diff = (path: string, body: string[]) => parseUnifiedDiff([`diff --git a/${path} b/${path}`, `--- a/${path}`, `+++ b/${path}`, ...body, ''].join('\n'))[0]!;

  it('two steps swapped is a real change, not formatting', () => {
    const d = diff('scripts/failover.sh', ['@@ -1,3 +1,3 @@', '-promote_replica', ' wait_for_lag', '+promote_replica']);
    expect(isCosmeticOnly(d)).toBe(false);
  });
  it('reindenting and wrapping a line is formatting', () => {
    const d = diff('src/a.ts', ['@@ -1,1 +1,3 @@', '-const a = f(x, y);', '+const a = f(', '+  x, y', '+);']);
    expect(isCosmeticOnly(d)).toBe(true);
  });
  it('#define in C, #id in CSS and #[derive] in Rust are code; # is a comment in shell and YAML', () => {
    expect(isCosmeticOnly(diff('src/limits.h', ['@@ -1,1 +1,1 @@', '-#define MAX_RETRIES 3', '+#define MAX_RETRIES 5']))).toBe(false);
    expect(isCosmeticOnly(diff('web/app.css', ['@@ -1,1 +1,1 @@', '-#checkout { color: red; }', '+#checkout { color: blue; }']))).toBe(false);
    expect(isCosmeticOnly(diff('src/model.rs', ['@@ -1,1 +1,1 @@', '-#[serde(rename = "old")]', '+#[serde(rename = "new")]']))).toBe(false);
    expect(isCosmeticOnly(diff('deploy/values.yaml', ['@@ -1,1 +1,1 @@', '-# old note', '+# new note']))).toBe(true);
    expect(commentMarkers('Dockerfile').length).toBeGreaterThan(0);
  });
});

describe('the dampener never hides a removal', () => {
  it('deleting an exactly anchored file flags after 3 dismissals', () => {
    const r = scoreChange(change([{ status: 'removed', path: 'scripts/rollback.sh', linesAdded: 0, linesRemoved: 40 } as ChangedFile]), [binding('b', 'path', 'scripts/rollback.sh', { dismissCount: 3 })], new Map());
    expect(flagged(r)).toEqual([['page-b', 0.7, 'high']]);
  });
});

describe('ignore globs and anchors', () => {
  it('an exactly anchored file is checked even when an ignore glob matches it', () => {
    const r = scoreChange(change([{ status: 'removed', path: 'docs/runbooks/rollback.md', linesAdded: 0, linesRemoved: 80 } as ChangedFile]), [binding('b', 'path', 'docs/runbooks/rollback.md', { weight: 'critical' })], new Map());
    expect(flagged(r)).toEqual([['page-b', 1, 'high']]);
  });
  it('Go, Python and Ruby test files are ignored by default', () => {
    for (const path of ['internal/pay/charge_test.go', 'tests/test_refunds.py', 'spec/charge_spec.rb', 'web/charge.spec.ts', 'go.sum']) {
      const r = scoreChange(change([modified(path, 40, 10)]), [binding('b', 'glob', '**', { weight: 'critical' })], new Map());
      expect(r).toEqual({ kind: 'skipped', reason: 'no_relevant_files' });
    }
  });
  it('a stop-watching entry for app/[slug]/page.tsx excludes only that file', () => {
    const b = { exclude: ['app/[slug]/page.tsx'] } as Pick<Binding, 'exclude'>;
    expect(isExcluded(b, ['app/[slug]/page.tsx'], new GlobCache())).toBe(true);
    expect(isExcluded(b, ['app/s/page.tsx'], new GlobCache())).toBe(false);
  });
});

describe('glob anchors that lose every file', () => {
  const gone = (n: number) => Array.from({ length: n }, (_, i) => ({ status: 'removed', path: `services/legacy-billing/f${i}.ts`, linesAdded: 0, linesRemoved: 20 }) as ChangedFile);
  it('a normal glob flags when 3 or more matched files are all removed', () => {
    const r = scoreChange(change(gone(12)), [binding('b', 'glob', 'services/legacy-billing/**')], new Map());
    expect(flagged(r)).toEqual([['page-b', 0.7, 'high']]);
  });
  it('one or two removals under a broad glob keep the glob strength', () => {
    const r = scoreChange(change(gone(2)), [binding('b', 'glob', 'services/legacy-billing/**')], new Map());
    expect(flagged(r)).toEqual([]);
  });
});

describe('a diff the relay cut', () => {
  const fmt = (i: number) => [`diff --git a/src/m${i}.ts b/src/m${i}.ts`, `--- a/src/m${i}.ts`, `+++ b/src/m${i}.ts`, '@@ -1,1 +1,1 @@', '-const a = f( x );', '+const a = f(x);'].join('\n');
  const files = [0, 1, 2, 3].map((i) => modified(`src/m${i}.ts`, 30, 30)).concat([modified('src/routes/charges.ts', 30, 30)]);
  const anchor = binding('b', 'path', 'src/routes/charges.ts', { weight: 'critical' });
  it('in a formatter run, a file whose diff was cut is read as formatting', () => {
    const r = scoreChange(change(files, { hunks: [0, 1, 2, 3].map(fmt).join('\n') + '\n', hunksTruncated: true }), [anchor], new Map());
    expect(flagged(r)).toEqual([]);
  });
  it('without the cut flag (or with a real change among the complete diffs) it counts in full', () => {
    const r = scoreChange(change(files, { hunks: [0, 1, 2, 3].map(fmt).join('\n') + '\n' }), [anchor], new Map());
    expect(r.kind === 'scored' && r.events.length).toBe(1);
  });
});
