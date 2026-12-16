// Fresh-install race (clean-site test of production, 2026-12-16): installing into Confluence and Jira
// sends two `installed` events, so two migration consumers and the first resolver run the same
// ALTER TABLE at once. Forge SQL reported the loser as MigrationExecutionError with an "Unknown SQL
// execution error" cause, which the old retry (duplicate column only) did not catch, and the first
// badge click showed "Couldn't load the drift for this page".
import { beforeEach, describe, expect, it, vi } from 'vitest';

const runner = vi.hoisted(() => {
  const r = { run: vi.fn(), enqueue: vi.fn() };
  r.enqueue.mockImplementation(() => r);
  return r;
});

vi.mock('@forge/sql', () => ({ sql: { prepare: vi.fn() }, migrationRunner: runner }));
vi.mock('@forge/kvs', () => ({ kvs: { get: vi.fn(async () => undefined), set: vi.fn(async () => undefined) } }));

import { applyMigrationsTolerant, isRetryableMigrationError } from '../src/lib/db';

/** The error shape seen in the production logs. */
function liveError(): Error {
  const cause = Object.assign(new Error('Unknown SQL execution error'), { name: 'ForgeSQLAPIError', code: 'SQL_EXECUTION_ERROR' });
  return Object.assign(new Error('Failed to execute migration with name v007_drift_event_closed_by'), {
    name: 'MigrationExecutionError',
    migrationName: 'v007_drift_event_closed_by',
    cause,
  });
}

describe('migrations on a fresh install', () => {
  beforeEach(() => {
    runner.run.mockReset();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
  });

  it('treats the live MigrationExecutionError as a concurrent run', () => {
    expect(isRetryableMigrationError(liveError())).toBe(true);
    expect(isRetryableMigrationError(new Error("Duplicate column name 'closed_by'"))).toBe(true);
    expect(isRetryableMigrationError(new Error('fetch failed'))).toBe(false);
  });

  it('retries and succeeds once the other run has recorded the migration', async () => {
    runner.run.mockRejectedValueOnce(liveError()).mockRejectedValueOnce(liveError()).mockResolvedValueOnce(['v015_drift_event_follow_up']);
    await expect(applyMigrationsTolerant(5, 1)).resolves.toEqual(['v015_drift_event_follow_up']);
    expect(runner.run).toHaveBeenCalledTimes(3);
  });

  it('gives up after the last attempt, so a broken DDL still surfaces', async () => {
    runner.run.mockRejectedValue(liveError());
    await expect(applyMigrationsTolerant(3, 1)).rejects.toThrow('v007_drift_event_closed_by');
    expect(runner.run).toHaveBeenCalledTimes(3);
  });

  it('does not retry unrelated errors', async () => {
    runner.run.mockRejectedValue(new Error('fetch failed'));
    await expect(applyMigrationsTolerant(5, 1)).rejects.toThrow('fetch failed');
    expect(runner.run).toHaveBeenCalledTimes(1);
  });
});
