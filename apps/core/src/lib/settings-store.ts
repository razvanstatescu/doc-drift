// Admin settings and the relay secret in Forge KVS (`@forge/kvs`). The secret lives in the
// encrypted secret store; only a short fingerprint is kept in plain storage, for display.
import { createHash, randomBytes } from 'node:crypto';
import { kvs } from '@forge/kvs';
import { DEFAULT_IGNORE_GLOBS } from '@dds/matcher';
import { normalizeSettings, type AppSettings } from './ingest-rules';

const SETTINGS_KEY = 'settings';
/** The default ignore globs offered when the settings were last saved (see `withNewDefaults`). */
const OFFERED_DEFAULTS_KEY = 'settings-offered-defaults';

/**
 * The defaults before 2026-12: what every install that saved settings until then was offered. A
 * stored settings record without an offered list was saved against these.
 */
export const LEGACY_DEFAULT_IGNORE_GLOBS: readonly string[] = [
  '**/*.test.*',
  '**/__tests__/**',
  '**/*.lock',
  'package-lock.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  '**/*.snap',
  '**/dist/**',
  '**/*.md',
];

/**
 * Stored settings keep their ignore globs, so a default added later never reached sites that had
 * saved settings. Add each default that was not offered at the last save, once. A default the admin
 * removed was offered, so it stays removed.
 */
export function withNewDefaults(settings: AppSettings, offered: readonly string[] | undefined, defaults: readonly string[] = DEFAULT_IGNORE_GLOBS): AppSettings {
  const seen = offered ?? LEGACY_DEFAULT_IGNORE_GLOBS;
  const missing = defaults.filter((g) => !seen.includes(g) && !settings.ignoreGlobs.includes(g));
  return missing.length === 0 ? settings : { ...settings, ignoreGlobs: [...settings.ignoreGlobs, ...missing] };
}
const SECRET_KEY = 'relay-secret';
const SECRET_META_KEY = 'relay-secret-meta';
const PING_KEY = 'relay-ping';
const LOCATION_KEY = 'settings-location';

export interface SecretMeta {
  fingerprint: string;
  createdAt: string;
  createdBy: string | null;
}

/** Stored settings, normalized: defaults filled in, legacy `notifyDelaySeconds` mapped to minutes. */
export async function getSettings(): Promise<AppSettings> {
  const stored = (await kvs.get<unknown>(SETTINGS_KEY)) ?? undefined;
  const settings = normalizeSettings(stored);
  // Never saved: the normalised defaults already hold every current default.
  if (stored === undefined) return settings;
  const offered = (await kvs.get<string[]>(OFFERED_DEFAULTS_KEY)) ?? undefined;
  return withNewDefaults(settings, Array.isArray(offered) ? offered : undefined);
}

export async function saveSettings(settings: AppSettings): Promise<void> {
  await kvs.set(SETTINGS_KEY, settings);
  await kvs.set(OFFERED_DEFAULTS_KEY, [...DEFAULT_IGNORE_GLOBS]);
}

export async function getRelaySecret(): Promise<string | undefined> {
  return (await kvs.getSecret<string>(SECRET_KEY)) ?? undefined;
}

export async function getSecretMeta(): Promise<SecretMeta | undefined> {
  return (await kvs.get<SecretMeta>(SECRET_META_KEY)) ?? undefined;
}

/** First 8 hex characters of the SHA-256 of the secret. Lets an admin match the relay's copy without showing it. */
export function fingerprint(secret: string): string {
  return createHash('sha256').update(secret).digest('hex').slice(0, 8);
}

/** Generates and stores a new relay secret. The caller shows it once; it is never returned again. */
export async function rotateRelaySecret(createdBy: string | null): Promise<{ secret: string; meta: SecretMeta }> {
  const secret = `dds_${randomBytes(32).toString('base64url')}`;
  const meta: SecretMeta = { fingerprint: fingerprint(secret), createdAt: new Date().toISOString(), createdBy };
  await kvs.setSecret(SECRET_KEY, secret);
  await kvs.set(SECRET_META_KEY, meta);
  return { secret, meta };
}

/** The last signed ping from the relay ("Send test ping"), shown as the connection status. */
export interface RelayPing {
  workspaceUuid: string;
  sentAt: string;
  receivedAt: string;
}

export async function recordRelayPing(workspaceUuid: string, sentAt: string): Promise<RelayPing> {
  const ping: RelayPing = { workspaceUuid, sentAt, receivedAt: new Date().toISOString() };
  await kvs.set(PING_KEY, ping);
  return ping;
}

export async function getRelayPing(): Promise<RelayPing | undefined> {
  return (await kvs.get<RelayPing>(PING_KEY)) ?? undefined;
}

/**
 * The settings page URL, saved when an administrator opens it (`location` from the module context), so
 * the review panel can link "Watch this space" to it. Only an https URL on an Atlassian site is kept.
 */
export async function saveSettingsLocation(location: unknown): Promise<string | undefined> {
  if (typeof location !== 'string' || location.length > 2000) return undefined;
  let url: URL;
  try {
    url = new URL(location);
  } catch {
    return undefined;
  }
  if (url.protocol !== 'https:' || !/\.(atlassian\.net|jira\.com|atlassian\.com)$/.test(url.hostname)) return undefined;
  const clean = `${url.origin}${url.pathname}${url.search}`;
  if ((await kvs.get<string>(LOCATION_KEY)) !== clean) await kvs.set(LOCATION_KEY, clean);
  return clean;
}

export async function getSettingsLocation(): Promise<string | undefined> {
  return (await kvs.get<string>(LOCATION_KEY)) ?? undefined;
}
