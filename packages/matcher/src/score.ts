import type { BitbucketChangeRecord, Binding, ChangeRecord, ChangedFile, JiraChangeRecord } from '@dds/shared';
import { ANCHOR_WEIGHTS, COSMETIC_FACTOR, IDENTIFIER_BOOST, JIRA_SCORES, MATCH_STRENGTH, SNIPPET_BOOST, resolveConfig, type MatcherConfig } from './config.js';
import { isCosmeticOnly } from './cosmetic.js';
import { parseUnifiedDiff, type FileDiff } from './diff.js';
import { isProseShaped, removedIdentifiers, type RemovedIdentifiers } from './identifiers.js';
import { jiraSignals } from './jira.js';
import type { PageIndex } from './page-index.js';
import { GlobCache, ignoreMatcher, normalizePath, pathMatchStrength, repoMatches } from './paths.js';
import * as reason from './reasons.js';
import { detectRevert } from './revert.js';
import { removedLineHashes } from './snippets.js';
import type { DriftEvent, MatchResult, RenameProposal } from './types.js';
import { effectiveWeight, jiraDampener, roundScore, severityFor } from './weights.js';

/** Page indexes by page ID. Pages missing from the map are scored on paths only (no boosts). */
export type PagesIndex = ReadonlyMap<string, PageIndex>;

interface FileMatch {
  file: ChangedFile;
  term: number;
  cosmetic: boolean;
}

/** Change-wide evidence computed once per change record. */
interface ChangeEvidence {
  identifiers: RemovedIdentifiers;
  lineHashes: ReadonlySet<string>;
  label: string;
}

function filePaths(file: ChangedFile): string[] {
  return file.oldPath === undefined ? [file.path] : [file.path, file.oldPath];
}

function shortRepo(repo: string | undefined): string {
  return repo?.split('/').at(-1) ?? '';
}

function anchorLabel(binding: Binding): string {
  if (binding.anchorType === 'jira') return binding.jiraKey ?? binding.id;
  if (binding.anchorType === 'repo') return `${shortRepo(binding.repo)} (whole repo)`;
  return `${shortRepo(binding.repo)}: ${binding.pattern ?? ''}`;
}

/**
 * Magnitude: 1 for removed or renamed files, else log-scaled line churn capped at 1. A modified file
 * with no line counts (a binary: a diagram, a PDF) counts as fully changed: the diffstat can't say how
 * much it moved, and a page anchored to it should hear about it.
 */
function magnitude(file: ChangedFile): number {
  if (file.status === 'removed' || file.status === 'renamed') return 1;
  if (file.status === 'modified' && file.linesAdded + file.linesRemoved === 0) return 1;
  return Math.min(1, Math.log10(1 + file.linesAdded + file.linesRemoved) / 2);
}

/** Minimum files a glob must lose (removed or renamed out of it) to count as its own removal. */
const GLOB_GONE_MIN_FILES = 3;

/** Scores every file against one binding and keeps the strongest (scores take the max, never a sum). */
function matchFiles(
  binding: Binding,
  files: readonly ChangedFile[],
  diffs: ReadonlyMap<string, FileDiff>,
  globs: GlobCache,
  config: MatcherConfig,
  assumeCosmetic: (file: ChangedFile) => boolean = () => false,
): { best: FileMatch; matched: ChangedFile[]; globGone: boolean } | undefined {
  const weight = effectiveWeight(binding, config.anchorWeights);
  // The dismiss dampener never hides a removed or renamed anchored file: that is not noise (review 2026-12-04).
  const baseWeight = binding.weight === 'critical' ? (config.anchorWeights ?? ANCHOR_WEIGHTS).critical : (config.anchorWeights ?? ANCHOR_WEIGHTS).normal;
  let best: FileMatch | undefined;
  const matched: ChangedFile[] = [];
  for (const file of files) {
    const strength = pathMatchStrength(binding, file, globs);
    if (strength === 0) continue;
    matched.push(file);
    const diff = diffs.get(file.path);
    const cosmetic = file.status === 'modified' && ((diff !== undefined && isCosmeticOnly(diff)) || assumeCosmetic(file));
    const gone = binding.anchorType === 'path' && (file.status === 'removed' || file.status === 'renamed');
    const term = (gone ? Math.max(weight, baseWeight) : weight) * strength * (0.5 + 0.5 * magnitude(file)) * (cosmetic ? COSMETIC_FACTOR : 1);
    if (!best || term > best.term) best = { file, term, cosmetic };
  }
  if (!best) return undefined;
  // A glob whose matched files all left it (removed, or renamed to a path the glob does not match)
  // lost what it watched: score it like an exact anchor's removal. One or two files under a broad glob
  // keep the glob strength.
  let globGone = false;
  if (binding.anchorType === 'glob' && binding.pattern && matched.length >= GLOB_GONE_MIN_FILES) {
    const isMatch = globs.get(binding.pattern);
    globGone = matched.every((f) => f.status === 'removed' || (f.status === 'renamed' && !isMatch(normalizePath(f.path))));
    if (globGone) best = { ...best, term: Math.max(best.term, Math.max(weight, baseWeight) * MATCH_STRENGTH.exact) };
  }
  return { best, matched, globGone };
}

function pageEvidence(page: PageIndex | undefined, evidence: ChangeEvidence, config: MatcherConfig): { identifiers: string[]; snippetLines: number } {
  if (!page) return { identifiers: [], snippetLines: 0 };
  const identifiers = [
    // Prose-shaped tokens (on-call, IMPORTANT, PagerDuty) count only when the page has them in code.
    ...[...evidence.identifiers.codeShaped].filter((t) => (isProseShaped(t) ? page.codeTokens.has(t) : page.tokens.has(t))),
    ...(config.plainWordIdentifiers ? [...evidence.identifiers.plain].filter((t) => page.codeTokens.has(t)) : []),
  ];
  const snippetLines = [...evidence.lineHashes].filter((h) => page.codeLineHashes.has(h)).length;
  return { identifiers, snippetLines };
}

function renameProposalFor(binding: Binding, files: readonly ChangedFile[]): RenameProposal | undefined {
  if (binding.anchorType !== 'path' || !binding.pattern) return undefined;
  const pattern = normalizePath(binding.pattern);
  const renamed = files.find((f) => f.status === 'renamed' && f.oldPath !== undefined && normalizePath(f.oldPath) === pattern);
  return renamed && { bindingId: binding.id, pageId: binding.pageId, from: pattern, to: normalizePath(renamed.path) };
}

function scoreBitbucket(
  change: BitbucketChangeRecord,
  bindings: readonly Binding[],
  pages: PagesIndex,
  config: MatcherConfig,
): MatchResult {
  if (config.ignoreNonDefaultBranches && change.defaultBranch && change.destinationBranch !== change.defaultBranch) {
    return { kind: 'skipped', reason: 'non_default_branch' };
  }
  const isIgnored = ignoreMatcher(config.ignoreGlobs);
  // An exactly anchored file is never dropped by an ignore glob: someone asked for it by name.
  const exact = new Set(
    bindings.filter((b) => b.anchorType === 'path' && b.pattern && repoMatches(b.repo, change)).map((b) => normalizePath(b.pattern!)),
  );
  const files = change.files.filter((f) => !filePaths(f).every(isIgnored) || filePaths(f).some((p) => exact.has(normalizePath(p))));
  if (files.length === 0) return { kind: 'skipped', reason: 'no_relevant_files' };

  const revert = config.scoreReverts ? undefined : detectRevert(change.title);
  if (revert) return { kind: 'revert', revert };

  const relevant = new Set(files.flatMap(filePaths));
  const diffs = change.hunks
    ? parseUnifiedDiff(change.hunks).filter((d) => relevant.has(d.path) || (d.oldPath !== undefined && relevant.has(d.oldPath)))
    : [];
  const diffByPath = new Map(diffs.map((d) => [d.path, d]));
  const deletedPaths = new Set(files.filter((f) => f.status === 'removed').map((f) => f.path));
  const evidence: ChangeEvidence = {
    identifiers: removedIdentifiers(diffs, deletedPaths),
    lineHashes: removedLineHashes(diffs),
    label: `PR #${change.prId}`,
  };
  const ref = `${change.workspace}/${change.repoSlug}#${change.prId}`;
  const globs = new GlobCache();
  // The relay cut the diff (budget or a very large PR). When every diff that did arrive is formatting
  // only (a formatter run), the files whose diff was cut are most likely formatting too: don't let
  // them alone alert. With any real change among the complete diffs, a cut file counts in full.
  const complete = diffs.filter((d) => d.complete);
  const formatterRun = change.hunksTruncated === true && complete.length >= 3 && complete.every((d) => isCosmeticOnly(d));
  const assumeCosmetic = (file: ChangedFile) => {
    if (!formatterRun) return false;
    const d = diffByPath.get(file.path);
    return d === undefined || !d.complete;
  };
  const events: DriftEvent[] = [];
  const renameProposals: RenameProposal[] = [];

  for (const binding of bindings) {
    if (!['path', 'glob', 'repo'].includes(binding.anchorType) || !repoMatches(binding.repo, change)) continue;
    const rename = renameProposalFor(binding, files);
    if (rename) renameProposals.push(rename);

    const match = matchFiles(binding, files, diffByPath, globs, config, assumeCosmetic);
    if (!match) continue;
    const { identifiers, snippetLines } = pageEvidence(pages.get(binding.pageId), evidence, config);
    const score = roundScore(
      match.best.term + (identifiers.length > 0 ? IDENTIFIER_BOOST : 0) + (snippetLines > 0 ? SNIPPET_BOOST : 0),
    );
    if (score < config.threshold) continue;

    const repoWide = binding.anchorType === 'repo';
    const reasons = [
      repoWide ? reason.repoWideReason(files.length, change.repoSlug) : reason.fileReason(match.best.file, match.best.cosmetic),
    ];
    if (!repoWide && match.matched.length > 1) reasons.push(reason.moreFilesReason(match.matched.length - 1));
    if (identifiers.length > 0) reasons.push(reason.identifierReason(identifiers, evidence.label));
    if (snippetLines > 0) reasons.push(reason.snippetReason(snippetLines, evidence.label));
    if (binding.dismissCount) reasons.push(reason.dampenerReason(binding.dismissCount, effectiveWeight(binding, config.anchorWeights)));
    if (change.filesTruncated) reasons.push(reason.truncatedReason(change.totalFiles, change.files.length));
    if (change.hunksTruncated && match.matched.some((f) => !diffByPath.get(f.path)?.complete)) reasons.push(reason.diffCutReason());
    if (match.globGone) reasons.push(reason.globGoneReason(match.matched.length, binding.pattern ?? ''));

    // An exact path anchor's file can be "gone"; a glob only when every file it matched left it (above):
    // a glob such as src/** outlives any one file in it (D26).
    const fileGone = (binding.anchorType === 'path' && match.matched.some((f) => f.status === 'removed' || f.status === 'renamed')) || match.globGone;
    events.push({
      pageId: binding.pageId,
      bindingId: binding.id,
      source: 'bitbucket',
      ref,
      dedupeKey: `${binding.id}|${ref}`,
      score,
      severity: severityFor(score, binding, fileGone),
      matchedAnchor: anchorLabel(binding),
      files: match.matched.map((f) => f.path),
      reasons,
      matchedIdentifiers: identifiers,
      matchedSnippetLines: snippetLines,
    });
  }
  return { kind: 'scored', events: onceBoostReasons(sortEvents(events), evidence.label), renameProposals };
}

/**
 * BUG-14: identifier and snippet evidence is change-wide, so every anchor of a page that the PR matched
 * repeated "Page mentions --retries, removed in PR #15". Scores are unchanged; the reasons are kept only
 * on the page's strongest event (events are sorted strongest first).
 */
function onceBoostReasons(events: DriftEvent[], label: string): DriftEvent[] {
  const seen = new Set<string>();
  const boost = (r: string) => r.startsWith('Page mentions ') || (r.includes("this page's code blocks") && r.endsWith(label));
  for (const e of events) {
    if (seen.has(e.pageId)) e.reasons = e.reasons.filter((r, i) => i === 0 || !boost(r));
    else seen.add(e.pageId);
  }
  return events;
}

function scoreJira(change: JiraChangeRecord, bindings: readonly Binding[], config: MatcherConfig): MatchResult {
  const signals = jiraSignals(change);
  const strongest = signals[0];
  const events: DriftEvent[] = [];
  for (const binding of bindings) {
    if (!strongest || binding.anchorType !== 'jira' || binding.jiraKey !== change.issueKey) continue;
    // Done or Won't Do is never noise: the dismiss dampener applies only to the softer signals.
    const dampener = strongest.score >= JIRA_SCORES.doneOrWontDo ? 1 : jiraDampener(binding);
    const score = roundScore(strongest.score * dampener);
    if (score < config.threshold) continue;
    const reasons = [...new Set(signals.map((s) => s.reason))];
    if (binding.dismissCount) reasons.push(reason.dampenerReason(binding.dismissCount, jiraDampener(binding)));
    events.push({
      pageId: binding.pageId,
      bindingId: binding.id,
      source: 'jira',
      ref: change.issueKey,
      dedupeKey: `${binding.id}|${change.issueKey}|${change.changelogId ?? ''}`,
      score,
      severity: severityFor(score, binding, false),
      matchedAnchor: anchorLabel(binding),
      files: [],
      reasons,
      matchedIdentifiers: [],
      matchedSnippetLines: 0,
    });
  }
  return { kind: 'scored', events: sortEvents(events), renameProposals: [] };
}

function sortEvents(events: DriftEvent[]): DriftEvent[] {
  return events.sort((a, b) => b.score - a.score || a.pageId.localeCompare(b.pageId) || a.bindingId.localeCompare(b.bindingId));
}

/**
 * Scores one change record against the bindings of the affected repo or issue.
 *
 * Deterministic, no network and no LLM. For Bitbucket changes the score per binding is
 * `weight × match × (0.5 + 0.5 × magnitude)` over the strongest matching file, plus 0.3 if the page
 * mentions an identifier the change removed and 0.4 if a page code block contains a removed line
 * (boosts only after a path match), capped at 1. Jira changes score by the rules in detection.md.
 *
 * @param change a validated change record (see `parseChangeRecord` in `@dds/shared`)
 * @param bindings candidate bindings; ones for other repos or issues are ignored
 * @param pagesIndex page indexes by page ID, from `indexPages`
 * @param config threshold, ignore globs and branch policy; defaults to Balanced
 * @returns drift events at or above the threshold, strongest first, plus rename proposals;
 *   or a revert to close the reverted PR's events; or the reason the change was skipped
 */
export function scoreChange(
  change: ChangeRecord,
  bindings: readonly Binding[],
  pagesIndex: PagesIndex,
  config: Partial<MatcherConfig> = {},
): MatchResult {
  const resolved = resolveConfig(config);
  return change.source === 'bitbucket'
    ? scoreBitbucket(change, bindings, pagesIndex, resolved)
    : scoreJira(change, bindings, resolved);
}
