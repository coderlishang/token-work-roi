import { buildEvidenceFlywheel } from '../src/evidence-flywheel.ts';
import assert from 'node:assert/strict';
import test from 'node:test';
import type { UsageRow } from '../src/client/shared/types.ts';
import {
  applyEvidenceSuggestions,
  buildEvidenceAutopilotPlan, dashboardEvidence, summarizeAutoEvidence
} from '../src/evidence-autopilot.ts';
import {
  openDb,
  upsertSession,
  upsertSessionAnnotation
} from '../src/db.ts';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const baseSession = {
  device: 'devbox',
  source: 'Codex CLI',
  sessionId: 'local:codex:D:\\HighROIProjects\\token-work:gpt-5.5',
  projectPath: 'D:\\HighROIProjects\\token-work',
  taskType: '未分类',
  outputStatus: '未标注',
  workPurpose: '未说明',
  workStage: '未说明',
  valueLevel: '未评估',
  inputTokens: 200_000,
  outputTokens: 20_000,
  totalTokens: 220_000,
  costUSD: 12,
  lastActivity: '2026-06-18'
};

test('evidence autopilot turns alias rules and git commit URLs into applicable evidence', () => {
  const plan = buildEvidenceAutopilotPlan({
    sessions: [baseSession],
    projectAliasRules: [{
      enabled: true,
      matchType: 'prefix',
      pattern: 'D:\\HighROIProjects\\token-work',
      projectAlias: 'Token Work'
    }],
    period: 'all',
    gitCandidatesBySession: new Map([[
      sessionKey(baseSession),
      {
        repoName: 'token-work',
        remoteHost: 'github.com',
        commitHash: 'abcdef1234567890',
        commitAt: '2026-06-18T10:00:00.000Z',
        commitUrl: 'https://github.com/coderlishang/token-work-roi/commit/abcdef1234567890',
        reason: 'matched commit'
      }
    ]])
  });

  assert.equal(plan.period, 'all');
  assert.equal(plan.summary.annotationSuggestions, 1);
  assert.equal(plan.summary.outputSuggestions, 1);
  assert.equal(plan.canApplyCount, 2);
  assert.equal(plan.queue.length, 2);
  assert.equal(plan.queue[0].canApply, true);
  assert.equal(plan.suggestions.some(item => item.kind === 'output' && item.suggestedValues.outputType === 'commit'), true);
  assert.equal(plan.suggestions.find(item => item.kind === 'annotation').suggestedValues.projectAlias, 'Token Work');
});

test('local git candidates without remote commit URL stay drafts and are not writable', () => {
  const plan = buildEvidenceAutopilotPlan({
    sessions: [baseSession],
    period: 'all',
    gitCandidatesBySession: new Map([[
      sessionKey(baseSession),
      {
        repoName: 'local-only',
        remoteHost: null,
        commitHash: 'abcdef1234567890',
        commitAt: '2026-06-18T10:00:00.000Z',
        commitUrl: null,
        reason: 'local commit'
      }
    ]])
  });

  const output = plan.suggestions.find(item => item.kind === 'output');
  assert.equal(output.canApply, false);
  assert.equal(output.provenance, '待确认草稿');
  assert.equal(output.suggestedValues.outputUrl, undefined);
});

test('evidence suggestions do not expose full local project paths', () => {
  const plan = buildEvidenceAutopilotPlan({
    sessions: [{
      ...baseSession,
      projectPath: 'D:\\HighROIProjects\\private-client\\token-work',
      sessionId: 'local:codex:D:\\HighROIProjects\\private-client\\token-work:gpt-5.5'
    }],
    period: 'all',
    scanGit: false
  });

  const serialized = JSON.stringify(plan);
  assert.equal(serialized.includes('D:\\HighROIProjects\\private-client'), false);
  assert.equal(plan.suggestions[0].project, 'token-work');
});

test('apply evidence suggestions writes selected auto annotations and output links without overwriting manual labels', () => {
  const dir = mkdtempSync(join(tmpdir(), 'token-work-evidence-'));
  const dbPath = join(dir, 'usage.sqlite');
  const db = openDb(dbPath);
  try {
    upsertSession(db, {
      device: baseSession.device,
      source: baseSession.source,
      sessionId: baseSession.sessionId,
      lastActivity: '2026-06-18T10:00:00.000Z',
      projectPath: baseSession.projectPath,
      inputTokens: baseSession.inputTokens,
      outputTokens: baseSession.outputTokens,
      totalTokens: baseSession.totalTokens,
      costUSD: baseSession.costUSD
    });
    const plan = buildEvidenceAutopilotPlan({
      sessions: [baseSession],
      period: 'all',
      gitCandidatesBySession: new Map([[
        sessionKey(baseSession),
        {
          repoName: 'token-work',
          remoteHost: 'github.com',
          commitHash: 'abcdef1234567890',
          commitAt: '2026-06-18T10:00:00.000Z',
          commitUrl: 'https://github.com/coderlishang/token-work-roi/commit/abcdef1234567890',
          reason: 'matched commit'
        }
      ]])
    });
    const result = applyEvidenceSuggestions(db, plan, {
      suggestionIds: plan.suggestions.filter(item => item.canApply).map(item => item.suggestionId)
    });

    assert.equal(result.appliedAnnotations, 1);
    assert.equal(result.appliedOutputs, 1);
    const output = db.prepare('SELECT output_url AS outputUrl, output_type AS outputType FROM session_outputs').get();
    assert.equal(output.outputType, 'commit');
    assert.match(String(output.outputUrl), /^https:\/\/github\.com\//);

    upsertSessionAnnotation(db, {
      device: baseSession.device,
      source: baseSession.source,
      sessionId: baseSession.sessionId,
      projectAlias: 'Manual Project',
      taskType: '功能开发',
      outputStatus: '已完成',
      workPurpose: '功能开发',
      workStage: '实现',
      valueLevel: '高',
      annotationSource: 'manual',
      annotationConfidence: 100
    });
    const manualPlan = buildEvidenceAutopilotPlan({ sessions: [{ ...baseSession, annotationSource: 'manual' }], period: 'all', scanGit: false });
    assert.equal(manualPlan.suggestions.some(item => item.kind === 'annotation'), false);
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

function sessionKey(row: UsageRow = {}) {
  return `${row.device || ''}::${row.source || ''}::${row.sessionId || ''}`;
}

test('auto evidence counts match the full plan without generating ranked queues', () => {
  const sessions = [
    baseSession,
    { ...baseSession, sessionId: 'labelled', annotationSource: 'manual', taskType: '已整理' },
    { ...baseSession, sessionId: 'output', outputType: 'commit', outputUrl: 'https://example.com/commit/1' },
    { ...baseSession, sessionId: 'unpriced', pricingStatus: 'unpriced', projectPath: '', model: 'gpt-5.5' },
    { ...baseSession, sessionId: 'no-tokens', inputTokens: 0, outputTokens: 0, totalTokens: 0 },
    { ...baseSession, sessionId: 'other', projectPath: '/other', lastActivity: '2020-06-01' }
  ];
  const projectAliasRules = [{ enabled: true, matchType: 'prefix', pattern: baseSession.projectPath, projectAlias: 'ROI' }];
  for (const now of [new Date('2026-06-18T00:00:00Z'), new Date('2026-06-21T00:00:00.001Z')]) {
    for (const rows of [[], sessions, [...sessions].reverse()]) {
      const plan = buildEvidenceAutopilotPlan({ sessions: rows, projectAliasRules, now, period: 'all', scanGit: false });
      const counts = summarizeAutoEvidence(rows, projectAliasRules, now);
      const full = buildEvidenceFlywheel({ sessions: rows, evidencePlan: plan });
      const summary = buildEvidenceFlywheel({ sessions: rows, evidencePlan: counts, includeQueues: false });
      assert.equal(counts.canApplyCount, plan.canApplyCount);
      assert.equal(counts.draftCount, plan.draftCount);
      assert.equal(counts.blockedCount, plan.suggestionCount - plan.canApplyCount - plan.draftCount);
      assert.deepEqual(summary.quality, full.quality);
      assert.deepEqual(summary.totals, full.totals);
      assert.equal(summary.nextAction, full.nextAction);
      assert.equal(summary.queues, null);
      assert.ok(full.queues);
    }
  }
});

test('trust decision counts agree at the 48 and 72 hour boundaries', () => {
  const sessions = [baseSession, { ...baseSession, sessionId: 'manual', annotationSource: 'manual' },
    { ...baseSession, sessionId: 'missing', projectPath: '', inputTokens: 75000, outputTokens: 45000 }];
  for (const hours of [48, 72]) {
    for (const delta of [-1, 0, 1]) {
      const now = new Date(Date.parse(baseSession.lastActivity) + hours * 3600000 + delta);
      const plan = buildEvidenceAutopilotPlan({ sessions, period: 'all', scanGit: false, now });
      assert.deepEqual(summarizeAutoEvidence(sessions, [], now), {
        canApplyCount: plan.canApplyCount, draftCount: plan.draftCount,
        blockedCount: plan.suggestionCount - plan.canApplyCount - plan.draftCount
      });
    }
  }
});

test('dashboard retains full plan totals and stable top ten when only review suggestions are materialized', () => {
  const now = new Date('2026-06-24T01:00:00Z');
  const sessions = Array.from({ length: 36 }, (_, i) => ({
    ...baseSession, sessionId: 'row-' + i, projectPath: i % 2 ? '/repo/a' : '',
    costUSD: i % 3, annotationSource: i === 0 ? 'manual' : ''
  }));
  for (const rows of [sessions, [...sessions].reverse(), [], sessions.filter(s => !s.projectPath)]) {
    const plan = buildEvidenceAutopilotPlan({ sessions: rows, now, period: 'all', scanGit: false });
    const summary = dashboardEvidence(rows, [], now);
    const full = buildEvidenceFlywheel({ sessions: rows, evidencePlan: plan });
    const fast = buildEvidenceFlywheel({ sessions: rows, evidencePlan: summary });
    assert.deepEqual({ ...fast, generatedAt: full.generatedAt }, full);
    assert.ok(summary.suggestions.every(item => !item.canApply));
    if (rows.length) assert.equal(full.queues.confirmationDrafts.length, 10);
    if (rows.length === sessions.length) assert.ok(plan.canApplyCount > 0);
  }
});
