// Recomputes a page's state from its bindings and open events, stores it, and writes the byline
// content property asApp. Deterministic and idempotent: running it twice gives the same result.
import api from '@forge/api';
import { kvs } from '@forge/kvs';
import { nextPageState } from '@dds/matcher';
import type { StoredPageState } from '@dds/shared';
import { BYLINE_PROPERTY_KEY, bylineValue, displayFiles, refLabel } from './copy';
import { getPageMeta, upsertPageProperty } from './confluence';
import { bindingsForPage, getPageState, openEventsForPage, upsertPageState } from './db';
import { fromSqlDate, severityRank } from './ingest-rules';
import { getSettings } from './settings-store';
import { verifiedContextFor } from './verified-context';

export interface RefreshResult {
  pageId: string;
  status: StoredPageState;
  previous: StoredPageState | null;
  openEventCount: number;
  maxSeverity: number;
  byline: { status: number; op: string };
}

export interface RefreshOptions {
  spaceKeyHint?: string | null;
  /**
   * When false, skip the SQL and byline writes if the state did not change (the hourly escalation run).
   * Default true: every refresh rewrites the byline.
   */
  writeIfUnchanged?: boolean;
}

export async function refreshPage(pageId: string, opts: RefreshOptions | string | null = {}): Promise<RefreshResult> {
  const options: RefreshOptions = typeof opts === 'string' || opts === null ? { spaceKeyHint: opts } : opts;
  const [bindings, openEvents, current, settings] = await Promise.all([
    bindingsForPage(pageId),
    openEventsForPage(pageId),
    getPageState(pageId),
    getSettings(),
  ]);
  const now = Date.now();
  const summaries = openEvents.map((e) => {
    const snoozedUntil = fromSqlDate(e.snoozedUntil);
    return {
      severity: e.severity,
      critical: e.critical,
      createdAt: fromSqlDate(e.createdAt) ?? now,
      ref: e.ref,
      ...(snoozedUntil !== undefined && { snoozedUntil }),
    };
  });
  const status = nextPageState({
    current: current?.status ?? 'unanchored',
    bindingCount: bindings.length,
    openEvents: summaries,
    now,
    escalationDays: settings.escalationDays,
  });
  const maxSeverity = Math.max(0, ...openEvents.map((e) => severityRank(e.severity)));
  const previous = current?.status ?? null;
  if (options.writeIfUnchanged === false && previous === status) {
    return { pageId, status, previous, openEventCount: openEvents.length, maxSeverity, byline: { status: 0, op: 'skipped' } };
  }

  const latest = openEvents[0];
  const lastSummary = latest ? `${refLabel(latest.ref, latest.source)}: ${latest.summary}` : null;
  const spaceKey = options.spaceKeyHint ?? current?.spaceKey ?? bindings.find((b) => b.spaceKey)?.spaceKey ?? null;
  // The page owner is the notifier's recipient and the dashboard's owner column. Fetched once.
  let ownerId = current?.ownerId ?? null;
  if (!ownerId && bindings.length > 0) {
    const meta = await getPageMeta(api.asApp(), pageId);
    ownerId = meta.ownerId ?? null;
  }

  await upsertPageState({ pageId, spaceKey, ownerId, status, openEventCount: openEvents.length, maxSeverity, lastSummary });

  // R-8: a Verified tooltip counts the changes since verification. A failed count keeps the old wording.
  let context: { changesSince: number; relevant: number } | null = null;
  if (status === 'verified' && current?.verifiedAt) {
    try {
      context = await verifiedContextFor(pageId, bindings, current.verifiedAt);
    } catch (e) {
      console.warn(`DDS_VERIFIED_CONTEXT_FAILED pageId=${pageId} ${String((e as Error)?.message ?? e).slice(0, 200)}`);
    }
  }
  const createdTimes = summaries.map((e) => e.createdAt);
  const allSnoozed = summaries.length > 0 && summaries.every((e) => e.snoozedUntil !== undefined && e.snoozedUntil > now);
  const value = bylineValue({
    state: status,
    anchorCount: bindings.length,
    ...(current?.verifiedAt ? { verifiedAt: fromSqlDate(current.verifiedAt) } : {}),
    openEventCount: new Set(openEvents.map((e) => e.ref)).size,
    ...(latest && {
      latest: {
        ref: latest.ref,
        source: latest.source,
        files: displayFiles(latest.matchedAnchor, latest.files),
        at: fromSqlDate(latest.createdAt) ?? now,
        summary: latest.summary,
      },
    }),
    ...(createdTimes.length > 0 && { oldestOpenAt: Math.min(...createdTimes) }),
    ...(allSnoozed && { snoozedUntil: Math.max(...summaries.map((e) => e.snoozedUntil ?? 0)) }),
    ...(context && { changesSince: context.changesSince, flaggedSince: context.relevant }),
    now,
  });
  const byline = await upsertPageProperty(api.asApp(), pageId, BYLINE_PROPERTY_KEY, value);
  if (byline.status >= 300) {
    console.warn(`DDS_BYLINE_WRITE_FAILED pageId=${pageId} status=${byline.status} op=${byline.op}`);
    // SQL already holds the new state; the badge would disagree with the agents until the next
    // transition. The hourly job rewrites the badges listed here.
    await markBylineRetry(pageId);
  }
  console.log(
    `DDS_PAGE_STATE ${JSON.stringify({ pageId, previous, status, openEventCount: openEvents.length, maxSeverity, title: value.title, tooltip: value.tooltip, bylineStatus: byline.status })}`,
  );
  return { pageId, status, previous, openEventCount: openEvents.length, maxSeverity, byline: { status: byline.status, op: byline.op } };
}


// ---------------------------------------------------------------------------
// Badge write retries
// ---------------------------------------------------------------------------
const BYLINE_RETRY_KEY = 'dds-byline-retry';
const MAX_BYLINE_RETRIES = 200;

/** Records a page whose badge write failed (best effort: a lost entry heals on the next change). */
export async function markBylineRetry(pageId: string): Promise<void> {
  try {
    const current = (await kvs.get<string[]>(BYLINE_RETRY_KEY)) ?? [];
    if (!current.includes(pageId)) await kvs.set(BYLINE_RETRY_KEY, [...current, pageId].slice(-MAX_BYLINE_RETRIES));
  } catch (e) {
    console.warn(`DDS_BYLINE_RETRY_MARK_FAILED pageId=${pageId} ${String((e as Error)?.message ?? e).slice(0, 200)}`);
  }
}

/** Pages whose badge still needs a rewrite. */
export async function bylineRetries(): Promise<string[]> {
  try {
    const v = await kvs.get<string[]>(BYLINE_RETRY_KEY);
    return Array.isArray(v) ? v.filter((x) => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

/** Drops pages whose badge was rewritten (or that no longer exist). */
export async function clearBylineRetries(done: string[]): Promise<void> {
  if (done.length === 0) return;
  try {
    const left = (await bylineRetries()).filter((id) => !done.includes(id));
    if (left.length === 0) await kvs.delete(BYLINE_RETRY_KEY);
    else await kvs.set(BYLINE_RETRY_KEY, left);
  } catch {
    // retried on the next run
  }
}
