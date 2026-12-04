// Global settings (F13; a plain confluence:globalSettings page). Setup comes first (UX-5): a
// "Get started" checklist (connect the relay, anchor pages, try the demo replay), the Bitbucket relay
// connection (ingest URL, secret, status) and the coding-agent instructions (R-3). Tuning follows:
// detection, watched spaces, escalation and notifications, Jira. UI Kit components only; copy follows
// brand/voice-and-copy.md.
import React, { useEffect, useState } from 'react';
import ForgeReconciler, {
  Box,
  Button,
  ButtonGroup,
  Code,
  CodeBlock,
  ErrorMessage,
  Heading,
  HelperMessage,
  Inline,
  Label,
  LoadingButton,
  Lozenge,
  RadioGroup,
  SectionMessage,
  SectionMessageAction,
  Select,
  Spinner,
  Stack,
  Text,
  TextArea,
  Textfield,
  Toggle,
  ValidMessage,
  useProductContext,
  xcss,
} from '@forge/react';
import { invoke } from '@forge/bridge';
import { AGENT_INSTRUCTION, COPY, MCP_ADD_COMMAND, MCP_URL } from '../shared/copy';

const SENSITIVITY = [
  { name: 'sensitivity', value: 'strict', label: 'Strict: flag at a score of 0.4. More flags, some noise.' },
  { name: 'sensitivity', value: 'balanced', label: 'Balanced: flag at 0.5. The default.' },
  { name: 'sensitivity', value: 'quiet', label: 'Quiet: flag at 0.65. Only strong matches.' },
];

const SPACE_MODES = [
  { name: 'spaceMode', value: 'all', label: 'All spaces' },
  { name: 'spaceMode', value: 'selected', label: 'Selected spaces only' },
];

const sectionStyle = xcss({
  borderColor: 'color.border',
  borderStyle: 'solid',
  borderWidth: 'border.width',
  borderRadius: 'radius.medium',
  padding: 'space.200',
});

function Section({ title, children }) {
  return (
    <Box xcss={sectionStyle}>
      <Stack space="space.150">
        <Heading size="small" as="h2">
          {title}
        </Heading>
        {children}
      </Stack>
    </Box>
  );
}

/** One numbered setup step, with a Done lozenge once the app can tell it happened. */
function Step({ n, title, done, children }) {
  return (
    <Stack space="space.075">
      <Inline space="space.100" alignBlock="center">
        <Heading size="xsmall" as="h3">{`${n}. ${title}`}</Heading>
        {done ? <Lozenge appearance="success">{COPY.stepDone}</Lozenge> : null}
      </Inline>
      {children}
    </Stack>
  );
}

/** A notice shown where its action is (UX-8), not at the top of a long page. */
function Notice({ notice, at }) {
  if (!notice || (notice.at || 'top') !== at) return null;
  return (
    <SectionMessage appearance={notice.appearance} title={notice.title}>
      {notice.body ? <Text>{notice.body}</Text> : null}
    </SectionMessage>
  );
}

function Field({ children }) {
  return <Stack space="space.050">{children}</Stack>;
}

const dateTime = (iso) =>
  iso ? new Date(String(iso).includes('T') ? iso : `${String(iso).replace(' ', 'T')}Z`).toLocaleString(undefined, { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' }) : '';

const plural = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

/** Error titles per action, so a failure names what did not happen. */
const FAILED_TITLE = {
  save: "Couldn't save the settings.",
  secret: "Couldn't change the relay secret.",
  replay: "Couldn't replay the demo pull request.",
};

/** Form state from stored settings. Text inputs keep strings until save. */
function toForm(s) {
  return {
    sensitivity: s.sensitivity,
    ignoreGlobs: s.ignoreGlobs.join('\n'),
    spaceMode: s.spaceMode,
    spaceKeys: s.spaceKeys,
    escalationDays: String(s.escalationDays),
    notifyEnabled: s.notifyEnabled,
    notifyDebounceMinutes: String(s.notifyDebounceMinutes),
    ignoreNonDefaultBranches: s.ignoreNonDefaultBranches,
    jiraEnabled: s.jiraEnabled,
  };
}

/** Inline checks before save; the resolver validates again and returns every bad field. */
function localErrors(f, limits) {
  const e = {};
  const whole = (v) => /^\d+$/.test(String(v).trim());
  if (!whole(f.escalationDays) || +f.escalationDays < 1 || +f.escalationDays > limits.maxEscalationDays) {
    e.escalationDays = `Enter a whole number of days from 1 to ${limits.maxEscalationDays}.`;
  }
  if (!whole(f.notifyDebounceMinutes) || +f.notifyDebounceMinutes > limits.maxNotifyDebounceMinutes) {
    e.notifyDebounceMinutes = `Enter a whole number of minutes from 0 to ${limits.maxNotifyDebounceMinutes}.`;
  }
  if (f.spaceMode === 'selected' && f.spaceKeys.length === 0) e.spaceKeys = 'Pick at least 1 space, or watch all spaces.';
  const globs = f.ignoreGlobs.split('\n').map((g) => g.trim()).filter(Boolean);
  if (globs.length > limits.maxIgnoreGlobs) e.ignoreGlobs = `Use at most ${limits.maxIgnoreGlobs} ignore globs. You have ${globs.length}.`;
  else if (globs.some((g) => /\s/.test(g))) e.ignoreGlobs = 'Globs cannot contain spaces. Put each glob on its own line.';
  return e;
}

const App = () => {
  const context = useProductContext();
  const [data, setData] = useState(null);
  const [form, setForm] = useState(null);
  const [errors, setErrors] = useState({});
  const [saved, setSaved] = useState(false);
  const [newSecret, setNewSecret] = useState(null);
  const [busy, setBusy] = useState('');
  const [notice, setNotice] = useState(null);
  const [loadKey, setLoadKey] = useState(0);
  const [demoDone, setDemoDone] = useState(false);

  useEffect(() => {
    if (context === undefined) return; // wait for the context so the settings location is saved
    setData(null);
    invoke('load', { location: context?.extension?.location ?? null })
      .then((res) => {
        // UI Kit's reconciler does not batch state updates in a promise callback: each setter
        // renders on its own. Set the form first, and guard below, so no render sees data without a form.
        if (res.ok) setForm(toForm(res.settings));
        setData(res);
      })
      .catch((e) => setData({ ok: false, message: String(e?.message || e) }));
  }, [context === undefined, loadKey]);

  if (!data || (data.ok && !form)) return <Spinner size="medium" label="Loading settings" />;
  if (!data.ok) {
    // Only a refusal is about rights. A timeout or a crash gets its own title and a way to retry.
    if (data.error === 'forbidden') {
      return (
        <SectionMessage appearance="information" title="Settings are for Confluence administrators">
          <Text>{data.message}</Text>
        </SectionMessage>
      );
    }
    return (
      <SectionMessage
        appearance="warning"
        title="Couldn't load the settings."
        actions={[
          <SectionMessageAction key="retry" onClick={() => setLoadKey((k) => k + 1)}>
            Try again
          </SectionMessageAction>,
        ]}
      >
        <Text>{data.message || 'Try again in a moment.'}</Text>
      </SectionMessage>
    );
  }

  const set = (key, value) => {
    setForm((f) => ({ ...f, [key]: value }));
    setSaved(false);
    setErrors((e) => ({ ...e, [key]: undefined }));
  };

  const run = async (name, fn, at = 'top') => {
    setBusy(name);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      setNotice({ at, appearance: 'error', title: FAILED_TITLE[name] || "That didn't go through. Try again.", body: String(e?.message || e) });
    } finally {
      setBusy('');
    }
  };

  const save = () =>
    run('save', async () => {
      const local = localErrors(form, data.limits);
      if (Object.keys(local).length > 0) {
        setErrors(local);
        setSaved(false);
        return;
      }
      const res = await invoke('saveSettings', {
        ...form,
        escalationDays: Number(form.escalationDays),
        notifyDebounceMinutes: Number(form.notifyDebounceMinutes),
      });
      if (!res.ok) {
        setErrors(res.fieldErrors ?? {});
        setSaved(false);
        if (!res.fieldErrors) setNotice({ at: 'save', appearance: 'error', title: res.message || "Couldn't save the settings.", body: '' });
        return;
      }
      setForm(toForm(res.settings));
      setData((d) => ({ ...d, settings: res.settings }));
      setErrors({});
      setSaved(true);
    }, 'save');

  const rotate = () =>
    run('secret', async () => {
      const res = await invoke('rotateSecret');
      if (!res.ok) return setNotice({ at: 'relay', appearance: 'error', title: res.message, body: '' });
      setNewSecret(res.secret);
      setData((d) => ({ ...d, secret: res.meta }));
    }, 'relay');

  const replay = () =>
    run('replay', async () => {
      const res = await invoke('replayDemo');
      if (!res.ok) return setNotice({ at: 'demo', appearance: 'error', title: res.message || `Couldn't replay PR #${data.demoPrId}.`, body: '' });
      if (res.anchoredPages === 0) {
        return setNotice({
          at: 'demo',
          appearance: 'warning',
          title: `Replayed PR #${data.demoPrId}, but no page is anchored to its files yet.`,
          body: 'Anchor a page to repository payments-api, path scripts/rollback.sh, then replay again.',
        });
      }
      setDemoDone(true);
      setNotice({
        at: 'demo',
        appearance: 'success',
        title: `Replayed PR #${data.demoPrId}.`,
        body:
          typeof res.anchoredPages === 'number'
            ? `${plural(res.anchoredPages, 'page')} anchored to its files ${res.anchoredPages === 1 ? 'updates' : 'update'} within a minute. Reload a page to see its badge.`
            : 'Pages anchored to scripts/rollback.sh or deploy/helm/values.yaml in payments-api update within a minute. Reload a page to see its badge.',
      });
    }, 'demo');

  const spaceOptions = data.spaces.map((s) => ({ label: `${s.name} (${s.key})`, value: s.key }));
  // Keep saved keys that the listing did not return (archived or not visible), so they are not lost.
  for (const key of form.spaceKeys) if (!spaceOptions.some((o) => o.value === key)) spaceOptions.push({ label: key, value: key });
  const selectedSpaces = spaceOptions.filter((o) => form.spaceKeys.includes(o.value));
  const conn = data.connection;
  const connected = Boolean(conn.lastPingAt || conn.lastRecord);
  // The ping carries only the workspace UUID; the repositories seen name the workspace.
  const workspaceName = [...new Set((conn.repos || []).map((r) => String(r.repo || '').split('/')[0]).filter(Boolean))].join(', ');
  // Optional from the resolver; without it, step 2 never shows Done.
  const anchoredPages = Number(data.anchoredPages ?? data.stats?.anchoredPages ?? 0) || 0;
  const errorCount = Object.values(errors).filter(Boolean).length;

  return (
    <Stack space="space.300">
      <Text>
        Doc Drift anchors Confluence pages to code and Jira work, flags them Possibly stale when those change, and tells agents which pages
        to trust. These settings apply to the next change it receives.
      </Text>

      <Section title={COPY.getStarted}>
        <Step n={1} title="Connect the Bitbucket relay" done={connected}>
          <Text>
            {connected
              ? 'The relay is sending merged pull requests. Details are under Bitbucket relay below.'
              : 'Install the Doc Drift relay in your Bitbucket workspace. Paste the ingest URL and a secret from Bitbucket relay below into its settings, then send a test ping.'}
          </Text>
        </Step>
        <Step n={2} title="Anchor pages" done={anchoredPages > 0}>
          <Text>
            Open a page and click its Doc Drift badge to link it to the code paths and Jira issues it describes. To anchor many pages at once, open a
            space's Drift dashboard and use Anchor this space.
          </Text>
        </Step>
        <Step n={3} title="Try the demo replay" done={demoDone}>
          <Text>
            Replays seeded PR #{data.demoPrId} from <Code>payments-api</Code>: <Code>scripts/rollback.sh</Code> renamed to <Code>scripts/rollback-v2.sh</Code>,
            and <Code>ROLLBACK_TIMEOUT</Code> renamed to <Code>ROLLBACK_TIMEOUT_SECS</Code>. It runs through the same path as the relay, with no Bitbucket
            needed.
          </Text>
          <Text>
            First publish a page that mentions <Code>scripts/rollback.sh</Code>, click its Doc Drift badge and add the anchor: repository{' '}
            <Code>payments-api</Code>, path <Code>scripts/rollback.sh</Code>. Then replay. The page turns Possibly stale within a minute.
          </Text>
          <ButtonGroup>
            <LoadingButton isLoading={busy === 'replay'} onClick={replay}>
              {`Replay seeded PR #${data.demoPrId}`}
            </LoadingButton>
          </ButtonGroup>
          <Notice notice={notice} at="demo" />
        </Step>
      </Section>

      <Section title="Bitbucket relay">
        <Inline space="space.100" alignBlock="center">
          <Lozenge appearance={connected ? 'success' : 'default'}>{connected ? 'Connected' : 'Not connected'}</Lozenge>
          {workspaceName || conn.workspaceUuid ? (
            <Text>
              Workspace <Code>{workspaceName || conn.workspaceUuid}</Code>
            </Text>
          ) : null}
        </Inline>
        <Stack space="space.050">
          <Text>{conn.lastPingAt ? `Last test ping: ${dateTime(conn.lastPingAt)}` : 'No test ping yet. Use Send test ping in the relay settings.'}</Text>
          <Text>
            {conn.lastRecord
              ? `Last change: ${conn.lastRecord.repo ?? 'unknown repo'}${conn.lastRecord.prId ? ` PR #${conn.lastRecord.prId}` : ''}, ${dateTime(conn.lastRecord.receivedAt)}. ${plural(conn.records30d, 'change')} in the last 30 days.`
              : 'No merged pull requests received yet.'}
          </Text>
          {conn.repos.length > 0 ? (
            <Text>{`Repositories seen: ${conn.repos.map((r) => r.repo).join(', ')}`}</Text>
          ) : null}
        </Stack>
        <Text>Install the Doc Drift relay in your Bitbucket workspace, then paste this URL and the secret into its settings.</Text>
        <Heading size="xxsmall" as="h3">Ingest URL</Heading>
        <CodeBlock text={String(data.ingestUrl || '')} language="text" shouldWrapLongLines />
        <Heading size="xxsmall" as="h3">Relay secret</Heading>
        {data.secret ? (
          <Text>
            Set on {new Date(data.secret.createdAt).toLocaleDateString(undefined, { year: 'numeric', month: 'short', day: 'numeric' })}. Fingerprint{' '}
            <Code>{data.secret.fingerprint}</Code>
          </Text>
        ) : (
          <Text>No secret yet. The ingest URL rejects every request until you generate one.</Text>
        )}
        {newSecret ? (
          <SectionMessage appearance="warning" title="Copy this secret now. It is shown only once.">
            <CodeBlock text={String(newSecret)} language="text" shouldWrapLongLines />
          </SectionMessage>
        ) : null}
        <ButtonGroup>
          <LoadingButton isLoading={busy === 'secret'} onClick={rotate}>
            {data.secret ? 'Rotate secret' : 'Generate secret'}
          </LoadingButton>
        </ButtonGroup>
        {data.secret ? <HelperMessage>Rotating stops the old secret at once. Update the relay right after.</HelperMessage> : null}
        <Notice notice={notice} at="relay" />
      </Section>


      <Section title={COPY.forCodingAgents}>
        <Text>
          Paste this into CLAUDE.md or AGENTS.md. Coding agents then check a page before they rely on it, and trust the code when the two disagree.
        </Text>
        <CodeBlock text={AGENT_INSTRUCTION} language="text" shouldWrapLongLines />
        <Heading size="xxsmall" as="h3">MCP server URL</Heading>
        <CodeBlock text={MCP_URL} language="text" shouldWrapLongLines />
        <Heading size="xxsmall" as="h3">Add it to Claude Code</Heading>
        <CodeBlock text={MCP_ADD_COMMAND} language="bash" shouldWrapLongLines />
        <Heading size="xxsmall" as="h3">Before the first call</Heading>
        <Text>
          1. An admin turns on the tools: Atlassian Administration › Apps › Sites › this site › Connected apps › Doc Drift › View app details › Tools ›
          Expose tools to MCP-compatible apps.
        </Text>
        <Text>2. Each person opens a page, clicks the Doc Drift badge once and allows access.</Text>
        <Text>
          3. In Claude Code, run <Code>/mcp</Code> and sign in, picking this site.
        </Text>
        <HelperMessage>Agents read as the signed-in person, so they only see pages that person can view.</HelperMessage>
      </Section>

      <Notice notice={notice} at="top" />

      <Section title="Detection">
        <Field>
          <Label id="sensitivity-label" labelFor="sensitivity">Sensitivity</Label>
          <RadioGroup name="sensitivity" aria-labelledby="sensitivity-label" options={SENSITIVITY} value={form.sensitivity} onChange={(e) => set('sensitivity', e.target.value)} />
          <HelperMessage>How strongly a change must match a page's anchors before the page is flagged.</HelperMessage>
          {errors.sensitivity ? <ErrorMessage>{errors.sensitivity}</ErrorMessage> : null}
        </Field>
        <Field>
          <Label labelFor="ignore-globs">Ignore globs, one per line</Label>
          <TextArea
            id="ignore-globs"
            value={form.ignoreGlobs}
            onChange={(e) => set('ignoreGlobs', e.target.value)}
            resize="vertical"
            isMonospaced
            isInvalid={!!errors.ignoreGlobs}
          />
          {errors.ignoreGlobs ? (
            <ErrorMessage>{errors.ignoreGlobs}</ErrorMessage>
          ) : (
            <HelperMessage>Changes to matching files never flag a page. A glob without a slash matches a file name at any depth.</HelperMessage>
          )}
          <ButtonGroup>
            <Button appearance="subtle" onClick={() => set('ignoreGlobs', data.defaults.ignoreGlobs.join('\n'))}>
              Reset to defaults
            </Button>
          </ButtonGroup>
        </Field>
        <Field>
          <Inline space="space.100" alignBlock="center">
            <Toggle id="branch-filter" isChecked={form.ignoreNonDefaultBranches} onChange={() => set('ignoreNonDefaultBranches', !form.ignoreNonDefaultBranches)} />
            <Label labelFor="branch-filter">Only count merges into the main branch</Label>
          </Inline>
          <HelperMessage>Merges into release or feature branches never flag a page. The relay sends main-branch merges only.</HelperMessage>
        </Field>
      </Section>

      <Section title="Spaces">
        <Field>
          <Label id="space-mode-label" labelFor="space-mode">Watch pages in</Label>
          <RadioGroup name="spaceMode" aria-labelledby="space-mode-label" options={SPACE_MODES} value={form.spaceMode} onChange={(e) => set('spaceMode', e.target.value)} />
          {errors.spaceMode ? <ErrorMessage>{errors.spaceMode}</ErrorMessage> : null}
        </Field>
        {form.spaceMode === 'selected' ? (
          <Field>
            <Label labelFor="space-keys">Spaces to watch</Label>
            <Select
              inputId="space-keys"
              isMulti
              isSearchable
              options={spaceOptions}
              value={selectedSpaces}
              placeholder="Pick spaces"
              isInvalid={!!errors.spaceKeys}
              onChange={(v) => set('spaceKeys', (v ?? []).map((o) => o.value))}
            />
            {errors.spaceKeys ? (
              <ErrorMessage>{errors.spaceKeys}</ErrorMessage>
            ) : (
              <HelperMessage>Pages in other spaces keep their anchors, but new changes don't flag them.</HelperMessage>
            )}
            {data.spacesTruncated ? <HelperMessage>Showing the first 1000 spaces.</HelperMessage> : null}
          </Field>
        ) : (
          <HelperMessage>Every space is watched. Pick selected spaces to roll out space by space.</HelperMessage>
        )}
      </Section>

      <Section title="Escalation and notifications">
        <Field>
          <Label labelFor="escalation-days">Days before Possibly stale becomes Stale</Label>
          <Textfield
            id="escalation-days"
            type="number"
            min={1}
            max={data.limits.maxEscalationDays}
            width={120}
            value={form.escalationDays}
            isInvalid={!!errors.escalationDays}
            onChange={(e) => set('escalationDays', e.target.value)}
          />
          {errors.escalationDays ? (
            <ErrorMessage>{errors.escalationDays}</ErrorMessage>
          ) : (
            <HelperMessage>{`1 to ${data.limits.maxEscalationDays} days. 3 or more open changes also mark a page Stale.`}</HelperMessage>
          )}
        </Field>
        <Field>
          <Inline space="space.100" alignBlock="center">
            <Toggle id="notify-enabled" isChecked={form.notifyEnabled} onChange={() => set('notifyEnabled', !form.notifyEnabled)} />
            <Label labelFor="notify-enabled">Comment on flagged pages and mention the owner</Label>
          </Inline>
          <HelperMessage>At most 1 comment per page per day. Later changes that day are added to the same comment.</HelperMessage>
        </Field>
        {form.notifyEnabled ? (
          <Field>
            <Label labelFor="notify-debounce">Wait before commenting, in minutes</Label>
            <Textfield
              id="notify-debounce"
              type="number"
              min={0}
              max={data.limits.maxNotifyDebounceMinutes}
              width={120}
              value={form.notifyDebounceMinutes}
              isInvalid={!!errors.notifyDebounceMinutes}
              onChange={(e) => set('notifyDebounceMinutes', e.target.value)}
            />
            {errors.notifyDebounceMinutes ? (
              <ErrorMessage>{errors.notifyDebounceMinutes}</ErrorMessage>
            ) : (
              <HelperMessage>{`0 to ${data.limits.maxNotifyDebounceMinutes}. Changes in this window become 1 comment. Use 0 for demos.`}</HelperMessage>
            )}
          </Field>
        ) : null}
      </Section>

      <Section title="Jira">
        <Field>
          <Inline space="space.100" alignBlock="center">
            <Toggle id="jira-enabled" isChecked={form.jiraEnabled} onChange={() => set('jiraEnabled', !form.jiraEnabled)} />
            <Label labelFor="jira-enabled">Flag pages when an anchored Jira issue changes</Label>
          </Inline>
          <HelperMessage>Moves to Done or Won't Do, fix version, component, parent and description changes, and deletion count. Other status moves don't. Off: Jira is ignored.</HelperMessage>
        </Field>
      </Section>

      <Stack space="space.100">
        <Inline space="space.150" alignBlock="center">
          <LoadingButton appearance="primary" isLoading={busy === 'save'} onClick={save}>
            Save settings
          </LoadingButton>
          {saved ? <ValidMessage>Saved</ValidMessage> : null}
        </Inline>
        <Notice notice={notice} at="save" />
        {errorCount > 0 ? <ErrorMessage>{`${plural(errorCount, 'setting')} ${errorCount === 1 ? 'needs' : 'need'} a fix. Nothing was saved.`}</ErrorMessage> : null}
      </Stack>

    </Stack>
  );
};

ForgeReconciler.render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
