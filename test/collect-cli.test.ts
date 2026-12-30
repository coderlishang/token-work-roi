import { pathToFileURL } from 'node:url';
import { createServer } from 'node:http';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import test from 'node:test';
import type { ProcessResult } from '../test-support/process.ts';
import { localDateFromTimestamp, streamJsonLines } from '../src/collectors/utils.ts';
import { collect } from '../src/collectors/claude-code.ts';
import { configuredClaudeRequestModel, resetClaudeRequestModelCache } from '../src/claude-settings.ts';
import { openDb } from '../src/db.ts';
import { calculateCost } from '../src/pricing.ts';

interface CollectSourceSummary {
  id: string;
  candidateFiles: number;
  usableTokenRecords: number;
  sessionRows: number;
  tokenEvents: number;
  eventTotalTokens: number;
  coverageRisk: string;
  reconciliation: {
    dailyVsEventDiffPct: number;
    sessionVsEventDiffPct: number;
  };
}

test('collect refuses to run without explicit dry-run or apply mode', async () => {
  const dir = tempDir();
  const dbPath = join(dir, 'usage.sqlite');
  try {
    const result = await runNode(['src/collect.ts', '--sources=claude', '--db', dbPath, '--json']);
    assert.notEqual(result.code, 0);
    assert.match(`${result.stdout}${result.stderr}`, /--dry-run or --apply/);
    assert.equal(existsSync(dbPath), false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('collect does not treat false boolean arguments as write confirmation', async () => {
  const result = await runNode(['src/collect.ts', '--apply', '--yes=false', '--json']);
  assert.notEqual(result.code, 0);
  assert.match(result.stderr, /requires --yes/);
});

test('collect apply rejects a second writer for the same SQLite database', async () => {
  const fixture = createCollectorFixture();
  const lockPath = `${fixture.dbPath}.collect.lock`;
  const owner = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1_000)'], {
    stdio: 'ignore',
    windowsHide: true
  });
  try {
    writeFileSync(lockPath, JSON.stringify({ pid: owner.pid, startedAt: new Date().toISOString() }));
    const result = await runNode([
      'src/collect.ts',
      '--sources=claude',
      '--db',
      fixture.dbPath,
      '--apply',
      '--yes',
      '--json'
    ], fixture.env);
    assert.notEqual(result.code, 0);
    assert.match(result.stderr, /already running for this SQLite database/);
    assert.equal(existsSync(lockPath), true);
  } finally {
    if (owner.exitCode == null) owner.kill('SIGKILL');
    cleanupFixture(fixture);
  }
});

test('collector dates always use China Standard Time', () => {
  assert.equal(localDateFromTimestamp('2026-06-17T15:59:59.999Z'), '2026-06-17');
  assert.equal(localDateFromTimestamp('2026-06-17T16:00:00.000Z'), '2026-06-18');
  const boundary = Date.parse('2026-06-17T16:00:00Z');
  assert.equal(localDateFromTimestamp(boundary), '2026-06-18');
  assert.equal(localDateFromTimestamp(boundary / 1000), '2026-06-18');
  assert.equal(localDateFromTimestamp('1990-07-01T15:30:00Z'), '1990-07-02');
  assert.equal(localDateFromTimestamp('invalid', null), null);
});

test('collect dry-run scans fixtures and does not write SQLite', async () => {
  const fixture = createCollectorFixture();
  try {
    const result = await runNode([
      'src/collect.ts',
      '--sources=claude,codex,cursor',
      '--db',
      fixture.dbPath,
      '--dry-run',
      '--json'
    ], fixture.env);
    assert.equal(result.code, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.mode, 'dry-run');
    assert.equal(summary.before, null);
    assert.equal(summary.after, null);
    assert.equal(existsSync(fixture.dbPath), false);

    const byId = new Map<string, CollectSourceSummary>(summary.sources.map((row: CollectSourceSummary) => [row.id, row]));
    assert.equal(byId.get('claude').candidateFiles, 2);
    assert.equal(byId.get('claude').usableTokenRecords, 3);
    assert.equal(byId.get('claude').sessionRows, 3);
    assert.equal(byId.get('claude').tokenEvents, 3);
    assert.equal(byId.get('claude').coverageRisk, 'trusted-event-level');
    assert.equal(byId.get('codex').candidateFiles, 1);
    assert.equal(byId.get('codex').usableTokenRecords, 2);
    assert.equal(byId.get('codex').eventTotalTokens, 150);
    assert.equal(byId.get('codex').coverageRisk, 'trusted-event-level');
    assert.equal(byId.get('cursor').candidateFiles, 1);
    assert.equal(byId.get('cursor').usableTokenRecords, 1);
    assert.ok(summary.totals.sessionRows >= 4);
    assert.ok(summary.totals.tokenEvents >= 4);
    assert.equal(summary.totals.dailyTotalTokens, summary.totals.sessionTotalTokens);
    assert.equal(summary.totals.sessionTotalTokens, summary.totals.eventTotalTokens);
  } finally {
    cleanupFixture(fixture);
  }
});

test('Codex reasoning is a subset of output and historical rows are repaired once', async () => {
  const fixture = createCollectorFixture();
  const command = ['src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'];
  try {
    let result = await runNode(command, fixture.env);
    assert.equal(result.code, 0, result.stderr);
    const db = new DatabaseSync(fixture.dbPath);
    const nativeCost = Number(db.prepare("SELECT SUM(cost_usd) cost FROM daily_usage WHERE source LIKE 'Codex%'").get().cost);
    for (const row of db.prepare(`
      SELECT device, source, session_id AS sessionId, date(timestamp, '+8 hours') AS usageDate,
        model, reasoning_tokens AS reasoningTokens
      FROM token_events WHERE event_id LIKE 'codex:%' AND reasoning_tokens > 0
    `).all()) {
      const duplicateCost = calculateCost(row.model, { reasoning: row.reasoningTokens });
      db.prepare(`UPDATE daily_usage SET cost_usd = cost_usd + ?
        WHERE device = ? AND source = ? AND usage_date = ? AND model = ?`)
        .run(duplicateCost, row.device, row.source, row.usageDate, row.model);
      db.prepare(`UPDATE session_usage SET cost_usd = cost_usd + ?
        WHERE device = ? AND source = ? AND session_id = ?`)
        .run(duplicateCost, row.device, row.source, row.sessionId);
    }
    db.exec(`
      UPDATE token_events SET output_tokens = output_tokens + reasoning_tokens WHERE event_id LIKE 'codex:%';
      UPDATE daily_usage SET output_tokens = output_tokens + reasoning_output_tokens,
        total_tokens = total_tokens + reasoning_output_tokens WHERE source LIKE 'Codex%';
      UPDATE session_usage SET output_tokens = output_tokens + reasoning_output_tokens,
        total_tokens = total_tokens + reasoning_output_tokens WHERE source LIKE 'Codex%';
    `);
    const omittedEvent = db.prepare("SELECT event_id AS eventId FROM token_events WHERE event_id LIKE 'codex:%' LIMIT 1").get();
    db.prepare('DELETE FROM token_events WHERE event_id = ?').run(omittedEvent.eventId);
    const staleEvent = db.prepare(`SELECT event_id AS eventId, device, source, session_id AS sessionId,
      date(timestamp, '+8 hours') AS usageDate, model FROM token_events
      WHERE event_id LIKE 'codex:%' LIMIT 1`).get();
    db.prepare('UPDATE token_events SET output_tokens = output_tokens + 7 WHERE event_id = ?').run(staleEvent.eventId);
    db.prepare(`UPDATE daily_usage SET output_tokens = output_tokens + 7, total_tokens = total_tokens + 7
      WHERE device = ? AND source = ? AND usage_date = ? AND model = ?`)
      .run(staleEvent.device, staleEvent.source, staleEvent.usageDate, staleEvent.model);
    db.prepare(`UPDATE session_usage SET output_tokens = output_tokens + 7, total_tokens = total_tokens + 7
      WHERE device = ? AND source = ? AND session_id = ?`)
      .run(staleEvent.device, staleEvent.source, staleEvent.sessionId);
    const importedTokens = { input: 100, output: 15, cacheRead: 30, reasoning: 5 };
    const importedCost = calculateCost('gpt-5.5', importedTokens);
    const legacyImportedCost = importedCost + calculateCost('gpt-5.5', { reasoning: 5 });
    db.prepare(`INSERT INTO token_events (event_id, device, source, session_id, timestamp, model,
      input_tokens, output_tokens, cache_read_tokens, reasoning_tokens)
      VALUES ('ccusage:legacy-reasoning', ?, 'Codex Desktop', 'imported-session', '2026-06-17T02:00:00Z',
        'gpt-5.5', 100, 20, 30, 5)`).run(hostname());
    db.prepare(`INSERT INTO daily_usage (device, source, usage_date, model, input_tokens, output_tokens,
      cache_read_tokens, reasoning_output_tokens, total_tokens, cost_usd)
      VALUES (?, 'Codex Desktop', '2026-06-17', 'gpt-5.5', 100, 20, 30, 5, 155, ?)`).run(hostname(), legacyImportedCost);
    db.prepare(`INSERT INTO session_usage (device, source, session_id, last_activity, model, input_tokens,
      output_tokens, cache_read_tokens, reasoning_output_tokens, total_tokens, cost_usd)
      VALUES (?, 'Codex Desktop', 'imported-session', '2026-06-17T02:00:00Z', 'gpt-5.5',
        100, 20, 30, 5, 155, ?)`).run(hostname(), legacyImportedCost);
    db.exec('PRAGMA user_version = 0');
    db.close();
    const expectedCost = nativeCost + importedCost;

    const scheduledEnv = {
      ...fixture.env,
      TOKEN_WORK_COLLECT_REASON: 'scheduled',
      TOKEN_WORK_SCHEDULED_INCREMENTAL: '1'
    };
    result = await runNode(command, scheduledEnv);
    assert.equal(result.code, 0, result.stderr);
    assert.match(JSON.parse(result.stdout).backup?.fileName || '', /scheduled-collect-repair/);
    const repaired = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      const eventTotal = repaired.prepare(`SELECT SUM(input_tokens + output_tokens + cache_read_tokens
        + cache_creation_tokens + reasoning_tokens) total FROM token_events
        WHERE event_id LIKE 'codex:%' OR event_id LIKE 'ccusage:%'`).get().total;
      assert.equal(eventTotal, 300);
      for (const table of ['daily_usage', 'session_usage']) {
        const row = repaired.prepare(`SELECT SUM(total_tokens) total, SUM(cost_usd) cost
          FROM ${table} WHERE source LIKE 'Codex%'`).get();
        assert.equal(row.total, 300);
        assert.ok(Math.abs(Number(row.cost) - expectedCost) < 1e-12);
      }
      assert.equal(repaired.prepare('PRAGMA user_version').get().user_version, 4);
      assert.ok(repaired.prepare('SELECT 1 FROM token_events WHERE event_id = ?').get(omittedEvent.eventId));
    } finally {
      repaired.close();
    }

    result = await runNode(command, scheduledEnv);
    assert.equal(result.code, 0, result.stderr);
    assert.equal(JSON.parse(result.stdout).backup, null);
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect handles a large event history without truncating totals', async () => {
  const fixture = createCollectorFixture();
  // A smaller V8 stack reproduces the large-history failure with less test data.
  const count = 20_000;
  try {
    writeFileSync(join(fixture.dir, 'claude', 'projects', 'token-work', 'large.jsonl'),
      Array.from({ length: count }, (_, index) => JSON.stringify({
        type: 'assistant', timestamp: '2026-06-17T02:00:00Z',
        message: { id: `large-${index}`, model: 'claude-sonnet-4-5', usage: { input_tokens: 1, output_tokens: 1 } }
      })).join('\n'));
    const result = await runNode([
      '--stack-size=128', 'src/collect.ts', '--sources=claude', '--db', fixture.dbPath, '--dry-run', '--json'
    ], fixture.env);
    assert.equal(result.code, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.totals.tokenEvents, count + 3);
    assert.equal(summary.totals.eventTotalTokens, count * 2 + 293);
    assert.equal(summary.totals.dailyTotalTokens, summary.totals.eventTotalTokens);
    assert.equal(existsSync(fixture.dbPath), false);
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect replaces transient WorkBuddy event identities without adding tokens twice', async () => {
  const fixture = createWorkBuddyIdentityFixture();
  try {
    const first = await runNode([
      'src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(first.code, 0, first.stderr);

    const db = new DatabaseSync(fixture.dbPath);
    try {
      const event = db.prepare(`
        SELECT timestamp, input_tokens AS inputTokens, output_tokens AS outputTokens,
          cache_read_tokens AS cacheReadTokens, cache_creation_tokens AS cacheCreationTokens,
          reasoning_tokens AS reasoningTokens
        FROM token_events
        WHERE source = 'WorkBuddy'
      `).get();
      db.prepare(`
        INSERT INTO token_events (
          event_id, device, source, session_id, timestamp, model,
          input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
          reasoning_tokens, privacy_level, updated_at
        ) VALUES (?, ?, 'WorkBuddy', 'transient-session', ?, 'auto', ?, ?, ?, ?, ?, 'safe', datetime('now'))
      `).run(
        'workbuddy:legacy-fixture', fixture.device, event.timestamp,
        event.inputTokens, event.outputTokens, event.cacheReadTokens,
        event.cacheCreationTokens, event.reasoningTokens
      );
    } finally {
      db.close();
    }

    const second = await runNode([
      'src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(second.code, 0, second.stderr);

    const verified = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.deepEqual(verified.prepare(`
        SELECT session_id AS sessionId, model,
          input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens + reasoning_tokens AS totalTokens
        FROM token_events WHERE source = 'WorkBuddy'
      `).all().map(row => ({ ...row })), [{
        sessionId: 'workbuddy:trace_fixture_identity', model: 'glm-5.2', totalTokens: 120
      }]);
      assert.deepEqual(verified.prepare(`
        SELECT total_tokens AS totalTokens FROM daily_usage WHERE source = 'WorkBuddy'
      `).all().map(row => ({ ...row })), [{ totalTokens: 120 }]);
    } finally {
      verified.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('WorkBuddy model correction rebuilds event, session, and daily usage', async () => {
  const fixture = createWorkBuddyIdentityFixture();
  try {
    const first = await runNode([
      'src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(first.code, 0, first.stderr);

    const trace = JSON.parse(readFileSync(fixture.tracePath, 'utf8'));
    trace.trace.modelInfo.models = ['kimi-k3-1'];
    writeFileSync(fixture.tracePath, JSON.stringify(trace), 'utf8');

    const refreshed = await runNode([
      'src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], { ...fixture.env, TOKEN_WORK_COLLECT_REASON: 'scheduled', TOKEN_WORK_SCHEDULED_INCREMENTAL: '1' });
    assert.equal(refreshed.code, 0, refreshed.stderr);

    const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.deepEqual(db.prepare(`
        SELECT model, input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens + reasoning_tokens AS totalTokens
        FROM token_events WHERE source = 'WorkBuddy'
      `).all().map(row => ({ ...row })), [{ model: 'kimi-k3', totalTokens: 120 }]);
      assert.deepEqual(db.prepare(`
        SELECT model, total_tokens AS totalTokens FROM session_usage
        WHERE source = 'WorkBuddy'
      `).all().map(row => ({ ...row })), [{ model: 'kimi-k3', totalTokens: 120 }]);
      assert.deepEqual(db.prepare(`
        SELECT model, total_tokens AS totalTokens FROM daily_usage
        WHERE source = 'WorkBuddy'
      `).all().map(row => ({ ...row })), [{ model: 'kimi-k3', totalTokens: 120 }]);
    } finally {
      db.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('Claude GLM aliases keep event identities and daily totals after refresh', async () => {
  const fixture = createCollectorFixture();
  try {
    const file = join(fixture.claudeRoot, 'projects', 'token-work', 'glm.jsonl');
    writeFileSync(file, ['glm-5-3-flash', 'glm-5.3-flash'].map((model, i) => JSON.stringify({
      type: 'assistant', timestamp: '2026-09-05T12:00:00Z',
      message: { id: `response-${i}`, model, usage: { input_tokens: 100, output_tokens: 20 } }
    })).join('\n'));
    let identities;
    for (let i = 0; i < 2; i++) {
      const result = await runNode(['src/collect.ts', '--sources=claude', '--db', fixture.dbPath, '--apply', '--yes', '--json'], fixture.env);
      assert.equal(result.code, 0, result.stderr);
      const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
      try {
        const events = db.prepare("SELECT event_id,session_id,model FROM token_events WHERE model LIKE 'glm%' ORDER BY event_id").all();
        assert.equal(events.length, 2);
        assert.ok(events.every(row => row.model === 'glm-5.3-flash'));
        if (identities) assert.deepEqual(events, identities);
        identities = events;
        assert.equal(db.prepare("SELECT SUM(total_tokens) n FROM daily_usage WHERE model='glm-5.3-flash'").get().n, 240);
      } finally { db.close(); }
    }
  } finally { cleanupFixture(fixture); }
});

test('WorkBuddy refresh imports active usage once when its trace arrives later', async () => {
  const fixture = createWorkBuddyIdentityFixture();
  const command = ['src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--apply', '--yes', '--json'];
  try {
    const trace = JSON.parse(readFileSync(fixture.tracePath, 'utf8'));
    const response = { id: 'completed-response', model: 'glm-5.2', usage: { prompt_tokens: 100, completion_tokens: 20 } };
    trace.spans[0].toolOutput = JSON.stringify(response);
    writeFileSync(fixture.tracePath, JSON.stringify(trace));
    let result = await runNode(command, fixture.env);
    assert.equal(result.code, 0, result.stderr);
    const db = new DatabaseSync(fixture.dbPath);
    const oldEventId = 'workbuddy:' + createHash('sha256').update(JSON.stringify({
      traceId: trace.trace.traceId, spanId: trace.spans[0].spanId, respIndex: 0
    })).digest('hex').slice(0, 32);
    db.prepare("UPDATE token_events SET event_id = ? WHERE source = 'WorkBuddy'").run(oldEventId);
    db.close();

    const projectDir = join(fixture.dir, 'workbuddy', 'projects', 'workspace');
    mkdirSync(projectDir, { recursive: true });
    const projectPath = join(projectDir, 'session.jsonl');
    const pending = { id: 'active-response', model: 'glm-5-3-flash', usage: { prompt_tokens: 200, completion_tokens: 30 } };
    const switched = { id: 'switched-response', model: 'hy4-preview', usage: { prompt_tokens: 40, completion_tokens: 10 } };
    const rows = [response, pending, pending, switched].map(value => ({
      id: value.id, type: 'function_call', sessionId: 'active-session',
      timestamp: Date.parse('2026-06-17T02:02:00Z'),
      providerData: { messageId: value.id, model: value.model, requestModelId: 'auto', rawUsage: value.usage }
    }));
    writeFileSync(projectPath, rows.map(row => JSON.stringify(row)).join('\n'));
    const scheduledEnv = { ...fixture.env, TOKEN_WORK_COLLECT_REASON: 'scheduled', TOKEN_WORK_SCHEDULED_INCREMENTAL: '1' };
    const verify = () => {
      const check = new DatabaseSync(fixture.dbPath, { readOnly: true });
      try {
        assert.equal(check.prepare("SELECT COUNT(*) n FROM token_events WHERE source = 'WorkBuddy'").get().n, 3);
        for (const table of ['daily_usage', 'session_usage']) {
          assert.equal(check.prepare(`SELECT SUM(total_tokens) n FROM ${table} WHERE source = 'WorkBuddy'`).get().n, 400);
        }
        const dailyCost = Number(check.prepare("SELECT SUM(cost_usd) cost FROM daily_usage WHERE source = 'WorkBuddy'").get().cost);
        const sessionCost = Number(check.prepare("SELECT SUM(cost_usd) cost FROM session_usage WHERE source = 'WorkBuddy'").get().cost);
        assert.ok(Math.abs(dailyCost - sessionCost) < 1e-10);
        assert.equal(check.prepare("SELECT COUNT(*) n FROM token_events WHERE model = 'glm-5.3-flash'").get().n, 1);
      } finally { check.close(); }
    };
    result = await runNode(command, scheduledEnv);
    assert.equal(result.code, 0, result.stderr);
    verify();
    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(projectPath, oldTime, oldTime);
    utimesSync(fixture.tracePath, oldTime, oldTime);
    trace.trace.traceId = 'trace_late';
    trace.spans[0].spanId = 'late-span';
    trace.spans[0].toolOutput = JSON.stringify({
      ...pending, model: 'auto', usage: { prompt_tokens: 200, completion_tokens: 5 }
    });
    writeFileSync(fixture.siblingTracePath, JSON.stringify(trace));
    result = await runNode(command, scheduledEnv);
    assert.equal(result.code, 0, result.stderr);
    verify();
    result = await runNode(command, fixture.env);
    assert.equal(result.code, 0, result.stderr);
    verify();
    rmSync(join(fixture.dir, 'workbuddy', 'traces'), { recursive: true });
    writeFileSync(projectPath, rows.map(row => JSON.stringify({
      ...row,
      providerData: { ...row.providerData, rawUsage: { prompt_tokens: 1, completion_tokens: 1 } }
    })).join('\n'));
    result = await runNode(command, scheduledEnv);
    assert.equal(result.code, 0, result.stderr);
    verify();
    rmSync(join(fixture.dir, 'workbuddy'), { recursive: true });
    result = await runNode(command, fixture.env);
    assert.equal(result.code, 0, result.stderr);
    verify();
  } finally { cleanupFixture(fixture); }
});

test('scheduled WorkBuddy collection updates only changed traces without losing a similarly named trace', async () => {
  const fixture = createWorkBuddyIdentityFixture();
  try {
    const original = JSON.parse(readFileSync(fixture.tracePath, 'utf8'));
    const sibling = structuredClone(original);
    sibling.trace.traceId = 'trace_fixture_identity_extra';
    sibling.spans[0].spanId = 'span_fixture_identity_extra';
    writeFileSync(fixture.siblingTracePath, JSON.stringify(sibling), 'utf8');

    const first = await runNode([
      'src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(first.code, 0, first.stderr);

    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(fixture.tracePath, oldTime, oldTime);
    utimesSync(fixture.siblingTracePath, oldTime, oldTime);
    const scheduledEnv = {
      ...fixture.env,
      TOKEN_WORK_COLLECT_REASON: 'scheduled',
      TOKEN_WORK_SCHEDULED_INCREMENTAL: '1'
    };
    const unchanged = await runNode([
      'src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], scheduledEnv);
    assert.equal(unchanged.code, 0, unchanged.stderr);
    assert.equal(JSON.parse(unchanged.stdout).sources[0].tokenEvents, 0);

    original.spans.push({
      ...original.spans[0],
      spanId: 'span_fixture_identity_second',
      startedAt: '2026-06-17T02:00:45.000Z'
    });
    writeFileSync(fixture.tracePath, JSON.stringify(original), 'utf8');

    const updated = await runNode([
      'src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], scheduledEnv);
    assert.equal(updated.code, 0, updated.stderr);

    const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.deepEqual(db.prepare(`
        SELECT session_id AS sessionId, COUNT(*) AS events, SUM(input_tokens + output_tokens + cache_read_tokens) AS totalTokens
        FROM token_events
        WHERE source = 'WorkBuddy'
        GROUP BY session_id
        ORDER BY session_id
      `).all().map(row => ({ ...row })), [
        { sessionId: 'workbuddy:trace_fixture_identity', events: 2, totalTokens: 240 },
        { sessionId: 'workbuddy:trace_fixture_identity_extra', events: 1, totalTokens: 120 }
      ]);
      assert.equal(db.prepare(`
        SELECT total_tokens AS totalTokens FROM daily_usage WHERE source = 'WorkBuddy'
      `).get().totalTokens, 360);
    } finally {
      db.close();
    }

    original.spans = [original.spans[1]];
    writeFileSync(fixture.tracePath, JSON.stringify(original), 'utf8');
    const removed = await runNode([
      'src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], scheduledEnv);
    assert.equal(removed.code, 0, removed.stderr);
    assert.match(JSON.parse(removed.stdout).backup?.fileName || '', /scheduled-collect-repair/);

    const repaired = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.equal(repaired.prepare(`
        SELECT COUNT(*) AS count FROM token_events
        WHERE source = 'WorkBuddy' AND session_id = 'workbuddy:trace_fixture_identity'
      `).get().count, 1);
      assert.equal(repaired.prepare(`
        SELECT total_tokens AS totalTokens FROM daily_usage WHERE source = 'WorkBuddy'
      `).get().totalTokens, 240);
    } finally {
      repaired.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('manual WorkBuddy refresh rereads an unchanged trace without widening scheduled scans', async () => {
  const fixture = createWorkBuddyIdentityFixture();
  try {
    const first = await runNode([
      'src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(first.code, 0, first.stderr);

    const oldTime = new Date(Date.now() - 60_000);
    utimesSync(fixture.tracePath, oldTime, oldTime);
    const refreshed = await runNode([
      'src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], {
      ...fixture.env,
      TOKEN_WORK_COLLECT_REASON: 'live-refresh',
      TOKEN_WORK_SCHEDULED_INCREMENTAL: '1',
      TOKEN_WORK_FULL_REFRESH_SOURCES: 'workbuddy'
    });
    assert.equal(refreshed.code, 0, refreshed.stderr);
    assert.equal(JSON.parse(refreshed.stdout).sources[0].tokenEvents, 1);
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect does not recount token history copied into a forked Codex session', async () => {
  const fixture = createForkedCodexFixture();
  try {
    const result = await runNode([
      'src/collect.ts',
      '--sources=codex',
      '--db',
      fixture.dbPath,
      '--dry-run',
      '--json'
    ], fixture.env);
    assert.equal(result.code, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    const codex = summary.sources.find((source: CollectSourceSummary) => source.id === 'codex');
    assert.equal(codex.tokenEvents, 3);
    assert.equal(codex.totalTokens, 170);
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect clears a stale aggregate for a fully replayed Codex fork', async () => {
  const fixture = createForkedCodexFixture();
  const sessionPath = join(fixture.codexHome, 'sessions', '2026', '06', '17', 'replayed-child.jsonl');
  try {
    writeFileSync(sessionPath, [
      JSON.stringify({
        type: 'session_meta',
        payload: {
          id: 'replayed-child', parent_thread_id: 'parent', forked_from_id: 'parent',
          timestamp: '2026-06-17T02:05:00.000Z', originator: 'codex-tui'
        }
      }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4-mini' } }),
      JSON.stringify({
        type: 'event_msg', timestamp: '2026-06-17T02:05:00.000Z',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100 } } }
      }),
      JSON.stringify({
        type: 'event_msg', timestamp: '2026-06-17T02:05:00.001Z',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 150 } } }
      })
    ].join('\n'), 'utf8');

    let result = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(result.code, 0, result.stderr);

    const db = new DatabaseSync(fixture.dbPath);
    try {
      db.prepare(`
        INSERT INTO session_usage (device, source, session_id, model, total_tokens)
        VALUES (?, 'Codex CLI', 'local:codex:replayed-child:gpt-5.4-mini', 'gpt-5.4-mini', 150)
      `).run(hostname());
    } finally {
      db.close();
    }

    result = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(result.code, 0, result.stderr);

    const repaired = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.equal(repaired.prepare(`
        SELECT total_tokens AS totalTokens FROM session_usage
        WHERE source = 'Codex CLI' AND session_id = 'local:codex:replayed-child:gpt-5.4-mini'
      `).get().totalTokens, 0);
    } finally {
      repaired.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect keeps a fork aggregate when its token log cannot be fully parsed', async () => {
  const fixture = createForkedCodexFixture();
  const sessionPath = join(fixture.codexHome, 'sessions', '2026', '06', 'damaged-child.jsonl');
  try {
    writeFileSync(sessionPath, [
      JSON.stringify({
        type: 'session_meta',
        payload: {
          id: 'damaged-child', parent_thread_id: 'parent', forked_from_id: 'parent',
          timestamp: '2026-06-17T02:05:00.000Z', originator: 'codex-tui'
        }
      }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4-mini' } }),
      JSON.stringify({
        type: 'event_msg', timestamp: '2026-06-17T02:05:00.000Z',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 100 } } }
      }),
      '{"type":"event_msg","payload":{"type":"token_count"'
    ].join('\n'), 'utf8');

    let result = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(result.code, 0, result.stderr);

    const db = new DatabaseSync(fixture.dbPath);
    try {
      db.prepare(`
        INSERT INTO session_usage (device, source, session_id, model, total_tokens)
        VALUES (?, 'Codex CLI', 'local:codex:damaged-child:gpt-5.4-mini', 'gpt-5.4-mini', 100)
      `).run(hostname());
    } finally {
      db.close();
    }

    result = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(result.code, 0, result.stderr);

    const preserved = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.equal(preserved.prepare(`
        SELECT total_tokens AS totalTokens FROM session_usage
        WHERE source = 'Codex CLI' AND session_id = 'local:codex:damaged-child:gpt-5.4-mini'
      `).get().totalTokens, 100);
    } finally {
      preserved.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect reclassifies legacy Codex records when session metadata identifies the desktop client', async () => {
  const fixture = createCollectorFixture();
  const sessionPath = join(fixture.codexHome, 'sessions', '2026', '06', '17', 'codex-session.jsonl');
  try {
    const first = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(first.code, 0, first.stderr);

    const lines = readFileSync(sessionPath, 'utf8').trim().split('\n');
    const metadata = JSON.parse(lines[0]);
    metadata.payload.originator = 'Codex Desktop';
    lines[0] = JSON.stringify(metadata);
    writeFileSync(sessionPath, `${lines.join('\n')}\n`, 'utf8');

    const second = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(second.code, 0, second.stderr);

    const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.deepEqual(db.prepare(`
        SELECT source, COUNT(*) AS count
        FROM token_events
        WHERE session_id LIKE 'local:codex:%'
        GROUP BY source
      `).all().map(row => ({ ...row })), [{ source: 'Codex Desktop', count: 2 }]);
      assert.deepEqual(db.prepare(`
        SELECT source, COALESCE(SUM(total_tokens), 0) AS totalTokens
        FROM daily_usage
        WHERE source LIKE 'Codex%'
        GROUP BY source
      `).all().map(row => ({ ...row })), [{ source: 'Codex Desktop', totalTokens: 150 }]);
    } finally {
      db.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect reads the Codex Desktop model from thread settings before token counters', async () => {
  const fixture = createCollectorFixture();
  const sessionPath = join(fixture.codexHome, 'sessions', '2026', '06', '17', 'codex-session.jsonl');
  try {
    writeFileSync(sessionPath, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'desktop-settings', originator: 'Codex Desktop' } }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'thread_settings_applied', thread_settings: { model: 'gpt-5.6-terra' } }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-06-17T02:00:00.000Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 80, output_tokens: 20 },
            last_token_usage: { input_tokens: 80, output_tokens: 20 }
          }
        }
      })
    ].join('\n'), 'utf8');

    const result = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(result.code, 0, result.stderr);

    const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.deepEqual(db.prepare(`
        SELECT source, model,
          input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens + reasoning_tokens AS totalTokens
        FROM token_events
      `).all().map(row => ({ ...row })), [{
        source: 'Codex Desktop', model: 'gpt-5.6-terra', totalTokens: 100
      }]);
    } finally {
      db.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect maps proxy model slugs to the real backing model via configured aliases', async () => {
  const fixture = createCollectorFixture();
  const sessionPath = join(fixture.codexHome, 'sessions', '2026', '06', '17', 'aliased-session.jsonl');
  try {
    writeFileSync(sessionPath, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'aliased-settings', originator: 'Codex Desktop' } }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'thread_settings_applied', thread_settings: { model: 'gpt-5.6-terra' } }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-06-17T02:00:00.000Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 80, output_tokens: 20 },
            last_token_usage: { input_tokens: 80, output_tokens: 20 }
          }
        }
      })
    ].join('\n'), 'utf8');

    const first = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(first.code, 0, first.stderr);

    const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.deepEqual(db.prepare(`
        SELECT model, COUNT(*) AS count
        FROM token_events
        WHERE session_id LIKE 'local:codex:aliased-settings:%'
        GROUP BY model
      `).all().map(row => ({ ...row })), [{ model: 'gpt-5.6-terra', count: 1 }]);
    } finally {
      db.close();
    }

    const configPath = join(fixture.dir, 'collectors.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.modelAliases = { 'gpt-5.6-terra': 'glm-5.3-flash' };
    writeFileSync(configPath, JSON.stringify(config), 'utf8');

    const second = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(second.code, 0, second.stderr);

    const reconciled = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.deepEqual(reconciled.prepare(`
        SELECT model, COUNT(*) AS count
        FROM token_events
        WHERE session_id LIKE 'local:codex:aliased-settings:%'
        GROUP BY model
      `).all().map(row => ({ ...row })), [{ model: 'glm-5.3-flash', count: 1 }]);
      assert.deepEqual(reconciled.prepare(`
        SELECT COALESCE(SUM(total_tokens), 0) AS totalTokens
        FROM daily_usage
        WHERE source = 'Codex Desktop'
      `).all().map(row => ({ ...row })), [{ totalTokens: 100 }]);
    } finally {
      reconciled.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect applies cutoff-scoped aliases only to usage on and after the cutoff', async () => {
  const fixture = createCollectorFixture();
  const sessionPath = join(fixture.codexHome, 'sessions', '2026', '06', '17', 'scoped-alias-session.jsonl');
  try {
    writeFileSync(sessionPath, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'scoped-alias-settings', originator: 'Codex Desktop' } }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'thread_settings_applied', thread_settings: { model: 'gpt-5.6-terra' } }
      }),
      // cutoff 前请求：保留真实历史 slug
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-06-17T02:00:00.000Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 80, output_tokens: 20 },
            last_token_usage: { input_tokens: 80, output_tokens: 20 }
          }
        }
      }),
      // 同会话 cutoff 后请求：被别名重映射
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-06-18T02:00:00.000Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 180, output_tokens: 70 },
            last_token_usage: { input_tokens: 100, output_tokens: 50 }
          }
        }
      })
    ].join('\n'), 'utf8');

    const configPath = join(fixture.dir, 'collectors.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.modelAliases = { 'gpt-5.6-terra': { to: 'glm-5.3-flash', from: '2026-06-18' } };
    writeFileSync(configPath, JSON.stringify(config), 'utf8');

    const run = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(run.code, 0, run.stderr);

    const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.deepEqual(db.prepare(`
        SELECT model, COUNT(*) AS count
        FROM token_events
        WHERE session_id LIKE 'local:codex:scoped-alias-settings:%'
        GROUP BY model ORDER BY model
      `).all().map(row => ({ ...row })), [
        { model: 'glm-5.3-flash', count: 1 },
        { model: 'gpt-5.6-terra', count: 1 }
      ]);
      assert.deepEqual(db.prepare(`
        SELECT usage_date, model, SUM(total_tokens) AS totalTokens
        FROM daily_usage
        WHERE source = 'Codex Desktop'
        GROUP BY usage_date, model ORDER BY usage_date
      `).all().map(row => ({ ...row })), [
        { usage_date: '2026-06-17', model: 'gpt-5.6-terra', totalTokens: 100 },
        { usage_date: '2026-06-18', model: 'glm-5.3-flash', totalTokens: 150 }
      ]);
    } finally {
      db.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect forces a full rescan when model aliases change under incremental refresh', async () => {
  const fixture = createCollectorFixture();
  const sessionPath = join(fixture.codexHome, 'sessions', '2026', '06', '17', 'alias-incremental.jsonl');
  try {
    writeFileSync(sessionPath, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'alias-incremental-settings', originator: 'Codex Desktop' } }),
      JSON.stringify({
        type: 'event_msg',
        payload: { type: 'thread_settings_applied', thread_settings: { model: 'gpt-5.6-terra' } }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-06-17T02:00:00.000Z',
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 60, output_tokens: 40 },
            last_token_usage: { input_tokens: 60, output_tokens: 40 }
          }
        }
      })
    ].join('\n'), 'utf8');

    const first = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(first.code, 0, first.stderr);

    const configPath = join(fixture.dir, 'collectors.json');
    const config = JSON.parse(readFileSync(configPath, 'utf8'));
    config.modelAliases = { 'gpt-5.6-terra': 'glm-5.3-flash' };
    writeFileSync(configPath, JSON.stringify(config), 'utf8');

    // UI 采集走增量，未变文件靠别名指纹强制全量才会被重解析
    const incremental = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], {
      ...fixture.env,
      TOKEN_WORK_COLLECT_REASON: 'manual',
      TOKEN_WORK_SCHEDULED_INCREMENTAL: '1'
    });
    assert.equal(incremental.code, 0, incremental.stderr);

    const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.deepEqual(db.prepare(`
        SELECT model, COUNT(*) AS count
        FROM token_events
        WHERE session_id LIKE 'local:codex:alias-incremental-settings:%'
        GROUP BY model
      `).all().map(row => ({ ...row })), [{ model: 'glm-5.3-flash', count: 1 }]);
    } finally {
      db.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect removes an unlinked zero-token Codex session with no model', async () => {
  const fixture = createCollectorFixture();
  const emptySessionPath = join(fixture.codexHome, 'sessions', '2026', '06', '17', 'desktop-empty.jsonl');
  try {
    writeFileSync(emptySessionPath, JSON.stringify({
      type: 'session_meta',
      payload: { id: 'desktop-empty', originator: 'Codex Desktop' }
    }) + '\n', 'utf8');

    const first = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(first.code, 0, first.stderr);

    const db = new DatabaseSync(fixture.dbPath);
    try {
      db.prepare(`
        INSERT INTO session_usage (device, source, session_id, model, total_tokens)
        VALUES (?, ?, ?, 'unknown', 0)
      `).run(hostname(), 'Codex', 'local:codex:desktop-empty:unknown');
    } finally {
      db.close();
    }

    const second = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(second.code, 0, second.stderr);

    const repaired = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.equal(repaired.prepare(`
        SELECT COUNT(*) AS count
        FROM session_usage
        WHERE device = ? AND session_id = 'local:codex:desktop-empty:unknown'
      `).get(hostname()).count, 0);
    } finally {
      repaired.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect preserves local Codex daily records without matching events or sessions', async () => {
  const fixture = createCollectorFixture();
  try {
    const first = await runNode(['src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'], fixture.env);
    assert.equal(first.code, 0, first.stderr);
    const db = new DatabaseSync(fixture.dbPath);
    try {
      db.prepare(`INSERT INTO daily_usage (device, source, usage_date, model, total_tokens) VALUES (?, ?, '2026-01-01', 'gpt-5.5', 777)`).run(
        hostname(), 'Codex'
      );
    } finally { db.close(); }
    const second = await runNode(['src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'], fixture.env);
    assert.equal(second.code, 0, second.stderr);
    const repaired = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.equal(repaired.prepare(`SELECT COUNT(*) AS count FROM daily_usage WHERE source = 'Codex'`).get().count, 1);
    } finally { repaired.close(); }
  } finally { cleanupFixture(fixture); }
});

test('collect reconciles current Codex events while preserving historical usage', async () => {
  const fixture = createForkedCodexFixture();
  try {
    const first = await runNode([
      'src/collect.ts',
      '--sources=codex',
      '--db',
      fixture.dbPath,
      '--apply',
      '--yes',
      '--json'
    ], fixture.env);
    assert.equal(first.code, 0, first.stderr);

    const db = new DatabaseSync(fixture.dbPath);
    try {
      db.prepare(`
        INSERT INTO token_events (
          event_id, device, source, session_id, timestamp, model, input_tokens
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        'legacy-fork-event',
        hostname(),
        'Codex CLI',
        'local:codex:child_1:gpt-5.4-mini',
        '2026-06-17T02:05:00.000Z',
        'gpt-5.4-mini',
        999
      );
      db.prepare(`
        INSERT INTO token_events (
          event_id, device, source, session_id, timestamp, model, input_tokens
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        'similarly-named-event',
        hostname(),
        'Codex CLI',
        'local:codex:childX1:gpt-5.4-mini',
        '2026-06-17T02:05:00.000Z',
        'gpt-5.4-mini',
        777
      );
      db.prepare(`
        INSERT INTO token_events (
          event_id, device, source, session_id, timestamp, model, input_tokens
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        'codex:stale-event',
        hostname(),
        'Codex CLI',
        'local:codex:parent:gpt-5.4-mini',
        '2026-06-17T02:05:00.000Z',
        'gpt-5.4-mini',
        999
      );
      db.prepare(`
        INSERT INTO token_events (
          event_id, device, source, session_id, timestamp, model, input_tokens
        ) VALUES (?, ?, ?, ?, ?, ?, ?)
      `).run(
        'codex:unscanned-event',
        hostname(),
        'Codex CLI',
        'local:codex:unscanned-session:gpt-5.4-mini',
        '2026-06-17T02:05:00.000Z',
        'gpt-5.4-mini',
        777
      );
      db.prepare(`
        INSERT INTO session_usage (device, source, session_id, model, total_tokens)
        VALUES (?, ?, ?, ?, ?)
      `).run(
        hostname(),
        'Codex CLI',
        'local:codex:unscanned-session:gpt-5.4-mini',
        'gpt-5.4-mini',
        0
      );
      db.prepare(`
        INSERT INTO daily_usage (device, source, usage_date, model, total_tokens)
        VALUES (?, ?, ?, ?, ?)
      `).run(hostname(), 'Codex CLI', '2026-06-17', 'legacy-model', 999);
    } finally {
      db.close();
    }

    const second = await runNode([
      'src/collect.ts',
      '--sources=codex',
      '--db',
      fixture.dbPath,
      '--apply',
      '--yes',
      '--json'
    ], fixture.env);
    assert.equal(second.code, 0, second.stderr);

    const repaired = new DatabaseSync(fixture.dbPath);
    try {
      assert.equal(repaired.prepare(`
        SELECT COUNT(*) AS count FROM token_events WHERE event_id = 'legacy-fork-event'
      `).get().count, 0);
      assert.equal(repaired.prepare(`
        SELECT COUNT(*) AS count FROM token_events WHERE event_id = 'similarly-named-event'
      `).get().count, 1);
      assert.equal(repaired.prepare(`
        SELECT COUNT(*) AS count FROM token_events WHERE event_id = 'codex:stale-event'
      `).get().count, 0);
      assert.equal(repaired.prepare(`
        SELECT COUNT(*) AS count FROM token_events WHERE event_id = 'codex:unscanned-event'
      `).get().count, 1);
      assert.equal(repaired.prepare(`
        SELECT total_tokens AS totalTokens FROM session_usage
        WHERE source = 'Codex' AND session_id = 'local:codex:unscanned-session:gpt-5.4-mini'
      `).get().totalTokens, 777);
      assert.equal(repaired.prepare(`
        SELECT COUNT(*) AS count FROM daily_usage
        WHERE source = 'Codex CLI' AND usage_date = '2026-06-17' AND model = 'legacy-model'
      `).get().count, 0);
      assert.equal(repaired.prepare(`
        SELECT total_tokens AS totalTokens FROM daily_usage
        WHERE source = 'Codex CLI' AND usage_date = '2026-06-17' AND model = 'gpt-5.4-mini'
      `).get().totalTokens, 170);
    } finally {
      repaired.close();
    }

  } finally {
    cleanupFixture(fixture);
  }
});

test('scheduled Codex collection preserves unchanged session events', async () => {
  const fixture = createCollectorFixture();
  try {
    const unchangedPath = join(fixture.codexHome, 'sessions', '2026', '06', '17', 'unchanged-session.jsonl');
    writeFileSync(unchangedPath, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'unchanged-session', originator: 'codex-tui' } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4-mini' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-06-17T02:30:00.000Z',
        payload: {
          type: 'token_count',
          info: { total_token_usage: { input_tokens: 50 }, last_token_usage: { input_tokens: 50 } }
        }
      })
    ].join('\n'), 'utf8');
    const initial = await runNode([
      'src/collect.ts',
      '--sources=codex',
      '--db',
      fixture.dbPath,
      '--apply',
      '--yes',
      '--json'
    ], {
      ...fixture.env,
      TOKEN_WORK_COLLECT_REASON: 'scheduled',
      TOKEN_WORK_SCHEDULED_INCREMENTAL: '1'
    });
    assert.equal(initial.code, 0, initial.stderr);
    assert.equal(JSON.parse(initial.stdout).sources[0].candidateFiles, 2);
    const before = new DatabaseSync(fixture.dbPath, { readOnly: true });
    let eventCount;
    let unchangedDailyTotal;
    try {
      eventCount = before.prepare(`SELECT COUNT(*) AS count FROM token_events WHERE source = 'Codex CLI'`).get().count;
      unchangedDailyTotal = before.prepare(`
        SELECT total_tokens AS totalTokens
        FROM daily_usage
        WHERE source = 'Codex CLI' AND usage_date = '2026-06-17' AND model = 'gpt-5.4-mini'
      `).get().totalTokens;
    } finally {
      before.close();
    }

    const codexPath = join(fixture.codexHome, 'sessions', '2026', '06', '17', 'codex-session.jsonl');
    const refreshedAt = new Date(Date.now() + 1_000).toISOString();
    writeFileSync(codexPath, [
      readFileSync(codexPath, 'utf8').trim(),
      JSON.stringify({
        type: 'event_msg',
        timestamp: refreshedAt,
        payload: {
          type: 'token_count',
          info: {
            total_token_usage: { input_tokens: 100 },
            last_token_usage: { input_tokens: 20 }
          }
        }
      })
    ].join('\n'), 'utf8');
    const refreshed = await runNode([
      'src/collect.ts',
      '--sources=codex',
      '--db',
      fixture.dbPath,
      '--apply',
      '--yes',
      '--json'
    ], {
      ...fixture.env,
      TOKEN_WORK_COLLECT_REASON: 'scheduled',
      TOKEN_WORK_SCHEDULED_INCREMENTAL: '1'
    });
    assert.equal(refreshed.code, 0, refreshed.stderr);
    const changed = JSON.parse(refreshed.stdout);
    assert.equal(changed.sources[0].candidateFiles, 1);
    assert.equal(changed.sources[0].tokenEvents, 3);
    const after = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.equal(after.prepare(`SELECT COUNT(*) AS count FROM token_events WHERE source = 'Codex CLI'`).get().count, eventCount + 1);
      assert.equal(after.prepare(`
        SELECT COUNT(*) AS count FROM token_events
        WHERE source = 'Codex CLI' AND session_id LIKE 'local:codex:unchanged-session:%'
      `).get().count, 1);
      assert.equal(after.prepare(`
        SELECT total_tokens AS totalTokens
        FROM daily_usage
        WHERE source = 'Codex CLI' AND usage_date = '2026-06-17' AND model = 'gpt-5.4-mini'
      `).get().totalTokens, unchangedDailyTotal);
    } finally {
      after.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('scheduled Codex collection does not rescan an unchanged fork parent', async () => {
  const fixture = createCollectorFixture();
  try {
    const sessionsDir = join(fixture.codexHome, 'sessions', '2026', '06', '17');
    const parentId = 'parent-session';
    const childId = 'child-session';
    writeFileSync(join(sessionsDir, `${parentId}.jsonl`), [
      JSON.stringify({ type: 'session_meta', payload: { id: parentId, originator: 'codex-tui' } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4-mini' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-06-17T03:00:00.000Z',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 20 }, last_token_usage: { input_tokens: 20 } } }
      })
    ].join('\n'), 'utf8');
    const childPath = join(sessionsDir, `${childId}.jsonl`);
    writeFileSync(childPath, [
      JSON.stringify({ type: 'session_meta', payload: { id: childId, parent_thread_id: parentId, timestamp: '2026-06-17T03:00:00.000Z', originator: 'codex-tui' } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4-mini' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-06-17T03:05:00.000Z',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 30 }, last_token_usage: { input_tokens: 10 } } }
      })
    ].join('\n'), 'utf8');

    const initial = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], { ...fixture.env, TOKEN_WORK_COLLECT_REASON: 'scheduled', TOKEN_WORK_SCHEDULED_INCREMENTAL: '1' });
    assert.equal(initial.code, 0, initial.stderr);

    const refreshedAt = new Date(Date.now() + 1_000).toISOString();
    writeFileSync(childPath, [
      readFileSync(childPath, 'utf8').trim(),
      JSON.stringify({
        type: 'event_msg',
        timestamp: refreshedAt,
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 40 }, last_token_usage: { input_tokens: 10 } } }
      })
    ].join('\n'), 'utf8');

    const refreshed = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], { ...fixture.env, TOKEN_WORK_COLLECT_REASON: 'scheduled', TOKEN_WORK_SCHEDULED_INCREMENTAL: '1' });
    assert.equal(refreshed.code, 0, refreshed.stderr);
    assert.equal(JSON.parse(refreshed.stdout).sources[0].candidateFiles, 1);
  } finally {
    cleanupFixture(fixture);
  }
});

test('scheduled Codex collection reclassifies a session without duplicating its usage', async () => {
  const fixture = createCollectorFixture();
  const sessionPath = join(fixture.codexHome, 'sessions', '2026', '06', '17', 'codex-session.jsonl');
  const scheduledEnv = {
    ...fixture.env,
    TOKEN_WORK_COLLECT_REASON: 'scheduled',
    TOKEN_WORK_SCHEDULED_INCREMENTAL: '1'
  };
  try {
    const initial = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], scheduledEnv);
    assert.equal(initial.code, 0, initial.stderr);

    const lines = readFileSync(sessionPath, 'utf8').trim().split('\n');
    const metadata = JSON.parse(lines[0]);
    metadata.payload.originator = 'Codex Desktop';
    lines[0] = JSON.stringify(metadata);
    writeFileSync(sessionPath, `${lines.join('\n')}\n`, 'utf8');
    utimesSync(sessionPath, new Date(), new Date(Date.now() + 1_000));

    const refreshed = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], scheduledEnv);
    assert.equal(refreshed.code, 0, refreshed.stderr);

    const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.deepEqual(db.prepare(`
        SELECT source, COALESCE(SUM(total_tokens), 0) AS totalTokens
        FROM daily_usage
        WHERE source LIKE 'Codex%'
        GROUP BY source
      `).all().map(row => ({ ...row })), [{ source: 'Codex Desktop', totalTokens: 150 }]);
      assert.equal(db.prepare(`
        SELECT COUNT(*) AS count FROM token_events WHERE source = 'Codex CLI'
      `).get().count, 0);
    } finally {
      db.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('scheduled Codex collection preserves history after local session logs are deleted', async () => {
  const fixture = createCollectorFixture();
  try {
    const initial = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(initial.code, 0, initial.stderr);

    const db = new DatabaseSync(fixture.dbPath);
    try {
      for (const table of ['token_events', 'session_usage', 'daily_usage']) {
        db.prepare(`UPDATE ${table} SET source = ? WHERE source = ?`).run('Codex', 'Codex CLI');
      }
    } finally {
      db.close();
    }
    rmSync(fixture.codexHome, { recursive: true, force: true });

    const refreshed = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], {
      ...fixture.env,
      TOKEN_WORK_COLLECT_REASON: 'scheduled',
      TOKEN_WORK_SCHEDULED_INCREMENTAL: '1'
    });
    assert.equal(refreshed.code, 0, refreshed.stderr);
    const refreshSummary = JSON.parse(refreshed.stdout);
    assert.equal(refreshSummary.sources[0].candidateFiles, 0);
    assert.equal(refreshSummary.backup, null);

    const repaired = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.ok(Number(repaired.prepare(`SELECT COUNT(*) AS count FROM token_events WHERE source = 'Codex'`).get().count) > 0);
      assert.equal(repaired.prepare(`
        SELECT total_tokens AS totalTokens FROM daily_usage
        WHERE source = 'Codex' AND model = 'gpt-5.4-mini'
      `).get().totalTokens, 50);
    } finally {
      repaired.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('incremental Codex refresh reads only the changed tail of a large session', async () => {
  const fixture = createCollectorFixture();
  try {
    const sessionPath = join(fixture.codexHome, 'sessions', '2026', '06', '17', 'tail-session.jsonl');
    const padding = JSON.stringify({ type: 'note', payload: { text: 'x'.repeat(512) } });
    writeFileSync(sessionPath, [
      JSON.stringify({ type: 'session_meta', payload: { id: 'tail-session', originator: 'codex-tui' } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4-mini' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-06-17T04:00:00.000Z',
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 10 }, last_token_usage: { input_tokens: 10 } } }
      }),
      ...Array.from({ length: 8_500 }, () => padding)
    ].join('\n'), 'utf8');

    const initial = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], { ...fixture.env, TOKEN_WORK_COLLECT_REASON: 'manual', TOKEN_WORK_SCHEDULED_INCREMENTAL: '1' });
    assert.equal(initial.code, 0, initial.stderr);

    const refreshedAt = new Date(Date.now() + 1_000).toISOString();
    writeFileSync(sessionPath, [
      readFileSync(sessionPath, 'utf8').trim(),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4-mini' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: refreshedAt,
        payload: { type: 'token_count', info: { total_token_usage: { input_tokens: 30 }, last_token_usage: { input_tokens: 20 } } }
      })
    ].join('\n'), 'utf8');

    const refreshed = await runNode([
      'src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], { ...fixture.env, TOKEN_WORK_COLLECT_REASON: 'manual', TOKEN_WORK_SCHEDULED_INCREMENTAL: '1' });
    assert.equal(refreshed.code, 0, refreshed.stderr);
    assert.equal(JSON.parse(refreshed.stdout).sources[0].tokenEvents, 1);

    const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.equal(db.prepare(`
        SELECT total_tokens AS totalTokens
        FROM session_usage
        WHERE source = 'Codex CLI' AND session_id = 'local:codex:tail-session:gpt-5.4-mini'
      `).get().totalTokens, 30);
    } finally {
      db.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect keeps distinct Codex and Claude events without relying on file position', async () => {
  const fixture = createCollectorFixture();
  try {
    writeFileSync(join(fixture.claudeRoot, 'projects', 'token-work', 'anonymous.jsonl'), [
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-06-17T02:00:00.000Z',
        localRecordId: 'first',
        message: {
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 11, output_tokens: 2 }
        }
      }),
      JSON.stringify({
        type: 'assistant',
        timestamp: '2026-06-17T02:00:00.000Z',
        localRecordId: 'second',
        message: {
          model: 'claude-sonnet-4-5',
          usage: { input_tokens: 11, output_tokens: 2 }
        }
      })
    ].join('\n'), 'utf8');
    writeFileSync(join(fixture.codexHome, 'sessions', '2026', '06', '17', 'same-timestamp.jsonl'), [
      JSON.stringify({ type: 'session_meta', payload: { id: 'same-timestamp', originator: 'codex-tui' } }),
      JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4-mini' } }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-06-17T04:00:00.000Z',
        payload: {
          type: 'token_count', request_id: 'first',
          info: { total_token_usage: { input_tokens: 10 } }
        }
      }),
      JSON.stringify({
        type: 'event_msg',
        timestamp: '2026-06-17T04:00:00.000Z',
        payload: {
          type: 'token_count', request_id: 'second',
          info: { total_token_usage: { input_tokens: 20 } }
        }
      })
    ].join('\n'), 'utf8');

    const result = await runNode([
      'src/collect.ts',
      '--sources=claude,codex',
      '--db',
      fixture.dbPath,
      '--apply',
      '--yes',
      '--json'
    ], fixture.env);
    assert.equal(result.code, 0, result.stderr);

    const db = new DatabaseSync(fixture.dbPath);
    try {
      const totals = db.prepare(`
        SELECT
          COUNT(*) AS eventCount,
          COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens + reasoning_tokens), 0) AS eventTokens
        FROM token_events
        WHERE source = 'Claude Code' AND session_id LIKE 'local:claude:anonymous:%'
      `).get();
      assert.equal(totals.eventCount, 2);
      assert.equal(totals.eventTokens, 26);
      const codex = db.prepare(`
        SELECT COUNT(*) AS eventCount, SUM(input_tokens) AS inputTokens
        FROM token_events
        WHERE source = 'Codex CLI' AND session_id LIKE 'local:codex:same-timestamp:%'
      `).get();
      assert.equal(codex.eventCount, 2);
      assert.equal(codex.inputTokens, 20);
    } finally {
      db.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect retains the request that follows a Codex counter reset', async () => {
  const fixture = createResettingCodexFixture();
  try {
    const result = await runNode([
      'src/collect.ts',
      '--sources=codex',
      '--db',
      fixture.dbPath,
      '--dry-run',
      '--json'
    ], fixture.env);
    assert.equal(result.code, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    const codex = summary.sources.find((source: CollectSourceSummary) => source.id === 'codex');
    assert.equal(codex.tokenEvents, 3);
    assert.equal(codex.totalTokens, 170);
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect keeps post-fork usage when the parent Codex transcript is unavailable', async () => {
  const fixture = createUnresolvedForkedCodexFixture();
  try {
    const result = await runNode([
      'src/collect.ts',
      '--sources=codex',
      '--db',
      fixture.dbPath,
      '--dry-run',
      '--json'
    ], fixture.env);
    assert.equal(result.code, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    const codex = summary.sources.find((source: CollectSourceSummary) => source.id === 'codex');
    assert.equal(codex.tokenEvents, 1);
    assert.equal(codex.totalTokens, 100);
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect prefers an OpenClaw live transcript over its archived copy', async () => {
  const fixture = createOpenClawArchiveFixture();
  try {
    const result = await runNode([
      'src/collect.ts',
      '--sources=openclaw',
      '--db',
      fixture.dbPath,
      '--dry-run',
      '--json'
    ], fixture.env);
    assert.equal(result.code, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    const openclaw = summary.sources.find((source: CollectSourceSummary) => source.id === 'openclaw');
    assert.equal(openclaw.dailyTotalTokens, 10);
    assert.equal(openclaw.sessionTotalTokens, 10);
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect retains distinct OpenClaw history from an archived transcript', async () => {
  const fixture = createOpenClawArchiveFixture({ includeArchivedHistory: true });
  try {
    const result = await runNode([
      'src/collect.ts',
      '--sources=openclaw',
      '--db',
      fixture.dbPath,
      '--dry-run',
      '--json'
    ], fixture.env);
    assert.equal(result.code, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    const openclaw = summary.sources.find((source: CollectSourceSummary) => source.id === 'openclaw');
    assert.equal(openclaw.dailyTotalTokens, 17);
    assert.equal(openclaw.sessionTotalTokens, 17);
  } finally {
    cleanupFixture(fixture);
  }
});

test('coverage command returns historical coverage risk and reconciliation', async () => {
  const fixture = createCollectorFixture();
  try {
    const result = await runNode([
      'src/cli.ts',
      'coverage',
      '--sources=claude,codex,cursor',
      '--json'
    ], fixture.env);
    assert.equal(result.code, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    const byId = new Map<string, CollectSourceSummary>(summary.sources.map((row: CollectSourceSummary) => [row.id, row]));
    assert.equal(byId.get('claude').coverageRisk, 'trusted-event-level');
    assert.equal(byId.get('codex').coverageRisk, 'trusted-event-level');
    assert.ok(byId.get('claude').reconciliation.dailyVsEventDiffPct <= 0.01);
    assert.ok(byId.get('codex').reconciliation.sessionVsEventDiffPct <= 0.01);
    assert.equal(summary.totals.fatalCoverageErrors, 0);
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect removes only unassociated zero-token Claude placeholders', async () => {
  const fixture = createCollectorFixture();
  try {
    const initial = await runNode([
      'src/collect.ts', '--sources=claude', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(initial.code, 0, initial.stderr);

    const device = hostname();
    const db = new DatabaseSync(fixture.dbPath);
    try {
      const insertSession = db.prepare(`
        INSERT INTO session_usage(device, source, session_id, model, input_tokens, total_tokens)
        VALUES (?, 'Claude Code', ?, '<synthetic>', ?, ?)
      `);
      insertSession.run(device, 'remove:<synthetic>', 0, 0);
      insertSession.run(device, 'keep-annotation:<synthetic>', 0, 0);
      insertSession.run(device, 'keep-usage:<synthetic>', 1, 1);
      insertSession.run(device, 'remove-event:<synthetic>', 0, 0);
      db.prepare(`
        INSERT INTO session_annotations(device, source, session_id)
        VALUES (?, 'Claude Code', 'keep-annotation:<synthetic>')
      `).run(device);
      db.prepare(`
        INSERT INTO token_events(event_id, device, source, session_id, timestamp, model)
        VALUES ('placeholder-event', ?, 'Claude Code', 'remove-event:<synthetic>', '2026-08-09T00:00:00Z', '<synthetic>')
      `).run(device);
      db.prepare(`
        INSERT INTO daily_usage(device, source, usage_date, model)
        VALUES (?, 'Claude Code', '2026-08-09', '<synthetic>')
      `).run(device);
    } finally {
      db.close();
    }

    const cleaned = await runNode([
      'src/collect.ts', '--sources=claude', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], { ...fixture.env, TOKEN_WORK_COLLECT_REASON: 'scheduled' });
    assert.equal(cleaned.code, 0, cleaned.stderr);
    const summary = JSON.parse(cleaned.stdout);
    assert.match(summary.backup?.fileName || '', /scheduled-collect-repair/);

    const after = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.deepEqual(after.prepare(`
        SELECT session_id AS sessionId, total_tokens AS totalTokens
        FROM session_usage
        WHERE source = 'Claude Code' AND instr(session_id, '<synthetic>') > 0
        ORDER BY session_id
      `).all().map(row => ({ ...row })), [
        { sessionId: 'keep-annotation:<synthetic>', totalTokens: 0 },
        { sessionId: 'keep-usage:<synthetic>', totalTokens: 1 }
      ]);
      assert.equal(after.prepare(`SELECT COUNT(*) AS count FROM session_annotations WHERE session_id = 'keep-annotation:<synthetic>'`).get().count, 1);
      assert.equal(after.prepare(`SELECT COUNT(*) AS count FROM token_events WHERE model = '<synthetic>'`).get().count, 0);
      assert.equal(after.prepare(`SELECT COUNT(*) AS count FROM daily_usage WHERE model = '<synthetic>'`).get().count, 0);
    } finally {
      after.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect apply writes temp SQLite with backup and before/after counts', async () => {
  const fixture = createCollectorFixture();
  try {
    const result = await runNode([
      'src/collect.ts',
      '--sources=claude,codex,cursor',
      '--db',
      fixture.dbPath,
      '--apply',
      '--yes',
      '--json'
    ], fixture.env);
    assert.equal(result.code, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.mode, 'apply');
    assert.equal(summary.before.sessionRows, 0);
    assert.ok(summary.after.sessionRows >= 3);
    assert.ok(summary.after.tokenEvents >= 1);
    assert.ok(summary.after.collectionRuns >= 3);
    assert.ok(summary.backup?.path);
    assert.equal(existsSync(summary.backup.path), true);

    const db = new DatabaseSync(fixture.dbPath);
    let legacyEventId;
    let eventCount;
    let runCount;
    try {
      assert.ok(Number(db.prepare('SELECT COUNT(*) AS count FROM session_usage').get().count) >= 3);
      assert.ok(Number(db.prepare('SELECT COUNT(*) AS count FROM token_events').get().count) >= 1);
      assert.ok(Number(db.prepare('SELECT COUNT(*) AS count FROM collection_runs').get().count) >= 3);
      const codexSessions = db.prepare(`
        SELECT session_id AS sessionId, model, total_tokens AS totalTokens
        FROM session_usage
        WHERE source = 'Codex CLI'
        ORDER BY model
      `).all();
      assert.deepEqual(codexSessions.map(row => [row.model, row.totalTokens]), [
        ['gpt-5.3-codex', 100],
        ['gpt-5.4-mini', 50]
      ]);
      const claudeSessions = db.prepare(`
        SELECT model, total_tokens AS totalTokens
        FROM session_usage
        WHERE source = 'Claude Code'
        ORDER BY model, total_tokens DESC
      `).all();
      assert.deepEqual(claudeSessions.map(row => [row.model, row.totalTokens]), [
        ['claude-opus-4-6', 72],
        ['claude-sonnet-4-5', 140],
        ['claude-sonnet-4-5', 81]
      ]);

      eventCount = db.prepare('SELECT COUNT(*) AS count FROM token_events').get().count;
      runCount = db.prepare('SELECT COUNT(*) AS count FROM collection_runs').get().count;
      const migratedEvent = db.prepare(`
        SELECT event_id AS eventId
        FROM token_events
        WHERE source = 'Codex CLI' AND model = 'gpt-5.4-mini'
      `).get();
      legacyEventId = codexEventId({
        sessionId: 'local:codex:codex-session:gpt-5.3-codex',
        timestamp: '2026-06-17T02:05:00.000Z',
        model: 'gpt-5.4-mini',
        tokens: { input: 40, output: 10, cacheRead: 0, cacheWrite: 0, reasoning: 2 },
        index: 1
      });
      assert.notEqual(migratedEvent.eventId, legacyEventId);
      db.prepare('UPDATE token_events SET event_id = ? WHERE event_id = ?').run(legacyEventId, migratedEvent.eventId);
    } finally {
      db.close();
    }

    const second = await runNode([
      'src/collect.ts',
      '--sources=claude,codex,cursor',
      '--db',
      fixture.dbPath,
      '--apply',
      '--yes',
      '--json'
    ], { ...fixture.env, SCHEDULED_COLLECT_ENABLED: '1' });
    assert.equal(second.code, 0, second.stderr);
    const afterMigration = new DatabaseSync(fixture.dbPath);
    try {
      assert.equal(afterMigration.prepare('SELECT COUNT(*) AS count FROM token_events').get().count, eventCount);
      assert.equal(afterMigration.prepare('SELECT COUNT(*) AS count FROM collection_runs').get().count, runCount);
      assert.equal(afterMigration.prepare('SELECT COUNT(*) AS count FROM token_events WHERE event_id = ?').get(legacyEventId).count, 0);
      assert.equal(afterMigration.prepare(`
        SELECT COUNT(*) AS count FROM token_events
        WHERE source = 'Codex CLI' AND model = 'gpt-5.4-mini'
      `).get().count, 1);
      afterMigration.prepare(`
        UPDATE session_usage
        SET last_activity = '2026-07-19T12:00:00.000Z', cost_usd = 999
        WHERE source = 'Cursor'
      `).run();
      // gpt-5.4-mini 未定价，成本修复会跳过；只污染会回写的行
      afterMigration.prepare("UPDATE daily_usage SET cost_usd = 999 WHERE model != 'gpt-5.4-mini'").run();
    } finally {
      afterMigration.close();
    }

    const backupDir = join(fixture.dir, 'backups');
    const existingBackups = readdirSync(backupDir).filter(name => name.endsWith('.sqlite'));
    assert.equal(existingBackups.length, 1);
    const oldTime = new Date(Date.now() - 25 * 60 * 60 * 1000);
    utimesSync(join(backupDir, existingBackups[0]), oldTime, oldTime);

    const unchanged = await runNode([
      'src/collect.ts',
      '--sources=claude,codex,cursor',
      '--db',
      fixture.dbPath,
      '--apply',
      '--yes',
      '--json'
    ], { ...fixture.env, SCHEDULED_COLLECT_ENABLED: '1' });
    assert.equal(unchanged.code, 0, unchanged.stderr);
    const refreshed = JSON.parse(unchanged.stdout);
    assert.ok(refreshed.backup?.path, unchanged.stderr);
    assert.equal(existsSync(refreshed.backup.path), true);
    // 污染的 cost_usd 触发成本修复，走 protectedMutation 的 repair 备份（不受 24h 限流）
    assert.equal(
      readdirSync(backupDir).filter(name => name.endsWith('-scheduled-collect-repair.sqlite')).length,
      1
    );
    const afterRepair = new DatabaseSync(fixture.dbPath);
    try {
      assert.equal(afterRepair.prepare('SELECT COUNT(*) AS count FROM daily_usage WHERE cost_usd = 999').get().count, 0);
      assert.equal(afterRepair.prepare('SELECT COUNT(*) AS count FROM session_usage WHERE cost_usd = 999').get().count, 0);
    } finally {
      afterRepair.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('token-work collect wrapper defaults to dry-run-only writes when requested', async () => {
  const fixture = createCollectorFixture();
  try {
    const result = await runNode([
      'src/cli.ts',
      'collect',
      '--sources=claude',
      '--db',
      fixture.dbPath,
      '--dry-run',
      '--json'
    ], fixture.env);
    assert.equal(result.code, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.mode, 'dry-run');
    assert.equal(existsSync(fixture.dbPath), false);
  } finally {
    cleanupFixture(fixture);
  }
});

function createCollectorFixture() {
  const dir = tempDir();
  const claudeRoot = join(dir, 'claude');
  const codexHome = join(dir, 'codex');
  const cursorRoot = join(dir, 'cursor');
  const cursorStorage = join(cursorRoot, 'User', 'globalStorage');
  mkdirSync(join(claudeRoot, 'projects', 'token-work'), { recursive: true });
  mkdirSync(join(codexHome, 'sessions', '2026', '06', '17'), { recursive: true });
  mkdirSync(cursorStorage, { recursive: true });

  writeFileSync(join(claudeRoot, 'projects', 'token-work', 'claude-session.jsonl'), [
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-06-17T01:00:00.000Z',
      requestId: 'req-1',
      message: {
        id: 'msg-1',
        model: 'claude-sonnet-4-5',
        usage: {
          input_tokens: 100,
          output_tokens: 25,
          cache_read_input_tokens: 10,
          cache_creation_input_tokens: 5
        }
      }
    }),
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-06-17T01:05:00.000Z',
      requestId: 'req-1-opus',
      message: {
        id: 'msg-1-opus',
        model: 'claude-opus-4-6',
        usage: {
          input_tokens: 50,
          output_tokens: 20,
          cache_read_input_tokens: 2,
          cache_creation_input_tokens: 0
        }
      }
    })
  ].join('\n'), 'utf8');

  writeFileSync(join(claudeRoot, 'projects', 'token-work', 'claude-session-2.jsonl'), [
    JSON.stringify({
      type: 'assistant',
      timestamp: '2026-06-17T01:30:00.000Z',
      requestId: 'req-2',
      message: {
        id: 'msg-2',
        model: 'claude-sonnet-4-5',
        usage: {
          input_tokens: 60,
          output_tokens: 15,
          cache_read_input_tokens: 4,
          cache_creation_input_tokens: 2
        }
      }
    })
  ].join('\n'), 'utf8');

  writeFileSync(join(codexHome, 'sessions', '2026', '06', '17', 'codex-session.jsonl'), [
    JSON.stringify({ type: 'session_meta', payload: { id: 'codex-session', cwd: join(dir, 'repo'), originator: 'codex-tui' } }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.3-codex' } }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-06-17T02:00:00.000Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 80, output_tokens: 20, cached_input_tokens: 5, reasoning_output_tokens: 3 },
          total_token_usage: { input_tokens: 80, output_tokens: 20, cached_input_tokens: 5, reasoning_output_tokens: 3 }
        }
      }
    }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4-mini' } }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-06-17T02:05:00.000Z',
      payload: {
        type: 'token_count',
        info: {
          last_token_usage: { input_tokens: 40, output_tokens: 10, cached_input_tokens: 0, reasoning_output_tokens: 2 },
          total_token_usage: { input_tokens: 120, output_tokens: 30, cached_input_tokens: 5, reasoning_output_tokens: 5 }
        }
      }
    })
  ].join('\n'), 'utf8');

  const cursorDb = new DatabaseSync(join(cursorStorage, 'state.vscdb'));
  try {
    cursorDb.exec('CREATE TABLE cursorDiskKV(key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    cursorDb.prepare('INSERT INTO cursorDiskKV(key, value) VALUES (?, ?)').run(
      'bubbleId:composer-1:bubble-1',
      JSON.stringify({
        conversationId: 'cursor-conversation-1',
        createdAt: '2026-06-17T03:00:00.000Z',
        modelInfo: { modelName: 'claude-sonnet-4-5' },
        tokenCount: {
          inputTokens: 120,
          outputTokens: 35
        }
      })
    );
  } finally {
    cursorDb.close();
  }

  const configPath = join(dir, 'collectors.json');
  writeFileSync(configPath, JSON.stringify({
    collectors: {
      claude: { roots: [claudeRoot], includeDesktopLocalAgent: false },
      codex: { homes: [codexHome], sessionSubdirs: ['sessions'] },
      cursor: { roots: [cursorRoot] }
    }
  }), 'utf8');

  return {
    dir,
    claudeRoot,
    codexHome,
    dbPath: join(dir, 'usage.sqlite'),
    env: {
      TOKEN_WORK_CONFIG: configPath,
      NODE_OPTIONS: '--no-warnings'
    }
  };
}

function createWorkBuddyIdentityFixture() {
  const dir = tempDir();
  const tracesDir = join(dir, 'workbuddy', 'traces', '12345');
  const sessionsDir = join(dir, 'workbuddy', 'sessions');
  mkdirSync(tracesDir, { recursive: true });
  mkdirSync(sessionsDir, { recursive: true });
  const tracePath = join(tracesDir, 'trace_fixture_identity.json');
  const siblingTracePath = join(tracesDir, 'trace_fixture_identity_extra.json');
  writeFileSync(tracePath, JSON.stringify({
    trace: {
      traceId: 'trace_fixture_identity',
      workerPid: 12345,
      startedAt: '2026-06-17T02:00:00.000Z',
      endedAt: '2026-06-17T02:01:00.000Z',
      modelInfo: { models: ['glm-5.2'] }
    },
    spans: [{
      spanId: 'span_fixture_identity',
      type: 'generation',
      startedAt: '2026-06-17T02:00:30.000Z',
      toolOutput: JSON.stringify({
        model: 'auto',
        usage: { prompt_tokens: 100, completion_tokens: 20 }
      })
    }]
  }), 'utf8');
  writeFileSync(join(sessionsDir, '12345.json'), JSON.stringify({
    sessionId: 'transient-session', cwd: join(dir, 'workspace')
  }), 'utf8');
  const configPath = join(dir, 'collectors.json');
  writeFileSync(configPath, JSON.stringify({
    collectors: {
      workbuddy: {
        root: join(dir, 'workbuddy'),
        tracesDir: join(dir, 'workbuddy', 'traces'),
        sessionsDir
      }
    }
  }), 'utf8');
  return {
    dir,
    dbPath: join(dir, 'usage.sqlite'),
    device: hostname(),
    tracePath,
    siblingTracePath,
    env: { TOKEN_WORK_CONFIG: configPath, NODE_OPTIONS: '--no-warnings' }
  };
}

function createForkedCodexFixture() {
  const dir = tempDir();
  const codexHome = join(dir, 'codex');
  const sessionDir = join(codexHome, 'sessions', '2026', '06', '17');
  mkdirSync(sessionDir, { recursive: true });
  const tokenCount = (timestamp, inputTokens) => JSON.stringify({
    type: 'event_msg',
    timestamp,
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: inputTokens },
        last_token_usage: { input_tokens: inputTokens }
      }
    }
  });
  writeFileSync(join(sessionDir, 'parent.jsonl'), [
    JSON.stringify({ type: 'session_meta', payload: { id: 'parent', timestamp: '2026-06-17T02:00:00.000Z', originator: 'codex-tui' } }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4-mini' } }),
    tokenCount('2026-06-17T02:00:00.000Z', 100),
    tokenCount('2026-06-17T02:04:00.000Z', 150)
  ].join('\n'), 'utf8');
  writeFileSync(join(sessionDir, 'child.jsonl'), [
    JSON.stringify({
      type: 'session_meta',
      payload: {
        id: 'child_1',
        parent_thread_id: 'parent',
        forked_from_id: 'parent',
        timestamp: '2026-06-17T02:05:00.000Z',
        originator: 'codex-tui'
      }
    }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4-mini' } }),
    tokenCount('2026-06-17T02:05:00.000Z', 100),
    tokenCount('2026-06-17T02:05:00.001Z', 150),
    tokenCount('2026-06-17T02:06:00.000Z', 170)
  ].join('\n'), 'utf8');
  const configPath = join(dir, 'collectors.json');
  writeFileSync(configPath, JSON.stringify({
    collectors: { codex: { homes: [codexHome], sessionSubdirs: ['sessions'] } }
  }), 'utf8');
  return {
    dir,
    codexHome,
    dbPath: join(dir, 'usage.sqlite'),
    env: { TOKEN_WORK_CONFIG: configPath }
  };
}

function createStaleBaselineCodexFixture() {
  const dir = tempDir();
  const codexHome = join(dir, 'codex');
  const sessionDir = join(codexHome, 'sessions', '2026', '06', '17');
  mkdirSync(sessionDir, { recursive: true });
  const tokenCount = (timestamp, totalTokens, lastTokens) => JSON.stringify({
    type: 'event_msg',
    timestamp,
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: totalTokens },
        last_token_usage: { input_tokens: lastTokens }
      }
    }
  });
  writeFileSync(join(sessionDir, 'parent.jsonl'), [
    JSON.stringify({ type: 'session_meta', payload: { id: 'baseline-parent', timestamp: '2026-06-17T02:00:00.000Z', originator: 'codex-tui' } }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4-mini' } }),
    tokenCount('2026-06-17T02:00:00.000Z', 1_000_000_000, 1_000_000_000)
  ].join('\n'), 'utf8');
  writeFileSync(join(sessionDir, 'child.jsonl'), [
    JSON.stringify({
      type: 'session_meta',
      payload: {
        id: 'baseline-child',
        parent_thread_id: 'baseline-parent',
        forked_from_id: 'baseline-parent',
        timestamp: '2026-06-17T02:05:00.000Z',
        originator: 'codex-tui'
      }
    }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4-mini' } }),
    // First child total exceeds the parent baseline by 100M — the counter
    // mismatch must be absorbed, not billed as a turn.
    tokenCount('2026-06-17T02:05:00.000Z', 1_100_000_000, 500),
    tokenCount('2026-06-17T02:05:00.001Z', 1_100_000_150, 150),
    tokenCount('2026-06-17T02:06:00.000Z', 1_100_000_170, 20)
  ].join('\n'), 'utf8');
  const configPath = join(dir, 'collectors.json');
  writeFileSync(configPath, JSON.stringify({
    collectors: { codex: { homes: [codexHome], sessionSubdirs: ['sessions'] } }
  }), 'utf8');
  return {
    dir,
    dbPath: join(dir, 'usage.sqlite'),
    env: { TOKEN_WORK_CONFIG: configPath }
  };
}

function createResettingCodexFixture() {
  const dir = tempDir();
  const codexHome = join(dir, 'codex');
  const sessionDir = join(codexHome, 'sessions');
  mkdirSync(sessionDir, { recursive: true });
  const tokenCount = (timestamp, totalTokens, lastTokens) => JSON.stringify({
    type: 'event_msg',
    timestamp,
    payload: {
      type: 'token_count',
      info: {
        total_token_usage: { input_tokens: totalTokens },
        last_token_usage: { input_tokens: lastTokens }
      }
    }
  });
  writeFileSync(join(sessionDir, 'reset.jsonl'), [
    JSON.stringify({ type: 'session_meta', payload: { id: 'reset', originator: 'codex-tui' } }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4-mini' } }),
    tokenCount('2026-06-17T02:00:00.000Z', 100, 100),
    tokenCount('2026-06-17T02:01:00.000Z', 150, 50),
    tokenCount('2026-06-17T02:02:00.000Z', 20, 20)
  ].join('\n'), 'utf8');
  const configPath = join(dir, 'collectors.json');
  writeFileSync(configPath, JSON.stringify({
    collectors: { codex: { homes: [codexHome], sessionSubdirs: ['sessions'] } }
  }), 'utf8');
  return {
    dir,
    dbPath: join(dir, 'usage.sqlite'),
    env: { TOKEN_WORK_CONFIG: configPath }
  };
}

function createUnresolvedForkedCodexFixture() {
  const dir = tempDir();
  const codexHome = join(dir, 'codex');
  const sessionDir = join(codexHome, 'sessions');
  mkdirSync(sessionDir, { recursive: true });
  writeFileSync(join(sessionDir, 'child.jsonl'), [
    JSON.stringify({
      type: 'session_meta',
      payload: {
        id: 'child',
        parent_thread_id: 'missing-parent',
        forked_from_id: 'missing-parent',
        timestamp: '2026-06-17T02:00:00.000Z',
        originator: 'codex-tui'
      }
    }),
    JSON.stringify({ type: 'turn_context', payload: { model: 'gpt-5.4-mini' } }),
    JSON.stringify({
      type: 'event_msg',
      timestamp: '2026-06-17T02:00:01.000Z',
      payload: {
        type: 'token_count',
        info: {
          total_token_usage: { input_tokens: 100 },
          last_token_usage: { input_tokens: 100 }
        }
      }
    })
  ].join('\n'), 'utf8');
  const configPath = join(dir, 'collectors.json');
  writeFileSync(configPath, JSON.stringify({
    collectors: { codex: { homes: [codexHome], sessionSubdirs: ['sessions'] } }
  }), 'utf8');
  return {
    dir,
    dbPath: join(dir, 'usage.sqlite'),
    env: { TOKEN_WORK_CONFIG: configPath }
  };
}

function createOpenClawArchiveFixture({ includeArchivedHistory = false } = {}) {
  const dir = tempDir();
  const agentRoot = join(dir, 'openclaw');
  const sessionDir = join(agentRoot, 'main', 'sessions');
  mkdirSync(sessionDir, { recursive: true });
  const transcript = [
    JSON.stringify({ type: 'model_change', modelId: 'gpt-5.4-mini', provider: 'openai' }),
    JSON.stringify({
      type: 'message',
      message: {
        role: 'assistant',
        usage: { input: 10 }
      }
    })
  ].join('\n');
  const archivedTranscript = includeArchivedHistory
    ? [
        JSON.stringify({ type: 'model_change', modelId: 'gpt-5.4-mini', provider: 'openai' }),
        JSON.stringify({
          type: 'message',
          message: {
            role: 'assistant',
            usage: { input: 7 }
          }
        }),
        transcript
      ].join('\n')
    : transcript;
  writeFileSync(join(sessionDir, 'session-1.jsonl'), transcript, 'utf8');
  writeFileSync(join(sessionDir, 'session-1.jsonl.deleted.2026-06-17'), archivedTranscript, 'utf8');
  const configPath = join(dir, 'collectors.json');
  writeFileSync(configPath, JSON.stringify({
    collectors: { openclaw: { agentRoots: [agentRoot] } }
  }), 'utf8');
  return {
    dir,
    dbPath: join(dir, 'usage.sqlite'),
    env: { TOKEN_WORK_CONFIG: configPath }
  };
}

// ---------------------------------------------------------------------------
// Ark auto 归因（claude-code 采集器 + claude-settings + 一次性 DB 迁移）
// ---------------------------------------------------------------------------

const ARK_SIGNATURE = {
  service_tier: 'standard',
  speed: 'standard',
  inference_geo: '',
  iterations: []
};

function assistantLine({ model, usage, id }: {
  model: string;
  usage: Record<string, unknown>;
  id?: string;
}) {
  return JSON.stringify({
    type: 'assistant',
    timestamp: '2026-09-16T08:00:00.000Z',
    message: {
      id: id || 'msg_01',
      role: 'assistant',
      model,
      usage: { input_tokens: 100, output_tokens: 20, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, ...usage }
    },
    requestId: 'req_01'
  });
}

async function withClaudeConfigDir({ settingsEnv }, fn) {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-ark-'));
  const projectsDir = join(dir, 'projects', 'demo');
  mkdirSync(projectsDir, { recursive: true });
  if (settingsEnv) {
    writeFileSync(join(dir, 'settings.json'), JSON.stringify({ env: settingsEnv }));
  }
  const previous = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = dir;
  resetClaudeRequestModelCache();
  try {
    // Await before cleanup: a bare `return fn(...)` would run finally —
    // deleting the fixture directory — before the async body finishes.
    return await fn(dir, projectsDir);
  } finally {
    if (previous === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = previous;
    resetClaudeRequestModelCache();
    rmSync(dir, { recursive: true, force: true });
  }
}

test('configured request model resolves from Claude Code settings', () => {
  withClaudeConfigDir({ settingsEnv: { ANTHROPIC_MODEL: 'Ark-Code-Latest' } }, () => {
    assert.equal(configuredClaudeRequestModel(), 'ark-code-latest');
  });
  withClaudeConfigDir({ settingsEnv: {} }, () => {
    assert.equal(configuredClaudeRequestModel(), null);
  });
  // A configured "auto" is opaque and must not be returned as the specific model.
  withClaudeConfigDir({ settingsEnv: { ANTHROPIC_MODEL: 'auto' } }, () => {
    assert.equal(configuredClaudeRequestModel(), null);
  });
});

test('Ark auto responses display the configured request model', async () => {
  await withClaudeConfigDir({ settingsEnv: { ANTHROPIC_MODEL: 'ark-code-latest' } }, async (dir, projectsDir) => {
    writeFileSync(join(projectsDir, 'session.jsonl'), [
      assistantLine({ model: 'auto', usage: ARK_SIGNATURE, id: 'msg_ark' }),
      // Bare "auto" without Ark gateway fields stays unresolved, never mispriced.
      assistantLine({ model: 'auto', usage: {}, id: 'msg_bare' }),
      assistantLine({ model: 'claude-sonnet-5', usage: {}, id: 'msg_plain' })
    ].join('\n'));

    const result = await collect(null);
    const models = result.modelsJson.entries.map(entry => entry.model).sort();
    assert.deepEqual(models, ['ark-code-latest', 'auto', 'claude-sonnet-5']);
  });
});

test('Ark auto falls back to ark-auto when no request model is configured', async () => {
  await withClaudeConfigDir({ settingsEnv: null }, async (dir, projectsDir) => {
    writeFileSync(join(projectsDir, 'session.jsonl'), assistantLine({ model: 'auto', usage: ARK_SIGNATURE }));
    const result = await collect(null);
    assert.deepEqual(result.modelsJson.entries.map(entry => entry.model), ['ark-auto']);
  });
});

test('historical auto and ark-auto duplicates collapse into the configured model on reopen', async () => {
  await withClaudeConfigDir({ settingsEnv: { ANTHROPIC_MODEL: 'ark-code-latest' } }, (dir) => {
    const dbPath = join(dir, 'usage.sqlite');

    // First open: seed legacy rows once the one-shot migration has nothing to do.
    {
      const db = openDb(dbPath);
      const insertEvent = db.prepare(`
        INSERT INTO token_events (
          event_id, device, source, session_id, timestamp, model,
          input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
          reasoning_tokens, privacy_level
        ) VALUES (?, 'dev', 'Claude Code', ?, '2026-09-15T00:00:00.000Z', ?, 10, 2, 3, 0, 0, 'safe')
      `);
      // The same response captured under all three eras of session suffixes:
      // only the canonical copy must survive.
      insertEvent.run('evt-can', 'local:claude:s1:ark-code-latest', 'ark-code-latest');
      insertEvent.run('evt-dup1', 'local:claude:s1:auto', 'ark-code-latest');
      insertEvent.run('evt-dup2', 'local:claude:s1:ark-auto', 'ark-code-latest');
      // Orphan legacy rows (no canonical twin) are renamed, never dropped.
      insertEvent.run('evt-orphan-auto', 'sess-1', 'auto');
      insertEvent.run('evt-orphan-ark', 'sess-1', 'ark-auto');
      db.prepare(`
        INSERT INTO daily_usage (device, source, usage_date, model, input_tokens, total_tokens, cost_usd)
        VALUES ('dev', 'Claude Code', '2026-09-15', 'auto', 100, 100, 0.1)
      `).run();
      db.prepare(`
        INSERT INTO daily_usage (device, source, usage_date, model, input_tokens, total_tokens)
        VALUES ('dev', 'WorkBuddy', '2026-09-15', 'auto', 7, 7)
      `).run();
      const insertSession = db.prepare(`
        INSERT INTO session_usage (device, source, session_id, model, input_tokens, total_tokens)
        VALUES ('dev', 'Claude Code', ?, ?, 12, 15)
      `);
      insertSession.run('local:claude:s1:ark-code-latest', 'ark-code-latest');
      insertSession.run('local:claude:s1:auto', 'ark-code-latest');
      insertSession.run('local:claude:s1:ark-auto', 'ark-auto');
      insertSession.run('sess-1', 'auto');
      db.close();
    }

    // Reopen triggers the one-shot repair; other sources keep their rows.
    {
      const db = openDb(dbPath);
      // Duplicate copies of the same response are gone; orphans renamed.
      const events = db.prepare("SELECT event_id, session_id, model FROM token_events WHERE source = 'Claude Code' ORDER BY event_id").all();
      assert.deepEqual(events.map(row => row.event_id), ['evt-can', 'evt-orphan-ark', 'evt-orphan-auto']);
      assert.ok(events.every(row => row.model === 'ark-code-latest'));
      // Daily is rebuilt from token_events — 3 surviving events of
      // 10 input / 2 output / 3 cache-read each = 30/6/9, total 45 —
      // replacing the stale seeded legacy daily rows.
      const daily = db.prepare("SELECT model, input_tokens, output_tokens, cache_read_tokens, total_tokens, cost_usd FROM daily_usage WHERE source = 'Claude Code'").all();
      assert.equal(daily.length, 1);
      assert.equal(daily[0].model, 'ark-code-latest');
      assert.equal(daily[0].input_tokens, 30);
      assert.equal(daily[0].output_tokens, 6);
      assert.equal(daily[0].cache_read_tokens, 9);
      assert.equal(daily[0].total_tokens, 45);
      const expectedCost = calculateCost('ark-code-latest', { input: 30, output: 6, cacheRead: 9, cacheWrite: 0, reasoning: 0 });
      assert.ok(Math.abs(Number(daily[0].cost_usd) - expectedCost) < 1e-9);
      // Rows from other sources are never touched.
      assert.equal(db.prepare("SELECT total_tokens FROM daily_usage WHERE source = 'WorkBuddy'").get().total_tokens, 7);
      // Legacy-suffix sessions with a canonical twin are dropped; the rest renamed.
      const sessions = db.prepare("SELECT session_id, model FROM session_usage WHERE source = 'Claude Code' ORDER BY session_id").all();
      assert.deepEqual(sessions.map(row => row.session_id), ['local:claude:s1:ark-code-latest', 'sess-1']);
      assert.ok(sessions.every(row => row.model === 'ark-code-latest'));
      // A second reopen must be a no-op.
      db.close();
      const again = openDb(dbPath);
      assert.equal(again.prepare("SELECT total_tokens FROM daily_usage WHERE model = 'ark-code-latest'").get().total_tokens, 45);
      assert.equal(again.prepare("SELECT count(*) AS n FROM token_events WHERE source = 'Claude Code'").get().n, 3);
      again.close();
    }

    // Repair is backed up before it runs.
    const backups = readdirSync(join(dir, 'backups'));
    assert.ok(backups.some(name => name.includes('ark-auto-model-rename')));
  });
});

test('model-name repair skips backup when only twinless legacy suffixes remain', async () => {
  await withClaudeConfigDir({ settingsEnv: { ANTHROPIC_MODEL: 'ark-code-latest' } }, async (dir) => {
    const dbPath = join(dir, 'usage.sqlite');
    const insertEvent = (db, eventId, sessionId) => db.prepare(`
      INSERT INTO token_events (
        event_id, device, source, session_id, timestamp, model,
        input_tokens, output_tokens, cache_read_tokens, cache_creation_tokens,
        reasoning_tokens, privacy_level
      ) VALUES (?, 'dev', 'Claude Code', ?, '2026-09-15T00:00:00.000Z', 'claude-sonnet-5', 10, 2, 3, 0, 0, 'safe')
    `).run(eventId, sessionId);
    const insertSession = (db, sessionId) => db.prepare(`
      INSERT INTO session_usage (device, source, session_id, model, input_tokens, total_tokens)
      VALUES ('dev', 'Claude Code', ?, 'claude-sonnet-5', 12, 15)
    `).run(sessionId);

    // 无孪生的 legacy 后缀行是唯一遗留时，修复必须整体跳过（不备份、不改数据）。
    {
      const db = openDb(dbPath);
      insertEvent(db, 'evt-orphan', 'sess-9:auto');
      insertSession(db, 'sess-9:auto');
      db.close();
      const db2 = openDb(dbPath);
      assert.equal(db2.prepare("SELECT count(*) AS n FROM token_events WHERE event_id = 'evt-orphan'").get().n, 1);
      db2.close();
      const backupDir = join(dir, 'backups');
      const hasRenameBackup = existsSync(backupDir)
        && readdirSync(backupDir).some(name => name.includes('ark-auto-model-rename'));
      assert.equal(hasRenameBackup, false);
    }

    // canonical 孪生出现后，下一次打开必须照常清理并先备份。
    {
      const db = openDb(dbPath);
      insertEvent(db, 'evt-twin', 'sess-9:ark-code-latest');
      insertSession(db, 'sess-9:ark-code-latest');
      db.close();
      const db2 = openDb(dbPath);
      assert.equal(db2.prepare("SELECT count(*) AS n FROM token_events WHERE event_id = 'evt-orphan'").get().n, 0);
      assert.equal(db2.prepare("SELECT count(*) AS n FROM token_events WHERE event_id = 'evt-twin'").get().n, 1);
      assert.equal(db2.prepare("SELECT count(*) AS n FROM session_usage WHERE session_id = 'sess-9:auto'").get().n, 0);
      assert.equal(db2.prepare("SELECT count(*) AS n FROM session_usage WHERE session_id = 'sess-9:ark-code-latest'").get().n, 1);
      db2.close();
      const backupDir = join(dir, 'backups');
      assert.ok(readdirSync(backupDir).some(name => name.includes('ark-auto-model-rename')));
    }
  });
});

test('collect rebuilds DeepSeek Harness daily and session totals from every stored event', async () => {
  const fixture = createDeepSeekHarnessFixture();
  try {
    const first = await runNode([
      'src/collect.ts', '--sources=deepseek-harness', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(first.code, 0, first.stderr);

    // Harness 会话累计消耗继续增长：第二次采集只上报增量。
    writeFileSync(fixture.sessionPath, fixture.snapshot(1_800, 900, 3_200, 200, 200));

    const second = await runNode([
      'src/collect.ts', '--sources=deepseek-harness', '--db', fixture.dbPath, '--apply', '--yes', '--json'
    ], fixture.env);
    assert.equal(second.code, 0, second.stderr);

    const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      const eventTotal = db.prepare(`
        SELECT sum(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens + reasoning_tokens) AS total
        FROM token_events WHERE source = 'DeepSeek Harness'
      `).get().total;
      assert.equal(eventTotal, 1_800 + 900 + 3_200 + 200);
      // daily/session 必须等于全部事件之和，而不是最后一次 delta。
      assert.deepEqual(db.prepare(`
        SELECT sum(total_tokens) AS total FROM daily_usage WHERE source = 'DeepSeek Harness'
      `).all().map(row => row.total), [eventTotal]);
      assert.deepEqual(db.prepare(`
        SELECT total_tokens AS total FROM session_usage WHERE source = 'DeepSeek Harness'
      `).all().map(row => row.total), [eventTotal]);
    } finally {
      db.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('collect rebuilds ZCode daily and session totals from every stored event', async () => {
  const fixture = createZcodeFixture();
  const args = ['src/collect.ts', '--sources=zcode', '--db', fixture.dbPath, '--apply', '--yes', '--json'];
  const incremental = { ...fixture.env, TOKEN_WORK_COLLECT_REASON: 'scheduled', TOKEN_WORK_SCHEDULED_INCREMENTAL: '1' };
  try {
    const first = await runNode(args, fixture.env);
    assert.equal(first.code, 0, first.stderr);
    assertZcodeTotals(fixture.dbPath, { a: 1, b: 1 });

    // 历史遗留行：按工作区归并时期写入的会话行没有工作区，下一次采集须按 CLI 会话表补回
    const legacy = new DatabaseSync(fixture.dbPath);
    legacy.prepare(`UPDATE session_usage SET project_path = NULL WHERE source = 'ZCode' AND session_id = 'sess_b'`).run();
    legacy.close();

    // 会话续接追加请求：增量只读变更文件，会话行仍须等于全部事件之和
    writeFileSync(fixture.rolloutA, [zcodeLine('req-1', 'sess_a'), zcodeLine('req-2', 'sess_a')].join('\n'));
    markStale(fixture.rolloutB);
    const second = await runNode(args, incremental);
    assert.equal(second.code, 0, second.stderr);
    assertZcodeTotals(fixture.dbPath, { a: 2, b: 1 });

    // 换成另一个会话变更：未变更会话的会话行不得被工作区聚合行取代
    writeFileSync(fixture.rolloutB, [zcodeLine('req-1', 'sess_b'), zcodeLine('req-2', 'sess_b')].join('\n'));
    markStale(fixture.rolloutA);
    const third = await runNode(args, incremental);
    assert.equal(third.code, 0, third.stderr);
    assertZcodeTotals(fixture.dbPath, { a: 2, b: 2 });

    // 无变更的增量采集：会话行保持不变
    const fourth = await runNode(args, incremental);
    assert.equal(fourth.code, 0, fourth.stderr);
    assertZcodeTotals(fixture.dbPath, { a: 2, b: 2 });

    // 无事件的遗留会话行须清理，但带用户批注的行保留：会话列表按会话行左连接批注，删行会让批注从界面消失
    const ghost = new DatabaseSync(fixture.dbPath);
    const device = ghost.prepare(`SELECT device FROM session_usage LIMIT 1`).get().device;
    const insertGhost = ghost.prepare(`
      INSERT INTO session_usage (device, source, session_id, model, project_path, updated_at)
      VALUES (?, 'ZCode', ?, 'glm-5.3', 'project-g', datetime('now'))
    `);
    insertGhost.run(device, 'sess_ghost_plain');
    insertGhost.run(device, 'sess_ghost_annotated');
    ghost.prepare(`
      INSERT INTO session_annotations (device, source, session_id, project_alias)
      VALUES (?, 'ZCode', 'sess_ghost_annotated', 'project-g')
    `).run(device);
    ghost.close();

    const fifth = await runNode(args, incremental);
    assert.equal(fifth.code, 0, fifth.stderr);
    assertZcodeTotals(fixture.dbPath, { a: 2, b: 2 }, ['sess_ghost_annotated']);

    // 滚动截断：当前文件只剩最近请求,本次未解析到的历史事件必须保留（实测真实文件只留数小时）
    writeFileSync(fixture.rolloutA, zcodeLine('req-1', 'sess_a'));
    const sixth = await runNode(args, fixture.env);
    assert.equal(sixth.code, 0, sixth.stderr);
    assertZcodeTotals(fixture.dbPath, { a: 2, b: 2 }, ['sess_ghost_annotated']);

    // rollout 文件被整体清理同样不等于删除历史：事件与工作区映射保持不变
    rmSync(fixture.rolloutB, { force: true });
    const seventh = await runNode(args, fixture.env);
    assert.equal(seventh.code, 0, seventh.stderr);
    assertZcodeTotals(fixture.dbPath, { a: 2, b: 2 }, ['sess_ghost_annotated']);

    // 半行写入/损坏行也不得触发删除
    writeFileSync(fixture.rolloutA, [zcodeLine('req-1', 'sess_a'), '{"type":"model_io",broken'].join('\n'));
    const eighth = await runNode(args, fixture.env);
    assert.equal(eighth.code, 0, eighth.stderr);
    assertZcodeTotals(fixture.dbPath, { a: 2, b: 2 }, ['sess_ghost_annotated']);
  } finally {
    cleanupFixture(fixture);
  }
});

// 增量扫描按 mtime 过滤，把文件时间戳推到上次采集之前即模拟未变更文件
function markStale(filePath: string) {
  const stale = new Date(Date.now() - 120_000);
  utimesSync(filePath, stale, stale);
}

// 按工作区归并会话行会留下与 token_events 对不上的行，重复计入总量
function assertZcodeTotals(dbPath: string, eventCounts: { a: number; b: number }, extraSessions: string[] = []) {
  const perEvent = 10523 + 372 + 128704;
  const db = new DatabaseSync(dbPath, { readOnly: true });
  try {
    const eventTotal = db.prepare(`
      SELECT sum(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens) AS total
      FROM token_events WHERE source = 'ZCode'
    `).get().total;
    assert.equal(eventTotal, (eventCounts.a + eventCounts.b) * perEvent);
    assert.deepEqual(db.prepare(`
      SELECT sum(total_tokens) AS total FROM daily_usage WHERE source = 'ZCode'
    `).all().map(row => row.total), [eventTotal]);
    assert.deepEqual(db.prepare(`
      SELECT session_id AS sessionId, project_path AS projectPath, total_tokens AS total
      FROM session_usage WHERE source = 'ZCode' ORDER BY session_id
    `).all().map(row => ({ ...row })), [
      { sessionId: 'sess_a', projectPath: 'project-a', total: eventCounts.a * perEvent },
      { sessionId: 'sess_b', projectPath: 'project-b', total: eventCounts.b * perEvent },
      // 仅存在于 CLI 会话表的会话（rollout 已清理且从未采集）按零行保留工作区
      { sessionId: 'sess_dir_only', projectPath: 'project-d', total: 0 },
      ...extraSessions.map(sessionId => ({ sessionId, projectPath: 'project-g', total: 0 }))
    ]);
  } finally {
    db.close();
  }
}

function createZcodeFixture() {
  const dir = tempDir();
  const rollout = join(dir, 'rollout');
  mkdirSync(rollout, { recursive: true });
  const rolloutA = join(rollout, 'model-io-sess_a.jsonl');
  const rolloutB = join(rollout, 'model-io-sess_b.jsonl');
  writeFileSync(rolloutA, zcodeLine('req-1', 'sess_a'));
  writeFileSync(rolloutB, zcodeLine('req-1', 'sess_b'));
  const sessionDbPath = join(dir, 'db.sqlite');
  const sessionDb = new DatabaseSync(sessionDbPath);
  sessionDb.exec('CREATE TABLE session (id TEXT PRIMARY KEY, directory TEXT)');
  sessionDb.prepare('INSERT INTO session (id, directory) VALUES (?, ?)').run('sess_a', join(dir, 'project-a'));
  sessionDb.prepare('INSERT INTO session (id, directory) VALUES (?, ?)').run('sess_b', join(dir, 'project-b'));
  sessionDb.prepare('INSERT INTO session (id, directory) VALUES (?, ?)').run('sess_dir_only', join(dir, 'project-d'));
  sessionDb.close();
  const configPath = join(dir, 'collectors.json');
  writeFileSync(configPath, JSON.stringify({
    collectors: { zcode: { roots: [rollout], sessionDb: sessionDbPath } }
  }), 'utf8');
  return {
    dir,
    dbPath: join(dir, 'usage.sqlite'),
    rolloutA,
    rolloutB,
    env: { TOKEN_WORK_CONFIG: configPath, NODE_OPTIONS: '--no-warnings' }
  };
}

// fixture 不含任何会话正文，仅元数据与 usage 字段
function zcodeLine(requestId: string, sessionId: string) {
  return JSON.stringify({
    completedAt: '2026-09-17T01:00:00.000Z',
    durationMs: 8439,
    requestId,
    attempt: 1,
    model: { modelId: 'GLM-5.3', providerId: 'account:bigmodel-individual-coding-plan' },
    response: {
      finishReason: 'tool-calls',
      usage: { inputTokens: 139227, outputTokens: 372, totalTokens: 139599, cacheReadTokens: 128704, cacheWriteTokens: 0 }
    },
    sessionId,
    querySource: 'main_turn',
    type: 'model_io'
  });
}

function createDeepSeekHarnessFixture() {
  const dir = tempDir();
  const sessionsDir = join(dir, 'dsh', 'storages', 'session_projcache', 'sessions');
  mkdirSync(sessionsDir, { recursive: true });
  const sessionPath = join(sessionsDir, 'session-fixture.json');
  const snapshot = (input, output, cacheRead, cacheWrite, seq) => JSON.stringify({
    record: {
      identity: {
        formatVersion: 3,
        createdAt: Date.parse('2026-06-17T01:00:00.000Z'),
        cwd: join(dir, 'workspace'),
        isSeeded: false,
        inheritedEventCount: 0
      },
      rows: {
        tokenUsage: { ver: 2, seq, val: { totals: { uncachedInputTokens: input, outputTokens: output, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite }, last: null } },
        modelSelection: { ver: 2, seq, val: { lastUsed: { provider: 'deepseek-official', model: 'deepseek-flash' }, pending: null } }
      }
    }
  });
  writeFileSync(sessionPath, snapshot(1_000, 500, 2_000, 0, 100));
  const configPath = join(dir, 'collectors.json');
  writeFileSync(configPath, JSON.stringify({
    collectors: { deepseekHarness: { roots: [join(dir, 'dsh')] } }
  }), 'utf8');
  return {
    dir,
    dbPath: join(dir, 'usage.sqlite'),
    sessionPath,
    snapshot,
    env: { TOKEN_WORK_CONFIG: configPath, NODE_OPTIONS: '--no-warnings' }
  };
}

function tempDir() {
  return mkdtempSync(join(tmpdir(), 'token-work-collect-'));
}

function cleanupFixture(fixture) {
  rmSync(fixture.dir, { recursive: true, force: true });
}

function codexEventId(payload) {
  return `codex:${createHash('sha256').update(JSON.stringify(payload)).digest('hex').slice(0, 32)}`;
}

function runNode(argv, env = {}) {
  return new Promise<ProcessResult>(resolve => {
    const child = spawn(process.execPath, argv, {
      cwd: process.cwd(),
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('close', code => resolve({ code, stdout, stderr }));
    child.on('error', error => resolve({ code: 1, stdout, stderr: `${stderr}${error.message}` }));
  });
}

test('transcript model rewrite does not double-count on the scheduled incremental path', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-claude-rewrite-'));
  const dbPath = join(dir, 'usage.sqlite');
  const projectsDir = join(dir, 'projects', 'demo');
  mkdirSync(projectsDir, { recursive: true });
  const sessionFile = join(projectsDir, 'session.jsonl');
  const env = { CLAUDE_CONFIG_DIR: dir };
  const writeSettings = model => writeFileSync(join(dir, 'settings.json'), JSON.stringify({ env: { ANTHROPIC_MODEL: model } }));
  const writeTranscript = model => writeFileSync(sessionFile, [1, 2].map(i => JSON.stringify({
    type: 'assistant',
    timestamp: `2026-10-20T10:0${i}:00Z`,
    message: { id: `msg-${i}`, model, usage: { ...ARK_SIGNATURE, input_tokens: 100 + i, output_tokens: 20 + i } }
  })).join('\n'));
  const command = ['src/collect.ts', '--sources=claude', '--db', dbPath, '--apply', '--yes', '--json'];
  try {
    writeSettings('ark-code-latest');
    writeTranscript('auto');
    const first = await runNode(command, env);
    assert.equal(first.code, 0, first.stderr);

    writeSettings('glm-5.3-flash');
    writeTranscript('glm-5.3-flash');
    const scheduledEnv = { ...env, TOKEN_WORK_COLLECT_REASON: 'scheduled', TOKEN_WORK_SCHEDULED_INCREMENTAL: '1' };
    const second = await runNode(command, scheduledEnv);
    assert.equal(second.code, 0, second.stderr);

    const db = new DatabaseSync(dbPath, { readOnly: true });
    try {
      assert.equal(db.prepare("SELECT COUNT(*) n FROM token_events WHERE source='Claude Code'").get().n, 2);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM token_events WHERE model='ark-code-latest'").get().n, 0);
      assert.equal(db.prepare("SELECT COUNT(*) n FROM token_events WHERE model='glm-5.3-flash'").get().n, 2);
      const cols = 'input_tokens+output_tokens+cache_read_tokens+cache_creation_tokens+reasoning_tokens';
      const eventTotal = db.prepare(`SELECT SUM(${cols}) t FROM token_events WHERE source='Claude Code'`).get().t;
      for (const table of ['daily_usage', 'session_usage']) {
        assert.equal(db.prepare(`SELECT SUM(total_tokens) t FROM ${table} WHERE source='Claude Code'`).get().t, eventTotal);
      }
    } finally { db.close(); }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('late Codex parent removes replayed events and both aggregates in the same apply', async () => {
  const fixture = createForkedCodexFixture();
  const dir = join(fixture.codexHome, 'sessions', '2026', '06', '17');
  const parent = join(dir, 'parent.jsonl');
  const child = join(dir, 'child.jsonl');
  const command = ['src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'];
  try {
    const original = readFileSync(parent, 'utf8');
    rmSync(parent);
    const lines = readFileSync(child, 'utf8').split('\n');
    const replay = [lines[0].replace('codex-tui', 'Codex Desktop'), lines[1], lines[3]].join('\n');
    writeFileSync(child, replay);
    for (const phase of ['child', 'damaged', 'complete', 'repeat']) {
      if (phase === 'damaged') {
        writeFileSync(parent, original);
        writeFileSync(child, replay + '\n{"type":"event_msg","payload":{"type":"token_count"');
      }
      if (phase === 'complete') writeFileSync(child, replay);
      const result = await runNode(command, fixture.env);
      assert.equal(result.code, 0, result.stderr);
      const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
      try {
        const totals = db.prepare(`
          SELECT (SELECT SUM(input_tokens) FROM token_events) AS events,
            (SELECT SUM(total_tokens) FROM session_usage) AS sessions,
            (SELECT SUM(total_tokens) FROM daily_usage) AS daily
        `).get();
        const expected = phase === 'damaged' ? 300 : 150;
        assert.deepEqual(Object.values(totals), [expected, expected, expected], phase);
      } finally {
        db.close();
      }
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('Codex preserves split UTF-8 and markers, CR, CRLF and a final unterminated line', async () => {
  const fixture = createForkedCodexFixture();
  try {
    const path = join(fixture.codexHome, 'sessions', '2026', '06', '17', 'parent.jsonl');
    const [meta, context, first, second] = readFileSync(path, 'utf8').split('\n');
    const head = meta + '\r' + context + '\r\n{"ignore":"';
    const pad = 'x'.repeat(1024 * 1024 - Buffer.byteLength(head) - 1);
    const text = head + pad + '跨块"}\n';
    const boundary = 2 * 1024 * 1024 - Buffer.byteLength(text) - first.indexOf('token_count') - 4;
    // 时间线上有单独命中的标记，也有同时命中但并非计费事件的行。
    const noise = [
      { type: 'event_msg', payload: { type: 'thread_settings_applied' } },
      { type: 'other', payload: { type: 'token_count' } },
      { type: 'other', payload: { type: 'event_msg', detail: 'token_count' } }
    ].map(row => JSON.stringify(row)).join('\n');
    writeFileSync(path, text + ' '.repeat(boundary) + first + '\r' + noise + '\r\n' + second);
    const result = await runNode(['src/collect.ts', '--sources=codex', '--dry-run', '--json'], fixture.env);
    assert.equal(result.code, 0, result.stderr);
    const { totals } = JSON.parse(result.stdout);
    assert.equal(totals.tokenEvents, 3);
    assert.equal(totals.eventTotalTokens, 170);
  } finally {
    cleanupFixture(fixture);
  }
});

test('reclassifying a missing Codex CLI log preserves its daily cost exactly once', async () => {
  const fixture = createForkedCodexFixture();
  const dir = join(fixture.codexHome, 'sessions', '2026', '06', '17');
  const command = ['src/collect.ts', '--sources=codex', '--db', fixture.dbPath, '--apply', '--yes', '--json'];
  try {
    const parent = join(dir, 'parent.jsonl');
    const original = readFileSync(parent, 'utf8').replace('gpt-5.4-mini', 'gpt-5.5');
    writeFileSync(parent, original);
    rmSync(join(dir, 'child.jsonl'));
    const expected = calculateCost('gpt-5.5', { input: 150 }, null, null, '2026-06-17');
    assert.ok(expected > 0);
    for (const phase of ['original', 'migrated', 'repeated']) {
      if (phase === 'migrated') {
        writeFileSync(parent, original.replace('"parent"', '"new-session"').replaceAll('2026-06-17', '2026-06-18'));
      }
      const result = await runNode(command, fixture.env);
      assert.equal(result.code, 0, result.stderr);
      const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
      try {
        const row = db.prepare(`
          SELECT SUM(total_tokens) AS tokens, SUM(cost_usd) AS cost
          FROM daily_usage WHERE usage_date = '2026-06-17'
        `).get();
        assert.equal(row.tokens, 150, phase);
        assert.ok(Math.abs(Number(row.cost) - expected) < 1e-9, phase);
      } finally {
        db.close();
      }
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('WorkBuddy correction picks the latest model and breaks timestamp ties by event ID', async () => {
  const fixture = createWorkBuddyIdentityFixture();
  const command = ['src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--apply', '--yes', '--json'];
  try {
    const trace = JSON.parse(readFileSync(fixture.tracePath, 'utf8'));
    const span = trace.spans[0];
    const generation = (model, startedAt) => ({
      ...span, spanId: undefined, startedAt,
      toolOutput: JSON.stringify({ model, usage: { prompt_tokens: 100, completion_tokens: 20 } })
    });
    for (const phase of ['initial', 'latest', 'tie']) {
      trace.spans = [
        { type: 'tool' },
        generation(phase === 'initial' ? 'gpt-5.4' : 'glm-5.2', '2026-06-16T15:59:59Z'),
        generation(phase === 'tie' ? 'glm-5.2' : 'gpt-5.4',
          phase === 'tie' ? '2026-06-17T02:00:30Z' : '2026-06-17T01:00:30Z'),
        generation('gpt-5.5', '2026-06-17T02:00:30Z')
      ];
      writeFileSync(fixture.tracePath, JSON.stringify(trace));
      const result = await runNode(command, fixture.env);
      assert.equal(result.code, 0, result.stderr);
      const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
      try {
        const rows = db.prepare(`
          SELECT model FROM token_events WHERE source = 'WorkBuddy'
          ORDER BY timestamp DESC, event_id DESC
        `).all();
        assert.equal(rows.length, 3);
        const session = db.prepare("SELECT model,total_tokens FROM session_usage WHERE source = 'WorkBuddy'").get();
        assert.equal(session.model, rows[0].model, phase);
        assert.equal(session.total_tokens, 360);
        assert.equal(db.prepare("SELECT SUM(total_tokens) AS n FROM daily_usage WHERE source = 'WorkBuddy'").get().n, 360);
      } finally { db.close(); }
    }
  } finally { cleanupFixture(fixture); }
});

test('incremental history keeps untouched sessions when the source exceeds the session limit', async () => {
  const fixture = createWorkBuddyIdentityFixture();
  const command = ['src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--apply', '--yes', '--json'];
  try {
    const first = await runNode(command, fixture.env);
    assert.equal(first.code, 0, first.stderr);
    const seed = new DatabaseSync(fixture.dbPath);
    try {
      seed.prepare(`
        WITH RECURSIVE entries(n) AS (VALUES(1) UNION ALL SELECT n + 1 FROM entries WHERE n < 4096)
        INSERT INTO token_events(event_id, device, source, session_id, timestamp, model, input_tokens)
        SELECT 'workbuddy:seed-' || n, ?, 'WorkBuddy', 'workbuddy:trace_old_' || n,
          '2026-06-17T16:00:00.000Z', 'gpt-5.5', 1 FROM entries
      `).run(fixture.device);
    } finally { seed.close(); }
    const result = await runNode(command, {
      ...fixture.env, TOKEN_WORK_COLLECT_REASON: 'scheduled', TOKEN_WORK_SCHEDULED_INCREMENTAL: '1'
    });
    assert.equal(result.code, 0, result.stderr);
    const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      assert.deepEqual(db.prepare(`
        SELECT usage_date, total_tokens FROM daily_usage WHERE source = 'WorkBuddy' ORDER BY usage_date
      `).all().map(r => [r.usage_date, r.total_tokens]), [['2026-06-17', 120], ['2026-06-18', 4096]]);
      assert.equal(db.prepare("SELECT SUM(total_tokens) AS n FROM session_usage WHERE source = 'WorkBuddy'").get().n, 4216);
    } finally { db.close(); }
  } finally { cleanupFixture(fixture); }
});

test('WorkBuddy keeps different project responses with the same timestamp and usage on repeated scans', async () => {
  const fixture = createWorkBuddyIdentityFixture();
  const command = ['src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--apply', '--yes', '--json'];
  try {
    rmSync(fixture.tracePath);
    const projects = join(fixture.dir, 'workbuddy', 'projects');
    mkdirSync(projects);
    const row = {
      type: 'assistant', sessionId: 'same-session', timestamp: '2026-06-17T02:00:00Z',
      providerData: { model: 'gpt-5.5', usage: { inputTokens: 100 } }
    };
    const path = join(projects, 'usage.jsonl');
    for (const ids of [['one', 'two', 'legacy'], ['one', 'two'], ['one', 'two']]) {
      writeFileSync(path, ids.map(id => JSON.stringify({ ...row, id })).join('\n'));
      const result = await runNode(command, fixture.env);
      assert.equal(result.code, 0, result.stderr);
      const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
      try {
        assert.equal(db.prepare("SELECT COUNT(*) n FROM token_events WHERE source = 'WorkBuddy'").get().n, ids.length);
        for (const table of ['daily_usage', 'session_usage']) {
          assert.equal(db.prepare(`SELECT SUM(total_tokens) n FROM ${table} WHERE source = 'WorkBuddy'`).get().n, ids.length * 100);
        }
      } finally { db.close(); }
    }
  } finally { cleanupFixture(fixture); }
});

test('manual backup preserves a stale managed event even when every incoming row already matches', async () => {
  const fixture = createWorkBuddyIdentityFixture();
  const command = ['src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--apply', '--yes', '--json'];
  try {
    const first = await runNode(command, fixture.env);
    assert.equal(first.code, 0, first.stderr);
    const writer = new DatabaseSync(fixture.dbPath);
    try {
      writer.exec(`
        INSERT INTO token_events (event_id, device, source, session_id, timestamp, model)
        SELECT 'workbuddy:stale', device, source, session_id, timestamp, model FROM token_events LIMIT 1
      `);
    } finally { writer.close(); }
    const refreshed = await runNode(command, fixture.env);
    assert.equal(refreshed.code, 0, refreshed.stderr);
    const backup = JSON.parse(refreshed.stdout).backup;
    assert.match(backup.fileName, /-collect\.sqlite$/);
    for (const [path, count] of [[backup.path, 1], [fixture.dbPath, 0]] as const) {
      const db = new DatabaseSync(path, { readOnly: true });
      try {
        assert.equal(db.prepare("SELECT count(*) AS n FROM token_events WHERE event_id = 'workbuddy:stale'").get().n, count);
      } finally { db.close(); }
    }
    const repeated = await runNode(command, fixture.env);
    assert.equal(repeated.code, 0, repeated.stderr);
    assert.equal(JSON.parse(repeated.stdout).backup, null);
  } finally { cleanupFixture(fixture); }
});

test('Codex byte tails preserve LF boundaries, split UTF-8, final records and incomplete prefixes', async () => {
  const dir = tempDir();
  const path = join(dir, 'tail.jsonl');
  try {
    const first = '{"text":"中"}';
    const last = '{"text":"末行"}';
    const rows = [];
    const suffix = '前缀会被丢弃\n' + first + '\r\nignored\n' + last;
    writeFileSync(path, 'outside' + suffix);
    for await (const line of streamJsonLines(path, {
      highWaterMark: 2, tailBytes: Buffer.byteLength(suffix),
      accept: bytes => bytes.includes('"text"')
    })) rows.push(line.trim());
    assert.deepEqual(rows, [first, last]);

    writeFileSync(path, first);
    const whole = [];
    for await (const line of streamJsonLines(path, { highWaterMark: 2, tailBytes: Buffer.byteLength(first) })) whole.push(line);
    assert.deepEqual(whole, [first]);
    const partial = [];
    for await (const line of streamJsonLines(path, { highWaterMark: 2, tailBytes: 7 })) partial.push(line);
    assert.deepEqual(partial, []);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('explicit push includes daily, session, event and run rows from the local fixture', async () => {
  const fixture = createWorkBuddyIdentityFixture();
  let body = '';
  const receiver = createServer((req, res) => {
    req.setEncoding('utf8');
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => res.end('ok'));
  });
  try {
    await new Promise<void>((resolve, reject) => {
      receiver.once('error', reject);
      receiver.listen(0, '127.0.0.1', resolve);
    });
    const address = receiver.address();
    assert.ok(address && typeof address !== 'string');
    const result = await runNode([
      'src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--apply', '--yes',
      '--push', `http://127.0.0.1:${address.port}/api/ingest`
    ], fixture.env);
    assert.equal(result.code, 0, result.stderr);
    const payload = JSON.parse(body);
    assert.equal(payload.daily[0].totalTokens, 120);
    assert.equal(payload.sessions[0].totalTokens, 120);
    assert.equal(payload.tokenEvents[0].inputTokens, 100);
    assert.equal(payload.tokenEvents[0].outputTokens, 20);
    assert.equal(payload.runs[0].status, 'ok');
  } finally {
    receiver.close();
    cleanupFixture(fixture);
  }
});

test('collection bounds include equivalent timestamps in an unsorted trace', async () => {
  const fixture = createWorkBuddyIdentityFixture();
  try {
    const trace = JSON.parse(readFileSync(fixture.tracePath, 'utf8'));
    const dates = [
      '2026-06-17T02:00:30Z', '2026-06-18T02:00:30Z', '2026-06-15T02:00:30Z',
      '2026-06-15T10:00:30+08:00', '2026-06-17T21:00:30-05:00'
    ];
    trace.spans = dates.map((startedAt, index) => ({ ...trace.spans[0], startedAt, spanId: 'span-' + index }));
    writeFileSync(fixture.tracePath, JSON.stringify(trace));
    const result = await runNode([
      'src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--dry-run', '--json'
    ], fixture.env);
    assert.equal(result.code, 0, result.stderr);
    const summary = JSON.parse(result.stdout);
    assert.equal(summary.sources[0].tokenEvents, dates.length);
    for (const row of [summary.sources[0], summary.totals]) {
      assert.equal(row.firstTimestamp, '2026-06-15T02:00:30.000Z');
      assert.equal(row.lastTimestamp, '2026-06-18T02:00:30.000Z');
    }
  } finally {
    rmSync(fixture.dir, { recursive: true, force: true });
  }
});

test('WorkBuddy legacy matching separates same-time usage and retains every current response ID', async () => {
  const fixture = createWorkBuddyIdentityFixture();
  const command = ['src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--apply', '--yes', '--json'];
  try {
    const trace = JSON.parse(readFileSync(fixture.tracePath, 'utf8'));
    trace.spans[0].toolOutput = JSON.stringify([100, 100, 101].map((input, index) => ({
      id: 'r-' + index, model: 'glm-5.2', usage: { prompt_tokens: input, completion_tokens: 20 }
    })));
    writeFileSync(fixture.tracePath, JSON.stringify(trace));
    const first = await runNode(command, fixture.env);
    assert.equal(first.code, 0, first.stderr);
    const db = new DatabaseSync(fixture.dbPath);
    try {
      const originals = db.prepare('SELECT event_id FROM token_events ORDER BY event_id').all();
      assert.equal(originals.length, 3);
      const insert = db.prepare(`
        INSERT INTO token_events(event_id, device, source, session_id, timestamp, model, input_tokens, output_tokens)
        SELECT ?, device, source, 'retired', timestamp, model, ?, 20 FROM token_events LIMIT 1
      `);
      insert.run('workbuddy:old-a', 100);
      insert.run('workbuddy:old-b', 101);
      insert.run('workbuddy:other', 102);
      const next = await runNode(command, fixture.env);
      assert.equal(next.code, 0, next.stderr);
      assert.deepEqual(db.prepare("SELECT event_id FROM token_events WHERE event_id <> 'workbuddy:other' ORDER BY event_id").all(), originals);
      assert.equal(db.prepare("SELECT input_tokens FROM token_events WHERE event_id = 'workbuddy:other'").get().input_tokens, 102);
      for (const table of ['daily_usage', 'session_usage']) {
        assert.equal(db.prepare(`SELECT SUM(total_tokens) AS n FROM ${table}`).get().n, 483);
      }
    } finally {
      db.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('WorkBuddy model repair keeps the project, linked history and events outside the refresh', async () => {
  const fixture = createWorkBuddyIdentityFixture();
  const command = ['src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--apply', '--yes', '--json'];
  try {
    const first = await runNode(command, fixture.env);
    assert.equal(first.code, 0, first.stderr);
    const db = new DatabaseSync(fixture.dbPath);
    try {
      const project = db.prepare('SELECT project_path AS path FROM session_usage').get().path;
      assert.ok(project);
      db.exec(`
        UPDATE session_usage SET project_path = NULL;
        INSERT INTO token_events(event_id,device,source,session_id,timestamp,model,input_tokens)
          SELECT 'workbuddy:past',device,source,'past','2026-06-10T12:00:00Z',model,34 FROM token_events LIMIT 1;
        INSERT INTO session_usage(device,source,session_id,project_path)
          SELECT device,source,'past','old-project' FROM session_usage LIMIT 1;
        INSERT INTO session_outputs(device,source,session_id,output_url,output_type,output_label)
          SELECT device,source,session_id,'https://example.org','文章','linked' FROM session_usage WHERE session_id='past';
      `);
      const trace = JSON.parse(readFileSync(fixture.tracePath, 'utf8'));
      trace.trace.modelInfo.models = ['kimi-k3-1'];
      writeFileSync(fixture.tracePath, JSON.stringify(trace));
      const result = await runNode(command, fixture.env);
      assert.equal(result.code, 0, result.stderr);
      assert.deepEqual(db.prepare('SELECT project_path,model,total_tokens FROM session_usage ORDER BY session_id')
        .all().map(row => Object.values(row)), [['old-project', 'glm-5.2', 34], [project, 'kimi-k3', 120]]);
      assert.equal(db.prepare('SELECT output_label FROM session_outputs').get().output_label, 'linked');
      assert.deepEqual(db.prepare('SELECT usage_date,total_tokens FROM daily_usage ORDER BY usage_date')
        .all().map(row => Object.values(row)), [['2026-06-10', 34], ['2026-06-17', 120]]);
    } finally {
      db.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('a full WorkBuddy refresh repairs unrelated stored costs and backs up the original value', async () => {
  const fixture = createWorkBuddyIdentityFixture();
  const command = ['src/collect.ts', '--sources=workbuddy', '--db', fixture.dbPath, '--apply', '--yes', '--json'];
  try {
    const first = await runNode(command, fixture.env);
    assert.equal(first.code, 0, first.stderr);
    const db = new DatabaseSync(fixture.dbPath);
    try {
      db.exec(`
        INSERT INTO daily_usage(device, source, usage_date, model, input_tokens, total_tokens, cost_usd)
          VALUES ('other','Claude Code','2026-06-17','claude-sonnet-4-5',100,100,999);
      `);
      const refreshed = await runNode(command, { ...fixture.env, TOKEN_WORK_FULL_REFRESH_SOURCES: 'workbuddy' });
      assert.equal(refreshed.code, 0, refreshed.stderr);
      const sql = "SELECT cost_usd AS cost FROM daily_usage WHERE device='other'";
      const cost = Number(db.prepare(sql).get().cost);
      assert.ok(cost > 0 && cost < 1);
      const backup = new DatabaseSync(JSON.parse(refreshed.stdout).backup.path, { readOnly: true });
      try {
        assert.equal(backup.prepare(sql).get().cost, 999);
      } finally {
        backup.close();
      }
    } finally {
      db.close();
    }
  } finally {
    cleanupFixture(fixture);
  }
});

test('streaming reuses the read buffer without changing long lines, CR boundaries or early returns', async () => {
  const dir = tempDir();
  const path = join(dir, 'blocks.jsonl');
  try {
    const lines = ['首行', 'x'.repeat(48) + '末', '', '第二段', 'tail'];
    writeFileSync(path, lines[0] + '\r' + lines[1] + '\r\n' + lines[3] + '\n' + lines[4]);
    for (const highWaterMark of [1, 3, 7, 64]) {
      const actual = [];
      for await (const line of streamJsonLines(path, { highWaterMark })) actual.push(line);
      assert.deepEqual(actual, lines);
    }
    for await (const line of streamJsonLines(path, { highWaterMark: 3 })) {
      assert.equal(line, lines[0]);
      break;
    }
    const filtered = [];
    for await (const line of streamJsonLines(path, { highWaterMark: 2, accept: b => b.includes('末') })) filtered.push(line);
    assert.deepEqual(filtered, [lines[1]]);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('scheduled Codex replays count a shared event once per device', async () => {
  const fixture = createCollectorFixture();
  try {
    const path = join(fixture.codexHome, 'sessions', '2026', '06', '17', 'codex-session.jsonl');
    const env = { ...fixture.env, TOKEN_WORK_COLLECT_REASON: 'scheduled', TOKEN_WORK_SCHEDULED_INCREMENTAL: '1' };
    for (const device of ['first', 'second', 'second']) {
      const time = new Date(Date.now() + 60_000);
      utimesSync(path, time, time);
      const result = await runNode([
        'src/collect.ts', '--sources=codex', '--device', device, '--db', fixture.dbPath, '--apply', '--yes', '--json'
      ], env);
      assert.equal(result.code, 0, result.stderr);
      assert.ok(JSON.parse(result.stdout).sources[0].tokenEvents > 0);
    }
    const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      const events = db.prepare(`
        SELECT device, SUM(input_tokens+output_tokens+cache_read_tokens+cache_creation_tokens+reasoning_tokens) AS total
        FROM token_events GROUP BY device ORDER BY device
      `).all();
      assert.deepEqual(events.map(row => row.device), ['first', 'second']);
      assert.ok(Number(events[0].total) > 0);
      assert.equal(events[0].total, events[1].total);
      for (const table of ['daily_usage', 'session_usage']) {
        assert.deepEqual(db.prepare(`
          SELECT device, SUM(total_tokens) AS total FROM ${table} GROUP BY device ORDER BY device
        `).all(), events);
      }
    } finally { db.close(); }
  } finally { cleanupFixture(fixture); }
});

test('direct JSONL reads keep split UTF-8 across the async block and stop cleanly', async () => {
  const dir = tempDir();
  const file = join(dir, 'blocks.jsonl');
  try {
    const lines = ['x'.repeat(15 * 65536 - 1) + '界', '', 'y'.repeat(65536) + '尾', 'end'];
    writeFileSync(file, lines[0] + '\r\n' + lines[2] + '\r' + lines[3]);
    for (const directRead of [false, true]) {
      const options = { highWaterMark: 65536, directRead };
      const rows = [];
      for await (const line of streamJsonLines(file, options)) rows.push(line);
      assert.deepEqual(rows, lines);
      for await (const line of streamJsonLines(file, options)) {
        assert.equal(line, lines[0]);
        break;
      }
    }
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('incremental session grouping preserves model and Beijing date when a request is replayed', async () => {
  const fixture = createZcodeFixture();
  const args = ['src/collect.ts', '--sources=zcode', '--db', fixture.dbPath, '--apply', '--yes', '--json'];
  try {
    const first = zcodeLine('req-1', 'sess_a');
    const later = zcodeLine('req-2', 'sess_a').replace('01:00:00', '16:00:00');
    const other = zcodeLine('req-3', 'sess_a').replace('GLM-5.3', 'gpt-5');
    writeFileSync(fixture.rolloutA, [first, later, other].join('\n'));
    const initial = await runNode(args, fixture.env);
    assert.equal(initial.code, 0, initial.stderr);
    writeFileSync(fixture.rolloutA, first);
    markStale(fixture.rolloutB);
    const replay = await runNode(args, {
      ...fixture.env, TOKEN_WORK_COLLECT_REASON: 'scheduled', TOKEN_WORK_SCHEDULED_INCREMENTAL: '1'
    });
    assert.equal(replay.code, 0, replay.stderr);
    assertZcodeTotals(fixture.dbPath, { a: 3, b: 1 });
    const db = new DatabaseSync(fixture.dbPath, { readOnly: true });
    try {
      const rows = db.prepare(`
        SELECT usage_date, model, total_tokens FROM daily_usage WHERE source = 'ZCode'
        ORDER BY usage_date, model
      `).all();
      assert.deepEqual(rows.map(row => [row.usage_date, row.total_tokens]), [
        ['2026-09-17', 279198], ['2026-09-17', 139599], ['2026-09-18', 139599]
      ]);
      assert.notEqual(rows[0].model, rows[1].model);
      assert.equal(rows[0].model, rows[2].model);
    } finally { db.close(); }
  } finally { cleanupFixture(fixture); }
});

test('scheduled Codex metadata reads match async discovery across forks, missing roots and exact mtime bounds', async () => {
  const { collectWithAudit } = await import('../src/collectors/codex.ts');
  const fixture = createForkedCodexFixture();
  const saved = { CODEX_HOME: process.env.CODEX_HOME, TOKEN_WORK_HEADLESS_DIR: process.env.TOKEN_WORK_HEADLESS_DIR };
  try {
    process.env.CODEX_HOME = fixture.codexHome;
    process.env.TOKEN_WORK_HEADLESS_DIR = join(fixture.dir, 'empty');
    const dir = join(fixture.codexHome, 'sessions', '2026', '06', '17');
    const cut = Date.parse('2026-06-17T02:00:00Z');
    utimesSync(join(dir, 'parent.jsonl'), cut / 1000, cut / 1000);
    utimesSync(join(dir, 'child.jsonl'), cut / 1000 + 1, cut / 1000 + 1);
    for (const changedAfterMs of [cut - 1, cut, cut + 1000]) {
      const expected = await collectWithAudit(null, { changedAfterMs });
      const direct = await collectWithAudit(null, { changedAfterMs, directMetadata: true });
      assert.deepEqual(direct, expected);
      assert.equal(direct.audit.candidateFiles, changedAfterMs < cut ? 2 : changedAfterMs === cut ? 1 : 0);
    }
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    cleanupFixture(fixture);
  }
});

test('scheduled ZCode directory refresh backs up changes but leaves identical usage and workspace rows intact', async () => {
  const f = createZcodeFixture();
  const args = ['src/collect.ts', '--sources=zcode', '--db', f.dbPath, '--apply', '--yes', '--json'];
  const env = { ...f.env, TOKEN_WORK_COLLECT_REASON: 'scheduled', TOKEN_WORK_SCHEDULED_INCREMENTAL: '1' };
  try {
    const first = await runNode(args, f.env);
    assert.equal(first.code, 0, first.stderr);
    const original = JSON.parse(first.stdout).backup.path;
    const past = new Date(Date.now() - 48 * 3600000);
    utimesSync(original, past, past);
    markStale(f.rolloutA);
    markStale(f.rolloutB);
    const read = () => {
      const db = new DatabaseSync(f.dbPath, { readOnly: true });
      try {
        return db.prepare("SELECT rowid, * FROM session_usage WHERE source='ZCode' ORDER BY session_id").all();
      } finally { db.close(); }
    };
    const before = read();
    const same = await runNode(args, env);
    assert.equal(same.code, 0, same.stderr);
    assert.equal(JSON.parse(same.stdout).backup, null);
    assert.ok(existsSync(original));
    assert.deepEqual(read(), before);
    const db = new DatabaseSync(f.dbPath);
    try {
      db.exec("UPDATE session_usage SET project_path = 'old' WHERE session_id = 'sess_dir_only'");
      db.exec("INSERT INTO daily_usage(device, source, usage_date, model) SELECT device, 'ZCode', '1999-01-01', 'old' FROM session_usage LIMIT 1");
    } finally { db.close(); }
    const changed = await runNode(args, env);
    assert.equal(changed.code, 0, changed.stderr);
    const backup = new DatabaseSync(JSON.parse(changed.stdout).backup.path, { readOnly: true });
    try {
      assert.equal(backup.prepare("SELECT project_path FROM session_usage WHERE session_id='sess_dir_only'").get().project_path, 'old');
    } finally { backup.close(); }
    assertZcodeTotals(f.dbPath, { a: 1, b: 1 });
    const after = new DatabaseSync(f.dbPath, { readOnly: true });
    try {
      assert.equal(after.prepare("SELECT COUNT(*) AS n FROM daily_usage WHERE usage_date='1999-01-01'").get().n, 0);
    } finally { after.close(); }
  } finally { cleanupFixture(f); }
});

test('scheduled ZCode rechecks an external commit after the directory preview and protects the newer snapshot', async () => {
  const f = createZcodeFixture();
  const args = ['src/collect.ts', '--sources=zcode', '--db', f.dbPath, '--apply', '--yes', '--json'];
  try {
    const first = await runNode(args, f.env);
    assert.equal(first.code, 0, first.stderr);
    const past = new Date(Date.now() - 48 * 3600000);
    utimesSync(JSON.parse(first.stdout).backup.path, past, past);
    markStale(f.rolloutA);
    markStale(f.rolloutB);
    const hook = join(f.dir, 'external.mjs');
    writeFileSync(hook, `
      import { DatabaseSync } from 'node:sqlite';
      const exec = DatabaseSync.prototype.exec;
      let committed = false;
      DatabaseSync.prototype.exec = function(sql) {
        const result = exec.call(this, sql);
        if (!committed && sql === 'ROLLBACK') {
          committed = true;
          const other = new DatabaseSync(process.env.DB_PATH);
          try { other.exec("UPDATE session_usage SET project_path='external' WHERE session_id='sess_b'"); }
          finally { other.close(); }
        }
        return result;
      };
    `);
    const raced = await runNode(args, {
      ...f.env, TOKEN_WORK_COLLECT_REASON: 'scheduled', TOKEN_WORK_SCHEDULED_INCREMENTAL: '1',
      DB_PATH: f.dbPath, NODE_OPTIONS: '--import=' + pathToFileURL(hook).href
    });
    assert.equal(raced.code, 0, raced.stderr);
    const backup = new DatabaseSync(JSON.parse(raced.stdout).backup.path, { readOnly: true });
    try {
      assert.equal(backup.prepare("SELECT project_path FROM session_usage WHERE session_id='sess_b'").get().project_path, 'external');
    } finally { backup.close(); }
    assertZcodeTotals(f.dbPath, { a: 1, b: 1 });
  } finally { cleanupFixture(f); }
});

test('manual WorkBuddy and unchanged ZCode publish together and isolate a failed source', async () => {
  const f = createZcodeFixture();
  const wb = createWorkBuddyIdentityFixture();
  try {
    const config = JSON.parse(readFileSync(f.env.TOKEN_WORK_CONFIG, 'utf8'));
    config.collectors.workbuddy = JSON.parse(readFileSync(wb.env.TOKEN_WORK_CONFIG, 'utf8')).collectors.workbuddy;
    writeFileSync(f.env.TOKEN_WORK_CONFIG, JSON.stringify(config));
    const args = ['src/collect.ts', '--sources=zcode,workbuddy', '--db', f.dbPath, '--apply', '--yes', '--json'];
    const first = await runNode(args, f.env);
    assert.equal(first.code, 0, first.stderr);
    markStale(f.rolloutA);
    markStale(f.rolloutB);
    const hook = join(f.dir, 'observe.mjs');
    const log = join(f.dir, 'observed');
    writeFileSync(hook, `
      import { DatabaseSync } from 'node:sqlite';
      import { appendFileSync } from 'node:fs';
      const exec = DatabaseSync.prototype.exec;
      let armed = true;
      DatabaseSync.prototype.exec = function(sql) {
        const result = exec.call(this, sql);
        if (armed && process.env.EXTERNAL_EDIT && sql === 'ROLLBACK') {
          armed = false;
          const writer = new DatabaseSync(process.env.DB_PATH);
          try { writer.exec("UPDATE session_usage SET project_path='external' WHERE session_id='sess_b'"); }
          finally { writer.close(); }
        }
        if (armed && sql === 'SAVEPOINT collector_source') {
          armed = false;
          if (process.env.FAIL_WRITE) {
            exec.call(this, "CREATE TEMP TRIGGER fail_run BEFORE INSERT ON collection_runs " +
              "WHEN NEW.source='WorkBuddy' BEGIN SELECT RAISE(ABORT, 'blocked WorkBuddy run'); END");
          }
        }
        if (sql === 'RELEASE collector_source') {
          const other = new DatabaseSync(process.env.DB_PATH, { readOnly: true });
          try {
            appendFileSync(process.env.LOG_PATH, String(other.prepare('SELECT COUNT(*) AS n FROM collection_runs').get().n));
          } finally { other.close(); }
        }
        return result;
      };
    `);
    const env = {
      ...f.env, TOKEN_WORK_COLLECT_REASON: 'manual', TOKEN_WORK_SCHEDULED_INCREMENTAL: '1',
      TOKEN_WORK_FULL_REFRESH_SOURCES: 'workbuddy', DB_PATH: f.dbPath, LOG_PATH: log,
      NODE_OPTIONS: '--import=' + pathToFileURL(hook).href
    };
    const success = await runNode(args, env);
    assert.equal(success.code, 0, success.stderr);
    assert.ok(JSON.parse(success.stdout).backup.path);
    assert.equal(readFileSync(log, 'utf8'), '22');
    const trace = JSON.parse(readFileSync(wb.tracePath, 'utf8'));
    trace.spans[0].toolOutput = JSON.stringify({ model: 'auto', usage: { prompt_tokens: 900, completion_tokens: 20 } });
    writeFileSync(wb.tracePath, JSON.stringify(trace));
    const failed = await runNode(args, { ...env, FAIL_WRITE: '1' });
    assert.equal(failed.code, 1);
    assert.match(failed.stderr, /blocked WorkBuddy run/);
    assert.equal(readFileSync(log, 'utf8'), '224');
    const db = new DatabaseSync(f.dbPath, { readOnly: true });
    try {
      assert.deepEqual(db.prepare('SELECT source FROM collection_runs ORDER BY id').all().map(r => r.source),
        ['ZCode', 'WorkBuddy', 'ZCode', 'WorkBuddy', 'ZCode']);
      assert.equal(db.prepare("SELECT SUM(input_tokens) AS n FROM token_events WHERE source='WorkBuddy'").get().n, 100);
      assert.equal(db.prepare("SELECT SUM(total_tokens) AS n FROM daily_usage WHERE source='WorkBuddy'").get().n, 120);
      assert.equal(db.prepare("SELECT SUM(total_tokens) AS n FROM session_usage WHERE source='WorkBuddy'").get().n, 120);
      assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, 'ok');
    } finally { db.close(); }
    const raced = await runNode(args, { ...env, EXTERNAL_EDIT: '1' });
    assert.equal(raced.code, 0, raced.stderr);
    assert.equal(readFileSync(log, 'utf8'), '224');
    const after = new DatabaseSync(f.dbPath, { readOnly: true });
    try {
      assert.equal(after.prepare("SELECT project_path FROM session_usage WHERE session_id='sess_b'").get().project_path, 'project-b');
      assert.equal(after.prepare("SELECT SUM(input_tokens) AS n FROM token_events WHERE source='WorkBuddy'").get().n, 900);
    } finally { after.close(); }
  } finally {
    cleanupFixture(wb);
    cleanupFixture(f);
  }
});

test('scheduled mode alone never authorizes a non-interactive write', async () => {
  const dir = tempDir();
  const dbPath = join(dir, 'usage.sqlite');
  try {
    const result = await runNode(['src/collect.ts', '--sources=claude', '--db', dbPath, '--apply', '--json'], {
      TOKEN_WORK_COLLECT_CONFIRMED: '',
      TOKEN_WORK_COLLECT_REASON: 'scheduled',
      TOKEN_WORK_SCHEDULED_INCREMENTAL: '1'
    });
    assert.equal(result.code, 1);
    assert.match(result.stderr, /requires --yes in non-interactive shells/);
    assert.deepEqual(readdirSync(dir), []);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
