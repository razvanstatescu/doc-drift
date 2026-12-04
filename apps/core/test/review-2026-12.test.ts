// Fixes from the 2026-12-04 review (backend, security, UI and detection reviewers). Forge, SQL,
// Confluence and page state are mocked; the code under test is real.
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Loosely typed mocks: each test sets the rows it needs.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyFn = (...args: any[]) => Promise<any>;
const db = vi.hoisted(() => {
  const fn = (impl?: AnyFn) => vi.fn<AnyFn>(impl ?? (async () => undefined));
  return {
    ensureSchema: fn(),
    bindingsForPage: fn(async () => [{ id: 'b1' }]),
    resolveEvents: fn(async () => Object.assign(['e1'], { oldest: '2026-12-01 10:00:00.000' })),
    resolveOpenEvents: fn(async () => Object.assign(['e1', 'e2'], { oldest: '2026-12-01 10:00:00.000' })),
    getPageState: fn(async () => ({ spaceKey: 'PLAT' })),
    recordVerification: fn(),
    getEvent: fn(),
    dismissEventRow: fn(async () => true),
    incrementDismissCount: fn(),
    openEventsForPage: fn(async () => []),
    getEventFull: fn(),
    getBinding: fn(),
    deleteBinding: fn(),
    setBindingExclude: fn(),
    getRenameProposal: fn(),
    openRenameProposalsForBinding: fn(async () => []),
    openRenameProposalsForBindings: fn(async () => []),
    updateBindingPattern: fn(),
    decideRenameProposal: fn(async () => true),
  };
});
const pageState = vi.hoisted(() => ({ refreshPage: vi.fn<AnyFn>(async () => ({ status: 'verified', openEventCount: 0 })) }));
const confluence = vi.hoisted(() => ({ findPagesByTitle: vi.fn<AnyFn>(), getPageInfo: vi.fn<AnyFn>() }));

vi.mock('@forge/api', () => {
  const requester = { requestConfluence: vi.fn(), requestJira: vi.fn() };
  return {
    default: { asUser: () => requester, asApp: () => requester },
    NeedsAuthenticationError: class extends Error {},
    route: (s: TemplateStringsArray, ...v: unknown[]) => s.reduce((a, p, i) => a + p + (i < v.length ? String(v[i]) : ''), ''),
  };
});
vi.mock('@forge/kvs', () => ({ kvs: { get: vi.fn(async () => undefined), set: vi.fn(), getSecret: vi.fn(), setSecret: vi.fn() } }));
vi.mock('@forge/sql', () => ({ sql: { prepare: vi.fn() }, migrationRunner: { enqueue: vi.fn() } }));
vi.mock('@forge/events', () => ({ Queue: class { push = vi.fn(); } }));
vi.mock('../src/lib/db', async (orig) => ({ ...(await orig<object>()), ...db }));
vi.mock('../src/lib/page-state', async (orig) => ({ ...(await orig<object>()), ...pageState }));
vi.mock('../src/lib/confluence', async (orig) => ({ ...(await orig<object>()), ...confluence }));

import { decideRename, dismissEvent, markVerified, renameChain, stopWatchingPath, type Gate } from '../src/lib/review-service';
import { withRenameAliases } from '../src/lib/matching';
import { resolvePage, type ToolDeps } from '../src/lib/agent-service';
import { freshnessGuidance, citePolicyFor } from '../src/lib/agent-tools';
import { notificationLine, pageWhySentence } from '../src/lib/review';
import { notifyConcurrency } from '../src/lib/ingest';
import { staleReason } from '../src/frontend/shared/format';
import { dismissedPartTitle, saveClosesChanges } from '../src/frontend/shared/copy';

const open: Gate = async () => null;
const NOW = Date.UTC(2026, 11, 4, 12);
const DAY = 86_400_000;

beforeEach(() => vi.clearAllMocks());

describe('Mark verified closes only the changes the panel showed (backend 3)', () => {
  it('with event IDs it closes those, never a change that flagged while the panel was open', async () => {
    const r = await markVerified('p1', 'u1', null, open, 'manual', ['e1']);
    expect(r).toMatchObject({ ok: true });
    expect(db.resolveEvents).toHaveBeenCalledWith('p1', ['e1'], 'u1');
    expect(db.resolveOpenEvents).not.toHaveBeenCalled();
  });
  it('without event IDs (agent tool, older panel) it closes every open change, as before', async () => {
    await markVerified('p1', 'u1', null, open, 'agent');
    expect(db.resolveOpenEvents).toHaveBeenCalledWith('p1', 'u1');
    expect(db.resolveEvents).not.toHaveBeenCalled();
  });
  it('ignores junk in the ID list', async () => {
    await markVerified('p1', 'u1', null, open, 'manual', ['e1', 7, '', null]);
    expect(db.resolveEvents).toHaveBeenCalledWith('p1', ['e1'], 'u1');
  });
});

describe('the dismiss dampener counts only wrong alerts (backend 6)', () => {
  beforeEach(() => {
    db.getEvent.mockResolvedValue({ id: 'e1', pageId: 'p1', bindingId: 'b1', status: 'open' });
    db.openEventsForPage.mockResolvedValue([{ id: 'e2' }]);
  });
  it('"Already updated" closes the change without dampening the anchor', async () => {
    expect(await dismissEvent('e1', 'already_updated', 'u1', open)).toMatchObject({ ok: true });
    expect(db.incrementDismissCount).not.toHaveBeenCalled();
  });
  it('"False positive" and "Not relevant" still dampen it', async () => {
    await dismissEvent('e1', 'false_positive', 'u1', open);
    await dismissEvent('e1', 'not_relevant', 'u1', open);
    expect(db.incrementDismissCount).toHaveBeenCalledTimes(2);
  });
});

describe('stop watching closes the anchor\'s other changes it no longer watches (backend 11)', () => {
  it('a removed exact anchor closes its other open changes too', async () => {
    db.getEventFull.mockResolvedValue({ id: 'e1', pageId: 'p1', bindingId: 'b1', source: 'bitbucket', status: 'open', files: ['scripts/a.sh'], changeFiles: [{ path: 'scripts/a.sh', status: 'modified' }] });
    db.getBinding.mockResolvedValue({ id: 'b1', pageId: 'p1', anchorType: 'path', repo: 'payments-api', pattern: 'scripts/a.sh', weight: 'normal' });
    db.openEventsForPage.mockResolvedValue([
      { id: 'e1', bindingId: 'b1', files: ['scripts/a.sh'] },
      { id: 'e2', bindingId: 'b1', files: ['scripts/a.sh'] },
      { id: 'e3', bindingId: 'b9', files: ['scripts/a.sh'] },
    ]);
    const r = await stopWatchingPath('e1', 'u1', open);
    expect(r).toMatchObject({ ok: true, action: 'removed' });
    const closed = db.dismissEventRow.mock.calls.map((c: unknown[]) => c[0]);
    expect(closed).toContain('e1');
    expect(closed).toContain('e2');
    expect(closed).not.toContain('e3'); // another anchor's change stays open
  });
  it('a narrowed glob closes only changes whose files are all excluded now', async () => {
    db.getEventFull.mockResolvedValue({ id: 'e1', pageId: 'p1', bindingId: 'b1', source: 'bitbucket', status: 'open', files: ['deploy/a.yaml'], changeFiles: [{ path: 'deploy/a.yaml', status: 'modified' }] });
    db.getBinding.mockResolvedValue({ id: 'b1', pageId: 'p1', anchorType: 'glob', repo: 'payments-api', pattern: 'deploy/**', weight: 'normal', exclude: [] });
    db.openEventsForPage.mockResolvedValue([
      { id: 'e2', bindingId: 'b1', files: ['deploy/a.yaml'] },
      { id: 'e3', bindingId: 'b1', files: ['deploy/a.yaml', 'deploy/b.yaml'] },
    ]);
    await stopWatchingPath('e1', 'u1', open);
    const closed = db.dismissEventRow.mock.calls.map((c: unknown[]) => c[0]);
    expect(closed).toEqual(expect.arrayContaining(['e1', 'e2']));
    expect(closed).not.toContain('e3'); // deploy/b.yaml is still watched
  });
});

describe('renamed anchors (rename followed by Mark verified left a dead anchor)', () => {
  const prop = (id: string, from: string, to: string) => ({ id, pageId: 'p1', bindingId: 'b1', changeRecordId: 'c', from, to, status: 'open' as const });

  it('matching also watches the new path of an open rename, under the same binding', async () => {
    db.openRenameProposalsForBindings.mockResolvedValue([prop('r1', 'scripts/rollback.sh', 'scripts/rollback-v2.sh')]);
    const b = { id: 'b1', pageId: 'p1', anchorType: 'path', repo: 'payments-api', pattern: 'scripts/rollback.sh', weight: 'critical' } as never;
    const out = await withRenameAliases([b]);
    expect(out.map((x) => [x.id, x.pattern])).toEqual([
      ['b1', 'scripts/rollback.sh'],
      ['b1', 'scripts/rollback-v2.sh'],
    ]);
  });
  it('no open proposal, no alias (and no extra query for globs)', async () => {
    const g = { id: 'b2', pageId: 'p1', anchorType: 'glob', repo: 'payments-api', pattern: 'deploy/**', weight: 'normal' } as never;
    expect(await withRenameAliases([g])).toEqual([g]);
    expect(db.openRenameProposalsForBindings).not.toHaveBeenCalled();
  });

  it('renameChain finds the steps from the anchor to a later proposal', () => {
    const a = prop('a', 'v1.sh', 'v2.sh');
    const b = prop('b', 'v2.sh', 'v3.sh');
    expect(renameChain('v1.sh', a, [a, b])).toEqual([]);
    expect(renameChain('v1.sh', b, [a, b])).toEqual([a]);
    expect(renameChain('v9.sh', b, [a, b])).toBeUndefined();
  });
  it('accepting the second rename of a chain moves the anchor to the end and settles the first', async () => {
    const a = prop('a', 'scripts/v1.sh', 'scripts/v2.sh');
    const b = prop('b', 'scripts/v2.sh', 'scripts/v3.sh');
    db.getRenameProposal.mockResolvedValue(b);
    db.getBinding.mockResolvedValue({ id: 'b1', pageId: 'p1', anchorType: 'path', pattern: 'scripts/v1.sh' });
    db.openRenameProposalsForBinding.mockResolvedValue([a, b]);
    const r = await decideRename('b', 'accepted', 'u1', open);
    expect(r).toMatchObject({ ok: true });
    expect(db.updateBindingPattern).toHaveBeenCalledWith('b1', 'scripts/v3.sh');
    expect(db.decideRenameProposal).toHaveBeenCalledWith('a', 'accepted', 'u1');
    expect(db.decideRenameProposal).toHaveBeenCalledWith('b', 'accepted', 'u1');
  });
});

describe('agent contract', () => {
  it('Stale guidance never says "cite with caveat" next to do_not_cite (security 5)', () => {
    const g = freshnessGuidance('stale', [{ source: 'bitbucket', ref: 'ws/repo#5', at: NOW - 22 * DAY }], { now: NOW });
    expect(citePolicyFor('stale')).toBe('do_not_cite');
    expect(g).not.toMatch(/cite with caveat/i);
    expect(g).toContain('Do not cite it as current');
    expect(g).toContain('Unreviewed for 22 days');
    expect(freshnessGuidance('possibly_stale', [{ source: 'bitbucket', ref: 'ws/repo#5', at: NOW }], { now: NOW })).toContain('Cite with caveat');
  });

  it('a legacy /display/ link to another site is not resolved to a same-titled page here (security 4)', async () => {
    confluence.findPagesByTitle.mockResolvedValue({ status: 200, pages: [{ id: '2720129', title: 'Payments runbook', url: 'https://one-atlas-jzzf.atlassian.net/wiki/spaces/PLAT/pages/2720129' }] });
    const deps = { user: {}, app: {}, gate: open, accountId: 'u1', contextPageId: null } as unknown as ToolDeps;
    const other = await resolvePage({ pageUrl: 'https://other-site.atlassian.net/wiki/display/ENG/Payments+runbook' }, deps);
    expect(other).toMatchObject({ result: { error: 'other_site', status: 'unknown', citePolicy: 'do_not_cite' } });
    const here = await resolvePage({ pageUrl: 'https://one-atlas-jzzf.atlassian.net/wiki/display/PLAT/Payments+runbook' }, deps);
    expect(here).toEqual({ pageId: '2720129', resolvedFrom: 'title' });
  });
});

describe('comments and copy', () => {
  it('a display name cannot smuggle an @mention into the footer comment (security 7)', () => {
    const line = notificationLine({ source: 'bitbucket', ref: 'ws/repo#5', author: 'Eve {{@557058:victim}}', fileCount: 1, reason: null } as never);
    expect(line).not.toContain('{{@');
    const jira = notificationLine({ source: 'jira', ref: 'PAY-6', author: null, fileCount: 0, reason: 'PAY-6 fix versions changed (now {{@557058:victim}})' } as never);
    expect(jira).not.toContain('{{@');
  });

  it('the header why sentence leaves the score to the change card', () => {
    const why = pageWhySentence([
      { ref: 'ws/repo#5', severity: 'high', score: 0.83, whySentence: 'PR #5 changed scripts/scale-workers.sh (19 lines), an anchor of this page. Score 0.83 (threshold 0.5).' } as never,
    ]);
    expect(why).toBe('PR #5 changed scripts/scale-workers.sh (19 lines), an anchor of this page.');
  });

  it('says why a page is Stale', () => {
    expect(staleReason([{ at: NOW - 22 * DAY }], NOW)).toBe('Stale: unreviewed for 22 days.');
    expect(staleReason([{ at: NOW - 2 * DAY }, { at: NOW - DAY }, { at: NOW }], NOW)).toBe('Stale: 3 open changes, unreviewed for 2 days.');
    expect(staleReason([], NOW)).toBe('Stale: unreviewed.');
  });

  it('partial dismiss and save-closes-changes copy', () => {
    expect(dismissedPartTitle(1, 2)).toBe('Dismissed 1 of 2 changes.');
    expect(saveClosesChanges(1)).toBe('Saving replaces the anchors, closes the 1 open change and marks this page Verified.');
  });

  it('notify jobs for a page run one at a time', () => {
    expect(notifyConcurrency('2720129')).toEqual({ key: 'dds-notify-2720129', limit: 1 });
  });
});

describe('settings and anchors (detection review 2026-12-04)', () => {
  it('an ignore glob that would ignore every file is refused', async () => {
    const { parseSettings, ignoresEverything } = await import('../src/lib/ingest-rules');
    for (const g of ['*', '**', '**/*', '*.*', '**/*.*']) expect(ignoresEverything(g)).toBe(true);
    for (const g of ['**/*.md', 'docs/**', '**/*.test.*', 'go.sum', 'vendor/**']) expect(ignoresEverything(g)).toBe(false);
    const r = parseSettings({ ignoreGlobs: '**/*.md\n**' });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.fieldErrors?.ignoreGlobs ?? '').toContain('would ignore every file');
  });

  it('route-style file paths are exact anchors, not globs', async () => {
    const { normalizeAnchor } = await import('../src/lib/anchors');
    for (const pattern of ['app/[id]/page.tsx', 'pages/[...slug].tsx', 'app/(marketing)/page.tsx', 'app/routes/$id.tsx']) {
      expect(normalizeAnchor({ anchorType: 'path', repo: 'payments-api', pattern, weight: 'normal' })).toMatchObject({ ok: true, value: { anchorType: 'path', pattern } });
    }
    expect(normalizeAnchor({ anchorType: 'path', repo: 'payments-api', pattern: 'app/[slug]/**', weight: 'normal' })).toMatchObject({ ok: true, value: { anchorType: 'glob' } });
    expect(normalizeAnchor({ anchorType: 'path', repo: 'payments-api', pattern: 'src/{a,b}/x.ts', weight: 'normal' })).toMatchObject({ ok: true, value: { anchorType: 'glob' } });
  });
});
