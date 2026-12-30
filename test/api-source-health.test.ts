import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, copyFileSync, appendFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { openDb, recordRun, upsertSession, upsertTokenEvent } from '../src/db.ts';
import { removeTempDir } from '../test-support/fs.ts';
import { startTestServer, stopTestServer, waitForTestServer } from '../test-support/server.ts';

test('source health API returns safe coverage metadata', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-source-health-api-'));
  const dbPath = join(dir, 'usage.sqlite');
  seedDb(dbPath);
  const server = startTestServer({ dbPath, env: { TOKEN_WORK_DEMO_MODE: '1' } });

  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const health = await getJson(port, '/api/source-health');
    const codex = health.sources.find(row => row.id === 'codex');
    assert.equal(codex.health, 'has-data');
    assert.equal(codex.sessions, 1);
    assert.equal(codex.readsConversationContent, false);

    const ccusage = health.sources.find(row => row.id === 'ccusage');
    assert.equal(ccusage.coverageTier, 'ccusage import-bridge');
    assert.equal(ccusage.tokenEvents, 1);
    assert.match(ccusage.commandHint, /npx token-work import-usage/);
    assert.doesNotMatch(JSON.stringify(health), /C:\\\\Users|prompt|response|transcript|diff/);

    const data = await getJson(port, '/api/data');
    assert.ok(data.meta.sourceHealth.some(row => row.id === 'codex'));
    assert.equal(data.meta.projectCoverage.sessionCount, 1);
    assert.equal(data.meta.projectCoverage.projectCount, 1);
    assert.equal(data.meta.projectCoverage.pendingSessionCount, 1);
    assert.equal(data.meta.reviewWorkflow.pendingSessionCount, 1);
    assert.equal(data.meta.reviewWorkflow.openAdvisorActionCount, 0);

    const coverage = await getJson(port, '/api/collection-coverage');
    assert.equal(coverage.demoMode, true);
    assert.equal(coverage.sources[0].coverageRisk, 'demo-data');
    assert.doesNotMatch(JSON.stringify(coverage), /C:\\\\Users|prompt|response|transcript|diff/);

    const collectResponse = await fetch(`http://127.0.0.1:${port}/api/collect`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{}'
    });
    assert.equal(collectResponse.status, 400);
    assert.match(await collectResponse.text(), /Demo Mode/);
  } finally {
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('data API labels real aggregate-only databases as not event verified', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-data-mode-aggregate-'));
  const dbPath = join(dir, 'usage.sqlite');
  seedAggregateDb(dbPath);
  const server = startTestServer({ dbPath });

  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const data = await getJson(port, '/api/data');
    assert.equal(data.meta.demoMode, false);
    assert.equal(data.meta.dataMode.id, 'real-aggregate-only');
    assert.equal(data.meta.runtime.counts.sessionRows, 1);
    assert.equal(data.meta.runtime.counts.tokenEventRows, 0);
    assert.equal(data.meta.runtime.collectionCoverageAvailable, true);
    assert.doesNotMatch(JSON.stringify(data.meta.runtime), /C:\\\\Users|D:\\\\HighROIProjects|prompt|response|transcript|diff/);
  } finally {
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('data API labels event rows without a verified run as needing coverage', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-data-mode-event-'));
  const dbPath = join(dir, 'usage.sqlite');
  seedEventDb(dbPath, { verifiedRun: false });
  const server = startTestServer({ dbPath });

  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const data = await getJson(port, '/api/data');
    assert.equal(data.meta.demoMode, false);
    assert.equal(data.meta.dataMode.id, 'real-event-unverified');
    assert.equal(data.meta.runtime.counts.tokenEventRows, 1);
    assert.equal(data.meta.runtime.db.kind, 'real sqlite');
    assert.equal(data.meta.runtime.db.fileName, 'usage.sqlite');
  } finally {
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('data API labels verified event-level databases as event verified', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-data-mode-event-verified-'));
  const dbPath = join(dir, 'usage.sqlite');
  seedEventDb(dbPath, { verifiedRun: true });
  const server = startTestServer({ dbPath });

  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const data = await getJson(port, '/api/data');
    assert.equal(data.meta.demoMode, false);
    assert.equal(data.meta.dataMode.id, 'real-event-verified');
    assert.equal(data.meta.runtime.counts.tokenEventRows, 1);
    assert.equal(data.meta.runtime.db.kind, 'real sqlite');
    assert.equal(data.meta.runtime.db.fileName, 'usage.sqlite');
  } finally {
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('data API caps run history without hiding the latest run for a quieter source', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-run-history-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  try {
    recordRun(db, {
      device: 'devbox',
      source: 'Codex CLI',
      status: 'ok',
      message: 'daily=1, sessions=1, token_events=1',
      collectedAt: '2026-07-01T00:00:00Z'
    });
    // 时间最新的两行写入较早，验证乱序回填和相同时间的 id 排序。
    for (const message of ['first', 'second']) {
      recordRun(db, { device: 'devbox', source: 'Claude Code', status: 'ok', message, collectedAt: '2026-07-05T00:00:00Z' });
    }
    db.exec('BEGIN');
    try {
      for (let index = 0; index < 1005; index += 1) {
        recordRun(db, {
          device: 'devbox',
          source: 'Claude Code',
          status: 'ok',
          message: 'daily=1, sessions=1, token_events=1',
          collectedAt: new Date(Date.UTC(2026, 6, 2, 0, index)).toISOString()
        });
      }
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }
  } finally {
    db.close();
  }

  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/data' });
    const data = await getJson(port, '/api/data');
    assert.equal(data.runs.length, 1000);
    assert.deepEqual(data.runs.slice(0, 2).map(run => run.message), ['second', 'first']);
    assert.equal(data.meta.runtime.latestCollectionRun.message, 'second');
    assert.equal(data.meta.runtime.counts.collectionRuns, 1008);
    const codex = data.meta.sourceHealth.find(row => row.id === 'codex');
    assert.equal(codex.lastRunAt, '2026-07-01T00:00:00Z');
  } finally {
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

function seedDb(dbPath) {
  seedEventDb(dbPath, { verifiedRun: true });
}

function seedEventDb(dbPath, { verifiedRun }) {
  const db = openDb(dbPath);
  try {
    upsertSession(db, {
      device: 'devbox',
      source: 'Codex CLI',
      sessionId: 'codex-s1',
      lastActivity: '2026-06-17T02:00:00Z',
      projectPath: 'D:\\HighROIProjects\\TokenWork',
      model: 'gpt-5.3-codex',
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120
    });
    upsertTokenEvent(db, {
      eventId: 'ccusage-import-e1',
      device: 'devbox',
      source: 'import:ccusage-cli',
      sessionId: 'import-s1',
      timestamp: '2026-06-17T03:00:00Z',
      model: 'claude-sonnet-4-5',
      inputTokens: 200,
      outputTokens: 40
    });
    recordRun(db, {
      device: 'devbox',
      source: 'import:ccusage-cli',
      status: 'ok',
      message: verifiedRun ? 'daily=1, sessions=1, token_events=1; candidate_files=1; usable_records=1' : null,
      collectedAt: '2026-06-17T03:05:00Z'
    });
  } finally {
    db.close();
  }
}

function seedAggregateDb(dbPath) {
  const db = openDb(dbPath);
  try {
    upsertSession(db, {
      device: 'devbox',
      source: 'Codex CLI',
      sessionId: 'codex-aggregate-only',
      lastActivity: '2026-06-17T02:00:00Z',
      projectPath: 'TokenWork',
      model: 'gpt-5.3-codex',
      inputTokens: 100,
      outputTokens: 20,
      totalTokens: 120
    });
  } finally {
    db.close();
  }
}

async function getJson(port, path) {
  const response = await fetch(`http://127.0.0.1:${port}${path}`);
  if (!response.ok) assert.fail(await response.text());
  return response.json();
}

test('dashboard revalidates old events, local edits, prices and coverage before returning 304', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-revalidate-'));
  const dbPath = join(dir, 'usage.sqlite');
  const pricingPath = join(dir, 'pricing.json');
  copyFileSync('data/official-pricing.json', pricingPath);
  seedDb(dbPath);
  const server = startTestServer({ dbPath, env: { TOKEN_WORK_DEMO_MODE: '1', TOKEN_WORK_PRICING_CACHE: pricingPath } });
  try {
    const port = await waitForTestServer(server);
    const base = `http://127.0.0.1:${port}/api`;
    let tag = '';
    const load = async () => {
      const response = await fetch(base + '/data', { headers: { 'If-None-Match': tag } });
      assert.equal(response.status, 200);
      const next = response.headers.get('etag');
      assert.ok(next && next !== tag);
      tag = next;
      return response.json();
    };
    const initial = await load();
    await new Promise(resolve => setTimeout(resolve, 5));
    const repeated = await getJson(port, '/api/data');
    for (const key of ['coverageBridge', 'evidenceFlywheel', 'localTrust']) {
      assert.ok(repeated.meta[key].generatedAt > initial.meta[key].generatedAt);
      repeated.meta[key].generatedAt = initial.meta[key].generatedAt;
    }
    assert.deepEqual(repeated, initial);
    const trust = async () => (await getJson(port, '/api/local-trust')).localTrust;
    const originalTrust = await trust();
    await new Promise(resolve => setTimeout(resolve, 5));
    const nextTrust = await trust();
    assert.ok(nextTrust.generatedAt > originalTrust.generatedAt);
    assert.deepEqual({ ...nextTrust, generatedAt: originalTrust.generatedAt }, originalTrust);
    for (const route of ['/data', '/local-trust']) {
      const denied = await fetch(base + route, { headers: { Origin: 'https://example.org' } });
      assert.equal(denied.status, 403);
      await denied.text();
    }
    const cached = await fetch(base + '/data', { headers: { 'If-None-Match': tag } });
    assert.equal(cached.status, 304);
    assert.equal(await cached.text(), '');
    assert.equal(cached.headers.get('etag'), tag);

    const db = openDb(dbPath);
    try {
      db.exec('UPDATE token_events SET output_tokens = output_tokens + 7');
    } finally {
      db.close();
    }
    const updated = await load();
    assert.deepEqual((await trust()).reconciliation, updated.meta.localTrust.reconciliation);
    assert.deepEqual((await getJson(port, '/api/data')).tokenEvents, updated.tokenEvents);
    assert.equal(updated.meta.localTrust.reconciliation.eventTotalTokens,
      initial.meta.localTrust.reconciliation.eventTotalTokens + 7);
    assert.equal(updated.meta.sourceHealth.find(row => row.id === 'ccusage').eventTokens, 247);

    const save = await fetch(base + '/project-alias-rules', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ matchType: 'prefix', pattern: 'demo', projectAlias: 'changed', enabled: true })
    });
    assert.equal(save.status, 200);
    assert.equal((await load()).meta.projectAliasRules.length, 1);
    appendFileSync(pricingPath, '\n');
    await load();
    await getJson(port, '/api/collection-coverage');
    assert.notEqual((await load()).meta.runtime.coverageGate.status, 'not-run');
  } finally {
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('health and dashboard summaries follow commits on both SQLite connections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-health-snapshot-'));
  const dbPath = join(dir, 'usage.sqlite');
  seedDb(dbPath);
  const server = startTestServer({ dbPath, env: { INGEST_TOKEN: 'test-ingest' } });
  const writer = openDb(dbPath);
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const health = async () => (await getJson(port, '/api/source-health')).sources.find(row => row.id === 'codex');
    const before = await health();
    assert.equal(before.sessionTokens, 120);
    writer.exec("BEGIN IMMEDIATE; UPDATE session_usage SET total_tokens = 130 WHERE source = 'Codex CLI'");
    assert.deepEqual(await health(), before);
    writer.exec('ROLLBACK');
    assert.deepEqual(await health(), before);
    writer.exec("UPDATE session_usage SET total_tokens = 140 WHERE source = 'Codex CLI'");
    assert.equal((await health()).sessionTokens, 140);

    for (const route of ['/api/data', '/api/local-trust']) {
      const result = await getJson(port, route);
      assert.equal((result.meta || result).localTrust.counts.sessionRows, 1);
    }
    const row = { device: 'devbox', source: 'Codex CLI', model: 'gpt-5.3-codex', inputTokens: 30 };
    const response = await fetch(`http://127.0.0.1:${port}/api/ingest`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-ingest' },
      body: JSON.stringify({
        daily: [{ ...row, usageDate: '2026-06-18' }],
        sessions: [{ ...row, sessionId: 'extra', lastActivity: '2026-06-18T00:00:00Z' }],
        runs: [{ ...row, status: 'ok', collectedAt: '2026-06-18T01:00:00Z' }]
      })
    });
    assert.equal(response.status, 200);
    const [updated, data, live] = await Promise.all([health(), getJson(port, '/api/data'), getJson(port, '/api/live')]);
    assert.equal((await getJson(port, '/api/local-trust')).localTrust.counts.sessionRows, 2);
    assert.equal(updated.dailyTokens, 30);
    assert.equal(updated.sessionTokens, 170);
    assert.equal(updated.lastRunAt, '2026-06-18T01:00:00Z');
    assert.deepEqual(data.meta.sourceHealth.find(r => r.id === 'codex'), updated);
    assert.deepEqual(data.meta.runtime.counts, { dailyRows: 1, sessionRows: 2, tokenEventRows: 1, collectionRuns: 2 });
    assert.equal(live.latestCollectionRunAt, updated.lastRunAt);
  } finally {
    writer.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('summary limits never truncate counts or change the representative project', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-many-sources-'));
  const dbPath = join(dir, 'usage.sqlite');
  seedDb(dbPath);
  const writer = openDb(dbPath);
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    writer.exec(`
      INSERT INTO daily_usage (device, source, usage_date, model, input_tokens, total_tokens)
        VALUES ('devbox', 'Codex CLI', '2026-06-17', 'gpt-5.3-codex', 500, 500);
      INSERT INTO collection_runs (device, source, status, message)
        VALUES ('devbox', 'Codex CLI', 'ok', printf('%1200d', 1));
    `);
    upsertSession(writer, {
      device: 'devbox', source: 'Codex CLI', sessionId: 'second', projectPath: '/largest',
      model: 'gpt-5.3-codex', lastActivity: '2026-06-17T01:00:00Z', inputTokens: 380
    });
    for (let i = 0; i < 65; i++) {
      recordRun(writer, { device: 'devbox', source: 'other-' + i, status: 'ok', collectedAt: '2026-06-21T00:00:00Z' });
    }
    for (const eventCount of [1, 66]) {
      if (eventCount > 1) {
        writer.exec(`
          INSERT INTO token_events (event_id, device, source, session_id, timestamp, input_tokens)
          SELECT source, device, source, 's', collected_at, 1 FROM collection_runs WHERE source LIKE 'other-%'
        `);
      }
      const data = await getJson(port, '/api/data');
      assert.equal(data.meta.runtime.counts.tokenEventRows, eventCount);
      assert.equal(data.meta.runtime.counts.collectionRuns, 67);
      assert.equal(data.daily[0].projectPath, '/largest');
      const health = await getJson(port, '/api/source-health');
      assert.deepEqual(health.sources, data.meta.sourceHealth);
      assert.equal(health.sources.find(r => r.id === 'codex').sessionTokens, 500);
    }
  } finally {
    writer.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('full responses keep large rows, sample limits and session fallbacks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-large-snapshot-'));
  const dbPath = join(dir, 'usage.sqlite');
  seedDb(dbPath);
  const writer = openDb(dbPath);
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    writer.exec(`
      UPDATE collection_runs SET message = hex(zeroblob(2100000));
      WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM n WHERE i < 64)
      INSERT INTO token_events (event_id, device, source, session_id, timestamp, input_tokens)
      SELECT 'sample-' || i, 'devbox', 'Codex CLI', 'codex-s1', '2026-06-18T00:00:00Z', i FROM n;
    `);
    for (let pass = 0; pass < 2; pass++) {
      const data = await getJson(port, '/api/data');
      assert.equal(data.runs[0].message.length, 4200000);
      const { localTrust } = await getJson(port, '/api/local-trust');
      assert.equal(localTrust.samples.length, 8);
      assert.deepEqual(localTrust.samples, data.meta.localTrust.samples);
      assert.equal(localTrust.counts.tokenEventRows, 65);
      const { samples } = await getJson(port, '/api/local-trust/samples?source=codex&limit=99');
      assert.equal(samples.length, 50);
      assert.ok(samples.every(row => row.model === 'gpt-5.3-codex'));
    }
    writer.exec("UPDATE token_events SET model = 'event-model' WHERE source = 'Codex CLI'");
    const { samples } = await getJson(port, '/api/local-trust/samples?source=codex&limit=3');
    assert.equal(samples.length, 3);
    assert.ok(samples.every(row => row.model === 'event-model'));
  } finally {
    writer.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('concurrent dashboard reads isolate query errors and see the next commit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-batch-'));
  const dbPath = join(dir, 'usage.sqlite');
  seedDb(dbPath);
  const writer = openDb(dbPath);
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    // 只让看板查询失败，健康与可信度仍应读到完整版本。
    writer.exec('ALTER TABLE budget_profiles RENAME TO paused_profiles');
    const [failed, health, trust] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/api/data`),
      getJson(port, '/api/source-health'),
      getJson(port, '/api/local-trust')
    ]);
    assert.equal(failed.status, 500);
    assert.match((await failed.json()).error, /budget_profiles/);
    assert.equal(health.sources.find(row => row.id === 'ccusage').eventTokens, 240);
    assert.equal(trust.localTrust.reconciliation.eventTotalTokens, 240);

    writer.exec(`
      BEGIN IMMEDIATE;
      ALTER TABLE paused_profiles RENAME TO budget_profiles;
      UPDATE token_events SET input_tokens = input_tokens + 3;
      COMMIT;
    `);
    const replies = await Promise.all(['/data', '/local-trust', '/data', '/local-trust', '/source-health']
      .map(path => getJson(port, '/api' + path)));
    for (const reply of replies.slice(0, 4)) {
      assert.equal((reply.meta || reply).localTrust.reconciliation.eventTotalTokens, 243);
    }
    assert.equal(replies[4].sources.find(row => row.id === 'ccusage').eventTokens, 243);
  } finally {
    writer.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('paired trust and dashboard snapshots recheck old events past both display and summary limits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-many-sources-'));
  const dbPath = join(dir, 'usage.sqlite');
  seedDb(dbPath);
  const db = openDb(dbPath);
  db.exec(`
    WITH RECURSIVE seq(i) AS (SELECT 1 UNION ALL SELECT i+1 FROM seq WHERE i < 1001)
    INSERT INTO token_events(event_id, device, source, session_id, timestamp, input_tokens)
    SELECT 'new-' || i, 'test', 'extra-' || (i % 65), 's', '2026-06-18T00:00:00Z', 1 FROM seq;
  `);
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const check = async (previous, total) => {
      const [trust, data, health] = await Promise.all(['/local-trust', '/data', '/source-health']
        .map(path => getJson(port, '/api' + path)));
      assert.equal(data.tokenEvents.length, 1000);
      assert.ok(data.tokenEvents.every(row => row.eventId !== 'ccusage-import-e1'));
      assert.equal(data.meta.localTrust.reconciliation.eventTotalTokens, total);
      assert.deepEqual(trust.localTrust.reconciliation, data.meta.localTrust.reconciliation);
      assert.equal(health.sources.find(row => row.id === 'ccusage').eventTokens, previous);
    };
    await check(240, 1241);
    db.exec("BEGIN IMMEDIATE; UPDATE token_events SET reasoning_tokens = 7 WHERE event_id = 'ccusage-import-e1'");
    await check(240, 1241);
    db.exec('COMMIT');
    await check(247, 1248);
    db.exec("BEGIN IMMEDIATE; DELETE FROM token_events WHERE event_id = 'ccusage-import-e1'; ROLLBACK");
    await check(247, 1248);
    db.exec("DELETE FROM token_events WHERE event_id = 'ccusage-import-e1'");
    await check(0, 1001);
  } finally {
    db.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('paired reads keep annotations and latest run order across commits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-paired-rows-'));
  const dbPath = join(dir, 'usage.sqlite');
  seedDb(dbPath);
  const db = openDb(dbPath);
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    for (const value of ['first', 'second']) {
      db.exec(`
        INSERT INTO session_annotations(device, source, session_id, project_alias, note)
        VALUES ('devbox', 'Codex CLI', 'codex-s1', '${value}', 'manual note')
        ON CONFLICT(device, source, session_id) DO UPDATE SET project_alias = excluded.project_alias;
      `);
      recordRun(db, { device: 'devbox', source: 'Codex CLI', status: 'ok', message: value, collectedAt: '2026-06-20T00:00:00Z' });
      recordRun(db, { device: 'devbox', source: 'Codex CLI', status: 'ok', message: 'backfill', collectedAt: '2026-06-16T00:00:00Z' });
      const [data, trust] = await Promise.all([getJson(port, '/api/data'), getJson(port, '/api/local-trust')]);
      assert.equal(data.sessions[0].projectAlias, value);
      assert.equal(data.sessions[0].note, 'manual note');
      assert.equal(data.meta.runtime.latestCollectionRun.message, value);
      assert.equal(trust.localTrust.runtime.latestCollectionRun.message, value);
      assert.equal(data.meta.sourceHealth.find(row => row.id === 'codex').lastRunMessage, 'backfill');
      assert.deepEqual(trust.localTrust.counts, data.meta.runtime.counts);
    }
  } finally {
    db.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('health rechecks all five token buckets across devices and preserves paired session metadata', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-health-sums-'));
  const dbPath = join(dir, 'usage.sqlite');
  seedDb(dbPath);
  const db = openDb(dbPath);
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    db.exec(`
      INSERT INTO session_annotations (
        device, source, session_id, project_alias, task_type, output_status, work_purpose, work_stage, value_level,
        note, annotation_source, annotation_confidence, annotation_reason, auto_version, auto_run_id, auto_updated_at, updated_at
      ) VALUES ('devbox','Codex CLI','codex-s1','roi','task','status','purpose','stage','level',
        'note','auto',83,'reason','v2','run','2026-06-01','2026-06-02');
      INSERT INTO session_outputs (device, source, session_id, output_url, output_label, output_type, updated_at)
      VALUES ('devbox','Codex CLI','codex-s1','https://example.com/a','link','commit','2026-06-03');
      INSERT INTO token_events (event_id,device,source,session_id,timestamp,input_tokens,output_tokens,
        cache_read_tokens,cache_creation_tokens,reasoning_tokens)
      VALUES ('past','other','import:ccusage-cli','s2','2020-01-01',1,2,4,8,16);
    `);
    const check = async total => {
      const [data, trust, health] = await Promise.all(
        ['data', 'local-trust', 'source-health'].map(route => getJson(port, '/api/' + route))
      );
      const source = health.sources.find(row => row.id === 'ccusage');
      assert.equal(source.eventTokens, total);
      assert.equal(source.tokenEvents, 2);
      assert.equal(data.meta.localTrust.reconciliation.eventTotalTokens, total);
      assert.deepEqual(trust.localTrust.reconciliation, data.meta.localTrust.reconciliation);
      assert.deepEqual(trust.localTrust.evidence, data.meta.localTrust.evidence);
      const [s] = data.sessions;
      assert.deepEqual([
        s.manualProjectAlias, s.taskType, s.outputStatus, s.workPurpose, s.workStage, s.valueLevel, s.note,
        s.annotationSource, s.annotationConfidence, s.annotationReason, s.autoVersion, s.autoRunId,
        s.autoUpdatedAt, s.annotationUpdatedAt, s.outputUrl, s.outputLabel, s.outputType, s.outputUpdatedAt
      ], ['roi', 'task', 'status', 'purpose', 'stage', 'level', 'note', 'auto', 83, 'reason', 'v2',
        'run', '2026-06-01', '2026-06-02', 'https://example.com/a', 'link', 'commit', '2026-06-03']);
    };
    await check(271);
    db.exec("BEGIN IMMEDIATE; UPDATE token_events SET cache_creation_tokens = 32 WHERE event_id = 'past'");
    await check(271);
    db.exec('COMMIT');
    await check(295);
  } finally {
    db.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('cold health counts boundary sessions, orphan events and multiple devices across commits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-health-ranges-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    // 在切点两侧放置没有会话行的事件。会话表故意与事件表不平。
    db.exec(`
      WITH RECURSIVE seq(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM seq WHERE i < 65)
      INSERT INTO session_usage(device,source,session_id)
        SELECT 'a','Codex CLI',printf('s%02d',i) FROM seq;
      INSERT INTO token_events(event_id,device,source,session_id,timestamp,input_tokens) VALUES
        ('first','a','Codex CLI','before','2026-05-03',1),
        ('left','a','Codex CLI','s32','2026-05-02',2),
        ('tie','a','Codex CLI','s32','2026-05-01',4),
        ('gap','a','Codex CLI','s32a','2026-05-04',8),
        ('right','a','Codex CLI','s64','2026-05-01',16),
        ('tail','a','Codex CLI','末尾','2026-05-01',32),
        ('other','b','Codex CLI','s32','2026-05-01',64);
    `);
    const check = async (count, tokens) => {
      const [health, collectors, data, trust] = await Promise.all(
        ['source-health', 'collectors', 'data', 'local-trust'].map(path => getJson(port, '/api/' + path))
      );
      for (const rows of [health.sources, collectors.sourceHealth, data.meta.sourceHealth]) {
        const source = rows.find(row => row.id === 'codex');
        assert.equal(source.tokenEvents, count);
        assert.equal(source.eventTokens, tokens);
      }
      assert.equal(trust.localTrust.reconciliation.eventTotalTokens, tokens);
      assert.equal(data.meta.localTrust.reconciliation.eventTotalTokens, tokens);
    };
    await check(7, 127);
    db.exec("UPDATE token_events SET reasoning_tokens = 100 WHERE event_id = 'first'");
    await check(7, 227);
    db.exec("DELETE FROM session_usage; DELETE FROM token_events WHERE event_id = 'gap'");
    await check(6, 219);
    db.exec("UPDATE token_events SET session_id = '' WHERE event_id = 'first'");
    await check(6, 219);
  } finally {
    db.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('concurrent trust, health and dashboard requests recheck each committed version and model fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-trust-versions-'));
  const dbPath = join(dir, 'usage.sqlite');
  seedDb(dbPath);
  const db = openDb(dbPath);
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const updateModel = db.prepare('UPDATE session_usage SET model = ?, cost_usd = 4.5');
    for (const model of ['gpt-5.3-codex', '', 'unknown-test-model', 'gpt-5.3-codex']) {
      db.exec('BEGIN IMMEDIATE');
      updateModel.run(model);
      db.exec('UPDATE token_events SET reasoning_tokens = reasoning_tokens + 1');
      db.exec('COMMIT');
      const expected = db.prepare('SELECT 240 + reasoning_tokens AS n FROM token_events').get().n;
      const [health, trust, data, other] = await Promise.all(
        ['source-health', 'local-trust', 'data', 'local-trust'].map(route => getJson(port, '/api/' + route))
      );
      assert.equal(health.sources.find(row => row.id === 'ccusage').eventTokens, expected);
      assert.equal(data.meta.localTrust.reconciliation.eventTotalTokens, expected);
      assert.equal(data.sessions[0].costUSD, 4.5);
      for (const response of [trust, other]) {
        assert.deepEqual(response.localTrust.reconciliation, data.meta.localTrust.reconciliation);
        assert.deepEqual(response.localTrust.evidence, data.meta.localTrust.evidence);
        assert.deepEqual(response.localTrust.samples, data.meta.localTrust.samples);
      }
    }
  } finally {
    db.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('independent health reads and dashboard batches survive a detail query failure', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-health-detail-'));
  const dbPath = join(dir, 'usage.sqlite');
  seedDb(dbPath);
  const writer = openDb(dbPath);
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    writer.exec("ALTER TABLE session_annotations RENAME TO hidden_actions; UPDATE token_events SET input_tokens = 300");
    const [data, health, trust] = await Promise.all([
      fetch(`http://127.0.0.1:${port}/api/data`),
      getJson(port, '/api/source-health'),
      fetch(`http://127.0.0.1:${port}/api/local-trust`)
    ]);
    assert.equal(data.status, 500);
    assert.equal(health.sources.find(row => row.id === 'ccusage').eventTokens, 340);
    assert.equal(trust.status, 500);
    assert.match((await data.json()).error, /session_annotations/);
    assert.match((await trust.json()).error, /session_annotations/);
    writer.exec("ALTER TABLE hidden_actions RENAME TO session_annotations; UPDATE token_events SET input_tokens = 400");
    const next = await getJson(port, '/api/data');
    assert.equal(next.meta.localTrust.reconciliation.eventTotalTokens, 440);
  } finally {
    writer.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('dashboard rechecks a commit made as the paired trust response finishes', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-trust-commit-'));
  const dbPath = join(dir, 'usage.sqlite');
  seedDb(dbPath);
  const hook = join(dir, 'commit.mjs');
  // 由真实 HTTP 响应触发另一连接的提交，避免按耗时猜测两次读取的间隔。
  writeFileSync(hook, `
    import { channel } from 'node:diagnostics_channel';
    import { DatabaseSync } from 'node:sqlite';
    channel('http.server.response.finish').subscribe(({ request }) => {
      if (request.url !== '/api/local-trust') return;
      const db = new DatabaseSync(process.env.DB_PATH);
      try {
        db.exec("BEGIN; UPDATE token_events SET input_tokens=400; " +
          "UPDATE session_usage SET input_tokens=420,total_tokens=440; " +
          "UPDATE collection_runs SET message='new run'; COMMIT");
      } finally { db.close(); }
    });
  `);
  const server = startTestServer({ dbPath, env: { NODE_OPTIONS: '--import=' + pathToFileURL(hook).href } });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const writer = openDb(dbPath);
    try {
      writer.exec("UPDATE token_events SET input_tokens=300");
    } finally { writer.close(); }
    const [trust, data] = await Promise.all([getJson(port, '/api/local-trust'), getJson(port, '/api/data')]);
    assert.equal(trust.localTrust.reconciliation.eventTotalTokens, 340);
    assert.equal(data.meta.localTrust.reconciliation.eventTotalTokens, 440);
    assert.equal(data.sessions[0].totalTokens, 440);
    assert.equal(data.meta.runtime.latestCollectionRun.message, 'new run');
  } finally {
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('history retries twice in slices, then reads an exact snapshot if commits continue', async () => {
  for (const [commits, duringWait, expected] of [[2, 0, 'SSS'], [3, 0, 'SSSF'], [2, 2, 'SSWWS']] as const) {
    const dir = mkdtempSync(join(tmpdir(), 'token-work-summary-retry-'));
    const dbPath = join(dir, 'usage.sqlite');
    seedDb(dbPath);
    const hook = join(dir, 'writer.mjs');
    const trace = join(dir, 'queries');
    // 在真实 SQLite 读完一个区间后提交，避免定时器依赖机器速度。
    writeFileSync(hook, `
      import { appendFileSync } from 'node:fs';
      import { DatabaseSync } from 'node:sqlite';
      const prepare = DatabaseSync.prototype.prepare;
      let left = ${commits};
      import timers from 'node:timers/promises';
      import { syncBuiltinESMExports } from 'node:module';
      function commit() {
        const writer = new DatabaseSync(process.env.DB_PATH);
        try { writer.exec('UPDATE token_events SET input_tokens = input_tokens + 1'); }
        finally { writer.close(); }
      }
      if (${duringWait}) {
        const delay = timers.setTimeout;
        timers.setTimeout = async (ms, ...args) => {
          if (ms === 32) {
            appendFileSync(process.env.TRACE, 'W');
            commit();
          }
          return delay(ms, ...args);
        };
        syncBuiltinESMExports();
      }
      DatabaseSync.prototype.prepare = function(sql, ...args) {
        const stmt = prepare.call(this, sql, ...args);
        if (sql.includes('SUM(n) AS count')) appendFileSync(process.env.TRACE, 'F');
        if (sql.includes('AS latestEventAt') && sql.includes('session_id > ?')) {
          const get = stmt.get;
          stmt.get = function(...values) {
            const result = get.apply(this, values);
            appendFileSync(process.env.TRACE, 'S');
            if (left-- > 0) commit();
            return result;
          };
        }
        return stmt;
      };
    `);
    const server = startTestServer({ dbPath, env: { TRACE: trace, NODE_OPTIONS: '--import=' + pathToFileURL(hook).href } });
    try {
      const port = await waitForTestServer(server, { path: '/api/source-health' });
      const data = await getJson(port, '/api/local-trust');
      assert.equal(data.localTrust.reconciliation.eventTotalTokens, 240 + commits + duringWait);
      assert.equal(readFileSync(trace, 'utf8'), expected);
    } finally {
      await stopTestServer(server.child);
      await removeTempDir(dir);
    }
  }
});

test('dashboard uses slices after a commit during the initial yield on a warm cache', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-hot-commit-'));
  const dbPath = join(dir, 'usage.sqlite');
  seedDb(dbPath);
  const hook = join(dir, 'commit.mjs');
  const trace = join(dir, 'queries');
  writeFileSync(hook, `
    import { appendFileSync } from 'node:fs';
    import { channel } from 'node:diagnostics_channel';
    import { DatabaseSync } from 'node:sqlite';
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function(sql, ...args) {
      if (sql.includes('SUM(n) AS count')) appendFileSync(process.env.TRACE, 'F');
      return prepare.call(this, sql, ...args);
    };
    channel('http.server.request.start').subscribe(({ request }) => {
      if (request.url !== '/api/data') return;
      setImmediate(() => {
        const db = new DatabaseSync(process.env.DB_PATH);
        try { db.exec('UPDATE token_events SET input_tokens = 400'); }
        finally { db.close(); }
      });
    });
  `);
  writeFileSync(trace, '');
  const server = startTestServer({ dbPath, env: { TRACE: trace, NODE_OPTIONS: '--import=' + pathToFileURL(hook).href } });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const data = await getJson(port, '/api/data');
    assert.equal(data.meta.localTrust.reconciliation.eventTotalTokens, 440);
    assert.equal(readFileSync(trace, 'utf8'), '');
  } finally {
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('successful collection refreshes a requested summary once and never overrides later commits', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-collect-summary-'));
  const dbPath = join(dir, 'usage.sqlite');
  seedDb(dbPath);
  const hook = join(dir, 'collector.mjs');
  const trace = join(dir, 'reads');
  writeFileSync(trace, '');
  // 用 IPC 控制子进程的提交时点。写入与服务读取仍使用不同的 SQLite 连接。
  writeFileSync(hook, `
    import child from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { appendFileSync } from 'node:fs';
    import { DatabaseSync } from 'node:sqlite';
    import { EventEmitter } from 'node:events';
    import { PassThrough } from 'node:stream';
    const original = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function(sql, ...args) {
      // 单来源单会话夹具只执行一个尾段。统计实际读取，避免把预编译的两个模板当成两次扫描。
      const stmt = original.call(this, sql, ...args);
      if (sql.includes('AS latestEventAt') && sql.includes('session_id > ?') && !sql.includes('session_id <= ?')) {
        const get = stmt.get;
        stmt.get = function(...values) {
          appendFileSync(process.env.TRACE, 'S');
          return get.apply(this, values);
        };
      }
      return stmt;
    };
    const spawn = child.spawn;
    child.spawn = (file, args, options) => {
      if (!options?.env?.TOKEN_WORK_COLLECT_REASON) return spawn(file, args, options);
      const proc = Object.assign(new EventEmitter(), { stdout: new PassThrough(), stderr: new PassThrough() });
      process.once('message', () => {
        const writer = new DatabaseSync(process.env.DB_PATH);
        try { writer.exec('UPDATE token_events SET input_tokens = input_tokens + 1'); }
        finally { writer.close(); }
        proc.emit('close', 0);
        setImmediate(() => process.send('collected'));
      });
      return proc;
    };
    syncBuiltinESMExports();
  `);
  const server = startTestServer({ dbPath, env: { TRACE: trace, NODE_OPTIONS: '--import=' + pathToFileURL(hook).href } });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const trust = async () => (await getJson(port, '/api/local-trust')).localTrust.reconciliation.eventTotalTokens;
    const begin = async () => {
      const res = await fetch(`http://127.0.0.1:${port}/api/collect`, {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}'
      });
      assert.equal(res.status, 202);
      await res.json();
    };
    const finish = () => new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error('missing collection acknowledgement')), 5000);
      server.child.once('message', () => { clearTimeout(timeout); resolve(); });
      server.child.send('finish');
    });
    await begin();
    await finish();
    assert.equal(readFileSync(trace, 'utf8'), 'S');
    assert.equal(await trust(), 241);
    const url = 'http://127.0.0.1:' + port + '/api/data';
    const before = await fetch(url);
    const tag = before.headers.get('etag');
    assert.ok(tag);
    assert.equal((await before.json()).meta.localTrust.reconciliation.eventTotalTokens, 241);
    const conditional = () => fetch(url, { headers: { 'If-None-Match': tag } });
    await begin();
    assert.equal((await conditional()).status, 304);
    assert.equal(await trust(), 241);
    await finish();
    assert.equal(readFileSync(trace, 'utf8'), 'SSS');
    assert.equal(await trust(), 242);
    const next = await conditional();
    assert.equal(next.status, 200);
    assert.notEqual(next.headers.get('etag'), tag);
    assert.equal((await next.json()).meta.localTrust.reconciliation.eventTotalTokens, 242);
    assert.equal(readFileSync(trace, 'utf8'), 'SSS');
    const writer = openDb(dbPath);
    try { writer.exec('UPDATE token_events SET input_tokens = input_tokens + 1'); }
    finally { writer.close(); }
    assert.equal(await trust(), 243);
  } finally {
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('health follows the newest event across sources, devices, ties and rollbacks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-event-maximum-'));
  const dbPath = join(dir, 'usage.sqlite');
  const writer = openDb(dbPath);
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const check = async (codexDay, claudeDay, tokens) => {
      const rows = (await getJson(port, '/api/source-health')).sources;
      const codex = rows.find(row => row.id === 'codex');
      assert.equal(codex.lastSeenAt, new Date(codexDay).toISOString());
      assert.equal(codex.eventTokens, tokens);
      assert.equal(rows.find(row => row.id === 'claude').lastSeenAt, new Date(claudeDay).toISOString());
    };
    writer.exec(`
      INSERT INTO token_events(event_id, device, source, session_id, timestamp, input_tokens) VALUES
        ('older', 'a', 'Codex CLI', 'one', '2026-01-01', 1),
        ('other', 'b', 'Codex CLI', 'two', '2026-01-03', 2),
        ('tie', 'a', 'Claude Code', 'three', '2026-01-03', 4);
    `);
    await check('2026-01-03', '2026-01-03', 3);
    writer.exec("BEGIN; UPDATE token_events SET timestamp = '2026-01-05' WHERE event_id = 'older'");
    await check('2026-01-03', '2026-01-03', 3);
    writer.exec("ROLLBACK; UPDATE token_events SET timestamp = '2026-01-02' WHERE event_id = 'other'");
    await check('2026-01-02', '2026-01-03', 3);
    writer.exec("UPDATE token_events SET timestamp = '2026-01-04', input_tokens = 8 WHERE event_id = 'older'");
    await check('2026-01-04', '2026-01-03', 10);
    writer.exec("DELETE FROM token_events WHERE event_id = 'older'");
    await check('2026-01-02', '2026-01-03', 2);
  } finally {
    writer.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('dashboard shares trust across revisions only when built-in pricing status agrees', async () => {
  for (const changed of [false, true]) {
    const dir = mkdtempSync(join(tmpdir(), 'token-work-trust-seed-'));
    const dbPath = join(dir, 'usage.sqlite');
    seedDb(dbPath);
    const pricing = join(dir, 'prices.json');
    const hook = join(dir, 'count.mjs');
    const trace = join(dir, 'sessions');
    writeFileSync(trace, '');
    writeFileSync(pricing, JSON.stringify({ models: changed ? [{
      provider: 'openai', model: 'gpt-5.3-codex', priced: false, unavailableReason: 'fixture'
    }] : [] }));
    writeFileSync(hook, `
      import { appendFileSync } from 'node:fs';
      import { DatabaseSync } from 'node:sqlite';
      const prepare = DatabaseSync.prototype.prepare;
      DatabaseSync.prototype.prepare = function(sql, ...args) {
        if (sql.includes('LEFT JOIN session_annotations')) appendFileSync(process.env.TRACE, 's');
        return prepare.call(this, sql, ...args);
      };
    `);
    const server = startTestServer({ dbPath, env: {
      TOKEN_WORK_PRICING_CACHE: pricing, TRACE: trace, NODE_OPTIONS: '--import=' + pathToFileURL(hook).href
    } });
    try {
      const port = await waitForTestServer(server, { path: '/api/source-health' });
      const data = await getJson(port, '/api/data');
      const queries = readFileSync(trace, 'utf8');
      const trust = await getJson(port, '/api/local-trust');
      assert.deepEqual(trust.localTrust.reconciliation, data.meta.localTrust.reconciliation);
      assert.equal(readFileSync(trace, 'utf8'), queries + (changed ? 's' : ''));
      const writer = openDb(dbPath);
      try { writer.exec('UPDATE token_events SET input_tokens=777'); }
      finally { writer.close(); }
      assert.equal((await getJson(port, '/api/local-trust')).localTrust.reconciliation.eventTotalTokens, 817);
      const nextWriter = openDb(dbPath);
      try { nextWriter.exec('UPDATE token_events SET input_tokens=888'); }
      finally { nextWriter.close(); }
      const next = await getJson(port, '/api/data');
      const afterDashboard = readFileSync(trace, 'utf8');
      const latest = await getJson(port, '/api/local-trust');
      assert.equal(latest.localTrust.reconciliation.eventTotalTokens, 928);
      assert.deepEqual(latest.localTrust.reconciliation, next.meta.localTrust.reconciliation);
      assert.equal(readFileSync(trace, 'utf8'), afterDashboard + (changed ? 's' : ''));
    } finally {
      await stopTestServer(server.child);
      await removeTempDir(dir);
    }
  }
});

test('a dashboard released for pricing keeps one snapshot while later health and trust see the commit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-detail-yield-'));
  const dbPath = join(dir, 'usage.sqlite');
  seedDb(dbPath);
  const hook = join(dir, 'write.mjs');
  writeFileSync(hook, `
    import { DatabaseSync } from 'node:sqlite';
    const { prepare, exec } = DatabaseSync.prototype;
    let detail = false, done = false;
    DatabaseSync.prototype.prepare = function(sql, ...args) {
      if (sql.includes('LEFT JOIN session_annotations')) detail = true;
      return prepare.call(this, sql, ...args);
    };
    DatabaseSync.prototype.exec = function(sql, ...args) {
      const result = exec.call(this, sql, ...args);
      if (detail && !done && sql === 'COMMIT') {
        done = true;
        const writer = new DatabaseSync(process.env.DB_PATH);
        try {
          writer.exec("BEGIN; UPDATE token_events SET input_tokens=400; " +
            "UPDATE session_usage SET input_tokens=420,total_tokens=440; " +
            "UPDATE collection_runs SET message='after details'; COMMIT");
        } finally { writer.close(); }
      }
      return result;
    };
  `);
  const server = startTestServer({ dbPath, env: { NODE_OPTIONS: '--import=' + pathToFileURL(hook).href } });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const before = await getJson(port, '/api/data');
    assert.equal(before.meta.localTrust.reconciliation.eventTotalTokens, 240);
    assert.equal(before.sessions[0].totalTokens, 120);
    const [health, trust, data] = await Promise.all(
      ['source-health', 'local-trust', 'data'].map(route => getJson(port, '/api/' + route))
    );
    assert.ok(health.sources.some(row => row.eventTokens === 440));
    assert.equal(trust.localTrust.reconciliation.eventTotalTokens, 440);
    assert.equal(data.meta.localTrust.reconciliation.eventTotalTokens, 440);
    assert.equal(data.sessions[0].totalTokens, 440);
    assert.equal(data.meta.runtime.latestCollectionRun.message, 'after details');
  } finally {
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('dashboard preserves JSON and ETags across empty, exact and partial UTF-8 session chunks', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-dashboard-buffers-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const url = 'http://127.0.0.1:' + port + '/api/data';
    const insert = db.prepare(`INSERT INTO session_usage
      (device, source, session_id, model, input_tokens, total_tokens)
      VALUES ('device', 'Codex CLI', ?, 'gpt-5.3-codex', ?, ?)`);
    const ids: string[] = [];
    let etag = '';
    for (const n of [0, 512, 513, 1024, 1025]) {
      db.exec('BEGIN');
      while (ids.length < n) {
        const id = '多字节📎"\\,]' + ids.length;
        ids.push(id);
        insert.run(id, ids.length, ids.length);
      }
      db.exec('COMMIT');
      const r = await fetch(url, { headers: { 'If-None-Match': etag || '"missing"' } });
      assert.equal(r.status, 200);
      assert.ok(r.headers.get('etag'));
      assert.notEqual(r.headers.get('etag'), etag);
      etag = r.headers.get('etag');
      const body = await r.json();
      assert.deepEqual(body.sessions.map(s => s.sessionId), ids.slice().reverse());
      assert.deepEqual(body.runs, []);
      assert.deepEqual(body.daily, []);
      const again = await fetch(url);
      assert.deepEqual((await again.json()).sessions, body.sessions);
      const unchanged = await fetch(url, { headers: { 'If-None-Match': etag } });
      assert.equal(unchanged.status, 304);
    }
  } finally {
    db.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('history restarts after a second connection moves usage across an already read boundary', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-history-move-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  const hook = join(dir, 'move.mjs');
  // 会话表只提供切点。把首段的事件移到没有会话行的尾段，总用量不变。
  db.exec(`
    WITH RECURSIVE ids(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM ids WHERE n<96)
    INSERT INTO session_usage(device,source,session_id)
      SELECT 'd','Codex CLI',printf('s%03d',n) FROM ids;
    INSERT INTO token_events(event_id,device,source,session_id,timestamp,input_tokens) VALUES
      ('move','d','Codex CLI','s001','2026-06-01T00:00:00Z',11),
      ('keep','d','Codex CLI','s096','2026-06-02T00:00:00Z',13)
  `);
  writeFileSync(hook, `
    import { DatabaseSync } from 'node:sqlite';
    const prepare = DatabaseSync.prototype.prepare;
    let moved = false;
    DatabaseSync.prototype.prepare = function(sql, ...args) {
      const statement = prepare.call(this, sql, ...args);
      if (sql.includes('AS latestEventAt') && sql.includes('session_id <= ?')) {
        const get = statement.get;
        statement.get = function(...values) {
          const row = get.apply(this, values);
          if (!moved && row.count) {
            moved = true;
            const writer = new DatabaseSync(process.env.DB_PATH);
            try {
              writer.exec("UPDATE token_events SET session_id='z', input_tokens=0, reasoning_tokens=11 WHERE event_id='move'");
            } finally { writer.close(); }
          }
          return row;
        };
      }
      return statement;
    };
  `);
  const server = startTestServer({ dbPath, env: { NODE_OPTIONS: '--import=' + pathToFileURL(hook).href } });
  try {
    const port = await waitForTestServer(server, { path: '/api/summary' });
    const initial = await getJson(port, '/api/source-health');
    assert.equal(initial.sources.find(row => row.id === 'codex').eventTokens, 24);
    assert.equal(db.prepare("SELECT session_id FROM token_events WHERE event_id='move'").get().session_id, 'z');
    const [health, trust, data] = await Promise.all(
      ['source-health', 'local-trust', 'data'].map(path => getJson(port, '/api/' + path))
    );
    const source = health.sources.find(row => row.id === 'codex');
    assert.equal(source.tokenEvents, 2);
    assert.equal(source.eventTokens, 24);
    assert.equal(trust.localTrust.reconciliation.eventTotalTokens, 24);
    assert.equal(data.meta.localTrust.reconciliation.eventTotalTokens, 24);
  } finally {
    db.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('共享汇总期间仍能识别采集目录出现和消失', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-detection-'));
  const dbPath = join(dir, 'usage.sqlite');
  const config = join(dir, 'config.json');
  const root = join(dir, 'codex-home');
  writeFileSync(config, JSON.stringify({ collectors: { codex: { homes: [root] } } }));
  seedDb(dbPath);
  const server = startTestServer({ dbPath, env: { TOKEN_WORK_CONFIG: config } });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const read = async () => (await getJson(port, '/api/source-health')).sources.find(row => row.id === 'codex');
    assert.equal((await read()).detected, false);
    mkdirSync(root);
    assert.equal((await read()).detectedRootCount, 1);
    await removeTempDir(root);
    assert.equal((await read()).detected, false);
  } finally {
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('实时首读复用同版看板的采集行号，跨连接提交后重新按时间查找', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-run-order-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  const hook = join(dir, 'scan.mjs');
  const trace = join(dir, 'scans');
  writeFileSync(trace, '');
  writeFileSync(hook, `
    import { appendFileSync } from 'node:fs';
    import { DatabaseSync } from 'node:sqlite';
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function(sql, ...args) {
      if (sql.includes('CAST(id AS TEXT)') && sql.includes('collection_runs')) appendFileSync(process.env.TRACE, 's');
      return prepare.call(this, sql, ...args);
    };
  `);
  const server = startTestServer({ dbPath, env: { TRACE: trace, NODE_OPTIONS: '--import=' + pathToFileURL(hook).href } });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const live = async () => (await getJson(port, '/api/live?windowMinutes=15')).latestRun;
    await getJson(port, '/api/data');
    assert.equal(await live(), null);
    db.exec(`INSERT INTO collection_runs(id,device,source,status,message,collected_at) VALUES
      (9,'dev','src','ok','nine','2026-12-20'), (10,'dev','src','ok','ten','2026-12-20'),
      (11,'dev','src','ok','older','2026-12-19')`);
    await getJson(port, '/api/data');
    assert.equal((await live()).message, 'ten');
    assert.equal(readFileSync(trace, 'utf8'), '');
    db.exec('DELETE FROM collection_runs WHERE id=10');
    assert.equal((await live()).message, 'nine');
    assert.equal(readFileSync(trace, 'utf8'), 's');
  } finally {
    await stopTestServer(server.child);
    db.close();
    await removeTempDir(dir);
  }
});

test('健康请求命中同版汇总不重开读事务，旧事件更正后重新核对', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-health-hit-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  const hook = join(dir, 'reads.mjs');
  const trace = join(dir, 'trace');
  writeFileSync(hook, `
    import { appendFileSync } from 'node:fs';
    import { DatabaseSync } from 'node:sqlite';
    const exec = DatabaseSync.prototype.exec;
    DatabaseSync.prototype.exec = function(sql, ...args) {
      if (sql === 'BEGIN') appendFileSync(process.env.TRACE, 'r');
      return exec.call(this, sql, ...args);
    };
  `);
  db.exec(`INSERT INTO token_events(event_id, device, source, session_id, timestamp, input_tokens)
    VALUES ('old','box','Codex CLI','s','2023-01-01T00:00:00Z',5)`);
  const server = startTestServer({ dbPath, env: { TRACE: trace, NODE_OPTIONS: '--import=' + pathToFileURL(hook).href } });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const read = async () => (await getJson(port, '/api/source-health')).sources.find(row => row.id === 'codex').eventTokens;
    assert.equal(await read(), 5);
    writeFileSync(trace, '');
    assert.equal(await read(), 5);
    assert.equal(readFileSync(trace, 'utf8'), '');
    db.exec("UPDATE token_events SET input_tokens=8 WHERE event_id='old'");
    assert.equal(await read(), 8);
    assert.ok(readFileSync(trace, 'utf8').length > 0);
  } finally {
    await stopTestServer(server.child);
    db.close();
    await removeTempDir(dir);
  }
});
