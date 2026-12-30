import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { liveColumns, prepareLiveSessions, compactLiveWindow, buildLiveDataFreshness, buildLiveGuardrails, buildLiveSnapshot, normalizeLiveEvents, prepareLiveColumns, priceLiveEvents } from '../src/live.ts';
import { openDb, upsertBudgetProfile, upsertSession, upsertTokenEvent } from '../src/db.ts';
import { removeTempDir } from '../test-support/fs.ts';
import { startTestServer, stopTestServer, waitForTestServer } from '../test-support/server.ts';

test('live snapshot uses recent token events for burn rate and cache hit', () => {
  const snapshot = buildLiveSnapshot({
    now: new Date('2026-06-17T02:15:00Z'),
    windowMinutes: 15,
    sessions: [{
      device: 'demo',
      source: 'Codex CLI',
      sessionId: 'old',
      lastActivity: '2026-06-17T01:00:00Z',
      totalTokens: 99999
    }],
    tokenEvents: [{
      eventId: 'e1',
      device: 'demo',
      source: 'Cursor',
      sessionId: 's1',
      timestamp: '2026-06-17T02:10:00Z',
      model: 'gpt-5.3-codex',
      inputTokens: 1000,
      outputTokens: 250,
      cacheReadTokens: 500
    }]
  });
  assert.equal(snapshot.status, 'active');
  assert.equal(snapshot.totals.totalTokens, 1750);
  assert.equal(snapshot.dataFreshness, 'fresh');
  assert.equal(snapshot.totals.burnRateTokensPerHour, 7000);
  assert.equal(snapshot.bySource[0].key, 'Cursor');
  assert.equal(snapshot.activeSessions.length, 0);
  assert.ok(snapshot.totals.cacheHitRate > 0);
});

test('live snapshot prices rows with supplied pricing data instead of the built-in table', () => {
  const pricingData = {
    models: [{
      provider: 'Fixture Provider',
      model: 'live-fixture-model',
      aliases: ['live-fixture-model'],
      priced: true,
      ratesPerMTok: { input: 2, cachedInput: 0.2, cacheWrite5m: 2, cacheWrite1h: 2, output: 4 },
      sourceProvider: 'Fixture Provider'
    }]
  };
  const base = {
    now: new Date('2026-06-17T02:15:00Z'),
    windowMinutes: 15,
    tokenEvents: [{
      eventId: 'fx1',
      device: 'demo',
      source: 'Cursor',
      sessionId: 's-fx',
      timestamp: '2026-06-17T02:10:00Z',
      model: 'live-fixture-model',
      inputTokens: 1_000_000,
      outputTokens: 1_000_000
    }],
    sessions: [{
      device: 'demo',
      source: 'Cursor',
      sessionId: 's-fx',
      lastActivity: '2026-06-17T02:12:00Z',
      model: 'live-fixture-model',
      inputTokens: 500_000,
      outputTokens: 500_000,
      totalTokens: 1_000_000,
      costUSD: 0
    }]
  };
  const priced = buildLiveSnapshot({ ...base, pricingData });
  const builtin = buildLiveSnapshot(base);

  assert.equal(priced.byModel[0].key, 'live-fixture-model');
  assert.equal(priced.byModel[0].costUSD, 6);
  assert.equal(priced.totals.costUSD, 6);
  assert.equal(priced.activeSessions[0].costUSD, 3);
  assert.ok(priced.warnings.every(warning => warning.type !== 'unpriced-model-active'));
  assert.equal(builtin.byModel[0].costUSD, 0);
  assert.ok(builtin.warnings.some(warning => warning.type === 'unpriced-model-active'));
});

test('live snapshot prices events by their local date for schedule-only models', () => {
  const eventAt = timestamp => ({
    eventId: `sched-${timestamp}`,
    device: 'demo',
    source: 'Codex CLI',
    sessionId: 's1',
    timestamp,
    model: 'gpt-5.4-mini',
    inputTokens: 1_000_000,
    outputTokens: 1_000_000
  });
  // 北京时间 2026-09-20 10:10,命中 2026-09-18 起的时间表档价(0.2 + 1.25)
  const priced = buildLiveSnapshot({
    now: new Date('2026-09-20T02:15:00Z'),
    windowMinutes: 15,
    tokenEvents: [eventAt('2026-09-20T02:10:00Z')]
  });
  assert.equal(priced.byModel[0].costUSD, 1.45);
  assert.equal(priced.totals.costUSD, 1.45);

  // 北京时间仍是 2026-09-17,补价前无官方价,不能被当成已定价
  const unpriced = buildLiveSnapshot({
    now: new Date('2026-09-17T12:20:00Z'),
    windowMinutes: 15,
    tokenEvents: [eventAt('2026-09-17T12:10:00Z')]
  });
  assert.equal(unpriced.byModel[0].costUSD, 0);
});

test('live snapshot builds 24h pulse metrics from event-level rows', () => {
  const snapshot = buildLiveSnapshot({
    now: new Date('2026-06-17T12:00:00Z'),
    windowMinutes: 1440,
    tokenEvents: [{
      eventId: 'e1',
      device: 'demo',
      source: 'Codex CLI',
      sessionId: 's1',
      timestamp: '2026-06-17T01:10:00Z',
      model: 'gpt-5.5',
      inputTokens: 1000,
      outputTokens: 100,
      cacheReadTokens: 400
    }, {
      eventId: 'e2',
      device: 'demo',
      source: 'Claude Code',
      sessionId: 's2',
      timestamp: '2026-06-17T11:50:00Z',
      model: 'claude-opus-4-7',
      inputTokens: 2000,
      outputTokens: 300,
      cacheReadTokens: 700
    }]
  });
  assert.equal(snapshot.totals.requestCount, 2);
  assert.equal(snapshot.pulse.requestCount, 2);
  assert.equal(snapshot.pulse.timeline.length, 24);
  assert.equal(snapshot.pulse.agent.activeMinutes, 30);
  assert.equal(snapshot.pulse.agent.utilizationPercent, 2.083333333333333);
  assert.equal(snapshot.byModel[0].requests, 1);
});

test('live snapshot uses the same valid window for totals, burn rate and timeline', () => {
  for (const [requested, expected] of [[0, 15], [-1, 15], [NaN, 15], [Infinity, 15], [0.5, 1]]) {
    const snapshot = buildLiveSnapshot({
      now: new Date('2026-09-05T12:00:00Z'), windowMinutes: requested,
      tokenEvents: [{ timestamp: '2026-09-05T12:00:00Z', inputTokens: 100 }]
    });
    assert.equal(snapshot.windowMinutes, expected);
    assert.equal(snapshot.pulse.windowMinutes, expected);
    assert.equal(snapshot.totals.burnRateTokensPerHour, Math.round(6000 / expected));
    assert.equal(snapshot.pulse.timeline.reduce((total, row) => total + row.totalTokens, 0), 100);
  }
});

test('live snapshot reports idle empty state', () => {
  const snapshot = buildLiveSnapshot({
    now: new Date('2026-06-17T02:15:00Z'),
    sessions: [],
    tokenEvents: []
  });
  assert.equal(snapshot.status, 'idle');
  assert.equal(snapshot.totals.totalTokens, 0);
  assert.equal(snapshot.dataFreshness, 'empty');
  assert.deepEqual(snapshot.byModel, []);
});

test('live snapshot does not count cumulative sessions when the current window has no events', () => {
  const snapshot = buildLiveSnapshot({
    now: new Date('2026-09-05T12:00:00Z'),
    windowMinutes: 1440,
    latestEventAt: '2026-09-04T00:00:00Z',
    sessions: [{
      source: 'Codex',
      sessionId: 'long-running-session',
      model: 'gpt-5.5',
      lastActivity: '2026-09-05T11:00:00Z',
      totalTokens: 200_000_000
    }],
    tokenEvents: []
  });

  assert.equal(snapshot.totals.totalTokens, 0);
  assert.equal(snapshot.totals.requestCount, 0);
  assert.equal(snapshot.pulse.requestCount, 0);
  assert.equal(snapshot.byModel.length, 0);
});

test('live snapshot excludes zero-token synthetic model placeholders', () => {
  const snapshot = buildLiveSnapshot({
    now: new Date('2026-06-17T02:15:00Z'),
    windowMinutes: 15,
    sessions: [{
      device: 'demo',
      source: 'Claude Code',
      sessionId: 'real-session',
      lastActivity: '2026-06-17T02:10:00Z',
      model: 'glm-5.2',
      inputTokens: 1000,
      outputTokens: 100,
      totalTokens: 1100
    }, {
      device: 'demo',
      source: 'Claude Code',
      sessionId: 'placeholder-session',
      lastActivity: '2026-06-17T02:11:00Z',
      model: '<synthetic>'
    }]
  });

  assert.equal(snapshot.totals.totalTokens, 1100);
  assert.deepEqual(snapshot.byModel.map(row => row.key), ['glm-5.2']);
  assert.deepEqual(snapshot.activeSessions.map(row => row.model), ['glm-5.2']);
});

test('live snapshot recalculates a zero stored cost for a priced session', () => {
  const snapshot = buildLiveSnapshot({
    now: new Date('2026-09-04T16:00:00Z'),
    windowMinutes: 60,
    sessions: [{
      device: 'macbook',
      source: 'WorkBuddy',
      sessionId: 'hy3-session',
      lastActivity: '2026-09-04T15:50:00Z',
      model: 'hy3',
      inputTokens: 1_000_000,
      outputTokens: 1_000_000,
      totalTokens: 2_000_000,
      costUSD: 0
    }]
  });

  assert.equal(snapshot.byModel[0].key, 'hy3');
  assert.ok(snapshot.byModel[0].costUSD > 0);
  assert.ok(snapshot.activeSessions[0].costUSD > 0);
});

test('live snapshot merges same-model spellings under the dominant raw name', () => {
  const snapshot = buildLiveSnapshot({
    now: new Date('2026-10-09T12:00:00Z'),
    windowMinutes: 1440,
    tokenEvents: [
      {
        source: 'WorkBuddy', sessionId: 'wb-1', model: 'deepseek-v4.1-flash',
        timestamp: '2026-10-09T10:00:00Z',
        inputTokens: 480_000, outputTokens: 320_000
      },
      {
        source: 'WorkBuddy', sessionId: 'wb-1', model: 'deepseek-v4.1-flash',
        timestamp: '2026-10-09T10:30:00Z',
        inputTokens: 120_000, outputTokens: 80_000
      },
      {
        source: 'Claude Code', sessionId: 'cc-1', model: 'deepseek-v4-1-flash',
        timestamp: '2026-10-09T11:00:00Z',
        inputTokens: 12_000, outputTokens: 8_000
      },
      {
        // 单事件 token 大于任何一个 v4.1-flash 事件,但写法总量(500k)不及 v4.1-flash(1M)
        source: 'DeepSeek Harness', sessionId: 'ds-1', model: 'deepseek-flash',
        timestamp: '2026-10-09T11:30:00Z',
        inputTokens: 300_000, outputTokens: 200_000
      },
      {
        source: 'WorkBuddy', sessionId: 'wb-1', model: 'deepseek-v4-flash',
        timestamp: '2026-10-09T11:45:00Z',
        inputTokens: 4_000, outputTokens: 3_000
      }
    ]
  });

  assert.deepEqual(snapshot.byModel.map(row => row.key), ['deepseek-v4.1-flash', 'deepseek-v4-flash']);
  assert.equal(snapshot.byModel[0].requests, 4);
  assert.equal(snapshot.byModel[0].totalTokens, 1_520_000);
  assert.equal(snapshot.byModel[1].totalTokens, 7_000);
});

test('live data freshness explains collecting, stale and empty states', () => {
  assert.equal(buildLiveDataFreshness({
    collectionState: { status: 'running' }
  }).dataFreshness, 'collecting');

  assert.equal(buildLiveDataFreshness({
    collectionState: { status: 'error', message: 'collector failed' },
    tokenEventCount: 10
  }).dataFreshness, 'error');

  assert.equal(buildLiveDataFreshness({
    nowMs: new Date('2026-06-20T10:00:00Z').getTime(),
    tokenEventCount: 10,
    latestEventAt: '2026-06-20T09:00:00Z',
    latestCollectionRunAt: '2026-06-20T09:59:30Z',
    refreshIntervalSeconds: 60
  }).dataFreshness, 'fresh');

  const stale = buildLiveDataFreshness({
    nowMs: new Date('2026-06-20T10:00:00Z').getTime(),
    tokenEventCount: 10,
    latestEventAt: '2026-06-20T09:00:00Z',
    latestCollectionRunAt: '2026-06-20T09:30:00Z',
    refreshIntervalSeconds: 60
  });
  assert.equal(stale.dataFreshness, 'stale');
  assert.match(stale.staleReason, /刷新/);
});

test('live snapshot keeps the last collection failure reason for the real-time page', () => {
  const snapshot = buildLiveSnapshot({
    collectionState: {
      status: 'error',
      message: '无法启动采集进程：spawn node ENOENT',
      finishedAt: '2026-06-20T10:00:00Z',
      exitCode: null
    }
  });

  assert.equal(snapshot.dataFreshness, 'error');
  assert.equal(snapshot.staleReason, '无法启动采集进程：spawn node ENOENT');
  assert.equal(snapshot.collectionState.message, '无法启动采集进程：spawn node ENOENT');
});

test('live guardrails warn on burn rate, low cache hit, low output/input and unpriced models', () => {
  const snapshot = buildLiveSnapshot({
    now: new Date('2026-06-17T02:15:00Z'),
    windowMinutes: 15,
    tokenEvents: [{
      eventId: 'e1',
      device: 'demo',
      source: 'Codex CLI',
      sessionId: 's1',
      timestamp: '2026-06-17T02:10:00Z',
      model: 'gpt-5.3-codex-spark',
      inputTokens: 20_000,
      outputTokens: 500,
      cacheReadTokens: 0
    }],
    guardrailConfig: { tokenBudgetPerHour: 50_000 }
  });
  const types = snapshot.warnings.map(item => item.type).sort();
  assert.deepEqual(types, [
    'current-model-focus',
    'high-burn-rate',
    'low-cache-hit',
    'low-output-input-ratio',
    'unpriced-model-active'
  ].sort());
  assert.equal(snapshot.guardrails.tokenBudgetPerHour, 50_000);
});

test('live advice uses observed model cost, cache reuse and nearby project sessions without a default budget', () => {
  const now = new Date('2026-08-09T12:00:00Z');
  const snapshot = buildLiveSnapshot({
    now,
    windowMinutes: 60,
    sessions: [{
      device: 'macbook',
      source: 'Codex Desktop',
      sessionId: 'textweave-session',
      projectPath: '/Users/coderlishang/projects/TextWeaveFlutter',
      lastActivity: '2026-08-09T11:55:00Z',
      model: 'gpt-5.6-sol',
      inputTokens: 100_000,
      cacheReadTokens: 1_900_000,
      outputTokens: 5_000,
      totalTokens: 2_005_000
    }, {
      device: 'macbook',
      source: 'Codex Desktop',
      sessionId: 'token-work-session',
      projectPath: '/Users/coderlishang/projects/token-work-roi',
      lastActivity: '2026-08-09T11:42:00Z',
      model: 'gpt-5.6-sol',
      inputTokens: 80_000,
      cacheReadTokens: 1_500_000,
      outputTokens: 4_000,
      totalTokens: 1_584_000
    }],
    tokenEvents: [{
      eventId: 'textweave-event',
      device: 'macbook',
      source: 'Codex Desktop',
      sessionId: 'textweave-session',
      timestamp: '2026-08-09T11:55:00Z',
      model: 'gpt-5.6-sol',
      inputTokens: 100_000,
      cacheReadTokens: 1_900_000,
      outputTokens: 5_000,
      costUSD: 10
    }, {
      eventId: 'token-work-event',
      device: 'macbook',
      source: 'Codex Desktop',
      sessionId: 'token-work-session',
      timestamp: '2026-08-09T11:42:00Z',
      model: 'gpt-5.6-sol',
      inputTokens: 80_000,
      cacheReadTokens: 1_500_000,
      outputTokens: 4_000,
      costUSD: 8
    }]
  });
  const types = snapshot.warnings.map(item => item.type);

  assert.equal(snapshot.guardrails.tokenBudgetPerHour, 0);
  assert.equal(types.includes('high-burn-rate'), false);
  assert.equal(types.includes('low-output-input-ratio'), false);
  assert.equal(types.includes('heavy-model-stop-today'), false);
  assert.ok(types.includes('dominant-heavy-model-cost'));
  assert.ok(types.includes('parallel-heavy-contexts'));
  assert.ok(types.includes('current-model-focus'));
  assert.equal(types.includes('healthy-cache-reuse'), false);
});

test('live advice does not keep parallel-window guidance after activity ends', () => {
  const now = new Date('2026-08-09T12:00:00Z');
  const snapshot = buildLiveSnapshot({
    now,
    windowMinutes: 1440,
    sessions: [{
      device: 'macbook',
      source: 'Codex Desktop',
      sessionId: 'textweave-session',
      projectPath: '/Users/coderlishang/projects/TextWeaveFlutter',
      lastActivity: '2026-08-09T09:55:00Z',
      model: 'gpt-5.6-sol',
      totalTokens: 2_005_000
    }, {
      device: 'macbook',
      source: 'Codex Desktop',
      sessionId: 'token-work-session',
      projectPath: '/Users/coderlishang/projects/token-work-roi',
      lastActivity: '2026-08-09T09:42:00Z',
      model: 'gpt-5.6-sol',
      totalTokens: 1_584_000
    }],
    tokenEvents: [{
      eventId: 'textweave-event',
      device: 'macbook',
      source: 'Codex Desktop',
      sessionId: 'textweave-session',
      timestamp: '2026-08-09T09:55:00Z',
      model: 'gpt-5.6-sol',
      inputTokens: 100_000,
      outputTokens: 5_000,
      costUSD: 10
    }, {
      eventId: 'token-work-event',
      device: 'macbook',
      source: 'Codex Desktop',
      sessionId: 'token-work-session',
      timestamp: '2026-08-09T09:42:00Z',
      model: 'gpt-5.6-sol',
      inputTokens: 80_000,
      outputTokens: 4_000,
      costUSD: 8
    }]
  });

  assert.equal(snapshot.warnings.some(item => item.type === 'parallel-heavy-contexts'), false);
});

test('live advice follows the active session instead of an older session with more daily tokens', () => {
  const now = new Date('2026-08-12T12:00:00Z');
  const snapshot = buildLiveSnapshot({
    now,
    windowMinutes: 1440,
    tokenEvents: [{
      eventId: 'older-heavy-session',
      device: 'macbook',
      source: 'Codex Desktop',
      sessionId: 'older-heavy-session',
      timestamp: '2026-08-12T10:20:00Z',
      model: 'gpt-5.6-sol',
      inputTokens: 900_000,
      outputTokens: 100_000
    }, {
      eventId: 'active-session',
      device: 'macbook',
      source: 'Codex Desktop',
      sessionId: 'active-session',
      timestamp: '2026-08-12T11:55:00Z',
      model: 'gpt-5.6-terra',
      inputTokens: 12_000,
      outputTokens: 3_000
    }]
  });
  const warning = snapshot.warnings.find(item => item.type === 'current-model-focus');

  assert.ok(warning);
  assert.equal(warning.message, '当前主窗口使用 gpt-5.6-terra');
  assert.match(warning.evidence, /近 60 分钟 15,000 tokens/);
  assert.match(warning.evidence, /窗口 active-session/);
  assert.equal(snapshot.warnings.some(item => item.type === 'healthy-cache-reuse'), false);
});

test('live advice does not describe session summaries as recent event usage', () => {
  const snapshot = buildLiveSnapshot({
    now: new Date('2026-08-12T12:00:00Z'),
    windowMinutes: 1440,
    sessions: [{
      device: 'macbook',
      source: 'Codex Desktop',
      sessionId: 'summary-only-session',
      lastActivity: '2026-08-12T11:55:00Z',
      model: 'gpt-5.6-sol',
      inputTokens: 40_000,
      outputTokens: 5_000,
      totalTokens: 45_000
    }]
  });

  assert.equal(snapshot.warnings.some(item => item.type === 'current-model-focus'), false);
});

test('live guardrail thresholds can be overridden', () => {
  const warnings = buildLiveGuardrails({
    totals: {
      inputTokens: 20_000,
      outputTokens: 500,
      cacheReadTokens: 0,
      totalTokens: 20_500,
      burnRateTokensPerHour: 60_000,
      cacheHitRate: 50
    },
    byModel: [{ key: 'gpt-5.3-codex', totalTokens: 20_500 }]
  }, {
    tokenBudgetPerHour: 100_000,
    minCacheHitRate: 0.1,
    minOutputInputRatio: 0.01,
    highInputTokens: 10_000
  });
  assert.deepEqual(warnings, []);
});

test('live guardrails include reasoning tokens before warning on low response ratio', () => {
  const warnings = buildLiveGuardrails({
    totals: {
      inputTokens: 20_000,
      outputTokens: 500,
      reasoningTokens: 4_000,
      burnRateTokensPerHour: 10_000,
      cacheHitRate: 50
    },
    byModel: [{ key: 'gpt-5.6-sol', totalTokens: 24_500 }]
  }, {
    highInputTokens: 10_000,
    minOutputInputRatio: 0.15,
    tokenBudgetPerHour: 100_000
  });

  assert.equal(warnings.some(item => item.type === 'low-output-input-ratio'), false);
});

test('live guardrails point advice at the highest token active window', () => {
  const snapshot = buildLiveSnapshot({
    now: new Date('2026-06-17T02:15:00Z'),
    windowMinutes: 15,
    sessions: [{
      device: 'demo',
      source: 'Codex CLI',
      sessionId: 'small-window',
      lastActivity: '2026-06-17T02:12:00Z',
      model: 'gpt-5.3-codex',
      inputTokens: 4_000,
      outputTokens: 500,
      totalTokens: 4_500
    }, {
      device: 'demo',
      source: 'Claude Code',
      sessionId: 'large-window-with-repeated-context',
      lastActivity: '2026-06-17T02:13:00Z',
      model: 'claude-fable-5',
      inputTokens: 30_000,
      outputTokens: 500,
      totalTokens: 30_500
    }]
  });
  const warning = snapshot.warnings.find(item => item.type === 'low-output-input-ratio');

  assert.ok(warning);
  assert.match(warning.evidence, /large-wi…ontext/);
  assert.match(warning.evidence, /来源 Claude Code/);
  assert.match(warning.evidence, /模型 claude-fable-5/);
  assert.match(warning.action, /token 最高的窗口/);
});

test('live guardrails use complete current-window session totals for advice context', () => {
  const now = new Date('2026-06-17T02:15:00Z');
  const sessions = Array.from({ length: 12 }, (_, index) => ({
    device: 'demo',
    source: 'Codex CLI',
    sessionId: `recent-${index + 1}`,
    lastActivity: new Date(now.getTime() - (index + 1) * 1_000).toISOString(),
    model: 'gpt-5.3-codex',
    inputTokens: 3_000,
    outputTokens: 100,
    totalTokens: 3_100
  }));
  sessions.push({
    device: 'demo',
    source: 'Claude Code',
    sessionId: 'highest-window-outside-active-list',
    lastActivity: new Date(now.getTime() - 13_000).toISOString(),
    model: 'claude-fable-5',
    inputTokens: 40_000,
    outputTokens: 500,
    totalTokens: 40_500
  });

  const snapshot = buildLiveSnapshot({ now, windowMinutes: 15, sessions });
  const warning = snapshot.warnings.find(item => item.type === 'low-output-input-ratio');

  assert.equal(snapshot.activeSessions.some(item => item.sessionId === 'highest-window-outside-active-list'), false);
  assert.equal('adviceContext' in snapshot, false);
  assert.ok(warning);
  assert.match(warning.evidence, /highest-…e-list/);
  assert.match(warning.evidence, /来源 Claude Code/);
  assert.match(warning.evidence, /模型 claude-fable-5/);
});

test('live snapshot builds budget windows and budget warnings', () => {
  const snapshot = buildLiveSnapshot({
    now: new Date('2026-06-17T02:15:00Z'),
    windowMinutes: 15,
    budgetProfiles: [{
      id: 1,
      source: 'Codex CLI',
      label: 'Codex 15m',
      windowMinutes: 15,
      tokenBudget: 10_000,
      costBudgetUSD: 0,
      enabled: true
    }],
    tokenEvents: [{
      eventId: 'e1',
      device: 'demo',
      source: 'Codex CLI',
      sessionId: 's1',
      timestamp: '2026-06-17T02:10:00Z',
      model: 'gpt-5.3-codex',
      inputTokens: 9_000,
      outputTokens: 1_000
    }]
  });
  assert.equal(snapshot.budgetWindows.length, 1);
  assert.equal(snapshot.budgetWindows[0].status, 'exceeded');
  assert.ok(snapshot.warnings.some(item => item.type === 'budget-exceeded'));
});

test('live guardrails use a custom budget without inventing a model-stop instruction', () => {
  const snapshot = buildLiveSnapshot({
    now: new Date('2026-06-17T02:15:00Z'),
    windowMinutes: 15,
    budgetProfiles: [{
      id: 1,
      source: 'Claude Code',
      label: 'Claude 15m',
      windowMinutes: 15,
      tokenBudget: 10_000,
      enabled: true
    }],
    tokenEvents: [{
      eventId: 'heavy-budget',
      device: 'demo',
      source: 'Claude Code',
      sessionId: 's1',
      timestamp: '2026-06-17T02:10:00Z',
      model: 'claude-opus-4-7',
      inputTokens: 9_000,
      outputTokens: 2_000
    }]
  });
  assert.ok(snapshot.warnings.some(item => item.type === 'budget-exceeded'));
  assert.equal(snapshot.warnings.some(item => item.type === 'heavy-model-stop-today'), false);
});

test('live snapshot warns when current pace will exceed custom budget', () => {
  const snapshot = buildLiveSnapshot({
    now: new Date('2026-06-17T02:15:00Z'),
    windowMinutes: 15,
    budgetProfiles: [{
      id: 1,
      source: 'Codex CLI',
      label: 'Codex 15m',
      windowMinutes: 15,
      tokenBudget: 12_000,
      enabled: true
    }],
    tokenEvents: [{
      eventId: 'e1',
      device: 'demo',
      source: 'Codex CLI',
      sessionId: 's1',
      timestamp: '2026-06-17T02:12:00Z',
      model: 'gpt-5.3-codex',
      inputTokens: 8_000,
      outputTokens: 1_000
    }]
  });
  assert.equal(snapshot.budgetWindows[0].status, 'over-pace');
  assert.ok(snapshot.warnings.some(item => item.type === 'over-budget-pace'));
});

test('live snapshot supports fixed budget reset windows and custom near threshold', () => {
  const snapshot = buildLiveSnapshot({
    now: new Date('2026-06-17T02:15:00Z'),
    windowMinutes: 15,
    budgetProfiles: [{
      id: 1,
      source: 'Codex CLI',
      label: 'Codex fixed hour',
      windowType: 'fixed',
      windowMinutes: 60,
      resetAnchor: '2026-06-17T00:00:00Z',
      warningThreshold: 0.2,
      tokenBudget: 10_000,
      enabled: true
    }],
    tokenEvents: [{
      eventId: 'e1',
      device: 'demo',
      source: 'Codex CLI',
      sessionId: 's1',
      timestamp: '2026-06-17T02:10:00Z',
      model: 'gpt-5.3-codex',
      inputTokens: 1_800,
      outputTokens: 400
    }]
  });
  const window = snapshot.budgetWindows[0];
  assert.equal(window.windowType, 'fixed');
  assert.equal(window.windowStart, '2026-06-17T02:00:00.000Z');
  assert.equal(window.windowEnd, '2026-06-17T03:00:00.000Z');
  assert.equal(window.resetInMinutes, 45);
  assert.equal(window.warningThreshold, 0.2);
  assert.equal(window.status, 'near-limit');
  assert.ok(snapshot.warnings.some(item => item.type === 'near-budget-limit'));
});


test('live API returns guardrails and warnings from temporary SQLite', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-live-api-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  try {
    upsertTokenEvent(db, {
      eventId: 'live-api-warning',
      device: 'devbox',
      source: 'Codex CLI',
      sessionId: 's1',
      timestamp: new Date().toISOString(),
      model: 'gpt-5.3-codex-spark',
      inputTokens: 20_000,
      outputTokens: 100
    });
  } finally {
    db.close();
  }

  const server = startTestServer({ dbPath });

  try {
    const port = await waitForTestServer(server, { path: '/api/live' });
    const response = await fetch(`http://127.0.0.1:${port}/api/live`);
    if (!response.ok) assert.fail(await response.text());
    const body = await response.json();
    assert.equal(body.recentEvents[0].eventId, 'live-api-warning');
    assert.equal(body.recentEvents[0].timestamp, body.latestEventAt);
    assert.equal(body.recentEvents[0].toolCategory, null);
    assert.equal(body.recentEvents[0].fileExtension, null);
    assert.equal(body.guardrails.tokenBudgetPerHour, 0);
    assert.equal(body.dataFreshness, 'fresh');
    assert.equal(typeof body.latestEventAt, 'string');
    assert.equal(body.collectionState.status, 'idle');
    assert.equal(body.warnings.some(item => item.type === 'high-burn-rate'), false);
    assert.ok(body.warnings.some(item => item.type === 'low-cache-hit'));
    for (const window of ['0', '-1', '0.5', 'NaN', 'Infinity', '10081']) {
      const invalid = await fetch(`http://127.0.0.1:${port}/api/live?windowMinutes=${window}`);
      assert.equal(invalid.status, 400, window);
    }
    const daily = await fetch(`http://127.0.0.1:${port}/api/live?windowMinutes=1440`);
    assert.equal(daily.status, 200);
    assert.equal((await daily.json()).windowMinutes, 1440);
  } finally {
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('live API does not cap 24h token event counts at 500', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-live-window-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  try {
    const now = Date.now();
    for (let index = 0; index < 620; index += 1) {
      upsertTokenEvent(db, {
        eventId: `live-window-${index}`,
        device: 'devbox',
        source: 'Codex CLI',
        sessionId: `s${index % 5}`,
        timestamp: new Date(now - index * 60 * 1000).toISOString(),
        model: 'gpt-5.3-codex',
        inputTokens: 100,
        outputTokens: 20
      });
    }
  } finally {
    db.close();
  }

  const server = startTestServer({ dbPath });

  try {
    const port = await waitForTestServer(server, { path: '/api/live' });
    const response = await fetch(`http://127.0.0.1:${port}/api/live?windowMinutes=1440`);
    if (!response.ok) assert.fail(await response.text());
    const body = await response.json();
    assert.equal(body.totals.requestCount, 620);
    assert.equal(body.pulse.requestCount, 620);
    assert.equal(body.bySource[0].requests, 620);
  } finally {
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('live windows recheck time bounds, prices and committed events on each read', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-live-prices-'));
  const dbPath = join(dir, 'usage.sqlite');
  const pricingPath = join(dir, 'prices.json');
  const setPrice = input => writeFileSync(pricingPath, JSON.stringify({ models: [{
    provider: 'openai', model: 'fixture-live', ratesPerMTok: { input, output: 0 }
  }] }));
  setPrice(2);
  const db = openDb(dbPath);
  const now = Date.now();
  for (const minutes of [-10, 5, 90, 1600]) {
    upsertTokenEvent(db, {
      eventId: 'live-' + minutes, sessionId: 'session', device: 'devbox', source: 'Codex CLI',
      model: 'fixture-live', inputTokens: 1_000_000, timestamp: new Date(now - minutes * 60_000).toISOString()
    });
  }
  const server = startTestServer({ dbPath, env: { TOKEN_WORK_PRICING_CACHE: pricingPath } });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const read = async minutes => {
      const response = await fetch(`http://127.0.0.1:${port}/api/live?windowMinutes=${minutes}`);
      assert.equal(response.status, 200);
      return response.json();
    };
    const daily = await read(1440);
    assert.equal(daily.totals.costUSD, 4);
    assert.deepEqual(daily.recentEvents.map(row => row.eventId), ['live-5', 'live-90']);
    assert.equal((await read(15)).totals.costUSD, 2);
    assert.equal((await read(1)).totals.requestCount, 0);
    assert.equal((await read(10080)).totals.costUSD, 6);
    setPrice(15);
    assert.equal((await read(1440)).totals.costUSD, 30);
    db.exec("BEGIN IMMEDIATE; DELETE FROM token_events WHERE event_id='live-5'");
    assert.equal((await read(15)).totals.requestCount, 1);
    db.exec('COMMIT');
    assert.equal((await read(15)).totals.requestCount, 0);
    assert.equal((await read(1440)).totals.costUSD, 15);
  } finally {
    db.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('consecutive live prices follow Shanghai day changes, model changes and stored costs', () => {
  const rates = input => ({ input, output: 0, cachedInput: 0, cacheWrite5m: 0, cacheWrite1h: 0 });
  const pricing = { models: [{
    provider: 'openai', model: 'fixture-rate', ratesPerMTok: rates(5),
    rateSchedule: [
      { from: null, ratesPerMTok: rates(2) },
      { from: '2026-11-01', ratesPerMTok: rates(5) }
    ]
  }] };
  const newer = { source: 'Codex CLI', model: 'fixture-rate', timestamp: '2026-10-31T16:00:00Z', inputTokens: 1_000_000 };
  const older = { ...newer, timestamp: '2026-10-31T15:59:59Z' };
  const rows = normalizeLiveEvents([newer, { ...newer, inputTokens: 500_000 }, older,
    { ...older, costUSD: 8 }, { ...older, model: 'fixture-unpriced' }, older, newer], pricing);
  assert.deepEqual(rows.map(row => row.costUSD), [5, 2.5, 2, 8, 0, 2, 5]);
});

test('live event normalization preserves stored cost, fallback fields and nonempty synthetic events', () => {
  const rows = normalizeLiveEvents([
    { event_id: 'old', session_id: 's', created_at: '1999-01-01T00:00:00Z', input_tokens: 2, cost_usd: 12 },
    { model: '<synthetic>', timestamp: 'invalid' },
    { model: '<synthetic>', timestamp: 'invalid', reasoning_tokens: 7 },
    { timestamp: 1700000000000, model: 'fixture', input_tokens: 1_000_000 }
  ], { models: [{ model: 'fixture', provider: 'openai', ratesPerMTok: { input: 2, output: 0 } }] });
  assert.equal(rows.length, 3);
  assert.equal(rows[0].eventId, 'old');
  assert.equal(rows[0].sessionId, 's');
  assert.equal(rows[0].timestampMs, Date.parse('1999-01-01T00:00:00Z'));
  assert.equal(rows[0].costUSD, 12);
  assert.equal(rows[1].timestampMs, 0);
  assert.equal(rows[1].totalTokens, 7);
  assert.equal(rows[2].costUSD, 2);
});

test('live API keeps all event columns and a larger budget window beyond the reuse limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-live-budget-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  const now = Date.now();
  const event = {
    eventId: 'new', device: 'demo', source: 'Codex CLI', sessionId: 's', model: 'fixture-unknown',
    timestamp: new Date(now - 60_000).toISOString(), inputTokens: 1, outputTokens: 2,
    cacheReadTokens: 4, cacheCreationTokens: 8, reasoningTokens: 16, toolCategory: 'edit', fileExtension: 'ts'
  };
  upsertTokenEvent(db, event);
  db.prepare(`
    WITH RECURSIVE counter(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM counter WHERE i < 10000)
    INSERT INTO token_events(event_id, device, source, session_id, timestamp, input_tokens)
    SELECT 'old-' || i, 'demo', 'Codex CLI', 's', ?, 1 FROM counter
  `).run(new Date(now - 90 * 60_000).toISOString());
  upsertBudgetProfile(db, { label: 'day', windowMinutes: 1440, tokenBudget: 20000 });
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    for (const minutes of [15, 1440, 15]) {
      const response = await fetch(`http://127.0.0.1:${port}/api/live?windowMinutes=${minutes}`);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.deepEqual(body.recentEvents[0], { ...event, totalTokens: 31, costUSD: 0 });
      assert.equal(body.recentEvents.length, minutes === 15 ? 1 : 25);
      assert.equal(body.totals.requestCount, minutes === 15 ? 1 : 10001);
      assert.equal(body.budgetWindows[0].totalTokens, 10031);
    }
  } finally {
    db.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('live session and latest run follow commits, timestamp ties and out-of-order backfills', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-live-runs-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  const now = new Date().toISOString();
  const insert = db.prepare(`
    INSERT INTO collection_runs(device, source, status, message, collected_at)
    VALUES ('demo', 'Codex CLI', 'ok', ?, ?)
  `);
  insert.run('first', now);
  insert.run('second', now);
  insert.run('backfill', '2000-01-01');
  upsertSession(db, { device: 'demo', source: 'Codex CLI', sessionId: 's', projectPath: '/old',
    lastActivity: now, inputTokens: 1, totalTokens: 1 });
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/live' });
    const check = async (message, project) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/live`);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.deepEqual(body.latestRun, { device: 'demo', source: 'Codex CLI', status: 'ok', message, collectedAt: now });
      assert.equal(body.activeSessions[0].projectPath, project);
      assert.equal(body.latestEventAt, null);
    };
    await check('second', '/old');
    for (const outcome of ['ROLLBACK', 'COMMIT']) {
      db.exec("BEGIN IMMEDIATE; UPDATE session_usage SET project_path='/new'");
      insert.run('third', now);
      await check('second', '/old');
      db.exec(outcome);
      if (outcome === 'ROLLBACK') await check('second', '/old');
    }
    await check('third', '/new');
  } finally {
    db.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('live windows keep ties at the cache boundary, backfills and committed corrections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-live-boundary-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  const now = Date.now();
  const insert = db.prepare(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
    INSERT INTO token_events(event_id, device, source, session_id, timestamp, input_tokens)
    SELECT ? || i, 'box', 'Codex CLI', 's', ?, ? FROM n
  `);
  const ago = minutes => new Date(now - minutes * 60000).toISOString();
  insert.run(9998, 'recent', ago(3), 1);
  insert.run(4, 'tie', ago(25), 10);
  insert.run(1, 'old', ago(95), 100);
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const check = async (minutes, count, sum) => {
      const response = await fetch(`http://127.0.0.1:${port}/api/live?windowMinutes=${minutes}`);
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.totals.requestCount, count);
      assert.equal(body.totals.totalTokens, sum);
      assert.equal(body.recentEvents.length, 25);
      // 同时刻没有额外的行号排序契约，逐条对比原查询的顺序。
      const expected = db.prepare('SELECT event_id FROM token_events WHERE timestamp >= ? ORDER BY timestamp DESC LIMIT 25')
        .all(ago(minutes)).map(row => row.event_id);
      assert.deepEqual(body.recentEvents.map(row => row.eventId), expected);
    };
    await check(60, 10002, 10038);
    await check(15, 9998, 9998);
    await check(120, 10003, 10138);
    db.exec("BEGIN IMMEDIATE; UPDATE token_events SET input_tokens=4 WHERE event_id='recent1'");
    await check(60, 10002, 10038);
    db.exec('COMMIT');
    await check(60, 10002, 10041);
    insert.run(1, 'backfill', ago(35), 8);
    await check(120, 10004, 10149);
    await check(60, 10003, 10049);
  } finally {
    db.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('live SQL columns retain all event fields and handle equal timestamps and invalid dates', () => {
  const times = ['2026-06-17T16:00:00Z', '2026-06-17T16:00:00Z', '2026-06-17T15:59:59Z', null, 'bad'];
  const events = times.map((timestamp, i) => ({
    eventId: 'e' + i, device: 'd', source: 'Codex CLI', sessionId: 's' + i, timestamp,
    model: i === 1 ? 'gpt-5.4-mini' : 'gpt-5.3-codex', inputTokens: 10, outputTokens: 2,
    cacheReadTokens: 3, cacheCreationTokens: 4, reasoningTokens: 5, toolCategory: 'edit', fileExtension: 'ts'
  }));
  const values = events.map(row => Object.values(row));
  values.push(['skip', 'd', 'Codex CLI', 's', times[0], '<synthetic>', 0, 0, 0, 0, 0, null, null]);
  assert.deepEqual(priceLiveEvents(prepareLiveColumns(values), null), normalizeLiveEvents(events, null));
});

test('compact live metrics preserve pricing, session identities, budget and rolling detail order', () => {
  const clock = Date.parse('2026-06-17T16:00:00.000Z');
  const columns = Array.from({ length: 12003 }, (_, i) => [
    'e' + i, 'box' + i % 2, i % 3 ? 'Codex CLI' : 'Claude Code', 's' + i % 11,
    new Date(clock - 1000 * Math.floor(i / 2)).toISOString(),
    i % 2 ? 'gpt-5.4-mini' : 'gpt-5.3-codex', i, i % 7, 10, 3, 4, 'read', 'ts'
  ]);
  const rows = priceLiveEvents(prepareLiveColumns(columns), null);
  const compact = compactLiveWindow(rows);
  assert.equal(compact.latest, clock);
  for (const offset of [0, 1000, 60000, 3600000]) {
    const now = clock + offset;
    const options = { now, windowMinutes: 65, budgetProfiles: [{ windowMinutes: 90, tokenBudget: 100_000 }] };
    const since = now - 90 * 60_000;
    assert.deepEqual(buildLiveSnapshot({ ...options, normalizedEvents: compact.read(since) }),
      buildLiveSnapshot({ ...options, normalizedEvents: rows.filter(row => row.timestampMs >= since) }));
  }
  assert.equal(compactLiveWindow(rows.slice(0, 10000)), null);
  assert.equal(compactLiveWindow(rows.concat(rows, rows)), null);
  rows[28].timestamp = 'invalid';
  assert.equal(compactLiveWindow(rows), null);
});

test('live pages discard a committed prefix and never mix budgets, prices or tied events', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-live-pages-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  const ago = (mins: number) => new Date(Date.now() - mins * 60_000).toISOString();
  const insert = db.prepare(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
    INSERT INTO token_events(event_id,device,source,session_id,timestamp,model,input_tokens)
    SELECT ? || i,'d','Codex CLI','s',?,'test-page-rate',1000000 FROM n
  `);
  insert.run(16500, 'a', ago(2));
  insert.run(3000, 'b', ago(55));
  const pricing = join(dir, 'pricing.json');
  const price = rate => writeFileSync(pricing, JSON.stringify({ models: [
    { provider: 'openai', model: 'test-page-rate', ratesPerMTok: { input: rate, output: 0 } }
  ] }));
  price(2);
  const hook = join(dir, 'commit.mjs');
  // 第一页读事务结束后用第二条连接真实提交，覆盖刚读的行和未读的行。
  writeFileSync(hook, `
    import { DatabaseSync } from 'node:sqlite';
    const {prepare, exec} = DatabaseSync.prototype;
    let armed = false, done = false;
    DatabaseSync.prototype.prepare = function(sql, ...args) {
      if (sql.includes('SELECT event_id, device, source, session_id, timestamp, model') && sql.includes('timestamp >=')) armed = true;
      return prepare.call(this, sql, ...args);
    };
    DatabaseSync.prototype.exec = function(sql, ...args) {
      const result = exec.call(this, sql, ...args);
      if (armed && !done && sql === 'COMMIT') {
        done = true;
        const other = new DatabaseSync(process.env.DB_PATH);
        try { other.exec("UPDATE token_events SET input_tokens=2000000 WHERE event_id IN ('a1','b1')"); }
        finally { other.close(); }
      }
      return result;
    };
  `);
  const server = startTestServer({ dbPath, env: {
    TOKEN_WORK_PRICING_CACHE: pricing, NODE_OPTIONS: '--import=' + pathToFileURL(hook).href
  } });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const check = async (minutes, count, millions, rate) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/live?windowMinutes=${minutes}`);
      assert.equal(res.status, 200);
      const body = await res.json();
      assert.equal(body.totals.requestCount, count);
      assert.equal(body.totals.totalTokens, millions * 1000000);
      assert.equal(body.totals.costUSD, millions * rate);
      assert.equal(body.recentEvents.length, 25);
      assert.ok(body.recentEvents.every(r => r.eventId.startsWith('a') && r.timestamp));
      return body;
    };
    for (let i = 0; i < 3; i++) await check(60, 19500, 19502, 2);
    await check(15, 16500, 16501, 2);
    price(10);
    await check(60, 19500, 19502, 10);
    upsertBudgetProfile(db, { label: 'day', windowMinutes: 1440, tokenBudget: 10000 });
    db.exec("DELETE FROM token_events WHERE event_id='b1'");
    const after = await check(15, 16500, 16501, 10);
    assert.equal(after.budgetWindows[0].totalTokens, 19500 * 1000000);
  } finally {
    await stopTestServer(server.child);
    db.close();
    await removeTempDir(dir);
  }
});

test('a verified window reuses prices only for an identical visible prefix', () => {
  const end = Date.parse('2026-12-20T04:00:00.000Z');
  const columns = Array.from({ length: 10008 }, (_, i) => [
    'i' + i, 'box', 'Codex CLI', 'session', new Date(end - i * 1000).toISOString(),
    i % 2 ? 'gpt-5.4-mini' : 'gpt-5.3-codex', 200, 12, 34, 56, 78, 'read', 'ts'
  ]);
  const original = priceLiveEvents(prepareLiveColumns(columns), null);
  const packed = compactLiveWindow(original);
  const since = end - 10005 * 1000;
  const next = prepareLiveColumns(columns.slice(0, 10006));
  assert.equal(packed.matches(next, since), true);
  assert.deepEqual(next, original.slice(0, next.length));
  assert.equal(packed.matches(next.slice(0, -1), since), false);
  for (const [i, field] of [[0, 'eventId'], [24, 'toolCategory'], [18, 'fileExtension'],
    [25, 'device'], [302, 'source'], [750, 'model'], [400, 'sessionId'], [10005, 'timestamp'],
    [501, 'inputTokens'], [501, 'outputTokens'], [501, 'cacheReadTokens'],
    [501, 'cacheCreationTokens'], [501, 'reasoningTokens']] as const) {
    const changed = next.slice();
    changed[i] = { ...next[i], [field]: 'different' };
    assert.equal(packed.matches(changed, since), false, field);
  }
  assert.equal(packed.matches(next, since), true);
});

test('live revalidation keeps new runs, tied detail IDs and equal-total bucket corrections', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-live-recheck-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  const stamp = new Date(Date.now() - 60000).toISOString();
  db.prepare(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 10100)
    INSERT INTO token_events(event_id,device,source,session_id,timestamp,model,input_tokens)
    SELECT 't' || i,'d','Codex CLI','s',?,'gpt-5.3-codex',1000 FROM n
  `).run(stamp);
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const read = async () => {
      const response = await fetch('http://127.0.0.1:' + port + '/api/live?windowMinutes=15');
      assert.equal(response.status, 200);
      return response.json();
    };
    const before = await read();
    for (const message of ['one', 'two', 'three']) {
      db.prepare("INSERT INTO collection_runs(device,source,status,message,collected_at) VALUES('d','Codex CLI','ok',?,?)")
        .run(message, stamp);
      const current = await read();
      assert.equal(current.latestRun.message, message);
      assert.deepEqual(current.totals, before.totals);
    }
    // 同版本重复命中，外部连接回填更高的 id、删除并列最新行后仍按采集时间取值。
    assert.equal((await read()).latestRun.message, 'three');
    db.exec("INSERT INTO collection_runs(device,source,status,message,collected_at) VALUES('d','Codex CLI','ok','older','2000-01-01')");
    assert.equal((await read()).latestRun.message, 'three');
    db.exec("DELETE FROM collection_runs WHERE message='three'");
    assert.equal((await read()).latestRun.message, 'two');
    assert.equal((await read()).latestRun.message, 'two');
    db.exec('DELETE FROM collection_runs');
    assert.equal((await read()).latestRun, null);
    assert.equal((await read()).latestRun, null);
    db.exec("UPDATE token_events SET input_tokens=0,output_tokens=1000 WHERE event_id='t1'");
    for (let i = 0; i < 2; i++) {
      const changed = await read();
      assert.equal(changed.totals.outputTokens, 1000);
      assert.equal(changed.totals.inputTokens, 10099000);
      assert.notEqual(changed.totals.costUSD, before.totals.costUSD);
    }
    db.prepare("UPDATE token_events SET event_id='new-id',tool_category='write' WHERE event_id=?")
      .run(before.recentEvents[0].eventId);
    const last = await read();
    assert.equal(last.recentEvents[0].eventId, 'new-id');
    assert.equal(last.recentEvents[0].toolCategory, 'write');
  } finally {
    db.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('streamed live prefixes agree with complete rows after a shrink and an expansion', () => {
  const now = Date.parse('2026-06-17T16:00:00Z');
  const columns = Array.from({ length: 15000 }, (_, i) => [
    'id' + i, 'd' + i % 2, i % 3 ? 'Codex CLI' : 'Claude Code', 's' + i % 53,
    new Date(now - Math.floor(i / 3) * 1000).toISOString(),
    i % 2 ? 'gpt-5.4-mini' : 'gpt-5.3-codex', i % 97, i % 7, 10, 3, 4, 'edit', 'ts'
  ]);
  const rows = priceLiveEvents(prepareLiveColumns(columns), null);
  const window = compactLiveWindow(rows);
  const since = rows[11999].timestampMs;
  const shorter = prepareLiveColumns(columns.slice(0, 12000));
  assert.ok(window.matches(shorter, since));
  const tail = rows.slice(12000);
  for (const windowMinutes of [0.5, 1, 15, 120, 10080]) {
    for (const budgetProfiles of [[], [{ windowMinutes: 90, tokenBudget: 1_000_000 }]]) {
      const options = { now, windowMinutes, budgetProfiles };
      const expected = buildLiveSnapshot({ ...options, normalizedEvents: rows });
      const actual = buildLiveSnapshot({ ...options, normalizedEvents: tail, packedPrefix: { window, since } });
      assert.deepEqual(actual, expected);
      assert.equal(actual.recentEvents[0].eventId, 'id0');
    }
  }
});

test('a committed correction replaces a packed prefix while expanding across multiple pages', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-expand-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  const add = db.prepare(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
    INSERT INTO token_events(event_id, device, source, session_id, timestamp, model, input_tokens)
    SELECT ? || i,'d','Codex CLI','s',?,'gpt-5.3-codex',1 FROM n
  `);
  const ago = minutes => new Date(Date.now() - minutes * 60000).toISOString();
  add.run(11000, 'a', ago(3));
  add.run(16500, 'b', ago(120));
  add.run(8000, 'c', ago(240));
  const hook = join(dir, 'expand.mjs');
  writeFileSync(hook, `
    import { DatabaseSync } from 'node:sqlite';
    const { prepare, exec } = DatabaseSync.prototype;
    let armed = false, done = false;
    DatabaseSync.prototype.prepare = function(sql, ...args) {
      if (sql.includes('token_work_live_event') && sql.includes('timestamp < ?')) armed = true;
      return prepare.call(this, sql, ...args);
    };
    DatabaseSync.prototype.exec = function(sql, ...args) {
      const result = exec.call(this, sql, ...args);
      if (sql === 'COMMIT' && armed && !done) {
        done = true;
        const other = new DatabaseSync(process.env.DB_PATH);
        try { other.exec("UPDATE token_events SET input_tokens = 2 WHERE event_id IN ('a1','b1','c1')"); }
        finally { other.close(); }
      }
      return result;
    };
  `);
  const server = startTestServer({ dbPath, env: { NODE_OPTIONS: '--import=' + pathToFileURL(hook).href } });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const read = async minutes => {
      const res = await fetch('http://127.0.0.1:' + port + '/api/live?windowMinutes=' + minutes);
      assert.equal(res.status, 200);
      return (await res.json()).totals;
    };
    assert.equal((await read(15)).inputTokens, 11000);
    const all = await read(1440);
    assert.equal(all.requestCount, 35500);
    assert.equal(all.inputTokens, 35503);
    assert.equal((await read(15)).inputTokens, 11001);
  } finally {
    db.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('live focus keeps interleaved session IDs separate across devices and sources beyond the shortcut limit', () => {
  const now = new Date('2026-08-12T12:00:00Z');
  const event = (device, source, sessionId, inputTokens, model = 'gpt-5.6-sol') => ({
    device, source, sessionId, model, inputTokens, timestamp: '2026-08-12T11:55:00Z'
  });
  const tokenEvents = [
    event('a', 'Codex CLI', 'shared', 7000),
    ...Array.from({ length: 105 }, (_, i) => event('a', 'Codex CLI', 'session-' + i, 1)),
    event('b', 'Codex CLI', 'shared', 11000),
    event('a', 'Codex Desktop', 'shared', 10000),
    event('a', 'Codex CLI', 'shared', 8000, 'gpt-5.6-terra')
  ];
  const result = buildLiveSnapshot({ now, windowMinutes: 60, tokenEvents });
  const focus = result.warnings.find(row => row.type === 'current-model-focus');
  assert.equal(focus.message, '当前主窗口使用 gpt-5.6-terra');
  assert.match(focus.evidence, /15,000 tokens.*2 个 token event.*Codex CLI/);
  assert.equal(result.totals.requestCount, 109);
});

test('compact extensions preserve ordered prices, three device identities, budgets and exact integer limits', () => {
  const end = Date.parse('2026-12-24T12:00:00.000Z');
  const columns = Array.from({ length: 33000 }, (_, i) => [
    'event-' + i, 'device-' + i % 3, i % 7 ? 'Codex CLI' : 'Codex Desktop', 'same-session',
    new Date(end - Math.floor(i / 2) * 1000).toISOString(), 'gpt-5.3-codex',
    i === 25200 ? 0xffffffff : i % 9, 11, 10, 1, 5, 'edit', 'ts'
  ]);
  const rows = priceLiveEvents(prepareLiveColumns(columns), null);
  const first = compactLiveWindow(rows.slice(0, 18000));
  const full = compactLiveWindow(rows.slice(18000), first);
  assert.equal(full.length, rows.length);
  const raw = prepareLiveColumns(columns);
  assert.ok(full.matches(raw, full.oldest));
  assert.deepEqual(raw, rows);
  const actual = { ...raw[25200] };
  raw[25200].inputTokens--;
  raw[25200].cacheCreationTokens++;
  assert.equal(full.matches(raw, full.oldest), false);
  raw[25200] = actual;
  for (const windowMinutes of [2, 1440, 10080]) {
    const options = { now: end, windowMinutes, budgetProfiles: [
      { windowMinutes: 30, tokenBudget: 10000, source: 'Codex CLI' },
      { windowMinutes: 10080, costBudgetUSD: 42 }
    ] };
    assert.deepEqual(buildLiveSnapshot({ ...options, packedPrefix: { window: full, since: full.oldest } }),
      buildLiveSnapshot({ ...options, normalizedEvents: rows }));
  }
  for (const inputTokens of [2 ** 32, 1.25]) {
    const tail = rows.slice(18000);
    tail[0] = { ...tail[0], inputTokens };
    assert.equal(compactLiveWindow(tail, first), null);
  }
  const older = end - 2 ** 32;
  const old = { ...rows.at(-1), timestampMs: older, timestamp: new Date(older).toISOString() };
  assert.equal(compactLiveWindow([...rows.slice(18000), old], first), null);
  const diverse = rows.slice(18000);
  for (let i = 0; i < 257; i++) diverse[i] = { ...diverse[i], model: 'different-' + i };
  assert.equal(compactLiveWindow(diverse, first), null);
  assert.equal(compactLiveWindow(Array(60000).fill(rows[0])), null);
  assert.equal(first.length, 18000);
});

test('live API expands then rechecks the oldest tied rows after a commit and a shorter verification', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-live-extend-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  const insert = db.prepare(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 17000)
    INSERT INTO token_events(event_id, device, source, session_id, timestamp, model, input_tokens)
    SELECT ? || i, 'box', 'Codex CLI', 's', ?, 'gpt-5.3-codex', 1 FROM n
  `);
  insert.run('new-', new Date(Date.now() - 60000).toISOString());
  insert.run('old-', new Date(Date.now() - 3600000).toISOString());
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const check = async (minutes, count, expected) => {
      const r = await fetch('http://127.0.0.1:' + port + '/api/live?windowMinutes=' + minutes);
      assert.equal(r.status, 200);
      const result = await r.json();
      assert.equal(result.totals.requestCount, count);
      assert.equal(result.totals.inputTokens, expected);
      assert.equal(result.recentEvents.length, 25);
      assert.ok(result.recentEvents.every(row => row.eventId.startsWith('new-')));
    };
    await check(15, 17000, 17000);
    await check(1440, 34000, 34000);
    await check(1440, 34000, 34000);
    db.exec("UPDATE token_events SET input_tokens=5 WHERE event_id='old-1'");
    await check(15, 17000, 17000);
    await check(1440, 34000, 34004);
    await check(1440, 34000, 34004);
    db.exec("UPDATE token_events SET input_tokens=4294967296 WHERE event_id='old-1'");
    await check(1440, 34000, 33999 + 2 ** 32);
    await check(1440, 34000, 33999 + 2 ** 32);
  } finally {
    await stopTestServer(server.child);
    db.close();
    await removeTempDir(dir);
  }
});

test('rechecking a packed prefix without filling temporary rows preserves the shortened window', () => {
  const end = Date.parse('2026-12-23T12:00:00Z');
  const input = Array.from({ length: 10500 }, (_, i) => [
    'e' + i, 'd' + i % 2, 'Codex CLI', 's' + i % 100,
    new Date(end - i * 1000).toISOString(), 'gpt-5.3-codex', i, 2, 3, 4, 5, 'edit', 'ts'
  ]);
  const window = compactLiveWindow(priceLiveEvents(prepareLiveColumns(input), null));
  const current = prepareLiveColumns(input.slice(0, 10080));
  const since = end - 10079 * 1000;
  assert.equal(window.matches(current, since, false), true);
  assert.equal(current[0].timestampMs, 0);
  assert.equal(current.at(-1).costUSD, 0);
  const options = { now: end, windowMinutes: 10080 };
  const actual = buildLiveSnapshot({ ...options, packedPrefix: { window, since } });
  const expected = buildLiveSnapshot({ ...options, normalizedEvents: priceLiveEvents(current, null) });
  assert.deepEqual(actual, expected);
  current.at(-1).outputTokens++;
  assert.equal(window.matches(current, since, false), false);
});

test('live pages keep all details after clock rollback and a correction beyond the first page', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-live-details-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  const now = Date.parse('2026-12-20T12:00:00.000Z');
  const hook = join(dir, 'rollback.mjs');
  // 真实查询读完第二页后回拨时钟。原来的首批事件此时全部在未来。
  writeFileSync(hook, `
    import { DatabaseSync } from 'node:sqlite';
    let time = ${now};
    globalThis.Date = class extends Date {
      constructor(...args) { super(...(args.length ? args : [time])); }
      static now() { return time; }
    };
    const prepare = DatabaseSync.prototype.prepare;
    DatabaseSync.prototype.prepare = function(sql, ...args) {
      const statement = prepare.call(this, sql, ...args);
      if (sql.includes('token_work_live_event(') && sql.includes('timestamp < ?')) {
        const get = statement.get;
        statement.get = function(...values) {
          const result = get.apply(this, values);
          time = ${now - 10 * 60_000};
          return result;
        };
      }
      return statement;
    };
  `);
  const add = db.prepare(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
    INSERT INTO token_events(event_id, device, source, session_id, timestamp, input_tokens, tool_category, file_extension)
    SELECT ? || i, 'box', 'Codex CLI', 's', ?, 1, 'edit', 'ts' FROM n
  `);
  add.run(16400, 'new-', new Date(now - 60000).toISOString());
  add.run(30, 'old-', new Date(now - 15 * 60000).toISOString());
  const server = startTestServer({ dbPath, env: { NODE_OPTIONS: '--import=' + pathToFileURL(hook).href } });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const read = async () => {
      const response = await fetch('http://127.0.0.1:' + port + '/api/live?windowMinutes=60');
      assert.equal(response.status, 200);
      const body = await response.json();
      assert.equal(body.totals.requestCount, 30);
      assert.equal(body.recentEvents.length, 25);
      assert.ok(body.recentEvents.every(row => row.eventId.startsWith('old-') && row.toolCategory === 'edit' && row.fileExtension === 'ts'));
      return body.totals.inputTokens;
    };
    assert.equal(await read(), 30);
    db.exec("UPDATE token_events SET input_tokens=201 WHERE event_id='old-12'");
    assert.equal(await read(), 230);
  } finally {
    db.close();
    await stopTestServer(server.child);
    await removeTempDir(dir);
  }
});

test('live timestamps preserve ISO offsets, epoch zero and invalid input handling', () => {
  const times = ['2026-12-22T23:59:59.999+08:00', '2026-12-22T16:00:00Z', '1970-01-01T00:00:00Z', 'invalid', null, 1700000000000];
  const rows = normalizeLiveEvents(times.map((timestamp, i) => ({ eventId: String(i), timestamp, inputTokens: 1 })), null);
  assert.deepEqual(rows.map(row => row.timestampMs), times.map(t => new Date(t || 0).getTime() || 0));
});

test('packed timestamps keep exact UTC spelling across leap days, midnight and the epoch', () => {
  for (const midnight of ['1970-01-01', '2000-03-01', '2028-02-29']) {
    const end = Date.parse(midnight + 'T00:00:00.000Z') + 5000;
    const rows = priceLiveEvents(prepareLiveColumns(Array.from({ length: 10001 }, (_, i) => [
      'e' + i, 'device', 'Codex CLI', 's', new Date(end - i).toISOString(), 'gpt-5.3-codex',
      1, 0, 0, 0, 0, null, null
    ])), null);
    const packed = compactLiveWindow(rows);
    assert.ok(packed);
    assert.ok(packed.matches(rows, end - 10000, false));
    const index = 5001;
    const original = rows[index];
    for (let i = 0; i < 24; i++) {
      const timestamp = original.timestamp.slice(0, i) + 'x' + original.timestamp.slice(i + 1);
      rows[index] = { ...original, timestamp };
      assert.equal(packed.matches(rows, end - 10000, false), false);
      assert.equal(compactLiveWindow(rows), null);
    }
    rows[index] = { ...original, timestamp: original.timestamp.slice(0, 11) + '24:00:00.000Z' };
    assert.equal(packed.matches(rows, end - 10000, false), false);
    rows[index] = { ...original, timestampMs: original.timestampMs - 1 };
    assert.equal(compactLiveWindow(rows), null);
  }
});

test('live pricing keeps zero placeholders, fractional costs and millisecond timestamps separate', () => {
  const timestamp = '2026-12-27T16:00:00.001Z';
  const rows = prepareLiveColumns([
    ['e1', 'd', 'Codex CLI', 's', timestamp, 'gpt-5.3-codex', 1, 0, 0, 0, 0, null, null],
    ['e2', 'd', 'Codex CLI', 's', 'bad', 'unknown', 2, 0, 0, 0, 0, null, null]
  ]);
  assert.deepEqual(rows.map(row => [row.timestampMs, row.costUSD]), [[0, 0], [0, 0]]);
  const [priced, unknown] = priceLiveEvents(rows, null);
  assert.equal(priced.timestampMs, Date.parse(timestamp));
  assert.ok(priced.costUSD > 0 && priced.costUSD < 1);
  assert.equal(unknown.timestampMs, 0);
  assert.equal(unknown.costUSD, 0);
  const [supplied] = normalizeLiveEvents([{ timestamp, inputTokens: 1, costUSD: 0.000013 }], null);
  assert.equal(supplied.costUSD, 0.000013);
  assert.equal(supplied.timestampMs, priced.timestampMs);
});

test('live revalidation discards a verified page after an external commit and detects a missing tail', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-live-cross-page-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  const hook = join(dir, 'writer.mjs');
  const armed = join(dir, 'armed');
  // 首次建窗后才启用。读完新快照第一页，另一连接修改该页的用量并保留总量。
  writeFileSync(hook, `
    import { DatabaseSync } from 'node:sqlite';
    import { existsSync, unlinkSync } from 'node:fs';
    const prepare = DatabaseSync.prototype.prepare;
    const exec = DatabaseSync.prototype.exec;
    let page = false;
    DatabaseSync.prototype.prepare = function(sql, ...args) {
      if (sql.includes('token_work_live_event') && existsSync(process.env.ARMED)) page = true;
      return prepare.call(this, sql, ...args);
    };
    DatabaseSync.prototype.exec = function(sql, ...args) {
      const result = exec.call(this, sql, ...args);
      if (sql === 'COMMIT' && page) {
        page = false;
        unlinkSync(process.env.ARMED);
        const writer = new DatabaseSync(process.env.DB_PATH);
        try { writer.exec("UPDATE token_events SET input_tokens=1, output_tokens=2 WHERE event_id='e1'"); }
        finally { writer.close(); }
      }
      return result;
    };
  `);
  db.prepare(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 20500)
    INSERT INTO token_events(event_id, device, source, session_id, timestamp, model, input_tokens)
    SELECT 'e' || i, 'box', 'Codex CLI', 's', strftime('%Y-%m-%dT%H:%M:%fZ', ?, '-' || (i/2) || ' seconds'),
      'gpt-5.3-codex', 3 FROM n
  `).run(new Date(Date.now() - 60_000).toISOString());
  const server = startTestServer({ dbPath, env: { ARMED: armed, NODE_OPTIONS: '--import=' + pathToFileURL(hook).href } });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const read = async () => {
      const res = await fetch('http://127.0.0.1:' + port + '/api/live?windowMinutes=1440');
      assert.equal(res.status, 200);
      return res.json();
    };
    assert.equal((await read()).totals.inputTokens, 61500);
    db.exec("UPDATE token_events SET tool_category='edit' WHERE event_id='e20000'");
    writeFileSync(armed, '');
    const changed = await read();
    assert.equal(changed.totals.inputTokens, 61498);
    assert.equal(changed.totals.outputTokens, 2);
    assert.equal(changed.recentEvents[0].outputTokens, 2);
    db.exec("DELETE FROM token_events WHERE event_id='e20500'");
    assert.equal((await read()).totals.requestCount, 20499);
    db.exec("UPDATE token_events SET input_tokens=2, cache_read_tokens=1 WHERE event_id='e19000'");
    const corrected = await read();
    assert.equal(corrected.totals.inputTokens, 61494);
    assert.equal(corrected.totals.cacheReadTokens, 1);
    assert.deepEqual((await read()).totals, corrected.totals);
  } finally {
    await stopTestServer(server.child);
    db.close();
    await removeTempDir(dir);
  }
});

test('live columns preserve session normalization and details across page and block boundaries', () => {
  const now = new Date('2026-12-29T01:00:00.000Z');
  const sessions = [{ source: 'Codex CLI', sessionId: 's', lastActivity: now.toISOString(), inputTokens: 1 }];
  const preparedSessions = prepareLiveSessions(sessions, null);
  const values = Array.from({ length: 18_000 }, (_, i) => [
    'e' + i, 'box', 'Codex CLI', 's' + i % 300,
    new Date(now.getTime() - Math.floor(i / 3) * 1000).toISOString(),
    'gpt-5.3-codex', i, 1, 2, 3, 4, 'edit', 'ts'
  ] as const);
  const rows = priceLiveEvents(prepareLiveColumns(values), null);
  const columns = liveColumns(null);
  for (const fields of values) columns.push(...fields);
  assert.equal(columns.failed, false);
  for (const windowMinutes of [15, 35, 8640]) {
    const since = now.getTime() - windowMinutes * 60_000;
    assert.deepEqual(
      buildLiveSnapshot({ now, windowMinutes, preparedSessions, packedPrefix: { window: columns.window, since } }),
      buildLiveSnapshot({ now, windowMinutes, sessions, normalizedEvents: rows.filter(row => row.timestampMs >= since) })
    );
  }
  columns.push('bad', 'box', 'Codex CLI', 's', values.at(-1)[4], 'gpt-5.3-codex', 2 ** 32, 1, 2, 3, 4, null, null);
  assert.equal(columns.failed, true);
});

test('live keeps the first hundred tied sessions and orders run ids numerically across snapshots', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-live-order-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  const now = new Date(Date.now() - 60_000).toISOString();
  const add = db.prepare(`
    INSERT INTO collection_runs(id, device, source, status, message, collected_at)
    VALUES (?, 'box', 'Codex CLI', 'ok', ?, ?)
  `);
  add.run(9, 'nine', now);
  add.run(10, 'ten', now);
  add.run(11, 'backfill', '2020-01-01');
  for (let i = 0; i < 101; i++) {
    upsertSession(db, { device: 'box', source: 'Codex CLI', sessionId: 's' + i,
      lastActivity: now, inputTokens: i + 1, totalTokens: i + 1 });
  }
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    for (const [message, expected] of [['ten', 5050], ['nine', 5150]] as const) {
      for (const minutes of [15, 60, 15]) {
        const response = await fetch('http://127.0.0.1:' + port + '/api/live?windowMinutes=' + minutes);
        assert.equal(response.status, 200);
        const value = await response.json();
        assert.equal(value.latestRun.message, message);
        assert.equal(value.totals.inputTokens, expected);
      }
      db.exec("BEGIN; DELETE FROM collection_runs WHERE id=10; DELETE FROM session_usage WHERE session_id='s0'; COMMIT");
    }
  } finally {
    await stopTestServer(server.child);
    db.close();
    await removeTempDir(dir);
  }
});

test('单页用量更正不会修改读取中的分段窗口，明细和二次修正回退', () => {
  const columns = liveColumns(null);
  const now = Date.parse('2026-12-29T00:00:00.000Z');
  for (let i = 0; i < 4100; i++) {
    columns.push(String(i), 'dev', 'src', 'session', new Date(now - i).toISOString(), 'm', 1, 0, 0, 0, 0, null, null);
  }
  const original = columns.window;
  const rows = original.read(0);
  assert.equal(original.revise(now, now, [rows[0]]), null);
  const updates = rows.slice(2072, 2074).map(r => ({ ...r, inputTokens: 17, totalTokens: 17 }));
  const updated = original.revise(now - 2073, now - 2072, updates);
  assert.ok(updated);
  assert.equal(original.read(0)[2072].inputTokens, 1);
  assert.equal(updated.read(0)[2072].inputTokens, 17);
  assert.equal(updated.read(0)[2073].inputTokens, 17);
  assert.equal(updated.read(0)[2074].inputTokens, 1);
  assert.equal(original.revise(now - 2073, now - 2072, [updates[0]]), null);
  assert.equal(original.revise(now - 2073, now - 2072, [{ ...updates[0], model: 'other' }, updates[1]]), null);
  assert.equal(original.revise(now - 2073, now - 2072, [{ ...updates[0], inputTokens: -1 }, updates[1]]), null);
  assert.equal((updated as typeof original).revise(now - 2073, now - 2072, updates), null);
});

test('大窗口明细页保留并列事件，后续页完整计入五类用量', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-live-tail-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  const now = Date.now();
  const add = db.prepare(`
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
    INSERT INTO token_events(event_id, device, source, session_id, timestamp, input_tokens, output_tokens,
      cache_read_tokens, cache_creation_tokens, reasoning_tokens, tool_category, file_extension)
    SELECT ? || i, 'box', 'Codex CLI', 's', ?, 1, 2, 3, 4, 5, 'edit', 'ts' FROM n
  `);
  add.run(27, 'top-', new Date(now - 60000).toISOString());
  add.run(17000, 'middle-', new Date(now - 120000).toISOString());
  add.run(100, 'end-', new Date(now - 180000).toISOString());
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    for (const windowMinutes of [8640, 15]) {
      const res = await fetch('http://127.0.0.1:' + port + '/api/live?windowMinutes=' + windowMinutes);
      assert.equal(res.status, 200);
      const { recentEvents, totals } = await res.json();
      assert.equal(totals.requestCount, 17127);
      assert.equal(totals.totalTokens, 17127 * 15);
      assert.equal(recentEvents.length, 25);
      assert.ok(recentEvents.every(row => row.eventId.startsWith('top-') && row.toolCategory === 'edit' && row.fileExtension === 'ts'));
    }
    // 超过常规列上限后，最后一个时间组的溢出也必须全量回读。
    add.run(41153, 'more-', new Date(now - 240000).toISOString());
    for (const output of [65535, 65536]) {
      db.prepare("UPDATE token_events SET output_tokens = ? WHERE event_id = 'more-1'").run(output);
      const { totals } = await (await fetch(`http://127.0.0.1:${port}/api/live?windowMinutes=8640`)).json();
      assert.equal(totals.requestCount, 58280);
      assert.equal(totals.totalTokens, 58280 * 15 - 2 + output);
    }
  } finally {
    await stopTestServer(server.child);
    db.close();
    await removeTempDir(dir);
  }
});

test('紧凑列在 2 MiB 边界保留高位推理用量，初读和更正都拒绝溢出', () => {
  const now = Date.parse('2026-12-29T00:00:00.000Z');
  const columns = liveColumns(null, true);
  const push = (i: number, output = 65535, reasoning = 32768) => columns.push(
    String(i), 'dev', 'src', 's', new Date(now - i).toISOString(), 'm',
    70000, output, 80000, 90000, reasoning, null, null
  );
  for (let i = 0; i < 65561; i++) push(i);
  assert.equal(columns.failed, false);
  assert.equal(columns.window.length, 65561);
  const at = now - 2073;
  const row = columns.window.read(at).at(-1);
  assert.equal(row.outputTokens, 65535);
  assert.equal(row.reasoningTokens, 32768);
  assert.equal(row.totalTokens, 338303);
  const updated = columns.window.revise(at, at, [{ ...row, outputTokens: 0, reasoningTokens: 65535 }]);
  assert.ok(updated);
  assert.equal(updated.read(at).at(-1).reasoningTokens, 65535);
  assert.equal(updated.read(at).at(-1).outputTokens, 0);
  assert.equal(columns.window.read(at).at(-1).reasoningTokens, 32768);
  for (const change of [{ outputTokens: 65536 }, { reasoningTokens: 65536 }, { reasoningTokens: 1.5 }]) {
    assert.equal(columns.window.revise(at, at, [{ ...row, ...change }]), null);
  }
  push(65561);
  assert.equal(columns.failed, true);
  const overflow = liveColumns(null, true);
  for (let i = 0; i < 26; i++) {
    overflow.push(String(i), 'dev', 'src', 's', new Date(now - i).toISOString(), 'm',
      1, 65536, 2, 3, 4, null, null);
  }
  assert.equal(overflow.failed, true);
});

test('超容量窗口逐页汇总，在缩窗、扩窗和外部提交后保留全部用量', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-live-overflow-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  const now = Date.now();
  const add = db.prepare(`WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 5000)
    INSERT INTO token_events(event_id,device,source,session_id,timestamp,model,input_tokens,output_tokens,
      cache_read_tokens,cache_creation_tokens,reasoning_tokens,tool_category,file_extension)
    SELECT ? || i,'dev','Codex CLI','s',?,'gpt-5.3-codex',1,2,3,4,5,'edit','ts' FROM n`);
  for (let i = 1; i <= 20; i++) add.run(i + '-', new Date(now - i * 3600000).toISOString());
  // 三小时窗口超过行模式字典上限，扩窗时可能带有一万条弱缓存前缀。
  db.exec("UPDATE token_events SET session_id = event_id WHERE rowid BETWEEN 10001 AND 11100");
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    const check = async (hours: number, extra: number) => {
      const res = await fetch(`http://127.0.0.1:${port}/api/live?windowMinutes=${hours * 60 + 30}`);
      assert.equal(res.status, 200);
      const data = await res.json();
      assert.equal(data.totals.requestCount, hours * 5000);
      assert.equal(data.totals.totalTokens, hours * 75000 + extra);
      assert.equal(data.bySource[0].totalTokens, data.totals.totalTokens);
      assert.equal(data.byModel[0].totalTokens, data.totals.totalTokens);
      assert.equal(data.recentEvents.length, 25);
      assert.ok(data.recentEvents.every(row => row.eventId.startsWith('1-') && row.fileExtension === 'ts'));
    };
    for (const hours of [3, 20, 20, 2, 15, 20]) await check(hours, 0);
    db.exec("UPDATE token_events SET input_tokens=99 WHERE event_id='19-1'");
    await check(20, 98);
    await check(15, 0);
    db.exec("UPDATE token_events SET input_tokens=51 WHERE event_id='2-5'");
    await check(20, 148);
    await check(2, 50);
  } finally {
    await stopTestServer(server.child);
    db.close();
    await removeTempDir(dir);
  }
});

test('北京时间日期和时间桶跨夏令时、午夜与闰日时与上海时区一致', async () => {
  const { localDateFromTimestamp } = await import('../src/collectors/utils.ts');
  const date = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Shanghai', year: 'numeric', month: '2-digit', day: '2-digit'
  });
  const time = new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false
  });
  for (const iso of ['1990-07-01T15:30Z', '1992-01-01T00:10Z', '2024-02-28T16:10Z', '2026-12-31T16:10Z']) {
    const snapshot = buildLiveSnapshot({ now: new Date(iso), windowMinutes: 60 });
    for (const row of snapshot.pulse.timeline) {
      assert.equal(row.label, time.format(new Date(row.start)));
      assert.equal(localDateFromTimestamp(row.start), date.format(new Date(row.start)));
    }
  }
});

test('实时列在时间索引被移除后仍按时间倒序读取乱序事件', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-live-order-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  const server = startTestServer({ dbPath });
  try {
    const port = await waitForTestServer(server, { path: '/api/source-health' });
    db.exec('DROP INDEX idx_token_events_time');
    db.prepare(`
      WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < 18000)
      INSERT INTO token_events(event_id, device, source, session_id, timestamp, input_tokens)
      SELECT 'e'||i, 'dev', 'Codex CLI', 's',
        strftime('%Y-%m-%dT%H:%M:%fZ', ? + i, 'unixepoch'), i FROM n
    `).run(Math.floor(Date.now() / 1000) - 18010);
    const read = async () => {
      const res = await fetch('http://127.0.0.1:' + port + '/api/live?windowMinutes=8640');
      assert.equal(res.status, 200);
      return res.json();
    };
    const sorted = await read();
    assert.equal(sorted.totals.requestCount, 18000);
    assert.equal(sorted.recentEvents[0].eventId, 'e18000');
    assert.equal(sorted.totals.inputTokens, 18000 * 18001 / 2);
    db.exec('CREATE INDEX idx_token_events_time ON token_events(timestamp DESC)');
    const indexed = await read();
    assert.deepEqual(sorted.recentEvents, indexed.recentEvents);
    assert.equal(indexed.totals.inputTokens, sorted.totals.inputTokens);
  } finally {
    await stopTestServer(server.child);
    db.close();
    await removeTempDir(dir);
  }
});

test('实时告警按美式整数分组保留舍入和大数显示', () => {
  for (const rate of [9, 999, 999.5, 1001, 999999, 1000000, 1234567890, Number.MAX_SAFE_INTEGER, 1e21]) {
    const warnings = buildLiveGuardrails({ totals: { burnRateTokensPerHour: rate } }, { tokenBudgetPerHour: 1 });
    const warning = warnings.find(row => row.type === 'high-burn-rate');
    assert.equal(warning.evidence, Math.round(rate).toLocaleString('en-US') + ' tokens/hour > 1 tokens/hour');
  }
});
