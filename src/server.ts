import { createReadStream, existsSync, readFileSync, statSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { randomUUID, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { setImmediate as yieldToIO, setTimeout as delay } from 'node:timers/promises';
import { basename, dirname, extname, join, resolve, sep } from 'node:path';
import { fileURLToPath, URL } from 'node:url';
import {
  attachOfficialPricing,
  attachSessionPricing,
  loadPricing,
  officialPricingMetadata,
  resolveOfficialPricing
} from './pricing.ts';
import { runChanges } from './run-changes.ts';
import { providerFromSource } from './provider.ts';
import { localDateFromTimestamp } from './collectors/utils.ts';
import {
  AUTO_ATTRIBUTION_THRESHOLD,
  buildAutoAttributionPlan
} from './auto-attribution.ts';
import {
  ANNOTATION_SOURCES,
  ADVISOR_ACTION_STATUSES,
  BUDGET_WINDOW_TYPES,
  DEFAULT_SESSION_ANNOTATION,
  OUTPUT_STATUSES,
  OUTPUT_TYPES,
  PROJECT_ALIAS_MATCH_TYPES,
  TASK_TYPES,
  VALUE_LEVELS,
  WORK_PURPOSES,
  WORK_STAGES,
  applyAutoSessionAnnotations,
  batchUpsertSessionAnnotations,
  createSqliteBackup,
  defaultDbPath,
  deleteProjectAliasRule,
  deleteAdvisorAction,
  deleteBudgetProfile,
  deleteSessionAnnotation,
  deleteSessionOutput,
  exportAnnotationData,
  importAnnotationData,
  linkWorkItemSessions,
  listProjectAliasRules,
  listAdvisorActions,
  listBudgetProfiles,
  listTokenEvents,
  listWorkItems,
  matchProjectAliasRule,
  openDb,
  recordRun,
  deleteWorkItem,
  undoAutoSessionAnnotations,
  upsertAdvisorAction,
  upsertBudgetProfile,
  upsertDailyBatch,
  upsertProjectAliasRule,
  upsertSession,
  upsertSessionAnnotation,
  upsertSessionOutput,
  upsertWorkItem
} from './db.ts';
import { loadCollectorConfig } from './collector-config.ts';
import { detectCollectors, LIVE_COLLECT_SOURCES, scheduledCollectNodeArgs, manualCollectNodeArgs } from './collector-registry.ts';
import { liveColumns, liveTail, liveRowLimit, packedLiveRowLimit, buildLiveSnapshot, prepareLiveSessions, compactLiveWindow, appendLiveEvent, type LiveRows, priceLiveEvents } from './live.ts';
import { getUsdCnyExchangeRate } from './exchange-rate.ts';
import { buildSourceHealth } from './source-health.ts';
import { buildProjectCoverage, buildReviewWorkflow } from './project-coverage.ts';
import { buildCoverageBridge } from './coverage-bridge.ts';
import { buildEvidenceFlywheel } from './evidence-flywheel.ts';
import { buildLocalTrust, buildLocalTrustSamples, TRUST_SAMPLE_LIMIT } from './local-trust.ts';
import {
  applyEvidenceSuggestions,
  buildEvidenceAutopilotPlan,
  dashboardEvidence,
  summarizeAutoEvidence
} from './evidence-autopilot.ts';

type InputRecord = Record<string, unknown>;

interface CollectionState {
  status: string;
  message: string;
  startedAt: string | null;
  finishedAt: string | null;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  backup: unknown;
  summary: unknown;
}

const port = Number(process.env.PORT || 4173);
const host = process.env.HOST || process.env.BIND_HOST || '127.0.0.1';
const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
validateHostConfiguration(host, {
  allowRemote: remoteAccessEnabled(),
  ingestToken: process.env.INGEST_TOKEN
});
const staticDir = existsSync(resolve(process.cwd(), 'dist'))
  ? resolve(process.cwd(), 'dist')
  : resolve(process.cwd(), 'public');
const dbPath = process.env.DB_PATH || defaultDbPath;
const pricingCachePath = process.env.TOKEN_WORK_PRICING_CACHE
  || resolve(process.cwd(), 'data', 'official-pricing.json');
const packageVersion = readPackageVersion();
const SPA_ROUTES = new Set(['/', '/review', '/live', '/trust']);
const MAX_INGEST_ROWS = 50_000;
const COLLECTION_STOP_GRACE_MS = 1_500;
const db = openDb(dbPath);
let activeCollection = null;
let requestedDuringCollection = false;
let lastCoverageGate = null;
type DashboardBody = {
  meta: {
    coverageBridge: ReturnType<typeof buildCoverageBridge>;
    evidenceFlywheel: ReturnType<typeof buildEvidenceFlywheel>;
    localTrust: ReturnType<typeof buildLocalTrust>;
  };
  rows: Buffer[];
};

let dashboardRevision: {
  etag: string;
  inputs: string;
  pricing: Awaited<ReturnType<typeof loadPricing>>;
  coverage: unknown;
  body?: WeakRef<DashboardBody>;
  owner?: WeakMap<object, DashboardBody>;
} | null = null;
// 从看板原有的 4 MiB 字节预算中划出一小段。只保存脱敏后的 JSON，不持有原始会话对象。
const TRUST_BYTES = 32 * 1024;
let trustRevision: {
  inputs: string;
  coverage: unknown;
  json: string;
} | null = null;

let collectionState: CollectionState = {
  status: 'idle',
  message: '尚未启动采集',
  startedAt: null,
  finishedAt: null,
  exitCode: null,
  stdout: '',
  stderr: '',
  backup: null,
  summary: null
};

const server = createServer((req, res) => {
  const url = parseRequestUrl(req, res);
  if (!url) return;
  if (url.pathname.startsWith('/api/')) {
    handleApi(req, url, res).catch(error => {
      sendJson(res, { error: error.message }, 500);
    });
    return;
  }
  serveStatic(url.pathname, res);
});

function parseRequestUrl(req, res) {
  try {
    return new URL(req.url || '/', `http://${req.headers.host || '127.0.0.1'}`);
  } catch {
    sendJson(res, { error: 'Bad request URL' }, 400);
    return null;
  }
}

let shuttingDown = false;

function shutdown() {
  if (shuttingDown) return;
  shuttingDown = true;

  server.closeIdleConnections?.();
  const collectorStopped = activeCollection && activeCollection.exitCode == null
    ? stopCollectionAndWait(activeCollection)
    : Promise.resolve();
  const serverClosed = new Promise<void>(resolveClose => server.close(() => resolveClose()));

  Promise.all([collectorStopped, serverClosed]).then(() => process.exit(0));
  const forceExit = setTimeout(() => process.exit(0), 3000);
  forceExit.unref?.();
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);
if (process.send) process.once('disconnect', shutdown);
if (process.platform !== 'win32') {
  process.once('SIGHUP', shutdown);
}

function stopCollection(child, { force = false } = {}) {
  if (process.platform === 'win32' && child.pid) {
    const result = spawnSync('taskkill', ['/pid', String(child.pid), '/t', '/f'], {
      stdio: 'ignore',
      windowsHide: true
    });
    if (result.status === 0) return;
  }

  if (process.platform !== 'win32' && child.pid) {
    try {
      // Scheduled collectors run in their own process group so a timeout also
      // stops any descendants that inherited the collector's file handles.
      process.kill(-child.pid, force ? 'SIGKILL' : 'SIGTERM');
      return;
    } catch {
      // A process group is unavailable only when spawning failed or the child
      // has already exited. The direct-child fallback below still covers both.
    }
  }

  child.kill(force ? 'SIGKILL' : 'SIGTERM');
}

function stopCollectionAndWait(child) {
  return new Promise<void>(resolveStop => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      clearTimeout(forceKill);
      clearTimeout(giveUp);
      resolveStop();
    };
    const forceKill = setTimeout(() => stopCollection(child, { force: true }), COLLECTION_STOP_GRACE_MS);
    const giveUp = setTimeout(done, 2500);
    forceKill.unref?.();
    giveUp.unref?.();
    child.once('close', done);
    stopCollection(child);
  });
}

server.listen(port, host, () => {
  const address = server.address();
  const actualPort = address && typeof address === 'object' ? address.port : port;
  const displayHost = host === '0.0.0.0' || host === '::' ? 'localhost' : host;
  process.send?.({ type: 'listening', port: actualPort, host });
  console.log(`Token Work ROI: http://${displayHost}:${actualPort} (listening on ${host})`);
  startScheduledCollect();
});

async function handleApi(req, url, res) {
  if (url.pathname === '/api/summary' && req.method === 'GET') {
    if (!validateLocalRead(req, res, '汇总接口')) return;
    sendJson(res, {
      totals: one(`
        SELECT
          COALESCE(SUM(total_tokens), 0) AS totalTokens,
          COALESCE(SUM(input_tokens), 0) AS inputTokens,
          COALESCE(SUM(output_tokens), 0) AS outputTokens,
          COALESCE(SUM(cache_creation_tokens + cache_read_tokens + cached_input_tokens), 0) AS cacheTokens,
          COALESCE(SUM(reasoning_output_tokens), 0) AS reasoningTokens,
          COALESCE(SUM(cost_usd), 0) AS costUSD
        FROM daily_usage
      `),
      bySource: all(`
        SELECT source, device,
          SUM(total_tokens) AS totalTokens,
          SUM(input_tokens) AS inputTokens,
          SUM(output_tokens) AS outputTokens,
          SUM(cost_usd) AS costUSD
        FROM daily_usage
        GROUP BY source, device
        ORDER BY totalTokens DESC
      `),
      byDay: all(`
        SELECT usage_date AS date, source, SUM(total_tokens) AS totalTokens, SUM(cost_usd) AS costUSD
        FROM daily_usage
        GROUP BY usage_date, source
        ORDER BY usage_date
      `),
      byModel: all(`
        SELECT source, model, SUM(total_tokens) AS totalTokens, SUM(cost_usd) AS costUSD
        FROM daily_usage
        WHERE model != ''
        GROUP BY source, model
        ORDER BY totalTokens DESC
        LIMIT 20
      `),
      topSessions: all(`
        SELECT device, source, session_id AS sessionId, last_activity AS lastActivity,
          project_path AS projectPath, model, total_tokens AS totalTokens, cost_usd AS costUSD
        FROM session_usage
        ORDER BY total_tokens DESC
        LIMIT 30
      `),
      runs: all(`
        SELECT device, source, status, message, collected_at AS collectedAt
        FROM collection_runs
        ORDER BY collected_at DESC, id DESC
        LIMIT 20
      `)
    });
    return;
  }
  if (url.pathname === '/api/data' && req.method === 'GET') {
    if (!validateLocalRead(req, res, '数据接口')) return;
    const pricingData = await loadPricing(pricingCachePath);
    const collectors = detectCollectors();
    const now = new Date();
    res.setHeader('Cache-Control', 'private, no-store');
    const snapshot = await readDashboardBatch('data', batch => {
      const inputs = dashboardInputs(collectors, now);
      const matchingTag = dashboardRevision?.inputs === inputs && dashboardRevision.pricing === pricingData
        && dashboardRevision.coverage === lastCoverageGate ? dashboardRevision.etag : null;
      if (!matchingTag && dashboardRevision) dashboardRevision.owner = undefined;
      if (matchingTag && req.headers['if-none-match'] === matchingTag) {
        return { unchanged: true as const, matchingTag };
      }
      const body = matchingTag && dashboardRevision.body?.deref();
      if (body) return { unchanged: false as const, matchingTag, body };
      const aliasRules = batch.aliasRules ??= listProjectAliasRules(db);
      const rawSessions = batch.sessions ??= readSessionRows();
      // 从最近写入的行开始，减少排序堆替换。外层仍按时间和 id 从全部历史取前 1000 条。
      const rawRuns = all(`
        SELECT id, device, source, status, message,
          collected_at AS collectedAt
        FROM (SELECT id, device, source, status, message, collected_at FROM collection_runs ORDER BY id DESC LIMIT -1)
        ORDER BY collected_at DESC, id DESC
        LIMIT 1000
      `);
      const rawDaily = all(`
        SELECT rowid AS id, device, source,
          usage_date AS usageDate, model,
          input_tokens AS inputTokens,
          output_tokens AS outputTokens,
          cache_creation_tokens AS cacheCreationTokens,
          cache_read_tokens AS cacheReadTokens,
          cached_input_tokens AS cachedInputTokens,
          reasoning_output_tokens AS reasoningOutputTokens,
          total_tokens AS totalTokens,
          cost_usd AS costUSD
        FROM daily_usage
        ORDER BY usage_date DESC
      `);
      const workItems = listWorkItems(db);
      const budgetProfiles = listBudgetProfiles(db);
      const advisorActions = listAdvisorActions(db);
      const tokenEvents = listTokenEvents(db, { limit: 1000 });
      const summary = batch.summary ??= usageSummary();
      const tokenEventTotals = summary.eventRows;
      // 看板和实时均按采集时间、数值主键倒序取首行，只在同一快照中复用行号。
      if (lastUsageSummary?.summary === summary) {
        lastUsageSummary.runId = rawRuns.length ? String(rawRuns[0].id) : null;
      }
      const runtime = runtimeMetadata(summary, rawRuns[0] ?? null);
      const sourceHealthRows = sourceHealth(collectors, summary);
      return {
        unchanged: false as const, matchingTag, inputs, coverage: lastCoverageGate, aliasRules, rawSessions, rawRuns, rawDaily,
        workItems, budgetProfiles, advisorActions, tokenEvents, tokenEventTotals, runtime, sourceHealthRows
      };
    });
    if (snapshot.unchanged) {
      res.writeHead(304, { ETag: snapshot.matchingTag });
      res.end();
      return;
    }
    if (snapshot.body) {
      sendDashboard(res, snapshot.matchingTag, snapshot.body, now.toISOString());
      return;
    }
    const {
      matchingTag, inputs, aliasRules, rawSessions, rawRuns, rawDaily,
      workItems, budgetProfiles, advisorActions, tokenEvents, tokenEventTotals, runtime, sourceHealthRows
    } = snapshot;
    // 明细事务已经释放。让等待的套接字先进入事件循环，再执行同步计价。
    await yieldToIO();
    const enabledAliasRules = aliasRules.filter(rule => rule.enabled);

    // 按词元降序读取的会话中，第一个有项目路径的会话代表该设备和来源。
    const projMap = new Map<string, string>();
    const pricedSessions = rawSessions.map(row => {
      const session: InputRecord = priceSession(row, enabledAliasRules, pricingData);
      const key = `${session.device}::${session.source}`;
      if (session.projectPath && !projMap.has(key)) projMap.set(key, String(session.projectPath));
      return session;
    });

    const daily = rawDaily.map(d => attachOfficialPricing({
      ...d,
      projectPath: projMap.get(`${d.device}::${d.source}`) || null
    }, d.model, providerFromSource(d.source), pricingData, d.usageDate == null ? null : String(d.usageDate)));

    // 冷读已释放 SQLite 快照。计价与归因之间让出一次事件循环，处理晚到的健康请求。
    await yieldToIO();
    const coverageBridge = buildCoverageBridge({ sourceHealth: sourceHealthRows });
    const evidencePlan = dashboardEvidence(pricedSessions, aliasRules, now);
    const evidenceFlywheel = buildEvidenceFlywheel({
      sessions: pricedSessions,
      workItems,
      advisorActions,
      evidencePlan,
      coverageBridge
    });
    const localTrust = buildLocalTrust({
      runtime,
      coverageBridge,
      sourceHealth: sourceHealthRows,
      daily,
      sessions: pricedSessions,
      tokenEvents,
      tokenEventTotals,
      runs: rawRuns,
      evidenceFlywheel
    });

    // 每版看板都已按相同规则计算可信度。仅当每条会话与内置价目状态一致才可共享。
    // 后续请求仍在独立读事务中复核版本、来源、日期和覆盖状态。
    const trustMatches = trustRevision?.inputs === inputs && trustRevision.coverage === snapshot.coverage;
    if (!trustMatches && pricedSessions.every(session => session.model &&
      session.pricingStatus === trustPriceStatus(session.model, providerFromSource(session.source), session.lastActivity))) {
      const json = JSON.stringify(localTrust);
      if (Buffer.byteLength(json) <= TRUST_BYTES) trustRevision = { inputs, coverage: snapshot.coverage, json };
    }
    const etag = matchingTag ?? `W/"${randomUUID()}"`;
    const meta = {
      taskTypes: TASK_TYPES,
      outputStatuses: OUTPUT_STATUSES,
      workPurposes: WORK_PURPOSES,
      workStages: WORK_STAGES,
      valueLevels: VALUE_LEVELS,
      annotationSources: ANNOTATION_SOURCES,
      budgetWindowTypes: BUDGET_WINDOW_TYPES,
      advisorActionStatuses: ADVISOR_ACTION_STATUSES,
      outputTypes: OUTPUT_TYPES,
      projectAliasMatchTypes: PROJECT_ALIAS_MATCH_TYPES,
      projectAliasRules: aliasRules,
      demoMode: runtime.demoMode,
      dataMode: runtime.dataMode,
      runtime,
      officialPricing: officialPricingMetadata(daily, pricingData),
      sourceHealth: sourceHealthRows,
      coverageBridge,
      evidenceFlywheel,
      localTrust,
      projectCoverage: buildProjectCoverage({ sessions: pricedSessions }),
      reviewWorkflow: buildReviewWorkflow({ sessions: pricedSessions, advisorActions })
    };
    // 归因与大响应序列化分别执行，期间不持有数据库锁。
    await yieldToIO();
    // 分段编码以限制 UTF-16 临时字符串的峰值。先完成整个响应的编码再写出。
    // 先转成 UTF-8，再裁去 JSON 外层括号，避免拼接字符串时再复制整个分段。
    const rows = [Buffer.from(JSON.stringify({ daily })).subarray(1, -1), Buffer.from(',"sessions":[')];
    const comma = Buffer.from(',');
    for (let start = 0; start < pricedSessions.length; start += 512) {
      if (start) rows.push(comma);
      const chunk = Buffer.from(JSON.stringify(pricedSessions.slice(start, start + 512)));
      rows.push(chunk.subarray(1, -1));
    }
    if (pricedSessions.length > 512) await yieldToIO();
    rows.push(Buffer.from('],'), Buffer.from(JSON.stringify({
      workItems,
      budgetProfiles,
      advisorActions,
      tokenEvents,
      // Normalize runs: strip newlines from messages, shorten device names
      runs: rawRuns.map(r => ({
        ...r,
        message: r.message ? String(r.message).replace(/\n/g, ' ').replace(/\s+/g, ' ').trim() : '',
        device: r.device ? String(r.device).replace(/\.local$/, '').replace(/^(.{30}).+$/, '$1…') : r.device
      }))
    })).subarray(1));
    const body = { meta, rows };
    // 复用本次发送的字节，不保留大行集。GC 回收后沿原路径重建，ETag 仍可校验。
    dashboardRevision = {
      etag, inputs, pricing: pricingData, coverage: snapshot.coverage,
      body: rows.reduce((n, part) => n + part.length, 0) <= 4 * 1024 * 1024 - TRUST_BYTES ? new WeakRef(body) : undefined
    };
    // 只让发送本次明细的连接保活同一份弱缓存。连接可回收，切换版本时旧映射随之丢弃。
    // 后续仍先检查权限和版本，再通过弱引用复用。没有按连接复制响应或增加定时器。
    if (dashboardRevision.body) dashboardRevision.owner = new WeakMap([[req.socket, body]]);
    sendDashboard(res, etag, body);
    return;
  }
  if (url.pathname === '/api/collectors' && req.method === 'GET') {
    if (!validateLocalRead(req, res, '采集器接口')) return;
    const collectors = detectCollectors();
    await prepareEventSummary();
    sendJson(res, { collectors, sourceHealth: withReadSnapshot(() => sourceHealth(collectors)) });
    return;
  }
  if (url.pathname === '/api/source-health' && req.method === 'GET') {
    if (!validateLocalRead(req, res, '来源健康接口')) return;
    // 只等待事件小计。独立快照复核当前版本，明细读取不占用健康响应的事务。
    const collectors = detectCollectors();
    const pending = prepareEventSummary();
    // 同步命中时已核对数据库版本，直接使用同一份三表汇总，不跨越 await。
    if (!pending && lastUsageSummary?.summary) {
      sendJson(res, { sources: sourceHealth(collectors, lastUsageSummary.summary) });
      return;
    }
    await pending;
    const sources = withReadSnapshot(() => sourceHealth(collectors));
    sendJson(res, { sources });
    return;
  }
  if (url.pathname === '/api/coverage-bridge' && req.method === 'GET') {
    if (!validateLocalRead(req, res, '覆盖桥接口')) return;
    await prepareEventSummary();
    const rows = withReadSnapshot(sourceHealth);
    sendJson(res, { ok: true, coverageBridge: buildCoverageBridge({ sourceHealth: rows }) });
    return;
  }
  if (url.pathname === '/api/local-trust' && req.method === 'GET') {
    if (!validateLocalRead(req, res, '本地可信度接口')) return;
    const collectors = detectCollectors();
    const now = new Date();
    // 汇总已预热而会话明细仍冷时，先让同批健康请求进入回调。等待后再核实版本。
    if (lastUsageSummary?.revision === databaseRevision() &&
        (trustRevision?.coverage !== lastCoverageGate || trustRevision?.inputs !== dashboardInputs(collectors, now))) {
      await yieldToIO();
    }
    const snapshot = await readDashboardBatch('summary', batch => {
      const inputs = dashboardInputs(collectors, now);
      const cached = trustRevision?.inputs === inputs && trustRevision.coverage === lastCoverageGate
        ? trustRevision.json : null;
      if (cached) return { cached } as const;
      const summary = batch.summary ??= usageSummary();
      return {
        inputs, coverage: lastCoverageGate,
        rawSessions: batch.sessions ??= readSessionRows(),
        projectAliasRules: batch.aliasRules ??= listProjectAliasRules(db),
        daily: all('SELECT total_tokens AS totalTokens FROM daily_usage ORDER BY usage_date DESC'),
        tokenEvents: listTokenEvents(db, { limit: TRUST_SAMPLE_LIMIT }),
        tokenEventTotals: summary.eventRows,
        runtime: runtimeMetadata(summary),
        sourceHealthRows: sourceHealth(collectors, summary)
      };
    });
    if (snapshot.cached) {
      sendJson(res, { ok: true, localTrust: { ...JSON.parse(snapshot.cached), generatedAt: now.toISOString() } });
      return;
    }

    // 先完成可信度，再让同批看板计价。
    const { inputs, coverage, rawSessions, projectAliasRules, daily,
      tokenEvents, tokenEventTotals, runtime, sourceHealthRows } = snapshot;
    const enabledRules = projectAliasRules.filter(rule => rule.enabled);
    const sessions = rawSessions.map(row => priceSession(row, enabledRules, null, true));
    const coverageBridge = buildCoverageBridge({ sourceHealth: sourceHealthRows });
    const evidenceFlywheel = buildEvidenceFlywheel({
      sessions, evidencePlan: summarizeAutoEvidence(sessions, projectAliasRules, now),
      coverageBridge, includeQueues: false
    });
    const localTrust = buildLocalTrust({
      runtime, coverageBridge, sourceHealth: sourceHealthRows, daily,
      sessions, tokenEvents, tokenEventTotals, evidenceFlywheel
    });
    const json = JSON.stringify(localTrust);
    trustRevision = Buffer.byteLength(json) <= TRUST_BYTES ? { inputs, coverage, json } : null;
    sendJson(res, { ok: true, localTrust });
    return;
  }
  if (url.pathname === '/api/local-trust/samples' && req.method === 'GET') {
    if (!validateLocalRead(req, res, '本地可信度样本接口')) return;
    const source = url.searchParams.get('source');
    const limit = Number(url.searchParams.get('limit') || 20);
    const samples = withReadSnapshot(() => {
      const tokenEvents = listTokenEvents(db, { limit: 1000 });
      // 只有缺失展示字段的事件需要从会话回填，仍然先取最近千条再按来源筛选。
      const needsSession = tokenEvents.some(e => !e.source || !e.model || !e.sessionId || !e.timestamp);
      return buildLocalTrustSamples({
        tokenEvents,
        sessions: needsSession ? buildAutoAttributionContext().sessions : [],
        source,
        limit
      });
    });
    sendJson(res, { ok: true, samples });
    return;
  }
  if (url.pathname === '/api/evidence-flywheel' && req.method === 'GET') {
    await prepareEventSummary();
    handleEvidenceFlywheel(req, url, res);
    return;
  }
  if (url.pathname === '/api/evidence-suggestions' && req.method === 'GET') {
    handleEvidenceSuggestions(req, url, res);
    return;
  }
  if (url.pathname === '/api/evidence-suggestions/apply' && req.method === 'POST') {
    handleEvidenceSuggestionsApply(req, res);
    return;
  }
  if (url.pathname === '/api/collection-coverage' && req.method === 'GET') {
    if (!validateLocalRead(req, res, '采集可信度接口')) return;
    if (demoModeEnabled()) {
      const coverage = demoCollectionCoverage();
      lastCoverageGate = summarizeCoverageGate(coverage);
      sendJson(res, coverage);
      return;
    }
    const coverage = await collectionCoverageDryRun({
      sources: url.searchParams.get('sources') || `${LIVE_COLLECT_SOURCES},cursor`
    });
    lastCoverageGate = summarizeCoverageGate(inputRecord(coverage));
    sendJson(res, coverage);
    return;
  }
  if (url.pathname === '/api/budget-profiles' && req.method === 'GET') {
    if (!validateLocalRead(req, res, '预算配置接口')) return;
    sendJson(res, { profiles: listBudgetProfiles(db), windowTypes: BUDGET_WINDOW_TYPES });
    return;
  }
  if (url.pathname === '/api/budget-profiles' && req.method === 'POST') {
    handleBudgetProfileUpsert(req, res);
    return;
  }
  if (url.pathname === '/api/budget-profiles' && req.method === 'DELETE') {
    handleBudgetProfileDelete(req, url, res);
    return;
  }
  if (url.pathname === '/api/exchange-rate' && req.method === 'GET') {
    if (!validateLocalRead(req, res, '汇率接口')) return;
    sendJson(res, await getUsdCnyExchangeRate());
    return;
  }
  if (url.pathname === '/api/advisor-actions' && req.method === 'GET') {
    if (!validateLocalRead(req, res, '建议行动接口')) return;
    sendJson(res, {
      actions: listAdvisorActions(db, {
        periodStart: url.searchParams.get('periodStart'),
        periodEnd: url.searchParams.get('periodEnd')
      }),
      statuses: ADVISOR_ACTION_STATUSES
    });
    return;
  }
  if (url.pathname === '/api/advisor-actions' && req.method === 'POST') {
    handleAdvisorActionUpsert(req, res);
    return;
  }
  if (url.pathname.startsWith('/api/advisor-actions/') && req.method === 'DELETE') {
    handleAdvisorActionDelete(req, url, res);
    return;
  }
  if (url.pathname === '/api/live' && req.method === 'GET') {
    if (!validateLocalRead(req, res, '实时监控接口')) return;
    const schedule = scheduledCollectConfig();
    const windowMinutes = Number(url.searchParams.get('windowMinutes') || 15);
    if (!Number.isFinite(windowMinutes) || windowMinutes < 1 || windowMinutes > 10_080) {
      sendJson(res, { error: 'windowMinutes must be between 1 and 10080.' }, 400);
      return;
    }
    // 先等待价目，再按同一数据库版本读取实时窗口。
    const pricingData = await loadPricing(pricingCachePath);
    let columns: ReturnType<typeof liveColumns> | null = null;
    let overflow = false;
    let tail: ReturnType<typeof liveTail> | null = null;
    let prefixSince: string | undefined;
    let tailTime: Date | undefined;
    const read = (slice: boolean) => withReadSnapshot(() => {
      columns = null;
      overflow = false;
      tail = null;
      prefixSince = undefined;
      tailTime = undefined;
      const revision = databaseRevision();
      const budgetProfiles = listBudgetProfiles(db).filter(profile => profile.enabled);
      const windows = [windowMinutes, ...budgetProfiles.map(profile => Number(profile.windowMinutes))]
        .filter(value => Number.isFinite(value) && value > 0);
      const minutes = Math.min(10_080, Math.max(1, ...windows));
      const since = new Date(Date.now() - minutes * 60 * 1000).toISOString();
      // 只为可分页且无独立预算的请求创建列。超过字节上限沿用原读取。
      const firstPage = (before: string | null, prefix: LiveRows = []) =>
        livePage(since, before, slice, [], false, () => {
          if (budgetProfiles.length || prefix.length > 10_000) return;
          // 沿时间索引跳过常规容量，只计数到紧凑列的上限再多一行。
          const extra = Number(db.prepare(`
            SELECT COUNT(*) AS n FROM (
              SELECT 1 FROM token_events WHERE timestamp >= ? ORDER BY timestamp DESC LIMIT ? OFFSET ?
            )
          `).get(since, packedLiveRowLimit - liveRowLimit + 1, liveRowLimit).n);
          overflow = extra > packedLiveRowLimit - liveRowLimit;
          columns = liveColumns(pricingData, !overflow && extra > 0);
          for (const row of prefix) columns.append(row);
          return columns;
        });
      if (lastLiveRead?.revision === revision && lastLiveRead.pricing === pricingData) {
        const cached = lastLiveRead.value.deref();
        if (cached) {
          const rows = cached.normalizedEvents;
          if (since < lastLiveRead.since && lastLiveRead.partial) {
            // 已缓存 [下界, +∞)，只补齐更早的半开区间。相同时间戳始终在同一侧。
            const page = firstPage(lastLiveRead.since, rows);
            return { data: cached, budgetProfiles, fresh: false as const, page, revision, since };
          }
          if (since >= lastLiveRead.since) {
            let end = rows.length;
            while (end && rows[end - 1].timestamp < since) end--;
            const data = end === rows.length ? cached : { ...cached, normalizedEvents: rows.slice(0, end) };
            return { data, budgetProfiles, fresh: false as const };
          }
        }
      }
      const now = new Date();
      // 紧凑窗口已覆盖 [since, +∞)。扩大范围时只补左边的半开区间，保留原窗口供后续切换。
      const cached = largeLiveRead?.revision === revision && largeLiveRead.pricing === pricingData
        && now.getTime() >= largeLiveRead.window.latest ? largeLiveRead : null;
      if (cached && slice && since < cached.since && !budgetProfiles.length) {
        // 先读小窗口再扩窗时，旧段也可能超过剩余容量。
        overflow = !!cached.partial || !!db.prepare(`
          SELECT 1 FROM token_events WHERE timestamp >= ? AND timestamp < ?
          ORDER BY timestamp DESC LIMIT 1 OFFSET ?
        `).get(since, cached.since, packedLiveRowLimit - cached.window.length);
      }
      const page = !cached ? firstPage(null) : since >= cached.since ? null
        : overflow ? { before: cached.since, rows: [] } : livePage(since, cached.since, slice);
      // 行对象被回收后仍可复用同一快照的采集行号。时间并列时按数值主键倒序。
      const known = lastUsageSummary?.revision === revision && lastUsageSummary.runId !== undefined ? lastUsageSummary
        : lastLiveRead?.revision === revision ? lastLiveRead
        : largeLiveRead?.revision === revision ? largeLiveRead : null;
      const runId = known && known.runId !== undefined ? known.runId : (one(`
        SELECT CAST(id AS TEXT) AS id FROM collection_runs
        ORDER BY collected_at DESC, collection_runs.id DESC LIMIT 1
      `)?.id as string | undefined) ?? null;
      if (cached) cached.runId = runId;
      const metadata = cached?.metadata?.deref();
      const data = {
        preparedSessions: metadata?.preparedSessions ?? prepareLiveSessions(liveSessions(), pricingData),
        normalizedEvents: page?.rows ?? [],
        runId,
        runs: metadata ? metadata.runs : runId === null ? [] : db.prepare(`
          SELECT device, source, status, message, collected_at AS collectedAt
          FROM collection_runs WHERE id = ?
        `).all(runId),
        latestEventAt: metadata ? metadata.latestEventAt : latestTokenEventAt()
      };
      if (cached && !metadata) cached.metadata = new WeakRef({ preparedSessions: data.preparedSessions, runs: data.runs, latestEventAt: data.latestEventAt });
      if (cached) return {
        data, budgetProfiles, fresh: false as const, packed: {
          window: cached.window,
          // 上次复核可能缩短有效范围，物理数组仍有旧尾部。补读时必须排除它。
          since: Date.parse(since < cached.since ? cached.since : since)
        }, since, now, revision, page
      };
      return { data, budgetProfiles, fresh: true as const, revision, since, page };
    });
    const liveOptions = () => ({
      windowMinutes, pricingData, collectionState,
      latestCollectionRunAt: collectionState.finishedAt || snapshot.data.runs[0]?.collectedAt || null,
      refreshIntervalSeconds: schedule.intervalSeconds,
      autoCollectEnabled: schedule.enabled,
      demoMode: demoModeEnabled()
    });
    let snapshot = read(true);
    // 让出前已关闭游标和读事务。版本变化则丢弃旧页，在同一短生命周期快照内重读一次。
    // 行模式首万条保留全部字段，供弱缓存和并列时间戳回退使用。
    const hasDetails = (rows: LiveRows, now: number) => {
      if (rows.length < 10_000) return false;
      for (let i = 0; i < 25; i++) {
        if (typeof rows[i].timestamp !== 'string') return false;
        const at = Date.parse(rows[i].timestamp);
        if (!(at <= now && at >= now - windowMinutes * 60_000)) return false;
      }
      return true;
    };
    let totalsOnly = false;
    if (snapshot.page?.before) {
      totalsOnly = snapshot.fresh && hasDetails(snapshot.page.rows, Date.now());
      activeLivePages++;
      try {
        while (snapshot.page?.before && !columns?.failed) {
          await yieldToIO();
          // 超限时在完整时间组之后封存前缀。后续请求只从未缓存的半开区间继续。
          if (overflow && !tail && (snapshot.packed || columns?.window.length >= 32768)) {
            tailTime = new Date();
            prefixSince = snapshot.page.before;
            const packedPrefix = snapshot.packed ?? { window: columns.window, since: Date.parse(snapshot.since) };
            if (packedPrefix.window.latest > tailTime.getTime()) {
              snapshot = read(false);
              break;
            }
            tail = liveTail({ ...snapshot.data, ...liveOptions(), normalizedEvents: [], packedPrefix, now: tailTime });
          }
          const next = withReadSnapshot(() => databaseRevision() === snapshot.revision
            ? livePage(snapshot.since, snapshot.page.before, true, snapshot.page.rows, totalsOnly, () => tail ?? columns, true) : null);
          if (!next) {
            totalsOnly = false;
            snapshot = read(false);
            break;
          }
          snapshot.page.before = next.before;
        }
      } finally {
        activeLivePages--;
      }
    }
    // 大窗口末页已关闭读事务，先让等待中的套接字进来。
    if (columns || snapshot.page?.rows.length > 10_000) await yieldToIO();
    // 让出期间时钟也可能回拨。尾部不含明细，不能跳过未来事件后再取前 25 条。
    if (tailTime && Date.now() < tailTime.getTime()) snapshot = read(false);
    const columnTime = columns ? new Date() : undefined;
    if (columns && (columns.failed || columns.latest > columnTime.getTime())) snapshot = read(false);
    // 分页期间窗口可能滑过第 25 条，或系统时钟回拨。与生成响应使用同一个时刻。
    let responseTime = totalsOnly ? new Date() : undefined;
    if (responseTime && !hasDetails(snapshot.page.rows, responseTime.getTime())) {
      snapshot = read(false);
      responseTime = undefined;
    }
    const { data, budgetProfiles } = snapshot;
    let rows = data.normalizedEvents;
    // 无预算时直接遍历验证通过的紧凑列，不给数万条即将释放的对象补写时间和价格。
    const hydrate = budgetProfiles.length > 0;
    const verified = !columns && snapshot.fresh && largeLiveRead?.pricing === pricingData
      && snapshot.since >= largeLiveRead.since && Date.now() >= largeLiveRead.window.latest
      && largeLiveRead.window.matches(rows, Date.parse(snapshot.since), hydrate) ? largeLiveRead.window : null;
    let packedPrefix = snapshot.packed;
    if (verified && !hydrate) {
      rows.length = 0;
      packedPrefix = { window: verified, since: Date.parse(snapshot.since) };
    }
    if (columns) {
      rows = [];
      packedPrefix = { window: columns.window, since: Date.parse(snapshot.since) };
    } else if (snapshot.page && !verified) {
      const priced = priceLiveEvents(snapshot.page.rows, pricingData);
      if (!snapshot.fresh && !snapshot.packed) rows = rows.concat(priced);
    }
    sendJson(res, tail ? tail.finish() : buildLiveSnapshot({
      ...data, ...liveOptions(), normalizedEvents: rows, packedPrefix, budgetProfiles,
      now: columns ? columnTime : snapshot.now ?? responseTime
    }));
    // 先写出实时响应，再为下一次读取保存数据。中间不让出事件循环。
    if (snapshot.page) {
      // 缩窗复核可能只覆盖物理数组的一部分。只有整个前缀仍有效才合并大段补读。
      const prefix = snapshot.packed;
      if (prefix && (rows.length <= 10_000 || prefix.since > prefix.window.oldest)) return;
      const window = columns?.window ?? verified ?? compactLiveWindow(rows, prefix?.window);
      if (window) {
        largeLiveRead = { revision: snapshot.revision, pricing: pricingData, since: prefixSince ?? snapshot.since, partial: !!prefixSince, window, runId: data.runId,
          metadata: new WeakRef({ preparedSessions: data.preparedSessions, runs: data.runs, latestEventAt: data.latestEventAt }) };
        lastLiveRead = null;
      } else if (snapshot.fresh) {
        largeLiveRead = null;
        // 超限或非标准输入沿用弱引用。跨越边界的同一时间戳整组留给下一次补读。
        let end = Math.min(10_000, rows.length);
        if (end < rows.length) {
          const boundary = rows[end].timestamp;
          while (end && rows[end - 1].timestamp === boundary) end--;
        }
        const complete = end === rows.length;
        const cached = complete ? data : { ...data, normalizedEvents: rows.slice(0, end) };
        lastLiveRead = (complete || end > 0) && rows.every(row => typeof row.timestamp === 'string')
          ? { revision: snapshot.revision, runId: data.runId, pricing: pricingData, partial: !complete,
            since: complete ? snapshot.since : rows[end - 1].timestamp,
            value: new WeakRef(cached) }
          : null;
      }
    }
    return;
  }
  if (url.pathname === '/api/privacy-check' && req.method === 'GET') {
    if (!validateLocalRead(req, res, '隐私检查接口')) return;
    const { runPrivacyCheck } = await import('./privacy-check.ts');
    sendJson(res, runPrivacyCheck());
    return;
  }
  if (url.pathname === '/api/model-policy.md' && req.method === 'GET') {
    if (!validateLocalRead(req, res, '模型策略接口')) return;
    const { buildModelPolicy, formatModelPolicyMarkdown } = await import('./model-policy.ts');
    const { sessions } = buildAutoAttributionContext();
    sendText(res, formatModelPolicyMarkdown(buildModelPolicy({ sessions })), 'text/markdown; charset=utf-8');
    return;
  }
  if (url.pathname === '/api/work-items' && req.method === 'GET') {
    if (!validateLocalRead(req, res, '工作项接口')) return;
    sendJson(res, { workItems: listWorkItems(db) });
    return;
  }
  if (url.pathname === '/api/work-items' && req.method === 'POST') {
    handleWorkItemUpsert(req, res);
    return;
  }
  if (url.pathname === '/api/work-items/link-sessions' && req.method === 'POST') {
    handleWorkItemLinkSessions(req, res);
    return;
  }
  if (url.pathname.startsWith('/api/work-items/') && req.method === 'DELETE') {
    handleWorkItemDelete(req, url, res);
    return;
  }
  if (url.pathname === '/api/project-alias-rules' && req.method === 'GET') {
    if (!validateLocalRead(req, res, '项目别名规则接口')) return;
    sendJson(res, { rules: listProjectAliasRules(db), matchTypes: PROJECT_ALIAS_MATCH_TYPES });
    return;
  }
  if (url.pathname === '/api/auto-attribution/suggestions' && req.method === 'GET') {
    handleAutoAttributionSuggestions(req, url, res);
    return;
  }
  if (url.pathname === '/api/auto-attribution/apply' && req.method === 'POST') {
    handleAutoAttributionApply(req, res);
    return;
  }
  if (url.pathname === '/api/auto-attribution/undo' && req.method === 'POST') {
    handleAutoAttributionUndo(req, res);
    return;
  }
  if (url.pathname === '/api/project-alias-rules' && req.method === 'POST') {
    handleProjectAliasRuleUpsert(req, res);
    return;
  }
  if (url.pathname === '/api/project-alias-rules' && req.method === 'DELETE') {
    handleProjectAliasRuleDelete(req, url, res);
    return;
  }
  if (url.pathname === '/api/session-annotations/batch' && req.method === 'POST') {
    handleSessionAnnotationBatch(req, res);
    return;
  }
  if (url.pathname === '/api/session-annotations' && req.method === 'POST') {
    handleSessionAnnotationUpsert(req, res);
    return;
  }
  if (url.pathname === '/api/session-annotations' && req.method === 'DELETE') {
    handleSessionAnnotationDelete(req, url, res);
    return;
  }
  if (url.pathname === '/api/session-outputs' && req.method === 'POST') {
    handleSessionOutputUpsert(req, res);
    return;
  }
  if (url.pathname === '/api/session-outputs' && req.method === 'DELETE') {
    handleSessionOutputDelete(req, url, res);
    return;
  }
  if (url.pathname === '/api/backup' && req.method === 'POST') {
    handleBackup(req, res);
    return;
  }
  if (url.pathname === '/api/export/annotations' && req.method === 'GET') {
    handleExportAnnotations(req, res);
    return;
  }
  if (url.pathname === '/api/import/annotations' && req.method === 'POST') {
    handleImportAnnotations(req, res);
    return;
  }
  if (url.pathname === '/api/import/ccusage-json' && req.method === 'POST') {
    handleImportCcusageJson(req, res);
    return;
  }
  if (url.pathname === '/api/ingest' && req.method === 'POST') {
    handleIngest(req, res);
    return;
  }
  if (url.pathname === '/api/collect' && req.method === 'POST') {
    handleCollect(req, res);
    return;
  }
  if (url.pathname === '/api/collect/status' && req.method === 'GET') {
    if (!validateLocalRead(req, res, '采集状态接口')) return;
    sendJson(res, collectionState);
    return;
  }
  sendJson(res, { error: 'Not found' }, 404);
}

async function handleProjectAliasRuleUpsert(req, res) {
  if (!validateLocalJsonWrite(req, res, '项目别名规则接口')) return;

  try {
    const rule = upsertProjectAliasRule(db, await readJson(req, 64 * 1024));
    sendJson(res, { ok: true, rule: { ...rule, enabled: Boolean(rule.enabled) } });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

async function handleBudgetProfileUpsert(req, res) {
  if (!validateLocalJsonWrite(req, res, '预算配置接口')) return;

  try {
    const profile = upsertBudgetProfile(db, await readJson(req, 64 * 1024));
    sendJson(res, { ok: true, profile });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

async function handleBudgetProfileDelete(req, url, res) {
  if (!validateLocalJsonWrite(req, res, '预算配置接口')) return;

  try {
    const payload = req.headers['content-length'] === '0'
      ? Object.fromEntries(url.searchParams.entries())
      : { ...Object.fromEntries(url.searchParams.entries()), ...await readJson(req, 64 * 1024) };
    const deleted = deleteBudgetProfile(db, payload);
    sendJson(res, { ok: true, deleted });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

async function handleAdvisorActionUpsert(req, res) {
  if (!validateLocalJsonWrite(req, res, '建议行动接口')) return;

  try {
    const action = upsertAdvisorAction(db, await readJson(req, 128 * 1024));
    sendJson(res, { ok: true, action });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

async function handleAdvisorActionDelete(req, url, res) {
  if (!validateLocalJsonWrite(req, res, '建议行动接口')) return;

  try {
    const id = url.pathname.split('/').pop();
    const deleted = deleteAdvisorAction(db, { id });
    sendJson(res, { ok: true, deleted });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

async function handleWorkItemUpsert(req, res) {
  if (!validateLocalJsonWrite(req, res, '工作项接口')) return;

  try {
    const workItem = upsertWorkItem(db, await readJson(req, 128 * 1024));
    sendJson(res, { ok: true, workItem });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

async function handleWorkItemLinkSessions(req, res) {
  if (!validateLocalJsonWrite(req, res, '工作项绑定接口')) return;

  try {
    const result = linkWorkItemSessions(db, await readJson(req, 256 * 1024));
    sendJson(res, { ok: true, ...result });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

async function handleWorkItemDelete(req, url, res) {
  if (!validateLocalJsonWrite(req, res, '工作项接口')) return;

  try {
    const id = url.pathname.split('/').pop();
    const deleted = deleteWorkItem(db, { id });
    sendJson(res, { ok: true, deleted });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

async function handleProjectAliasRuleDelete(req, url, res) {
  if (!validateLocalJsonWrite(req, res, '项目别名规则接口')) return;

  try {
    const payload = req.headers['content-length'] === '0'
      ? Object.fromEntries(url.searchParams.entries())
      : { ...Object.fromEntries(url.searchParams.entries()), ...await readJson(req, 64 * 1024) };
    const deleted = deleteProjectAliasRule(db, payload);
    sendJson(res, { ok: true, deleted });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

function handleAutoAttributionSuggestions(req, url, res) {
  if (!validateLocalRead(req, res, '自动归因建议接口')) return;

  const threshold = parseThreshold(url.searchParams.get('threshold'));
  const { sessions, projectAliasRules } = buildAutoAttributionContext();
  const plan = buildAutoAttributionPlan({ sessions, projectAliasRules, threshold });
  sendJson(res, { ok: true, plan });
}

function handleEvidenceSuggestions(req, url, res) {
  if (!validateLocalRead(req, res, '复盘证据建议接口')) return;

  try {
    const { sessions, projectAliasRules } = buildAutoAttributionContext();
    const plan = buildEvidenceAutopilotPlan({
      sessions,
      projectAliasRules,
      period: url.searchParams.get('period') || 'month',
      threshold: parseThreshold(url.searchParams.get('threshold'))
    });
    sendJson(res, { ok: true, plan });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

function handleEvidenceFlywheel(req, url, res) {
  if (!validateLocalRead(req, res, '证据飞轮接口')) return;

  try {
    const { sessions, projectAliasRules } = buildAutoAttributionContext();
    const sourceHealthRows = withReadSnapshot(sourceHealth);
    const coverageBridge = buildCoverageBridge({ sourceHealth: sourceHealthRows });
    const evidencePlan = buildEvidenceAutopilotPlan({
      sessions,
      projectAliasRules,
      period: url.searchParams.get('period') || 'month',
      threshold: parseThreshold(url.searchParams.get('threshold')),
      scanGit: false
    });
    const flywheel = buildEvidenceFlywheel({
      sessions,
      workItems: listWorkItems(db),
      advisorActions: listAdvisorActions(db),
      evidencePlan,
      coverageBridge
    });
    sendJson(res, { ok: true, flywheel, coverageBridge });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

async function handleEvidenceSuggestionsApply(req, res) {
  if (!validateLocalJsonWrite(req, res, '复盘证据建议接口')) return;

  try {
    const payload = await readJson(req, 256 * 1024);
    const { sessions, projectAliasRules } = buildAutoAttributionContext();
    const plan = buildEvidenceAutopilotPlan({
      sessions,
      projectAliasRules,
      period: typeof payload.period === 'string' ? payload.period : 'month',
      threshold: parseThreshold(payload.threshold)
    });
    const requested = suggestionIdSet(payload.suggestionIds || payload.suggestions);
    const hasApplicable = plan.suggestions.some(item => requested.has(item.suggestionId) && item.canApply);
    const backup = hasApplicable ? createDbBackup({ reason: 'evidence-autopilot' }) : null;
    const result = applyEvidenceSuggestions(db, plan, payload);
    sendJson(res, { ok: true, ...result, backup, plan });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

async function handleAutoAttributionApply(req, res) {
  if (!validateLocalJsonWrite(req, res, '自动归因接口')) return;

  try {
    const payload = await readJson(req, 256 * 1024);
    const threshold = parseThreshold(payload.threshold);
    const requested = identitySet(payload.sessions);
    const { sessions, projectAliasRules } = buildAutoAttributionContext();
    const plan = buildAutoAttributionPlan({ sessions, projectAliasRules, threshold });
    const suggestions = plan.suggestions.filter(item =>
      item.canApply && (!requested || requested.has(identityKey(item)))
    );
    if (!suggestions.length) {
      sendJson(res, { ok: true, applied: 0, skippedLowConfidence: plan.lowConfidenceCount, skippedProtected: 0, runId: null, backup: null, plan });
      return;
    }
    const backup = createDbBackup({ reason: 'auto-attribution' });
    const result = applyAutoSessionAnnotations(db, suggestions, {
      threshold,
      runId: typeof payload.runId === 'string' ? payload.runId : undefined
    });
    sendJson(res, { ok: true, ...result, backup, plan });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

async function handleAutoAttributionUndo(req, res) {
  if (!validateLocalJsonWrite(req, res, '自动归因撤销接口')) return;

  try {
    const payload = await readJson(req, 64 * 1024);
    const backup = createDbBackup({ reason: 'auto-attribution-undo' });
    const deleted = undoAutoSessionAnnotations(db, payload);
    sendJson(res, { ok: true, deleted, runId: payload.runId || payload.autoRunId || payload.auto_run_id, backup });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

async function handleSessionAnnotationBatch(req, res) {
  if (!validateLocalJsonWrite(req, res, '批量标注接口')) return;

  try {
    const result = batchUpsertSessionAnnotations(db, await readJson(req, 512 * 1024));
    sendJson(res, { ok: true, ...result });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

async function handleSessionAnnotationUpsert(req, res) {
  if (!validateLocalJsonWrite(req, res, '标注接口')) return;

  try {
    const annotation = upsertSessionAnnotation(db, await readJson(req, 64 * 1024));
    sendJson(res, { ok: true, annotation });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

async function handleSessionAnnotationDelete(req, url, res) {
  if (!validateLocalJsonWrite(req, res, '标注接口')) return;

  try {
    const payload = req.headers['content-length'] === '0'
      ? Object.fromEntries(url.searchParams.entries())
      : { ...Object.fromEntries(url.searchParams.entries()), ...await readJson(req, 64 * 1024) };
    const deleted = deleteSessionAnnotation(db, payload);
    sendJson(res, { ok: true, deleted });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

async function handleSessionOutputUpsert(req, res) {
  if (!validateLocalJsonWrite(req, res, '产出链接接口')) return;

  try {
    const output = upsertSessionOutput(db, await readJson(req, 64 * 1024));
    sendJson(res, { ok: true, output });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

async function handleSessionOutputDelete(req, url, res) {
  if (!validateLocalJsonWrite(req, res, '产出链接接口')) return;

  try {
    const payload = req.headers['content-length'] === '0'
      ? Object.fromEntries(url.searchParams.entries())
      : { ...Object.fromEntries(url.searchParams.entries()), ...await readJson(req, 64 * 1024) };
    const deleted = deleteSessionOutput(db, payload);
    sendJson(res, { ok: true, deleted });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

async function handleBackup(req, res) {
  if (!validateLocalJsonWrite(req, res, '备份接口')) return;

  try {
    await readJson(req, 64 * 1024);
    const backup = createDbBackup({ reason: 'manual' });
    sendJson(res, { ok: true, backup });
  } catch (error) {
    sendJson(res, { error: error.message }, 500);
  }
}

function handleExportAnnotations(req, res) {
  if (!validateLocalRead(req, res, '导出接口')) return;
  sendJson(res, exportAnnotationData(db));
}

async function handleImportAnnotations(req, res) {
  if (!validateLocalJsonWrite(req, res, '导入接口')) return;

  try {
    const payload = await readJson(req, 5 * 1024 * 1024);
    const hasRows = ['sessionAnnotations', 'annotations', 'sessionOutputs', 'projectAliasRules']
      .some(key => Array.isArray(payload[key]) && payload[key].length > 0);
    const backup = hasRows ? createDbBackup({ reason: 'annotation-import' }) : null;
    const result = importAnnotationData(db, payload);
    sendJson(res, { ok: true, imported: result, backup });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

async function handleImportCcusageJson(req, res) {
  if (!validateLocalJsonWrite(req, res, 'ccusage 导入接口')) return;

  try {
    const body = await readJson(req, 8 * 1024 * 1024);
    const requestedDevice = body.device ?? process.env.COLLECT_DEVICE;
    if (typeof requestedDevice !== 'string' || !requestedDevice.trim()) {
      throw new Error('来源设备不能为空；同一台电脑请始终使用相同名称');
    }
    if (body.apply != null && typeof body.apply !== 'boolean') {
      throw new Error('apply 必须是布尔值');
    }
    const apply = body.apply === true;
    const { applyCcusageImport, assertCcusageImportCanApply, ccusageImportWouldChange, parseCcusageJsonText, planCcusageImport } = await import('./ccusage-import.ts');
    const input = body.payload != null
      ? parseCcusageJsonText(JSON.stringify(body.payload))
      : parseCcusageJsonText(body.text || body.json || '');
    const plan = planCcusageImport(input, {
      device: requestedDevice.trim()
    });
    const summary: InputRecord = {
      ok: true,
      mode: apply ? 'apply' : 'dry-run',
      detectedShape: plan.detectedShape,
      daily: plan.daily.length,
      sessions: plan.sessions.length,
      tokenEvents: plan.tokenEvents.length,
      warnings: plan.warnings,
      run: plan.run
    };
    if (apply) {
      assertCcusageImportCanApply(db, plan);
      const backup = ccusageImportWouldChange(db, plan)
        ? createDbBackup({ reason: 'ccusage-import' })
        : null;
      summary.applied = applyCcusageImport(db, plan);
      summary.backup = backup;
    }
    sendJson(res, summary);
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

async function handleCollect(req, res) {
  if (!validateLocalJsonWrite(req, res, '采集接口')) return;
  if (demoModeEnabled()) {
    sendJson(res, { error: 'Demo Mode 只使用合成数据，不允许扫描本机 AI 日志。请使用 token-work start 打开真实 SQLite 后再采集。' }, 400);
    return;
  }

  try {
    const payload = await readJson(req, 8 * 1024);
    const reason = payload.reason === 'live-refresh' ? 'live-refresh' : 'manual';
    const started = startCollection({ reason });
    if (!started) {
      sendJson(res, { ...collectionState, error: '采集正在运行' }, 409);
      return;
    }
    sendJson(res, collectionState, 202);
  } catch (error) {
    sendJson(res, { error: error.message }, 500);
  }
}

function startCollection({ reason = 'manual' } = {}) {
  if (activeCollection && (activeCollection.exitCode != null || activeCollection.signalCode != null)) {
    activeCollection = null;
  }
  if (shuttingDown || activeCollection) {
    return false;
  }

  const sources = LIVE_COLLECT_SOURCES;
  const manual = reason === 'live-refresh' || reason === 'manual';
  const args = [
    ...(manual ? manualCollectNodeArgs(sources) : scheduledCollectNodeArgs()),
    collectionEntryPoint(), '--apply', '--yes', '--sources', sources, '--json'
  ];
  const device = collectionDevice();
  if (device) args.push('--device', device);
  if (process.env.DB_PATH) args.push('--db', process.env.DB_PATH);

  const child = spawn(process.execPath, args, {
    cwd: process.cwd(),
    env: {
      ...process.env,
      TOKEN_WORK_COLLECTORS: sources,
      TOKEN_WORK_COLLECT_CONFIRMED: '1',
      TOKEN_WORK_COLLECT_REASON: reason,
      // The server refreshes an existing database. A first run has no prior
      // collection record and therefore still falls back to a full scan.
      TOKEN_WORK_SCHEDULED_INCREMENTAL: '1',
      // WorkBuddy may keep a trace open without advancing its file mtime.
      // A user-requested refresh must still reread its structured usage.
      TOKEN_WORK_FULL_REFRESH_SOURCES: manual ? 'workbuddy' : ''
    },
    detached: process.platform !== 'win32',
    windowsHide: true
  });

  activeCollection = child;
  requestedDuringCollection = false;
  let stdout = '';
  let stderr = '';
  let completed = false;
  const startedAt = new Date().toISOString();
  collectionState = {
    status: 'running',
    message: reason === 'scheduled' ? '正在定时采集本机用量' : '正在采集本机用量',
    startedAt,
    finishedAt: null,
    exitCode: null,
    stdout: '',
    stderr: '',
    backup: null,
    summary: null
  };

  child.stdout.setEncoding('utf8');
  child.stderr.setEncoding('utf8');
  child.stdout.on('data', chunk => { stdout += chunk; });
  child.stderr.on('data', chunk => { stderr += chunk; });

  const complete = async code => {
    if (completed || activeCollection !== child) return;
    completed = true;
    activeCollection = null;
    if (collectionAlreadyRunning(stderr)) {
      collectionState = {
        status: 'idle',
        message: '已有采集正在运行，本次请求未重复执行',
        startedAt: null,
        finishedAt: null,
        exitCode: null,
        stdout: '',
        stderr: '',
        backup: null,
        summary: null
      };
      return;
    }
    const parsedSummary = parseCollectSummary(stdout);
    if (parsedSummary) {
      lastCoverageGate = summarizeCoverageGate(parsedSummary);
    }
    collectionState = {
      status: code === 0 ? 'ok' : 'error',
      message: collectionResultMessage({ code, stderr }),
      exitCode: code,
      startedAt,
      finishedAt: new Date().toISOString(),
      stdout: trimOutput(stdout),
      stderr: trimOutput(stderr),
      backup: parsedSummary?.backup || null,
      summary: parsedSummary ? summarizeCollectState(parsedSummary) : null
    };
    if (collectionState.status === 'error') {
      console.error(`[collect] ${collectionState.message}`);
    } else if (requestedDuringCollection && !shuttingDown) {
      // 采集期间仍有读者时，提交后立即更新已有小计。请求共用同一任务并在读事务内复核版本。
      try {
        await prepareEventSummary();
      } catch (error) {
        // 采集已经成功。只影响本次小计，后续正常读取仍会按版本重试。
        if (!shuttingDown) console.warn('server startCollection 采集后事件汇总未完成', error);
      }
    }
  };

  child.on('error', error => {
    if (completed || activeCollection !== child) return;
    completed = true;
    activeCollection = null;
    collectionState = {
      ...collectionState,
      status: 'error',
      message: `无法启动采集进程：${error.message}`,
      finishedAt: new Date().toISOString(),
      stderr: error.message,
      backup: null
    };
    console.error(`[collect] ${collectionState.message}`);
  });

  child.on('close', complete);
  child.on('exit', code => {
    // `close` normally follows `exit` immediately. An inherited stdio handle
    // must not keep the collection state occupied after the child is gone.
    setTimeout(() => complete(code), 250).unref?.();
  });

  return true;
}

function collectionEntryPoint() {
  const runtimeEntry = resolve(SERVER_DIR, 'collect.mjs');
  return existsSync(runtimeEntry)
    ? runtimeEntry
    : resolve(SERVER_DIR, '..', 'src', 'collect.ts');
}

function collectionResultMessage({ code, stderr }) {
  if (code === 0) return '采集完成';
  const detail = String(stderr || '')
    .split(/\r?\n/)
    .map(line => line.trim())
    .find(Boolean);
  const exitCode = code == null ? '未知' : String(code);
  return detail
    ? `采集失败（退出码 ${exitCode}）：${detail.slice(0, 300)}`
    : `采集失败（退出码 ${exitCode}）。`;
}

function collectionAlreadyRunning(stderr) {
  return /A collection is (already running|starting) for this SQLite database/.test(String(stderr || ''));
}

function startScheduledCollect() {
  if (demoModeEnabled()) return;
  const schedule = scheduledCollectConfig();
  if (!schedule.enabled) return;

  console.log(`[collect:schedule] enabled interval=${schedule.intervalSeconds}s runOnStart=${schedule.runOnStart}`);

  const nextDelay = Math.min(schedule.intervalSeconds * 1000, 30_000);
  const scheduleNext = (delay = schedule.intervalSeconds * 1000) => {
    const timer = setTimeout(run, delay);
    timer.unref?.();
  };
  const run = () => {
    if (shuttingDown) return;
    if (activeCollection) {
      // A manual refresh owns the collector. Try again later without creating
      // another child process or emitting a misleading scheduling failure.
      scheduleNext(nextDelay);
      return;
    }
    try {
      startCollection({ reason: 'scheduled' });
    } catch (error) {
      console.log(`[collect:schedule] ${error.message}`);
    }
    scheduleNext();
  };

  if (schedule.runOnStart) {
    scheduleNext(1000);
  } else {
    scheduleNext();
  }
}

function scheduledCollectConfig() {
  const config = loadCollectorConfig().scheduledCollect || {};
  const enabled = envBool('SCHEDULED_COLLECT_ENABLED', config.enabled ?? false);
  const intervalSeconds = Math.max(
    30,
    envNumber(
      'SCHEDULED_COLLECT_INTERVAL_SECONDS',
      envNumber('TOKEN_WORK_LIVE_COLLECT_INTERVAL_SECONDS',
        envNumber('COLLECT_INTERVAL_SECONDS', config.intervalSeconds ?? 300))
      )
  );
  const runOnStart = envBool('SCHEDULED_COLLECT_RUN_ON_START', config.runOnStart ?? false);
  return { enabled, intervalSeconds, runOnStart };
}

function collectionDevice() {
  const config = loadCollectorConfig().scheduledCollect || {};
  return process.env.COLLECT_DEVICE || process.env.SCHEDULED_COLLECT_DEVICE || config.device || null;
}

function envBool(name, fallback) {
  const value = process.env[name];
  if (value == null || value === '') return Boolean(fallback);
  return ['1', 'true', 'yes', 'on'].includes(value.toLowerCase());
}

function demoModeEnabled() {
  return envBool('TOKEN_WORK_DEMO_MODE', false);
}

function envNumber(name, fallback) {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value > 0 ? value : Number(fallback);
}

async function handleIngest(req, res) {
  if (!validateIngestJsonWrite(req, res)) return;

  try {
    const payload = await readJson(req, 8 * 1024 * 1024);
    const pricingData = await loadPricing(pricingCachePath);
    const rawDailyRows = ingestRows(payload, 'daily');
    const rawSessionRows = ingestRows(payload, 'sessions');
    const runRows = ingestRows(payload, 'runs');
    const rowCount = rawDailyRows.length + rawSessionRows.length + runRows.length;
    if (rowCount > MAX_INGEST_ROWS) {
      throw new Error(`ingest accepts at most ${MAX_INGEST_ROWS} rows per request`);
    }
    const dailyRows = rawDailyRows.map(row => attachOfficialPricing(
      row,
      row.model,
      providerFromSource(row.source),
      pricingData,
      row.usageDate || null
    ));
    const sessionRows = rawSessionRows.map(row => attachOfficialPricing(
      row,
      row.model,
      providerFromSource(row.source),
      pricingData,
      row.lastActivity ? localDateFromTimestamp(row.lastActivity, null) : null
    ));

    db.exec('BEGIN');
    try {
      upsertDailyBatch(db, dailyRows);
      sessionRows.forEach((row) => upsertSession(db, row));
      runRows.forEach((row) => recordRun(db, row));
      db.exec('COMMIT');
    } catch (error) {
      db.exec('ROLLBACK');
      throw error;
    }

    sendJson(res, { ok: true, daily: dailyRows.length, sessions: sessionRows.length, runs: runRows.length });
  } catch (error) {
    sendJson(res, { error: error.message }, 400);
  }
}

function serveStatic(pathname, res) {
  const filePath = SPA_ROUTES.has(pathname)
    ? join(staticDir, 'index.html')
    : join(staticDir, pathname);
  let isFile = false;
  try {
    isFile = filePath.startsWith(`${staticDir}${sep}`) && statSync(filePath).isFile();
  } catch {
    // Missing or inaccessible assets are not served.
  }
  if (!isFile) {
    res.writeHead(404);
    res.end('Not found');
    return;
  }
  res.writeHead(200, { 'content-type': contentType(filePath) });
  const stream = createReadStream(filePath);
  stream.on('error', () => {
    if (res.headersSent) res.destroy();
    else {
      res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Unable to read asset');
    }
  });
  res.once('close', () => stream.destroy());
  stream.pipe(res);
}

function one(sql) {
  return db.prepare(sql).get();
}

function all(sql) {
  return db.prepare(sql).all();
}

function liveSessions() {
  // 先排序时间和行号，仅为入选的会话读取完整字段。并列顺序与原表扫描一致。
  return all(`
    SELECT device, source, session_id AS sessionId, last_activity AS lastActivity,
      project_path AS projectPath, model,
      input_tokens AS inputTokens,
      output_tokens AS outputTokens,
      cache_creation_tokens AS cacheCreationTokens,
      cache_read_tokens AS cacheReadTokens,
      cached_input_tokens AS cachedInputTokens,
      reasoning_output_tokens AS reasoningOutputTokens,
      total_tokens AS totalTokens,
      cost_usd AS costUSD
    FROM session_usage
    WHERE rowid IN (
      SELECT rowid FROM session_usage ORDER BY last_activity DESC, rowid LIMIT 100
    )
    ORDER BY last_activity DESC, rowid
  `).map(session => ({
    ...session,
    model: session.model || modelFromSessionId(session.sessionId)
  }));
}

let activeLivePages = 0;
let largeLiveRead: {
  metadata?: WeakRef<{
    preparedSessions: ReturnType<typeof prepareLiveSessions>;
    runs: ReturnType<typeof all>;
    latestEventAt: ReturnType<typeof latestTokenEventAt>;
  }>;
  runId: string | null | undefined;
  revision: string;
  pricing: Awaited<ReturnType<typeof loadPricing>>;
  since: string;
  partial?: boolean;
  window: ReturnType<typeof compactLiveWindow>;
} | null = null;

let lastLiveRead: {
  runId: string | null;
  revision: string;
  pricing: Awaited<ReturnType<typeof loadPricing>>;
  since: string;
  partial: boolean;
  value: WeakRef<{
    preparedSessions: ReturnType<typeof prepareLiveSessions>;
    normalizedEvents: LiveRows;
    runId: string | null;
    runs: ReturnType<typeof all>;
    latestEventAt: ReturnType<typeof latestTokenEventAt>;
  }>;
} | null = null;

// 查询在页内同步完成。直接传列，避免为每条事件分配列数组和迭代结果。
type LiveSink = Pick<ReturnType<typeof liveColumns>, 'push' | 'detailReady'>;
let liveSink: LiveSink | null = null;
let liveTarget: LiveRows | null = null;
db.function('token_work_live_event', { directOnly: true },
  (id, device, source, session, time, model, input, output, read, write, reasoning, tool, extension) => {
    if (liveSink) liveSink.push(id, device, source, session, time, model, input, output, read, write, reasoning, tool, extension);
    else appendLiveEvent(liveTarget, id, device, source, session, time, model, input, output, read, write, reasoning, tool, extension);
    return 1;
  });

// 后续页不再传递三个恒为空的明细列。相同函数名由 SQLite 按参数个数选择。
db.function('token_work_live_event', { directOnly: true },
  (device, source, session, time, model, input, output, read, write, reasoning) => {
    if (liveSink) liveSink.push(null, device, source, session, time, model, input, output, read, write, reasoning, null, null);
    else appendLiveEvent(liveTarget, null, device, source, session, time, model, input, output, read, write, reasoning, null, null);
    return 1;
  });

function liveEventRows(since: string, before?: string, rows: LiveRows = [], totalsOnly = false) {
  const usage = `device, source, session_id, timestamp, model, input_tokens, output_tokens,
    cache_read_tokens, cache_creation_tokens, reasoning_tokens`;
  const fields = totalsOnly ? usage : `event_id, ${usage}, tool_category, file_extension`;
  // 紧凑列逐行校验时间倒序。直接在扫描层解码，子查询只传递计数。
  // 无索引时 SQLite 可能先求值再排序，逆序会使整页失效，回退时仍先排序再解码。
  const checked = totalsOnly && liveSink && 'failed' in liveSink;
  const decode = `token_work_live_event(${fields})`;
  const statement = db.prepare(`
    SELECT SUM(${checked ? 'seen' : decode})
    FROM (
      SELECT ${checked ? decode + ' AS seen' : fields}
      FROM token_events
      WHERE timestamp >= ? ${before ? 'AND timestamp < ?' : ''}
      ORDER BY timestamp DESC LIMIT -1
    )
  `);
  liveTarget = rows;
  try {
    statement.get(...(before ? [since, before] : [since]));
    return rows;
  } finally {
    liveTarget = null;
  }
}

function databaseRevision() {
  // data_version 仅反映其他连接的提交，同一连接的导入由 total_changes 补足。
  // 先取版本再查表，期间若有外部提交，下次读取会自动失效。
  const version = one('PRAGMA data_version').data_version;
  const changes = one('SELECT total_changes() AS n').n;
  return `${version}:${changes}`;
}

type UsageSummary = Record<'eventRows' | 'dailyRows' | 'sessionRows' | 'runs', ReturnType<typeof all>>;
let lastUsageSummary: {
  revision: string;
  eventRows: UsageSummary['eventRows'];
  summary: UsageSummary | null;
  runId?: string | null;
} | null = null;

function usageSummary() {
  const revision = databaseRevision();
  const cached = lastUsageSummary?.revision === revision ? lastUsageSummary : null;
  if (cached?.summary) return cached.summary;

  // 先沿现有 (device, source, session_id) 索引分组，再合并同一来源的设备。
  // 健康度和可信度共用一次事件扫描，仍与日表、会话表独立对账。
  const eventRows = cached?.eventRows ?? all(`
    SELECT source, SUM(n) AS count, MAX(latest) AS latestEventAt,
      SUM(tokens) AS totalTokens
    FROM (
      SELECT source, COUNT(*) AS n, MAX(timestamp) AS latest,
        SUM(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens + reasoning_tokens) AS tokens
      FROM token_events
      GROUP BY device, source
    )
    GROUP BY source
  `);
  const summary = {
    eventRows,
    dailyRows: all(`
      SELECT source,
        COUNT(*) AS count,
        COALESCE(SUM(total_tokens), 0) AS totalTokens,
        MAX(usage_date) AS latestDailyAt
      FROM daily_usage
      GROUP BY source
    `),
    sessionRows: all(`
      SELECT source,
        COUNT(*) AS count,
        COALESCE(SUM(total_tokens), 0) AS totalTokens,
        MAX(last_activity) AS latestSessionAt
      FROM session_usage
      GROUP BY source
    `),
    runs: all(`
      SELECT r.source, r.status, r.message, r.collected_at AS collectedAt
      FROM (
        SELECT MAX(id) AS id FROM collection_runs GROUP BY source
      ) latest
      LEFT JOIN collection_runs r ON r.id = latest.id
      ORDER BY r.id DESC
    `)
  };
  // 长消息或过多采集记录不常驻内存，仍可复用原有的小型事件汇总。
  const bounded = rows => rows.length <= 64 && rows.every(row =>
    Object.values(row).every(value => typeof value !== 'string' || value.length <= 1024));
  lastUsageSummary = bounded(eventRows) ? {
    revision, eventRows,
    summary: bounded(summary.dailyRows) && bounded(summary.sessionRows) && bounded(summary.runs) ? summary : null
  } : null;
  return summary;
}

// 汇总对象随数据库版本更换。采集器元数据来自固定注册表，目录探测仍逐次执行。
const healthBySummary = new WeakMap<UsageSummary, WeakRef<ReturnType<typeof buildSourceHealth>>>();

function sourceHealth(collectors = detectCollectors(), summary = usageSummary()) {
  const cached = healthBySummary.get(summary)?.deref();
  if (cached?.length === collectors.length && collectors.every((item, i) =>
    item.id === cached[i].id && item.configuredRoots.length === cached[i].configuredRootCount &&
    item.existingRoots.length === cached[i].detectedRootCount)) return cached;

  const rows = buildSourceHealth({ collectors, ...summary });
  healthBySummary.set(summary, new WeakRef(rows));
  return rows;
}

function runtimeMetadata(summary: UsageSummary, latestRun = one(`
  SELECT source, status, message, collected_at AS collectedAt
  FROM collection_runs ORDER BY collected_at DESC, id DESC LIMIT 1
`)) {
  const countRows = rows => rows.reduce((sum, row) => sum + row.count, 0);
  const counts = {
    dailyRows: countRows(summary.dailyRows),
    sessionRows: countRows(summary.sessionRows),
    tokenEventRows: countRows(summary.eventRows),
    collectionRuns: one('SELECT COUNT(*) AS n FROM collection_runs').n
  };
  const demoMode = demoModeEnabled();
  const coverageGate = lastCoverageGate || defaultCoverageGate(demoMode);
  const dataMode = dataModeFor({
    demoMode,
    counts,
    coverageGate,
    hasVerifiedEventRun: hasTrustedEventCollectionRun()
  });
  return {
    packageVersion,
    demoMode,
    db: {
      kind: demoMode ? 'demo sqlite' : 'real sqlite',
      fileName: basename(dbPath || defaultDbPath)
    },
    server: serverSecurityMetadata(),
    counts,
    dataMode,
    latestCollectionRun: latestCollectionRun(latestRun),
    collectionCoverageAvailable: true,
    coverageGate
  };
}

function serverSecurityMetadata() {
  const bindHost = String(host || '').trim();
  const loopbackBind = isLoopbackBindHost(bindHost);
  const allowRemote = remoteAccessEnabled();
  const ingestTokenConfigured = Boolean(String(process.env.INGEST_TOKEN || '').trim());
  return {
    bindHost: loopbackBind ? bindHost : 'non-loopback',
    loopbackBind,
    allowRemote,
    remoteIngestMode: !loopbackBind && allowRemote && ingestTokenConfigured,
    ingestTokenConfigured,
    dashboardApiRemoteAccess: false,
    readGuard: 'loopback + local Origin',
    writeGuard: 'local writes: loopback + local Origin + JSON; ingest: disabled unless INGEST_TOKEN Bearer JSON',
    xForwardedForTrusted: false
  };
}

function latestCollectionRun(row) {
  if (!row) return null;
  return {
    source: row.source || null,
    status: row.status || null,
    message: row.message ? String(row.message).replace(/\n/g, ' ').replace(/\s+/g, ' ').slice(0, 300) : null,
    collectedAt: row.collectedAt || null
  };
}

function latestTokenEventAt() {
  const row = one(`
    SELECT MAX(timestamp) AS latestEventAt
    FROM token_events
  `);
  return row?.latestEventAt || null;
}

function hasTrustedEventCollectionRun() {
  const rows = all(`
    SELECT status, message
    FROM collection_runs
    ORDER BY id DESC
    LIMIT 20
  `);
  return rows.some(row => {
    if (row.status !== 'ok') return false;
    const match = String(row.message || '').match(/token_events=(\d+)/);
    return match && Number(match[1]) > 0;
  });
}

function defaultCoverageGate(demoMode) {
  return {
    status: 'not-run',
    checkedAt: null,
    message: demoMode
      ? 'Demo mode uses synthetic data.'
      : '尚未运行本机历史 coverage gate。'
  };
}

function dataModeFor({ demoMode, counts, coverageGate, hasVerifiedEventRun = false }) {
  if (demoMode) {
    return {
      id: 'demo',
      label: 'Demo Mode',
      severity: 'demo',
      message: '当前是合成演示数据，不代表真实采集成功。'
    };
  }
  const dailyRows = Number(counts.dailyRows || 0);
  const sessionRows = Number(counts.sessionRows || 0);
  const tokenEventRows = Number(counts.tokenEventRows || 0);
  if (dailyRows + sessionRows + tokenEventRows === 0) {
    return {
      id: 'empty',
      label: 'Empty DB',
      severity: 'empty',
      message: '当前 SQLite 没有真实 token 数据，需要先导入或运行真实采集。'
    };
  }
  const coverageVerified = coverageGate?.status === 'passed' || hasVerifiedEventRun;
  if (tokenEventRows > 0 && coverageVerified) {
    return {
      id: 'real-event-verified',
      label: 'Local SQLite · event-level',
      severity: 'ok',
      message: '当前本地 SQLite 存在 event 级 token 记录，并且最近只读 coverage 或采集运行可追溯。'
    };
  }
  if (tokenEventRows > 0) {
    return {
      id: 'real-event-unverified',
      label: 'Local SQLite · needs coverage',
      severity: 'warn',
      message: '当前本地 SQLite 有 token_events，但当前服务还没看到通过的只读 coverage；请先检查后再判断可信度。'
    };
  }
  return {
    id: 'real-aggregate-only',
    label: 'Local SQLite · aggregate only',
    severity: 'warn',
    message: '当前本地 SQLite 只有 daily/session 聚合行，没有 token_events；只能看趋势，不能证明 event 级历史。'
  };
}

function summarizeCoverageGate(summary: InputRecord = {}) {
  const sources = Array.isArray(summary.sources) ? summary.sources : [];
  const totals = inputRecord(summary.totals);
  const fatal = Number(totals.fatalCoverageErrors || 0);
  const eventSources = sources.filter(source => Number(source.tokenEvents || 0) > 0);
  const trustedSources = sources.filter(source => source.coverageRisk === 'trusted-event-level');
  const cursorNoToken = sources.some(source => source.id === 'cursor' && source.coverageRisk === 'detected-no-token-fields');
  const ok = fatal === 0 && trustedSources.length > 0;
  return {
    status: ok ? 'passed' : 'failed',
    checkedAt: summary.collectedAt || new Date().toISOString(),
    mode: summary.mode || null,
    trustedSourceCount: trustedSources.length,
    eventSourceCount: eventSources.length,
    fatalCoverageErrors: fatal,
    cursorNoTokenFields: cursorNoToken,
    totalTokenEvents: Number(totals.tokenEvents || 0),
    firstTimestamp: totals.firstTimestamp || null,
    lastTimestamp: totals.lastTimestamp || null,
    message: ok
      ? 'coverage gate passed for event-level token history.'
      : 'coverage gate did not find trusted event-level token history.'
  };
}

function parseCollectSummary(stdout) {
  const text = String(stdout || '').trim();
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    const start = text.indexOf('{');
    const end = text.lastIndexOf('}');
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(text.slice(start, end + 1));
      } catch {
        return null;
      }
    }
    return null;
  }
}

function summarizeCollectState(summary) {
  return {
    ok: Boolean(summary.ok),
    mode: summary.mode,
    dailyRows: Number(summary.totals?.dailyRows || 0),
    sessionRows: Number(summary.totals?.sessionRows || 0),
    tokenEvents: Number(summary.totals?.tokenEvents || 0),
    coverageRisks: (summary.sources || []).map(source => ({
      id: source.id,
      risk: source.coverageRisk,
      tokenEvents: Number(source.tokenEvents || 0)
    }))
  };
}

function collectionCoverageDryRun({ sources = `${LIVE_COLLECT_SOURCES},cursor` } = {}) {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [
      collectionEntryPoint(),
      '--dry-run',
      '--sources',
      sources,
      '--json'
    ], {
      cwd: process.cwd(),
      env: {
        ...process.env,
        TOKEN_WORK_COLLECTORS: sources
      },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8');
    child.stderr.setEncoding('utf8');
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    child.on('error', rejectRun);
    child.on('close', code => {
      if (code !== 0) {
        rejectRun(new Error((stderr || stdout || `collection coverage dry-run failed with exit code ${code}`).trim()));
        return;
      }
      try {
        resolveRun(JSON.parse(stdout));
      } catch (error) {
        rejectRun(new Error(`collection coverage dry-run returned invalid JSON: ${error.message}`));
      }
    });
  });
}

function demoCollectionCoverage() {
  return {
    ok: true,
    mode: 'demo',
    demoMode: true,
    collectedAt: new Date().toISOString(),
    totals: {
      dailyRows: 2,
      sessionRows: 3,
      tokenEvents: 3,
      candidateFiles: 0,
      usableTokenRecords: 0,
      dailyTotalTokens: 1042000,
      sessionTotalTokens: 1042000,
      eventTotalTokens: 1042000,
      firstTimestamp: null,
      lastTimestamp: null,
      fatalCoverageErrors: 0
    },
    sources: [
      {
        id: 'demo',
        label: 'Demo Mode',
        status: 'ok',
        coverageRisk: 'demo-data',
        coverageStatus: '合成演示数据，不代表真实采集成功。请运行 token-work coverage 查看本机历史覆盖。',
        dailyRows: 2,
        sessionRows: 3,
        tokenEvents: 3,
        candidateFiles: 0,
        usableTokenRecords: 0,
        eventTotalTokens: 1042000
      }
    ]
  };
}

function buildAutoAttributionContext() {
  const aliasRules = listProjectAliasRules(db);
  const enabledAliasRules = aliasRules.filter(rule => rule.enabled);
  const sessions = readSessionRows().map(row => priceSession(row, enabledAliasRules, null));
  return { sessions, projectAliasRules: aliasRules };
}

function normalizeProjectPath(projectPath, sessionId) {
  return (projectPath && projectPath !== 'Unknown Project')
    ? projectPath
    : (sessionId ? sessionId.split('/').slice(-1)[0] || sessionId : null);
}

function attributionQuality(source, confidence, updatedAt) {
  if (!updatedAt) return 'missing';
  if (source === 'auto') return Number(confidence || 0) >= AUTO_ATTRIBUTION_THRESHOLD ? 'auto-high' : 'auto-low';
  return 'manual';
}

function parseThreshold(value) {
  const parsed = Number(value ?? AUTO_ATTRIBUTION_THRESHOLD);
  if (!Number.isFinite(parsed)) return AUTO_ATTRIBUTION_THRESHOLD;
  return Math.max(0, Math.min(100, Math.round(parsed)));
}

function identitySet(rows) {
  if (!Array.isArray(rows) || !rows.length) return null;
  return new Set(rows.map(identityKey));
}

function suggestionIdSet(rows) {
  const list = Array.isArray(rows) ? rows : [];
  return new Set(list.map(row => typeof row === 'string' ? row : row?.suggestionId).filter(Boolean));
}

function identityKey(row: InputRecord = {}) {
  return `${row.device || ''}::${row.source || ''}::${row.sessionId || row.session_id || ''}`;
}

function inputRecord(value: unknown): InputRecord {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as InputRecord
    : {};
}

function modelFromSessionId(sessionId) {
  const text = String(sessionId || '').trim();
  if (!text) return null;
  if (text.startsWith('local:')) return text.split(':').at(-1) || null;
  return null;
}

function sendJson(res, value, status = 200) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(value));
}

function sendText(res, value, contentType = 'text/plain; charset=utf-8', status = 200) {
  res.writeHead(status, { 'content-type': contentType });
  res.end(value);
}

function createDbBackup({ reason = 'manual' } = {}) {
  return createSqliteBackup(db, dbPath, { reason });
}

function trimOutput(value) {
  const text = String(value || '').trim();
  return text.length > 12000 ? `${text.slice(-12000)}` : text;
}

function validateHostConfiguration(bindHost, { allowRemote = false, ingestToken = '' } = {}) {
  if (isLoopbackBindHost(bindHost)) return;
  if (!allowRemote) {
    console.error(
      `Refusing to listen on non-loopback host "${bindHost}". `
      + 'Use HOST=127.0.0.1, or set TOKEN_WORK_ALLOW_REMOTE=1 with INGEST_TOKEN for explicit remote ingest mode.'
    );
    process.exit(1);
  }
  if (!String(ingestToken || '').trim()) {
    console.error(
      'Refusing remote bind without INGEST_TOKEN. '
      + 'TOKEN_WORK_ALLOW_REMOTE=1 requires INGEST_TOKEN; Dashboard APIs remain loopback/local-origin only.'
    );
    process.exit(1);
  }
}

function isLoopbackBindHost(bindHost = '') {
  const value = String(bindHost || '').trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (!value) return false;
  if (value === '0.0.0.0' || value === '::') return false;
  return isLoopback(value);
}

function envFlag(name) {
  return ['1', 'true', 'yes', 'on'].includes(String(process.env[name] || '').trim().toLowerCase());
}

function remoteAccessEnabled() {
  return envFlag('TOKEN_WORK_ALLOW_REMOTE');
}

function isLoopback(address = '') {
  const value = String(address || '').toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  return value.startsWith('127.')
    || value === '::1'
    || value.startsWith('::ffff:127.')
    || value === 'localhost';
}

function validateLocalJsonWrite(req, res, label) {
  if (!validateLocalRead(req, res, label)) return false;
  if (!isJsonRequest(req)) {
    sendJson(res, { error: 'Content-Type must be application/json' }, 415);
    return false;
  }
  return true;
}

function validateIngestJsonWrite(req, res) {
  const expectedToken = String(process.env.INGEST_TOKEN || '').trim();
  if (!expectedToken) {
    sendJson(res, { error: 'Ingest disabled. Set INGEST_TOKEN to enable /api/ingest.' }, 403);
    return false;
  }
  if (!isLocalOrigin(req.headers.origin)) {
    sendJson(res, { error: 'ingest 仅允许来自本机页面或无 Origin 的机器请求' }, 403);
    return false;
  }
  if (!isJsonRequest(req)) {
    sendJson(res, { error: 'Content-Type must be application/json' }, 415);
    return false;
  }
  const actualToken = (req.headers.authorization || '').replace(/^Bearer\s+/i, '');
  if (!tokensEqual(actualToken, expectedToken)) {
    sendJson(res, { error: 'Unauthorized' }, 401);
    return false;
  }
  return true;
}

function tokensEqual(actual, expected) {
  const actualBytes = Buffer.from(String(actual || ''), 'utf8');
  const expectedBytes = Buffer.from(String(expected || ''), 'utf8');
  return actualBytes.length === expectedBytes.length
    && timingSafeEqual(actualBytes, expectedBytes);
}

function ingestRows(payload, key) {
  if (payload[key] == null) return [];
  if (!Array.isArray(payload[key])) throw new Error(`${key} must be an array`);
  return payload[key];
}

function validateLocalRead(req, res, label) {
  if (!isLoopback(req.socket.remoteAddress)) {
    sendJson(res, { error: `${label}仅允许本机访问` }, 403);
    return false;
  }
  if (!isLocalOrigin(req.headers.origin)) {
    sendJson(res, { error: `${label}仅允许来自本机页面` }, 403);
    return false;
  }
  return true;
}

function isLocalOrigin(origin) {
  if (!origin) return true;
  try {
    const { hostname } = new URL(origin);
    return isLoopback(hostname);
  } catch {
    return false;
  }
}

function isJsonRequest(req) {
  const contentType = req.headers['content-type'] || '';
  return /^application\/json(?:\s*;|$)/i.test(contentType);
}

function readJson(req, maxBytes = 50 * 1024 * 1024): Promise<InputRecord> {
  return new Promise((resolveRequest, rejectRequest) => {
    let body = '';
    let byteLength = 0;
    let tooLarge = false;
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      if (tooLarge) return;
      byteLength += Buffer.byteLength(chunk, 'utf8');
      if (byteLength > maxBytes) {
        tooLarge = true;
        rejectRequest(new Error('请求体过大'));
        req.resume();
        return;
      }
      body += chunk;
    });
    req.on('end', () => {
      if (tooLarge) return;
      try {
        const parsed: unknown = JSON.parse(body || '{}');
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('JSON 请求体必须是对象');
        }
        resolveRequest(parsed as InputRecord);
      } catch (error) {
        rejectRequest(error);
      }
    });
    req.on('error', error => {
      if (!tooLarge) rejectRequest(error);
    });
  });
}

function contentType(filePath) {
  const types = {
    '.html': 'text/html; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.js': 'application/javascript; charset=utf-8',
    '.ts': 'application/javascript; charset=utf-8',
    '.tsx': 'application/javascript; charset=utf-8',
    '.svg': 'image/svg+xml; charset=utf-8',
    '.png': 'image/png',
    '.webmanifest': 'application/manifest+json; charset=utf-8'
  };
  return types[extname(filePath)] || 'application/octet-stream';
}

function readPackageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(resolve(process.cwd(), 'package.json'), 'utf8'));
    return typeof pkg.version === 'string' ? pkg.version : 'unknown';
  } catch {
    return 'unknown';
  }
}

// 同一轮扫描最多配对一个可信度和一个看板。只在版本仍匹配时复用同步读出的行。
type SharedRead = {
  sessions?: ReturnType<typeof readSessionRows>;
  summary?: UsageSummary;
  aliasRules?: ReturnType<typeof listProjectAliasRules>;
};
type Batch = {
  scan: Promise<void>;
  kind: 'summary' | 'data';
  paired: boolean;
  revision?: string;
  rows: SharedRead;
};
let pendingBatch: Batch | null = null;

async function readDashboardBatch<T>(kind: Batch['kind'], read: (batch: SharedRead) => T): Promise<T> {
  let scan = prepareEventSummary();
  if (!scan && kind === 'data') {
    // 热命中也会让出主线程。此时若有提交，重新加入分片读取，避免直接同步全扫。
    await yieldToIO();
    // 给第二页和末页后的计价各一次机会。更长的窗口也只等这两轮。
    if (activeLivePages) {
      await yieldToIO();
      await yieldToIO();
    }
    scan = prepareEventSummary();
  }
  if (!scan) return withReadSnapshot(() => read({}));

  let batch = pendingBatch;
  if (batch?.scan !== scan) {
    batch = pendingBatch = { scan, kind, paired: false, rows: {} };
  } else if (batch.kind !== kind && !batch.paired) {
    batch.paired = true;
  } else {
    batch = null;
  }

  try {
    await scan;
  } finally {
    if (pendingBatch === batch) pendingBatch = null;
  }
  // 先交付健康和可信度。看板明细在独立的读事务中加载，等待期间不持有锁。
  await yieldToIO();
  if (kind === 'data' && batch?.paired) await yieldToIO();
  return withReadSnapshot(() => {
    if (!batch?.paired) return read({});
    const revision = databaseRevision();
    if (kind === 'summary') {
      const result = read(batch.rows);
      batch.revision = revision;
      return result;
    }
    return read(revision === batch.revision ? batch.rows : {});
  });
}

// 只包同步读取。三张表及其版本来自同一个快照，发送响应前释放读锁。
function withReadSnapshot<T>(read: () => T): T {
  db.exec('BEGIN');
  try {
    const result = read();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK');
    throw error;
  }
}

function dashboardInputs(collectors: ReturnType<typeof detectCollectors>, now: Date) {
  // lastActivity 已按天归一。48/72 小时规则在 UTC 零点（含等号）切换。
  return JSON.stringify([
    databaseRevision(), localDateFromTimestamp(now.toISOString(), null),
    now.toISOString().slice(0, 10), now.getTime() % 86400000 === 0,
    collectors.map(c => [c.configuredRoots.length, c.existingRoots.length])
  ]);
}

function sendDashboard(res, etag: string, body: DashboardBody, generatedAt?: string) {
  const { meta, rows } = body;
  const current = generatedAt ? {
    ...meta,
    coverageBridge: { ...meta.coverageBridge, generatedAt },
    evidenceFlywheel: { ...meta.evidenceFlywheel, generatedAt },
    localTrust: { ...meta.localTrust, generatedAt }
  } : meta;
  // meta 单独编码，后续各段按生成顺序写入，不拼接整份响应。
  const header = `{"meta":${JSON.stringify(current)},`;
  res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', ETag: etag });
  res.write(header);
  for (const part of rows) res.write(part);
  res.end();
}

// 同一轮配对读取只共享原始行，快照结束即释放。看板和独立归因仍按各自价目计算。
function readSessionRows() {
  const statement = db.prepare(`
    SELECT s.device, s.source,
      s.session_id AS sessionId,
      s.last_activity AS lastActivity,
      s.project_path AS projectPath,
      s.model,
      s.input_tokens AS inputTokens,
      s.output_tokens AS outputTokens,
      s.cache_creation_tokens AS cacheCreationTokens,
      s.cache_read_tokens AS cacheReadTokens,
      s.cached_input_tokens AS cachedInputTokens,
      s.reasoning_output_tokens AS reasoningOutputTokens,
      s.total_tokens AS totalTokens,
      s.cost_usd AS costUSD,
      a.project_alias AS manualProjectAlias,
      COALESCE(a.task_type, '未分类') AS taskType,
      COALESCE(a.output_status, '未标注') AS outputStatus,
      COALESCE(a.work_purpose, '未说明') AS workPurpose,
      COALESCE(a.work_stage, '未说明') AS workStage,
      COALESCE(a.value_level, '未评估') AS valueLevel,
      a.note,
      a.annotation_source AS annotationSource,
      a.annotation_confidence AS annotationConfidence,
      a.annotation_reason AS annotationReason,
      a.auto_version AS autoVersion,
      a.auto_run_id AS autoRunId,
      a.auto_updated_at AS autoUpdatedAt,
      a.updated_at AS annotationUpdatedAt,
      o.output_url AS outputUrl,
      o.output_label AS outputLabel,
      COALESCE(o.output_type, '未分类') AS outputType,
      o.updated_at AS outputUpdatedAt
    FROM session_usage s
    LEFT JOIN session_annotations a
      ON a.device = s.device
      AND a.source = s.source
      AND a.session_id = s.session_id
    LEFT JOIN session_outputs o
      ON o.device = s.device
      AND o.source = s.source
      AND o.session_id = s.session_id
    ORDER BY s.total_tokens DESC
  `);
  // 在读事务内只取列值，事务外按上面的列序直接构造计价输入。
  statement.setReturnArrays(true);
  return statement.all();
}

function priceSession(row, rules, pricingData, trustOnly = false) {
  if (!Array.isArray(row)) throw new Error('会话列格式异常');
  const [device, source, sessionId, rawLastActivity, rawProjectPath, rawModel, inputTokens, outputTokens,
    cacheCreationTokens, cacheReadTokens, cachedInputTokens, reasoningOutputTokens, totalTokens, costUSD,
    rawManualProjectAlias, taskType, outputStatus, workPurpose, workStage, valueLevel, note, annotationSource,
    annotationConfidence, annotationReason, autoVersion, autoRunId, autoUpdatedAt, annotationUpdatedAt,
    outputUrl, outputLabel, outputType, outputUpdatedAt] = row;
  const projectPath = normalizeProjectPath(rawProjectPath, sessionId);
  const ruleProjectAlias = matchProjectAliasRule(projectPath, rules);
  const manualProjectAlias = rawManualProjectAlias || null;
  const model = rawModel || modelFromSessionId(sessionId);
  const lastActivity = rawLastActivity ? localDateFromTimestamp(rawLastActivity, null) : null;
  const session = {
    device, source, sessionId,
    lastActivity, projectPath, model,
    inputTokens, outputTokens,
    cacheCreationTokens, cacheReadTokens,
    cachedInputTokens, reasoningOutputTokens,
    totalTokens, costUSD, manualProjectAlias,
    taskType: taskType || DEFAULT_SESSION_ANNOTATION.taskType,
    outputStatus: outputStatus || DEFAULT_SESSION_ANNOTATION.outputStatus,
    workPurpose: workPurpose || DEFAULT_SESSION_ANNOTATION.workPurpose,
    workStage: workStage || DEFAULT_SESSION_ANNOTATION.workStage,
    valueLevel: valueLevel || DEFAULT_SESSION_ANNOTATION.valueLevel,
    note: note || null,
    annotationSource: annotationSource || null,
    annotationConfidence: annotationConfidence == null ? null : Number(annotationConfidence),
    annotationReason: annotationReason || null,
    autoVersion: autoVersion || null,
    autoRunId: autoRunId || null,
    autoUpdatedAt: autoUpdatedAt || null,
    annotationUpdatedAt: annotationUpdatedAt || null,
    outputUrl: outputUrl || null,
    outputLabel: outputLabel || null,
    outputType: outputType || DEFAULT_SESSION_ANNOTATION.outputType,
    outputUpdatedAt: outputUpdatedAt || null,
    projectAlias: manualProjectAlias || ruleProjectAlias || null,
    attributionQuality: attributionQuality(annotationSource, annotationConfidence, annotationUpdatedAt),
    ruleProjectAlias
  };
  const provider = providerFromSource(source);
  // 可信度只按是否有定价做归因，不展示单价或成本。缺模型时保留完整的模型回退规则。
  if (trustOnly && model) {
    return Object.assign(session, { pricingStatus: trustPriceStatus(model, provider, lastActivity) });
  }
  return attachSessionPricing(session, model, provider, pricingData, lastActivity || null);
}

let pendingEvents: Promise<void> | null = null;

// 所有入口共享一次冷读。变更范围和小计都必须对应同一个数据库版本。
const previousEvents = runChanges(db);
type EventPart = {
  device: string;
  source: string;
  after: string;
  end: unknown;
  part: Record<string, unknown>;
};
let eventParts: { revision: string; parts: EventPart[] } | undefined;
function prepareEventSummary() {
  if (activeCollection) requestedDuringCollection = true;
  if (pendingEvents) return pendingEvents;
  const initial = databaseRevision();
  if (lastUsageSummary?.revision === initial) return null;
  pendingEvents = (async () => {
    await yieldToIO();
    const delta = previousEvents(initial, databaseRevision);
    const previous = delta?.previous;
    if (previous && !delta.changed && lastUsageSummary?.revision === previous) {
      if (eventParts?.revision === previous) eventParts.revision = initial;
      lastUsageSummary = { revision: initial, eventRows: lastUsageSummary.eventRows, summary: null };
      if (largeLiveRead?.revision === previous) {
        // 采集信息在下次实时读事务中取，健康请求无需查询最新采集。
        largeLiveRead = { ...largeLiveRead, revision: initial, runId: undefined, metadata: undefined };
      }
      return;
    }
    // 分两级定位下一个键，避免每次从设备起点扫描已处理的来源。
    const keys = 'SELECT device, source, session_id, instr(device, char(0)) OR instr(source, char(0)) AS invalid FROM token_events';
    const nextDevice = db.prepare(`${keys} WHERE device > ? ORDER BY device, source, session_id LIMIT 1`);
    const nextSource = db.prepare(`${keys} WHERE device = ? AND source > ? ORDER BY source, session_id LIMIT 1`);
    const range = 'FROM token_events WHERE device = ? AND source = ? AND session_id > ?';
    // 会话索引只提供切点。合计始终来自事件表，缺失会话的事件由相邻区间或尾段覆盖。
    const boundary = db.prepare(`
      SELECT session_id AS id FROM session_usage
      WHERE device = ? AND source = ? AND session_id > ? ORDER BY session_id LIMIT 1 OFFSET 31
    `);
    const prepareRanges = (knownLatest: boolean) => {
      const sql = `
        SELECT COUNT(*) AS count, ${knownLatest ? 'NULL' : 'MAX(timestamp)'} AS latestEventAt,
          SUM(input_tokens + output_tokens + cache_read_tokens + cache_creation_tokens + reasoning_tokens) AS totalTokens
        ${range}`;
      return { slice: db.prepare(sql + ' AND session_id <= ?'), tail: db.prepare(sql) };
    };
    const withTime = prepareRanges(false);
    const countsOnly = prepareRanges(true);
    // 排序保持 SQLite BINARY 的 UTF-8 字节顺序。
    const compare = (a: string, b: string) => Buffer.compare(Buffer.from(a), Buffer.from(b));
    // 首次变化立即重读。连续变化先合并写入，再给分片一次机会，避免直接阻塞请求。
    const first = databaseRevision();
    retry: for (let attempt = first === initial ? 0 : 1; attempt < 3; attempt++) {
      let version = attempt === 0 ? first : databaseRevision();
      if (attempt === 2) {
        // 只在最后一次重试前合并突发提交。等待中还有写入时再等一轮，持续写入也有上限。
        for (let i = 0; i < 2; i++) {
          await delay(32);
          const current = databaseRevision();
          if (current === version) break;
          version = current;
        }
      }
      if (lastUsageSummary?.revision === version) return;
      const parts: EventPart[] = [];
      let keySize = 0;
      const reuse = version === initial && delta?.changed && eventParts?.revision === previous ? eventParts.parts : null;
      const totals = new Map<string, { source: string; count: number; totalTokens: number; latestEventAt: string }>();
      // 时间索引首行已经证明该来源的最大时间。其余来源仍逐段求 MAX。
      const newest = one('SELECT source, timestamp FROM token_events ORDER BY timestamp DESC LIMIT 1');
      let pair = one(`${keys} ORDER BY device, source, session_id LIMIT 1`);
      const pairs = [];
      while (pair) {
        const { device, source, session_id } = pair;
        if (pair.invalid || typeof device !== 'string' || typeof source !== 'string' || source.length > 1024
          || typeof session_id !== 'string' || !session_id) return;
        pairs.push({ device, source });
        if (pairs.length > 64) return;
        pair = nextSource.get(device, source) ?? nextDevice.get(device);
      }
      let start = performance.now();
      for (const { device, source } of pairs) {
        const row = totals.get(source) ?? { source, count: 0, totalTokens: 0, latestEventAt: '' };
        totals.set(source, row);
        const latest = newest?.source === source && typeof newest.timestamp === 'string' ? newest.timestamp : null;
        const { slice, tail } = latest === null ? withTime : countsOnly;
        let after = '';
        for (;;) {
          // 索引只定位边界，同一会话完整计入左侧。让出主线程前已关闭游标，未持有事务。
          const end = boundary.get(device, source, after)?.id;
          if (end !== undefined && (typeof end !== 'string' || compare(end, after) <= 0)) return;
          const saved = reuse?.[parts.length];
          const clean = saved && saved.device === device && saved.source === source && saved.after === after
            && saved.end === end && !delta.changed.some(r => r.device === device && r.source === source
              && compare(String(r.session_id), after) > 0 && (!end || compare(String(r.session_id), String(end)) <= 0));
          const part = clean ? saved.part : end ? slice.get(device, source, after, end) : tail.get(device, source, after);
          keySize += device.length + source.length + after.length + String(end ?? '').length;
          if (parts.length < 256 && keySize <= 65536) parts.push({ device, source, after, end, part });
          if (part.count) {
            row.count += Number(part.count);
            row.totalTokens += Number(part.totalTokens);
            const time = latest ?? part.latestEventAt;
            if (!Number.isSafeInteger(row.totalTokens) || typeof time !== 'string'
              || time.length > 1024) return;
            if (compare(time, row.latestEventAt) > 0) row.latestEventAt = time;
          }
          // 采集按来源提交。竞争时缩短分片，尽早发现版本变化，避免继续计算失效的小计。
          if (performance.now() - start >= (activeCollection ? 2 : 5)) {
            await yieldToIO();
            if (version !== databaseRevision()) continue retry;
            start = performance.now();
          }
          if (!end) break;
          after = String(end);
        }
      }
      if (version !== databaseRevision()) continue;
      const eventRows = [...totals.values()].sort((a, b) => compare(a.source, b.source));
      eventParts = parts.length < 256 && keySize <= 65536 ? { revision: version, parts } : undefined;
      if (reuse && largeLiveRead?.revision === previous) {
        const cache = largeLiveRead;
        const times = delta.changed.map(r => String(r.timestamp)).filter(t => compare(t, cache.since) >= 0).sort(compare);
        const window = times.length ? reviseLiveWindow(cache, times[0], times.at(-1)) : cache.window;
        if (window && databaseRevision() === version) largeLiveRead = { ...cache, revision: version, window };
      }
      // 单个事件叶页是唯一改动，前一版已通过容量检查的其他三组结果仍然有效。
      const unchanged = reuse && lastUsageSummary?.revision === previous ? lastUsageSummary.summary : null;
      lastUsageSummary = { revision: version, eventRows, summary: unchanged ? { ...unchanged, eventRows } : null };
      return;
    }
  })().finally(() => { pendingEvents = null; });
  return pendingEvents;
}

// 时间索引定位切点。相同时间戳一次读完，后一页排除整个切点，保持原 SQL 的并列顺序。
function livePage(since: string, before: string | null, slice: boolean, rows?: LiveRows, totalsOnly = false, sink?: () => LiveSink | void, continuing = false) {
  let cut: string | null = null;
  if (slice) {
    const edge = db.prepare(`
      SELECT timestamp FROM token_events
      WHERE timestamp >= ? ${before ? 'AND timestamp < ?' : ''}
      ORDER BY timestamp DESC LIMIT 1 OFFSET 16383
    `).get(...(before ? [since, before] : [since]))?.timestamp;
    if (typeof edge === 'string' && edge > since && (!before || edge < before)
      && !edge.includes('\0') && !edge.includes('\uFFFD')) cut = edge;
  }
  liveSink = (cut || continuing ? sink?.() : null) || null;
  try {
    // 仅对已确认需要分页的大窗缩短明细页，同一时间戳始终一起读取。
    if (cut && liveSink && !continuing && !liveSink.detailReady) {
      const head = db.prepare(`
        SELECT timestamp FROM token_events WHERE timestamp >= ? ${before ? 'AND timestamp < ?' : ''}
        ORDER BY timestamp DESC LIMIT 1 OFFSET 24
      `).get(...(before ? [cut, before] : [cut]))?.timestamp;
      if (typeof head === 'string' && head > cut && !/[\0\uFFFD]/.test(head)) cut = head;
    }
    return { rows: liveEventRows(cut ?? since, before ?? undefined, rows, totalsOnly || liveSink?.detailReady), before: cut };
  } finally {
    liveSink = null;
  }
}

function trustPriceStatus(model, provider, lastActivity) {
  const price = resolveOfficialPricing(model, provider, null, lastActivity || null);
  return price?.priced ? 'priced' : price?.unavailableReason ? 'unpriced' : 'unknown-model';
}

// 一并读取边界时间相同的事件，沿用原时间索引顺序，非标准时间和大区间走完整路径。
function reviseLiveWindow(cache: NonNullable<typeof largeLiveRead>, first: string, last: string) {
  const window = cache.window;
  if (!('revise' in window) || typeof window.revise !== 'function') return null;
  const from = Date.parse(first), through = Date.parse(last);
  if (!Number.isFinite(from) || !Number.isFinite(through)
    || new Date(from).toISOString() !== first || new Date(through).toISOString() !== last) return null;
  const events = db.prepare(`
    SELECT device, source, session_id, timestamp, model, input_tokens, output_tokens,
      cache_read_tokens, cache_creation_tokens, reasoning_tokens
    FROM token_events WHERE timestamp >= ? AND timestamp <= ?
    ORDER BY timestamp DESC LIMIT 129
  `).all(first, last);
  if (events.length > 128) return null;
  const rows: LiveRows = [];
  for (const r of events) {
    appendLiveEvent(rows, null, r.device, r.source, r.session_id, r.timestamp, r.model,
      r.input_tokens, r.output_tokens, r.cache_read_tokens, r.cache_creation_tokens, r.reasoning_tokens, null, null);
  }
  return window.revise(from, through, priceLiveEvents(rows, cache.pricing));
}
