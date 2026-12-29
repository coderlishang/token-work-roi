import test from 'node:test';
import assert from 'node:assert/strict';
import {
  collectableCollectors,
  collectorLabel,
  detectCollectors,
  enabledCollectorIds,
  manualCollectNodeArgs,
  localNodeArgs,
  scheduledCollectNodeArgs,
  stableCollectors
} from '../src/collector-registry.ts';

test('collector registry exposes nine stable sources', () => {
  const stable = stableCollectors().map(item => item.id).sort();
  assert.deepEqual(stable, ['claude', 'codebuddy', 'codex', 'gemini', 'hermes', 'openclaw', 'opencode', 'workbuddy', 'zcode']);
  assert.equal(collectorLabel('codex'), 'Codex');
});

test('collector detection includes experimental source metadata', () => {
  const rows = detectCollectors();
  const cursor = rows.find(item => item.id === 'cursor');
  const copilot = rows.find(item => item.id === 'copilot');
  const deepseekHarness = rows.find(item => item.id === 'deepseek-harness');
  assert.equal(cursor.supportStatus, 'experimental');
  assert.equal(copilot.defaultEnabled, false);
  assert.equal(cursor.readsConversationContent, false);
  assert.equal(cursor.tokenReliability, 'explicit-token-fields-only');
  assert.ok(cursor.dataFields.includes('input_tokens'));
  assert.equal(deepseekHarness.supportStatus, 'experimental');
  assert.equal(deepseekHarness.defaultEnabled, false);
});

test('enabled collectors ignore experimental ids by default', () => {
  const old = process.env.TOKEN_WORK_COLLECTORS;
  process.env.TOKEN_WORK_COLLECTORS = 'claude,cursor,codex';
  try {
    assert.deepEqual(Array.from(enabledCollectorIds()).sort(), ['claude', 'codex']);
    assert.deepEqual(Array.from(enabledCollectorIds({ includeExperimental: true })).sort(), ['claude', 'codex', 'cursor']);
  } finally {
    if (old == null) delete process.env.TOKEN_WORK_COLLECTORS;
    else process.env.TOKEN_WORK_COLLECTORS = old;
  }
});

test('collectable collectors include experimental modules only when requested', () => {
  assert.equal(collectableCollectors().some(item => item.id === 'cursor'), false);
  assert.equal(collectableCollectors({ includeExperimental: true }).some(item => item.id === 'cursor'), true);
});

test('collector matrix includes import-only and detected-only entries without collect modules', () => {
  const rows = detectCollectors();
  const ccusage = rows.find(item => item.id === 'ccusage');
  const amp = rows.find(item => item.id === 'amp');
  const roo = rows.find(item => item.id === 'roo-code');
  assert.equal(ccusage.supportStatus, 'import-only');
  assert.equal(ccusage.module, null);
  assert.equal(ccusage.readsConversationContent, false);
  assert.equal(amp.supportStatus, 'detected-only');
  assert.equal(roo.tokenReliability, 'unknown-no-usage-import');
  assert.equal(collectableCollectors({ includeExperimental: true }).some(item => item.id === 'ccusage'), false);
});

test('service, scheduled and manual WorkBuddy launches respect explicit Node settings', () => {
  const previous = process.env.NODE_OPTIONS;
  try {
    process.env.NODE_OPTIONS = '--max-old-space-size=512';
    const limit = '--max-semi-space-size=4';
    assert.deepEqual(scheduledCollectNodeArgs(), [limit, '--v8-pool-size=1', '--single-threaded']);
    assert.deepEqual(localNodeArgs(4), ['--max-semi-space-size=4', '--v8-pool-size=1']);
    assert.deepEqual(manualCollectNodeArgs('codex, workbuddy'), [limit, '--v8-pool-size=1']);
    assert.deepEqual(manualCollectNodeArgs('codex,workbuddy-other'), []);
    assert.deepEqual(localNodeArgs(), ['--max-semi-space-size=16', '--v8-pool-size=1']);
    process.env.NODE_OPTIONS = '--max_semi_space_size=8';
    assert.deepEqual(manualCollectNodeArgs('workbuddy'), ['--v8-pool-size=1']);
    assert.deepEqual(localNodeArgs(), ['--v8-pool-size=1']);
    process.env.NODE_OPTIONS = '--max-semi-space-size 32 --v8-pool-size=3';
    assert.deepEqual(localNodeArgs(), []);
    assert.deepEqual(localNodeArgs(4), []);
    assert.deepEqual(scheduledCollectNodeArgs(), []);
    process.env.NODE_OPTIONS = '--v8-pool-size=2';
    assert.deepEqual(scheduledCollectNodeArgs(), [limit]);
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
  }
});
