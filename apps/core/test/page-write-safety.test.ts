// Page-write safety (backend review 2026-12-04, findings 1, 4 and 5). Accepting a fix is the only
// path that writes page text, so an edit that would lose markup the reviewer never saw is refused
// (`unsupported_span`) instead of applied. These cases reproduce the review's losses.
import { describe, expect, it } from 'vitest';
import { applyBlockEdit, editBlock, extractBlocks } from '../src/lib/blocks';
import { applySectionEdit } from '../src/lib/storage-edit';
import { renameQuickFixes } from '../src/lib/quick-fix';

const page = (body: string) => `<h2>Steps</h2>${body}`;
const firstProse = (storage: string) => extractBlocks(storage).find((b) => b.kind !== 'code' && b.kind !== 'heading')!;

/** Applies a whole-block edit to the first prose block and returns the result. */
function editFirst(storage: string, proposed: string) {
  const b = firstProse(storage);
  return editBlock(storage, { block: b }, proposed);
}

describe('prose edits never lose links, comments or dates (finding 1)', () => {
  it('an external link survives a narrow edit next to it', () => {
    const s = page('<p>See <a href="https://example.com/runbook">the runbook</a> and run --count 3.</p>');
    const r = editFirst(s, 'See the runbook and run --attempts 3.');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.storage).toContain('<a href="https://example.com/runbook">the runbook</a>');
    expect(r.storage).toContain('--attempts 3.');
  });

  it('a rewrite around an external link keeps the link and its URL (word-level edits), never flattens it', () => {
    const s = page('<p>See <a href="https://example.com/runbook">the runbook</a> and run --count 3.</p>');
    const r = editFirst(s, 'Read the payout runbook, then run --attempts 3.');
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.storage).toContain('<a href="https://example.com/runbook">the payout runbook</a>, then');
    expect(r.storage).toContain('Read <a');
    expect(r.storage).toContain('--attempts 3.');
  });

  it('a change that straddles the link boundary is refused', () => {
    const s = page('<p>See <a href="https://example.com/runbook">the runbook</a> and run --count 3.</p>');
    // "runbook and" -> "guide, then": one change from inside the link text to after it.
    const r = editFirst(s, 'See the guide,then run --count 3.');
    if (r.ok) expect(r.storage).toContain('href="https://example.com/runbook"');
    else expect(r.error).toBe('unsupported_span');
  });

  it('a smart link is atomic: an edit touching it is refused', () => {
    const s = page('<p>Dashboard: <a href="https://grafana.example.com/d/abc" data-card-appearance="inline">https://grafana.example.com/d/abc</a> then --count 3.</p>');
    const r = editFirst(s, 'Dashboard: https://grafana.example.com/d/xyz then --count 3.');
    expect(r).toEqual({ ok: false, error: 'unsupported_span' });
    // An edit elsewhere in the block keeps the smart link intact.
    const ok = editFirst(s, 'Dashboard: https://grafana.example.com/d/abc then --attempts 3.');
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.storage).toContain('data-card-appearance="inline">https://grafana.example.com/d/abc</a>');
  });

  it('an inline comment marker is never cut or dropped', () => {
    const s = page('<p>Run <ac:inline-comment-marker ac:ref="c1">the old script</ac:inline-comment-marker> with --count 3.</p>');
    const words = editFirst(s, 'Use the new runner with --attempts 3.');
    expect(words.ok).toBe(true);
    if (words.ok) expect(words.storage).toContain('<ac:inline-comment-marker ac:ref="c1">the new runner</ac:inline-comment-marker>');
    const inside = editFirst(s, 'Run the old script with --attempts 3.');
    expect(inside.ok).toBe(true);
    if (inside.ok) expect(inside.storage).toContain('<ac:inline-comment-marker ac:ref="c1">the old script</ac:inline-comment-marker>');
    // Rewording the commented words keeps the marker around the new words.
    const reworded = editFirst(s, 'Run it with --count 3.');
    expect(reworded.ok).toBe(true);
    if (reworded.ok) expect(reworded.storage).toContain('<ac:inline-comment-marker ac:ref="c1">it</ac:inline-comment-marker>');
    // Deleting the commented words outright would orphan the comment: refused.
    expect(editFirst(s, 'Run with --count 3.')).toEqual({ ok: false, error: 'unsupported_span' });
  });

  it('a date is never deleted', () => {
    const s = page('<p>Since <time datetime="2026-11-13" /> run --count 3.</p>');
    const r = editFirst(s, 'From now on run --attempts 3 everywhere.');
    if (r.ok) expect(r.storage).toContain('<time datetime="2026-11-13" />');
    else expect(r.error).toBe('unsupported_span');
  });

  it('a nested list inside a list item is never deleted', () => {
    const s = page('<ul><li><p>Restart the workers</p><ul><li><p>Check the logs</p></li></ul> then run --count 3.</li></ul>');
    const outer = extractBlocks(s).find((b) => b.kind === 'list-item' && b.mapped.text.includes('then run'))!;
    expect(outer).toBeDefined();
    const r = editBlock(s, { block: outer }, outer.mapped.text.replace('Restart the workers then', 'Restart the workers, then'));
    if (r.ok) expect(r.storage).toContain('Check the logs');
    else expect(r.error).toBe('unsupported_span');
  });

  it('the whole-block fallback never flattens bold or code', () => {
    const s = page('<p>Run <code>--count</code> <strong>carefully</strong> now.</p>');
    const r = editFirst(s, 'Execute --replicas slowly later.');
    if (r.ok) {
      expect(r.storage).toMatch(/<code>|<strong>/);
    } else {
      expect(r.error).toBe('unsupported_span');
    }
  });

  it('a narrow edit inside inline code keeps the code tag (unchanged behaviour)', () => {
    const s = page('<p>Run <code>scale.sh --count 6</code> from the repo root.</p>');
    const r = editFirst(s, 'Run scale.sh --replicas 6 from the repo root.');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.storage).toContain('<code>scale.sh --replicas 6</code>');
  });

  it('the legacy section path refuses the same objects', () => {
    const s = page('<p>See <a href="https://example.com/x">the runbook</a> and run --count 3.</p>');
    expect(applySectionEdit(s, 'Steps', 'See the runbook and run --count 3.', 'Run --attempts 3.')).toEqual({ ok: false, error: 'unsupported_span' });
  });
});

const CODE_MACRO = (body: string) =>
  `<ac:structured-macro ac:name="code" ac:schema-version="1"><ac:parameter ac:name="language">yaml</ac:parameter><ac:plain-text-body><![CDATA[${body}]]></ac:plain-text-body></ac:structured-macro>`;

describe('code edits keep indentation and line breaks (finding 4)', () => {
  it('a whole-block code edit keeps the first line\'s indentation', () => {
    const body = '  image:\n    repository: payments\n  command: ["/app/scripts/rollback.sh"]';
    const s = page(CODE_MACRO(body));
    const code = extractBlocks(s).find((b) => b.kind === 'code')!;
    const r = editBlock(s, { block: code }, body.replace('rollback.sh', 'rollback-v2.sh'));
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.storage).toContain('<![CDATA[  image:\n    repository: payments\n  command: ["/app/scripts/rollback-v2.sh"]]]>');
  });

  it('a fenced draft keeps the indentation inside the fence', () => {
    const body = '  image:\n    repository: payments';
    const s = page(CODE_MACRO(body));
    const code = extractBlocks(s).find((b) => b.kind === 'code')!;
    const r = editBlock(s, { block: code }, '```yaml\n  image:\n    repository: payments-v2\n```');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.storage).toContain('<![CDATA[  image:\n    repository: payments-v2]]>');
  });

  it('a one-line span never swallows a line break', () => {
    const body = 'retry:\n  count: 3\n  delay: 5';
    const s = page(CODE_MACRO(body));
    const r = applyBlockEdit(s, { blockId: extractBlocks(s).find((b) => b.kind === 'code')!.blockId, originalText: 'count: 3 delay: 5', proposedText: 'attempts: 3 delay: 5' });
    if (r.ok) expect(r.storage).toContain('\n  delay: 5');
    else expect(r.error).toBe('unsupported_span');
  });

  it('a span that keeps its line break is applied', () => {
    const body = 'retry:\n  count: 3\n  delay: 5';
    const s = page(CODE_MACRO(body));
    const id = extractBlocks(s).find((b) => b.kind === 'code')!.blockId;
    const r = applyBlockEdit(s, { blockId: id, originalText: 'count: 3\n  delay: 5', proposedText: 'attempts: 3\n  delay: 5' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.storage).toContain('retry:\n  attempts: 3\n  delay: 5');
  });

  it('a rename in a sentence with two <code> mentions renames both and keeps both code tags', () => {
    const s = page('<p>Run <code>scripts/rollback.sh</code>, or <code>scripts/rollback.sh --dry-run</code> first.</p>');
    const r = editFirst(s, 'Run scripts/rollback-v2.sh, or scripts/rollback-v2.sh --dry-run first.');
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.storage).toContain('<p>Run <code>scripts/rollback-v2.sh</code>, or <code>scripts/rollback-v2.sh --dry-run</code> first.</p>');
  });

  it('the demo rename quick fix still edits the paragraph and the code block', () => {
    const s = page(`<p>Run <code>./scripts/rollback.sh</code> to roll back.</p>${CODE_MACRO('./scripts/rollback.sh --timeout $ROLLBACK_TIMEOUT')}`);
    const fixes = renameQuickFixes(s, [{ eventId: 'e1', ref: 'nano-soft-dev/payments-api#482', files: [{ path: 'scripts/rollback-v2.sh', status: 'renamed', oldPath: 'scripts/rollback.sh' }] }]);
    expect(fixes.length).toBe(1);
    expect(fixes[0]!.blocks.length).toBe(2);
  });
});

describe('a stale draft never lands on a different block (finding 5)', () => {
  it('a span draft whose block no longer holds the span is not_found, even if a neighbour does', () => {
    const before = page('<p>Intro.</p><p>Run --count 3 to retry.</p><p>Legacy: --count 3 was the old default.</p>');
    const b2 = extractBlocks(before).find((b) => b.mapped.text.startsWith('Run'))!;
    // Someone already fixed b2 by hand.
    const after = before.replace('Run --count 3 to retry.', 'Run --attempts 3 to retry.');
    const r = applyBlockEdit(after, { blockId: b2.blockId, originalText: '--count 3', proposedText: '--attempts 3' });
    expect(r).toEqual({ ok: false, error: 'not_found' });
    expect(after).toContain('Legacy: --count 3 was the old default.');
  });

  it('a whole-block draft still follows its block when IDs shift (unchanged behaviour)', () => {
    const before = page('<p>Intro.</p><p>Run --count 3 to retry.</p>');
    const id = extractBlocks(before).find((b) => b.mapped.text.startsWith('Run'))!.blockId;
    const moved = before.replace('<p>Intro.</p>', '<p>Intro.</p><p>New note.</p>');
    const r = applyBlockEdit(moved, { blockId: id, originalText: 'Run --count 3 to retry.', proposedText: 'Run --attempts 3 to retry.' });
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.storage).toContain('<p>Run --attempts 3 to retry.</p>');
  });
});
