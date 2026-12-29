import { localDateFromTimestamp, standardTimeStart } from './collectors/utils.ts';
import { calculateResolvedCost, calculateOfficialCost, resolveOfficialPricing, type PricingData } from './pricing.ts';
import { providerFromSource } from './provider.ts';

const DEFAULT_WINDOW_MINUTES = 15;
const DEFAULT_TOKEN_BUDGET_PER_HOUR = 0;
const DEFAULT_MIN_CACHE_HIT_RATE = 10;
const DEFAULT_MIN_OUTPUT_INPUT_RATIO = 0.15;
const DEFAULT_HIGH_INPUT_TOKENS = 10_000;
const HEALTHY_CACHE_HIT_RATE = 70;
const PARALLEL_SESSION_WINDOW_MS = 30 * 60 * 1000;
const ADVICE_FOCUS_WINDOW_MS = 60 * 60 * 1000;

type InputRecord = Record<string, unknown>;

interface LiveSnapshotInput {
  totals?: InputRecord;
  byModel?: InputRecord[];
  budgetWindows?: InputRecord[];
  activeSessions?: InputRecord[];
  adviceContext?: {
    topSession?: InputRecord | null;
    sessionCount?: number;
    parallelSessions?: InputRecord[];
  };
}

interface GuardrailOverrides {
  tokenBudgetPerHour?: unknown;
  minCacheHitRate?: unknown;
  minOutputInputRatio?: unknown;
  highInputTokens?: unknown;
}

interface LiveCollectionState {
  status?: string;
  message?: string | null;
  startedAt?: string | null;
  finishedAt?: string | null;
  exitCode?: number | null;
  summary?: unknown;
}

interface BuildLiveSnapshotInput {
  sessions?: InputRecord[];
  preparedSessions?: ReturnType<typeof prepareLiveSessions>;
  tokenEvents?: InputRecord[];
  packedPrefix?: { window: ReturnType<typeof compactLiveWindow>; since: number };
  normalizedEvents?: ReturnType<typeof normalizeLiveEvents>;
  runs?: InputRecord[];
  budgetProfiles?: InputRecord[];
  now?: Date | string | number;
  windowMinutes?: number;
  guardrailConfig?: GuardrailOverrides;
  latestEventAt?: unknown;
  latestCollectionRunAt?: unknown;
  collectionState?: LiveCollectionState | null;
  refreshIntervalSeconds?: number;
  autoCollectEnabled?: boolean;
  demoMode?: boolean;
  // 盘上价格缓存:不传则退回进程内置价表(运行中新增的定价不生效)
  pricingData?: PricingData | null;
}

export function buildLiveSnapshot(input: BuildLiveSnapshotInput = {}) {
  return beginLiveSnapshot(input).finish();
}

// 超过缓存容量后，逐页向同一组累加器追加事件，保留查询顺序和浮点加法顺序。
function beginLiveSnapshot({
  sessions = [],
  preparedSessions,
  tokenEvents = [],
  runs = [],
  budgetProfiles = [],
  now = new Date(),
  windowMinutes = DEFAULT_WINDOW_MINUTES,
  guardrailConfig = liveGuardrailConfig(),
  latestEventAt = null,
  latestCollectionRunAt = null,
  collectionState = null,
  refreshIntervalSeconds = 60,
  autoCollectEnabled = false,
  demoMode = false,
  pricingData = null,
  packedPrefix = null,
  normalizedEvents = normalizeLiveEvents(tokenEvents, pricingData)
}: BuildLiveSnapshotInput = {}) {
  const nowMs = new Date(now).getTime();
  windowMinutes = Math.max(1, positiveNumber(windowMinutes, DEFAULT_WINDOW_MINUTES));
  const windowMs = windowMinutes * 60 * 1000;
  const sinceMs = nowMs - windowMs;

  const normalizedSessions = preparedSessions ?? prepareLiveSessions(sessions, pricingData);
  const recentSessions = normalizedSessions
    .filter(row => row.lastActivityMs >= sinceMs && row.lastActivityMs <= nowMs);
  // 预算可有独立的窗口和过滤条件，保留完整行供各预算使用。
  if (packedPrefix && budgetProfiles.length) {
    normalizedEvents = packedPrefix.window.read(packedPrefix.since).concat(normalizedEvents);
    packedPrefix = null;
  }
  const sources = sourceAccumulator();
  const models = modelAccumulator(pricingData);
  const pulse = pulseAccumulator(nowMs, windowMinutes);
  const advice = adviceAccumulator(recentSessions, nowMs);
  const totals = emptyTotals();
  const recentEvents: InputRecord[] = [];
  let requestCount = 0;
  // 紧凑前缀的尾行只在当前回调内有效。各指标按同一原始顺序累加，只有明细需要保留。
  const add = (row, isEvent: boolean) => {
    requestCount++;
    addTotals(totals, row);
    sources.add(row);
    models.add(row);
    pulse.add(row);
    advice.add(row, isEvent);
  };
  let tokenEventCount = 0;
  const addEvent = row => {
    tokenEventCount++;
    if (row.timestampMs >= sinceMs && row.timestampMs <= nowMs) {
      if (requestCount < 25) recentEvents.push(stripRuntimeFields(row));
      add(row, true);
    }
  };
  packedPrefix?.window.visit(packedPrefix.since, addEvent);
  for (const row of normalizedEvents) addEvent(row);
  return { addEvent, finish };

  function finish() {
    const eventCount = requestCount;
    // 已有事件历史时，空窗口不得退回到累计会话用量。
    const hasEventHistory = tokenEventCount > 0 || dateMs(latestEventAt) > 0;
    if (!hasEventHistory) for (const row of recentSessions) add(row, false);
    const sourceRows = sources.finish();
    const modelRows = models.finish()
      .filter(row => row.key !== '<synthetic>' && number(row.totalTokens) > 0);
    const activeSessions = recentSessions
      .filter(session => session.model !== '<synthetic>')
      .sort((a, b) => b.lastActivityMs - a.lastActivityMs)
      .slice(0, 12)
      .map(session => ({
        device: session.device,
        source: session.source,
        sessionId: session.sessionId,
        model: session.model,
        projectPath: session.projectPath,
        lastActivity: session.lastActivity,
        totalTokens: session.totalTokens,
        costUSD: session.costUSD
      }));

    const cacheDenominator = totals.inputTokens + totals.cacheReadTokens + totals.cacheCreationTokens;

    const budgetWindows = buildBudgetWindows({
      rows: hasEventHistory ? normalizedEvents : normalizedSessions,
      budgetProfiles,
      nowMs,
      pricingData
    });

    const snapshot = {
      generatedAt: new Date(nowMs).toISOString(),
      windowMinutes,
      status: activeSessions.length || recentEvents.length ? 'active' : 'idle',
      demoMode: Boolean(demoMode),
      autoCollectEnabled: Boolean(autoCollectEnabled),
      latestEventAt,
      latestCollectionRunAt,
      refreshIntervalSeconds,
      collectionState: sanitizeCollectionState(collectionState),
      totals: {
        ...totals,
        requestCount,
        burnRateTokensPerHour: Math.round((totals.totalTokens / windowMinutes) * 60),
        cacheHitRate: cacheDenominator ? (totals.cacheReadTokens / cacheDenominator) * 100 : 0
      },
      pulse: pulse.finish(requestCount),
      adviceContext: advice.finish(eventCount > 0),
      activeSessions,
      bySource: sourceRows,
      byModel: modelRows,
      budgetWindows,
      recentEvents,
      latestRun: runs[0] || null
    };
    const freshness = buildLiveDataFreshness({
      nowMs,
      recentTokenTotal: totals.totalTokens,
      recentEventCount: eventCount,
      tokenEventCount,
      latestEventAt,
      latestCollectionRunAt,
      collectionState,
      refreshIntervalSeconds,
      demoMode
    });
    const guardrails = liveGuardrailConfig(guardrailConfig);
    const warnings = buildLiveGuardrails(snapshot, guardrails, pricingData);
    const { adviceContext: _adviceContext, ...publicSnapshot } = snapshot;
    return {
      ...publicSnapshot,
      ...freshness,
      guardrails,
      warnings
    };
  }
}

export function buildLiveDataFreshness({
  nowMs = Date.now(),
  recentTokenTotal = 0,
  recentEventCount = 0,
  tokenEventCount = 0,
  latestEventAt = null,
  latestCollectionRunAt = null,
  collectionState = null,
  refreshIntervalSeconds = 60,
  demoMode = false
} = {}) {
  const intervalMs = Math.max(30, Number(refreshIntervalSeconds) || 60) * 1000;
  const collectionStatus = collectionState?.status || null;
  const latestRunMs = dateMs(latestCollectionRunAt);
  const latestEventMs = dateMs(latestEventAt);

  if (collectionStatus === 'running') {
    return {
      dataFreshness: 'collecting',
      staleReason: '正在刷新本机可信来源的结构化 token 日志。'
    };
  }
  if (collectionStatus === 'error') {
    return {
      dataFreshness: 'error',
      staleReason: collectionState?.message || '最近一次本地刷新失败，请打开 /trust 查看原因。'
    };
  }
  if (recentEventCount > 0 || Number(recentTokenTotal || 0) > 0) {
    return {
      dataFreshness: 'fresh',
      staleReason: null
    };
  }
  if (!tokenEventCount && !latestEventMs) {
    return {
      dataFreshness: 'empty',
      staleReason: demoMode
        ? 'Demo 或空库没有最近事件；这不代表真实采集成功。'
        : 'SQLite 还没有 event 级 token 数据。'
    };
  }
  if (!latestRunMs) {
    return {
      dataFreshness: 'stale',
      staleReason: '已有历史 token event，但当前服务还没有可见的采集运行记录。'
    };
  }
  if (nowMs - latestRunMs > intervalMs * 2) {
    return {
      dataFreshness: 'stale',
      staleReason: '最近窗口没有新 token，且距离上次后台刷新已超过两个刷新周期。'
    };
  }
  return {
    dataFreshness: 'fresh',
    staleReason: '最近窗口没有新 token；历史事件仍在 SQLite 中。'
  };
}

export function buildLiveGuardrails(snapshot: LiveSnapshotInput = {}, config: GuardrailOverrides = {}, pricingData: PricingData | null = null) {
  const guardrails = liveGuardrailConfig(config);
  const totals = snapshot.totals || {};
  const warnings = [];
  const context = liveAdviceContext(snapshot);
  const inputTokens = number(totals.inputTokens);
  const outputTokens = number(totals.outputTokens);
  const reasoningTokens = number(totals.reasoningTokens);
  const burnRate = number(totals.burnRateTokensPerHour);
  const cacheHitRate = Number(totals.cacheHitRate || 0);
  const responseTokens = outputTokens + reasoningTokens;
  const outputInputRatio = inputTokens ? responseTokens / inputTokens : 0;

  if (guardrails.tokenBudgetPerHour > 0 && burnRate > guardrails.tokenBudgetPerHour) {
    warnings.push({
      type: 'high-burn-rate',
      level: burnRate > guardrails.tokenBudgetPerHour * 1.5 ? 'high' : 'medium',
      message: '最近窗口 token burn rate 超过预算线',
      evidence: joinEvidence(`${formatInt(burnRate)} tokens/hour > ${formatInt(guardrails.tokenBudgetPerHour)} tokens/hour`, context.focusEvidence),
      action: context.focusAction || '暂停大上下文任务，拆成更小的验证步骤后再继续。'
    });
  }

  if (inputTokens >= guardrails.highInputTokens && cacheHitRate < guardrails.minCacheHitRate) {
    warnings.push({
      type: 'low-cache-hit',
      level: 'medium',
      message: 'Input tokens 高但 cache hit 偏低',
      evidence: joinEvidence(`input ${formatInt(inputTokens)} tokens，cache hit ${cacheHitRate.toFixed(1)}% < ${guardrails.minCacheHitRate}%`, context.focusEvidence),
      action: context.sessionCount > 1
        ? '先固定同一窗口的项目摘要和验收标准，跨窗口继续时只带差异，不重复喂完整上下文。'
        : '沉淀当前窗口的项目上下文摘要，避免每轮重复喂相同文件。'
    });
  }

  if (
    inputTokens >= guardrails.highInputTokens
    && cacheHitRate < HEALTHY_CACHE_HIT_RATE
    && outputInputRatio < guardrails.minOutputInputRatio
  ) {
    warnings.push({
      type: 'low-output-input-ratio',
      level: 'medium',
      message: '响应/输入比偏低，可能在读过多上下文',
      evidence: joinEvidence(`响应/输入 ${outputInputRatio.toFixed(2)} < ${guardrails.minOutputInputRatio}`, context.focusEvidence),
      action: context.sessionCount > 1
        ? '先选 token 最高的窗口收敛问题边界；其它窗口只保留结论、错误和验收标准。'
        : '只保留当前问题直接相关的文件、错误和验收标准。'
    });
  }

  const unpricedModels = (snapshot.byModel || [])
    .map(row => row.key)
    .filter(model => isUnpricedModel(model, pricingData));
  if (unpricedModels.length) {
    warnings.push({
      type: 'unpriced-model-active',
      level: 'low',
      message: '最近窗口存在未公开官方美元价模型',
      evidence: `${unpricedModels.slice(0, 3).join('、')} 不纳入官方价成本判断`,
      action: '用 token、产出状态和价值判断这些模型，不把 $0 当成免费。'
    });
  }

  for (const window of snapshot.budgetWindows || []) {
    if (window.status === 'exceeded') {
      warnings.push({
        type: 'budget-exceeded',
        level: 'high',
        message: `${window.label} 已超过自定义预算`,
        evidence: budgetEvidence(window),
        action: '暂停当前高消耗任务，先拆分上下文并复查是否仍需要继续。'
      });
    } else if (window.status === 'over-pace') {
      warnings.push({
        type: 'over-budget-pace',
        level: 'high',
        message: `${window.label} 按当前 burn rate 会超预算`,
        evidence: budgetEvidence(window),
        action: '降低模型层级或缩小输入范围，把大任务拆成验证步骤。'
      });
    } else if (window.status === 'near-limit') {
      warnings.push({
        type: 'near-budget-limit',
        level: 'medium',
        message: `${window.label} 接近自定义预算`,
        evidence: budgetEvidence(window),
        action: '优先做收尾和验证，暂缓新的大上下文探索。'
      });
    }
  }

  const focusAdvice = currentFocusAdvice(context);
  if (focusAdvice) warnings.push(focusAdvice);

  const modelAdvice = dominantModelAdvice(snapshot);
  if (modelAdvice) warnings.push(modelAdvice);

  const parallelAdvice = parallelSessionAdvice(context.parallelSessions);
  if (parallelAdvice) warnings.push(parallelAdvice);

  if (!warnings.length && inputTokens >= guardrails.highInputTokens && cacheHitRate >= HEALTHY_CACHE_HIT_RATE) {
    warnings.push({
      type: 'healthy-cache-reuse',
      level: 'low',
      message: '缓存复用正常，无需为省 token 重开窗口',
      evidence: `cache hit ${cacheHitRate.toFixed(1)}%，近期输入 ${formatInt(inputTokens)} tokens`,
      action: '继续复用当前上下文；只在项目、目标或验收标准改变时再新开窗口。'
    });
  }

  return warnings;
}

function dominantModelAdvice(snapshot: LiveSnapshotInput = {}) {
  const totalCost = number(snapshot.totals?.costUSD);
  if (!totalCost) return null;
  const top = (snapshot.byModel || [])
    .filter(row => isHeavyModel(row.key) && number(row.costUSD) > 0)
    .sort((left, right) => number(right.costUSD) - number(left.costUSD))[0];
  if (!top) return null;
  const share = number(top.costUSD) / totalCost;
  if (share < 0.6) return null;
  return {
    type: 'dominant-heavy-model-cost',
    level: 'medium',
    message: `${top.key} 集中承担近期官方价成本`,
    evidence: `$${number(top.costUSD).toFixed(2)} / $${totalCost.toFixed(2)}（${(share * 100).toFixed(1)}%）· ${formatInt(top.requests)} 个 token event`,
    action: '控制成本时，先检查这些 token event；低要求新任务再换模型。'
  };
}

function parallelSessionAdvice(sessions: InputRecord[] = []) {
  const ranked = sessions
    .filter(session => isHeavyModel(session.model) && projectLabel(session.projectPath))
    .slice()
    .sort((left, right) => number(right.latestActivityMs) - number(left.latestActivityMs));
  let first: InputRecord | null = null;
  let second: InputRecord | null = null;
  for (let index = 0; index < ranked.length && !first; index += 1) {
    const candidate = ranked[index];
    const match = ranked.slice(index + 1).find(other => (
      other.model === candidate.model
      && projectLabel(other.projectPath) !== projectLabel(candidate.projectPath)
      && Math.abs(number(candidate.latestActivityMs) - number(other.latestActivityMs)) <= PARALLEL_SESSION_WINDOW_MS
    ));
    if (match) {
      first = candidate;
      second = match;
    }
  }
  if (!first || !second) return null;
  const firstProject = projectLabel(first.projectPath) || shortSessionId(first.sessionId);
  const secondProject = projectLabel(second.projectPath) || shortSessionId(second.sessionId);
  return {
    type: 'parallel-heavy-contexts',
    level: 'low',
    message: `近 30 分钟内，${firstProject} 和 ${secondProject} 都在使用 ${first.model}`,
    evidence: `${shortSessionId(first.sessionId)} 近 60 分钟 ${formatInt(first.recentTokens)} tokens · ${shortSessionId(second.sessionId)} 近 60 分钟 ${formatInt(second.recentTokens)} tokens`,
    action: '如其中一个项目暂不继续输入，保持该窗口暂停即可；不必关闭或重开另一个正在使用的窗口。'
  };
}

function currentFocusAdvice(context) {
  const session = context.topSession;
  const model = String(session?.model || '').trim();
  const recentTokens = number(session?.recentTokens);
  if (!session?.sessionId || !model || model === 'unknown' || recentTokens <= 0) return null;

  const recentEvents = number(session.recentEvents);
  const evidence = [
    `近 60 分钟 ${formatInt(recentTokens)} tokens`,
    recentEvents ? `${formatInt(recentEvents)} 个 token event` : '',
    session.source ? `来源 ${session.source}` : '',
    `窗口 ${shortSessionId(session.sessionId)}`
  ].filter(Boolean).join(' · ');

  return {
    type: 'current-model-focus',
    level: 'low',
    message: `当前主窗口使用 ${model}`,
    evidence,
    action: modelFocusAction(model)
  };
}

function modelFocusAction(model) {
  const value = String(model || '').toLowerCase();
  if (value.includes('gpt-5.6-sol')) {
    return '整理或验证可改用 gpt-5.6-terra；复杂推理继续使用当前模型。';
  }
  if (value.includes('gpt-5.6-terra')) {
    return '短答或整理可改用 gpt-5.6-luna；复杂推理再切换 gpt-5.6-sol。';
  }
  if (value.includes('gpt-5.6-luna')) {
    return '跨文件推理、复杂设计或多轮定位时，再切换到更高能力模型。';
  }
  return '同一目标保持当前模型，任务变化再调整模型层级。';
}

function liveAdviceContext(snapshot: LiveSnapshotInput = {}) {
  const stored = snapshot.adviceContext?.topSession || null;
  const fallback = (snapshot.activeSessions || [])
    .slice()
    .sort((a, b) => number(b.totalTokens) - number(a.totalTokens))[0] || null;
  const topSession = stored || fallback;
  const sessionCount = Number(snapshot.adviceContext?.sessionCount) || (snapshot.activeSessions || []).length;
  const pieces = [];
  if (topSession?.sessionId && topSession.sessionId !== 'unknown-session') {
    pieces.push(`窗口 ${shortSessionId(topSession.sessionId)} ${formatInt(topSession.totalTokens)} tokens`);
  }
  if (topSession?.source && topSession.source !== 'unknown') {
    pieces.push(`来源 ${topSession.source}`);
  }
  if (topSession?.model && topSession.model !== 'unknown') {
    pieces.push(`模型 ${topSession.model}`);
  }
  const focusEvidence = pieces.length ? pieces.slice(0, 3).join(' · ') : '';
  const focusAction = topSession?.sessionId && topSession.sessionId !== 'unknown-session'
    ? `先处理窗口 ${shortSessionId(topSession.sessionId)}：拆分上下文、确认是否还需要继续当前任务。`
    : '';
  return {
    focusEvidence,
    focusAction,
    topSession,
    sessionCount,
    parallelSessions: Array.isArray(snapshot.adviceContext?.parallelSessions) ? snapshot.adviceContext.parallelSessions : []
  };
}

function adviceAccumulator(recentSessions: InputRecord[], nowMs: number) {
  const metadataBySession = new Map(recentSessions.map(session => [
    [session.device || '', session.source || '', session.sessionId || ''].join('::'),
    session
  ]));
  const sessions = new Map();
  const byId = new Map();
  let cachedKeys = 0;
  const add = (row, isEvent: boolean) => {
    const sessionId = String(row?.sessionId || '').trim();
    if (!sessionId || sessionId === 'unknown-session') return;
    // 同一会话可能由两台设备交替上报。两种归属都核对完整字段，共享原有的 100 项上限。
    const first = byId.get(sessionId);
    const other = first?.alternate;
    let current = first && first.device === row.device && first.source === row.source ? first.session
      : other && other.device === row.device && other.source === row.source ? other.session : null;
    if (!current) {
      const key = [row.device || '', row.source || '', sessionId].join('::');
      current = sessions.get(key);
      if (!current) {
        current = {
          sessionId,
          source: row.source || 'unknown',
          model: row.model || 'unknown',
          projectPath: metadataBySession.get(key)?.projectPath || null,
          totalTokens: 0,
          recentTokens: 0,
          recentEvents: 0,
          latestActivityMs: 0
        };
        sessions.set(key, current);
      }
      if (cachedKeys < 100 && !first?.alternate) {
        const entry = { device: row.device, source: row.source, session: current, alternate: null };
        if (first) first.alternate = entry;
        else byId.set(sessionId, entry);
        cachedKeys++;
      }
    }
    current.totalTokens += number(row.totalTokens);
    const activityMs = number(row.timestampMs ?? row.lastActivityMs);
    if (isEvent && activityMs >= nowMs - ADVICE_FOCUS_WINDOW_MS && activityMs <= nowMs) {
      current.recentTokens += number(row.totalTokens);
      current.recentEvents += 1;
    }
    if (activityMs >= current.latestActivityMs) {
      current.latestActivityMs = activityMs;
      current.source = row.source || current.source;
      current.model = row.model || current.model;
    }
  };
  const finish = (hasEventRows) => {
    const ranked = Array.from(sessions.values())
      .sort((a, b) => hasEventRows
        ? b.recentTokens - a.recentTokens || b.latestActivityMs - a.latestActivityMs || b.totalTokens - a.totalTokens
        : b.totalTokens - a.totalTokens || b.latestActivityMs - a.latestActivityMs);
    return {
      sessionCount: ranked.length,
      topSession: ranked[0] || null,
      parallelSessions: hasEventRows
        ? ranked.filter(session => (
          session.recentEvents > 0
          && session.latestActivityMs >= nowMs - PARALLEL_SESSION_WINDOW_MS
        ))
        : []
    };
  };
  return { add, finish };
}

function joinEvidence(primary, extra) {
  return extra ? `${primary} · ${extra}` : primary;
}

function shortSessionId(sessionId) {
  const text = String(sessionId || '').trim();
  return text.length > 18 ? `${text.slice(0, 8)}…${text.slice(-6)}` : text;
}

function projectLabel(projectPath) {
  const parts = String(projectPath || '').split(/[\\/]/).filter(Boolean);
  return parts.at(-1) || '';
}

export function buildBudgetWindows({ rows = [], budgetProfiles = [], nowMs = Date.now(), pricingData = null } = {}) {
  return budgetProfiles
    .filter(profile => profile && profile.enabled !== false)
    .map(profile => {
      const windowMinutes = positiveNumber(profile.windowMinutes, 300);
      const frame = budgetWindowFrame(profile, nowMs, windowMinutes);
      const source = String(profile.source || '').trim();
      const modelGroup = String(profile.modelGroup || profile.model_group || '').trim();
      const matching = rows.filter(row => {
        const timestampMs = row.timestampMs ?? row.lastActivityMs ?? 0;
        return timestampMs >= frame.startMs
          && timestampMs <= nowMs
          && (!source || budgetSourceMatches(row.source, source))
          && modelMatchesGroup(row.model, modelGroup, pricingData);
      });
      const totals = sumRows(matching);
      const firstMs = frame.windowType === 'fixed'
        ? frame.startMs
        : matching.length
        ? matching.reduce((earliest, row) => Math.min(earliest, row.timestampMs ?? row.lastActivityMs ?? nowMs), nowMs)
        : frame.startMs;
      const elapsedMinutes = Math.max(1, Math.min(windowMinutes, (nowMs - firstMs) / 60000 || windowMinutes));
      const burnRateTokensPerHour = Math.round((totals.totalTokens / elapsedMinutes) * 60);
      const projectedTokens = Math.round((totals.totalTokens / elapsedMinutes) * windowMinutes);
      const projectedCostUSD = (totals.costUSD / elapsedMinutes) * windowMinutes;
      const tokenBudget = number(profile.tokenBudget);
      const costBudgetUSD = number(profile.costBudgetUSD);
      const warningThreshold = threshold(profile.warningThreshold, 0.75);
      const hardThreshold = hardThresholdValue(profile.hardThreshold);
      const tokenShare = tokenBudget ? totals.totalTokens / tokenBudget : 0;
      const costShare = costBudgetUSD ? totals.costUSD / costBudgetUSD : 0;
      const projectedTokenShare = tokenBudget ? projectedTokens / tokenBudget : 0;
      const projectedCostShare = costBudgetUSD ? projectedCostUSD / costBudgetUSD : 0;
      const currentShare = Math.max(tokenShare, costShare);
      const projectedShare = Math.max(projectedTokenShare, projectedCostShare);
      const status = currentShare >= hardThreshold ? 'exceeded'
        : projectedShare >= hardThreshold ? 'over-pace'
          : currentShare >= warningThreshold ? 'near-limit'
            : 'ok';
      return {
        id: profile.id ?? null,
        source,
        modelGroup,
        label: profile.label || (source ? `${source} budget` : 'Token budget'),
        windowType: frame.windowType,
        windowMinutes,
        resetAnchor: profile.resetAnchor || null,
        warningThreshold,
        windowStart: new Date(frame.startMs).toISOString(),
        windowEnd: new Date(frame.endMs).toISOString(),
        resetInMinutes: frame.resetInMinutes,
        hardThreshold,
        totalTokens: totals.totalTokens,
        costUSD: totals.costUSD,
        burnRateTokensPerHour,
        projectedTokens,
        projectedCostUSD,
        tokenBudget,
        costBudgetUSD,
        tokenShare,
        costShare,
        projectedTokenShare,
        projectedCostShare,
        status
      };
    });
}

function budgetSourceMatches(source, budgetSource) {
  if (budgetSource === 'Codex') return /^Codex(?:$|\s|\()/i.test(String(source || ''));
  return source === budgetSource;
}

function budgetWindowFrame(profile, nowMs, windowMinutes) {
  const windowMs = windowMinutes * 60 * 1000;
  const windowType = profile.windowType === 'fixed' ? 'fixed' : 'rolling';
  if (windowType === 'fixed') {
    const anchorMs = new Date(profile.resetAnchor || 0).getTime();
    if (Number.isFinite(anchorMs) && anchorMs > 0) {
      const index = Math.floor((nowMs - anchorMs) / windowMs);
      const startMs = anchorMs + index * windowMs;
      const endMs = startMs + windowMs;
      return {
        windowType,
        startMs,
        endMs,
        resetInMinutes: Math.max(0, Math.ceil((endMs - nowMs) / 60000))
      };
    }
  }
  const startMs = nowMs - windowMs;
  return {
    windowType: 'rolling',
    startMs,
    endMs: nowMs,
    resetInMinutes: windowMinutes
  };
}

export function liveGuardrailConfig(overrides: GuardrailOverrides = {}) {
  return {
    tokenBudgetPerHour: positiveNumber(
      overrides.tokenBudgetPerHour,
      envPositive('TOKEN_WORK_LIVE_TOKEN_BUDGET_PER_HOUR', DEFAULT_TOKEN_BUDGET_PER_HOUR)
    ),
    minCacheHitRate: positiveNumber(
      overrides.minCacheHitRate,
      envPositive('TOKEN_WORK_LIVE_MIN_CACHE_HIT', DEFAULT_MIN_CACHE_HIT_RATE)
    ),
    minOutputInputRatio: positiveNumber(
      overrides.minOutputInputRatio,
      envPositive('TOKEN_WORK_LIVE_MIN_OUTPUT_INPUT_RATIO', DEFAULT_MIN_OUTPUT_INPUT_RATIO)
    ),
    highInputTokens: positiveNumber(overrides.highInputTokens, DEFAULT_HIGH_INPUT_TOKENS)
  };
}

function normalizeSession(session, pricingData) {
  const lastActivity = session.lastActivity || session.last_activity || null;
  const model = session.model || 'unknown';
  const inputTokens = number(session.inputTokens ?? session.input_tokens);
  const outputTokens = number(session.outputTokens ?? session.output_tokens);
  const cacheReadTokens = number(session.cacheReadTokens ?? session.cache_read_tokens)
    + number(session.cachedInputTokens ?? session.cached_input_tokens);
  const cacheCreationTokens = number(session.cacheCreationTokens ?? session.cache_creation_tokens);
  const reasoningTokens = number(session.reasoningOutputTokens ?? session.reasoningTokens ?? session.reasoning_output_tokens);
  const totalTokens = Math.max(
    number(session.totalTokens ?? session.total_tokens),
    inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens + reasoningTokens
  );
  const storedCostUSD = number(session.costUSD ?? session.cost_usd);
  const costUSD = storedCostUSD || calculateLiveCost(model, {
    input: inputTokens,
    output: outputTokens,
    cacheRead: cacheReadTokens,
    cacheWrite: cacheCreationTokens,
    reasoning: reasoningTokens
  }, totalTokens, providerFromSource(session.source), pricingData,
  lastActivity ? localDateFromTimestamp(lastActivity, null) : null);
  return {
    device: session.device || '',
    source: session.source || 'unknown',
    sessionId: session.sessionId || session.session_id || 'unknown-session',
    model,
    projectPath: session.projectPath || session.project_path || null,
    lastActivity,
    lastActivityMs: dateMs(lastActivity),
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    reasoningTokens,
    totalTokens,
    costUSD
  };
}

function calculateLiveCost(model, tokens, totalTokens, provider, pricingData, usageDate = null) {
  const hasBreakdown = Object.values(tokens).some(value => number(value) > 0);
  const effectiveTokens = hasBreakdown ? tokens : { input: totalTokens };
  return calculateOfficialCost(model, effectiveTokens, { provider, pricingData, usageDate }).totalUSD;
}

function normalizeEvent(event) {
  const timestamp = event.timestamp || event.createdAt || event.created_at || null;
  const inputTokens = number(event.inputTokens ?? event.input_tokens);
  const outputTokens = number(event.outputTokens ?? event.output_tokens);
  const cacheReadTokens = number(event.cacheReadTokens ?? event.cache_read_tokens);
  const cacheCreationTokens = number(event.cacheCreationTokens ?? event.cache_creation_tokens);
  const reasoningTokens = number(event.reasoningTokens ?? event.reasoning_tokens);
  const model = event.model || 'unknown';
  const costUSD = number(event.costUSD ?? event.cost_usd);
  return liveEvent(event.eventId || event.event_id, event.device, event.source, event.sessionId || event.session_id,
    timestamp, model, inputTokens, outputTokens, cacheReadTokens, cacheCreationTokens, reasoningTokens,
    event.toolCategory || event.tool_category, event.fileExtension || event.file_extension, costUSD);
}

function budgetEvidence(window) {
  const pieces = [];
  if (window.tokenBudget) {
    pieces.push(`${formatInt(window.totalTokens)} / ${formatInt(window.tokenBudget)} tokens`);
    pieces.push(`projected ${formatInt(window.projectedTokens)} tokens`);
  }
  if (window.costBudgetUSD) {
    pieces.push(`$${window.costUSD.toFixed(4)} / $${window.costBudgetUSD.toFixed(4)}`);
    pieces.push(`projected $${window.projectedCostUSD.toFixed(4)}`);
  }
  return pieces.join(' · ');
}

function sourceAccumulator() {
  const byKey = new Map();
  const add = row => {
    const key = row.source || 'unknown';
    let target = byKey.get(key);
    if (!target) {
      target = { key, sessions: new Set(), requests: 0, totalTokens: 0, costUSD: 0 };
      byKey.set(key, target);
    }
    target.sessions.add(row.sessionId);
    target.requests += 1;
    target.totalTokens += row.totalTokens;
    target.costUSD += row.costUSD;
  };
  const finish = () => {
    return [...byKey.values()]
      .map(row => ({
        key: row.key,
        sessions: row.sessions.size,
        requests: row.requests,
        totalTokens: row.totalTokens,
        costUSD: row.costUSD
      }))
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .slice(0, 10);
  };
  return { add, finish };
}

// 模型维度聚合:同一模型不同写法(点/横杠/API 名)按官方价条目归并,行键取组内按写法汇总 totalTokens 最大的原始写法
function modelAccumulator(pricingData) {
  const byGroup = new Map();
  // 每个原始拼写只解析一次，组内仍逐行累计，保持相同票数时的首次出现顺序。
  const bySpelling = new Map();
  const add = row => {
    let target = bySpelling.get(row.model);
    if (!target) {
      const group = resolveOfficialPricing(row.model, null, pricingData)?.model || row.model || 'unknown';
      target = byGroup.get(group);
      if (!target) {
        target = { group, keySums: new Map(), sessions: new Set(), requests: 0, totalTokens: 0, costUSD: 0 };
        byGroup.set(group, target);
      }
      bySpelling.set(row.model, target);
    }
    target.sessions.add(row.sessionId);
    target.requests += 1;
    target.totalTokens += row.totalTokens;
    target.costUSD += row.costUSD;
    const spelling = row.model || target.group;
    target.keySums.set(spelling, (target.keySums.get(spelling) || 0) + number(row.totalTokens));
  };
  const finish = () => {
    return [...byGroup.values()]
      .map(({ keySums, sessions, requests, totalTokens, costUSD }) => {
        let key = '';
        let max = -1;
        for (const [spelling, tokens] of keySums) {
          if (tokens > max) { max = tokens; key = spelling; }
        }
        return { key, sessions: sessions.size, requests, totalTokens, costUSD };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens)
      .slice(0, 10);
  };
  return { add, finish };
}

function pulseAccumulator(nowMs, windowMinutes) {
  const safeWindowMinutes = Math.max(1, Number(windowMinutes) || DEFAULT_WINDOW_MINUTES);
  const windowMs = safeWindowMinutes * 60 * 1000;
  const startMs = nowMs - windowMs;
  const chartBucketCount = safeWindowMinutes >= 1440 ? 24 : Math.max(6, Math.min(24, Math.ceil(safeWindowMinutes / 5)));
  const chartBucketMs = windowMs / chartBucketCount;
  const chartBuckets = Array.from({ length: chartBucketCount }, (_, index) => {
    const bucketStartMs = startMs + index * chartBucketMs;
    return {
      index,
      start: new Date(bucketStartMs).toISOString(),
      label: formatBucketLabel(bucketStartMs),
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      totalTokens: 0,
      costUSD: 0,
      requests: 0
    };
  });

  const activityBucketMinutes = safeWindowMinutes >= 1440 ? 15 : Math.max(1, Math.min(5, Math.ceil(safeWindowMinutes / 12)));
  const activityBucketMs = activityBucketMinutes * 60 * 1000;
  const activityBuckets = new Set();

  const add = row => {
    const timestampMs = row.timestampMs ?? row.lastActivityMs ?? 0;
    if (!timestampMs || timestampMs < startMs || timestampMs > nowMs) return;
    const chartIndex = Math.min(chartBucketCount - 1, Math.max(0, Math.floor((timestampMs - startMs) / chartBucketMs)));
    chartBuckets[chartIndex].inputTokens += number(row.inputTokens);
    chartBuckets[chartIndex].outputTokens += number(row.outputTokens);
    chartBuckets[chartIndex].cacheReadTokens += number(row.cacheReadTokens);
    chartBuckets[chartIndex].totalTokens += number(row.totalTokens);
    chartBuckets[chartIndex].costUSD += number(row.costUSD);
    chartBuckets[chartIndex].requests += 1;
    const activityIndex = Math.max(0, Math.floor((timestampMs - startMs) / activityBucketMs));
    activityBuckets.add(activityIndex);
  };
  const finish = (requestCount) => {
    const activeMinutes = Math.min(safeWindowMinutes, activityBuckets.size * activityBucketMinutes);
    const utilization = safeWindowMinutes ? activeMinutes / safeWindowMinutes : 0;

    return {
      windowMinutes: safeWindowMinutes,
      windowHours: safeWindowMinutes / 60,
      requestCount,
      timeline: chartBuckets,
      agent: {
        activeMinutes,
        activeHours: activeMinutes / 60,
        utilization,
        utilizationPercent: utilization * 100,
        bucketMinutes: activityBucketMinutes
      }
    };
  };
  return { add, finish };
}

function emptyTotals() {
  return {
    inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheCreationTokens: 0,
    reasoningTokens: 0, totalTokens: 0, costUSD: 0
  };
}

function addTotals(sum, row) {
  sum.inputTokens += row.inputTokens;
  sum.outputTokens += row.outputTokens;
  sum.cacheReadTokens += row.cacheReadTokens;
  sum.cacheCreationTokens += row.cacheCreationTokens;
  sum.reasoningTokens += row.reasoningTokens;
  sum.totalTokens += row.totalTokens;
  sum.costUSD += row.costUSD;
}

function sumRows(rows) {
  const sum = emptyTotals();
  for (const row of rows) addTotals(sum, row);
  return sum;
}

function stripRuntimeFields(row) {
  const { timestampMs, ...rest } = row;
  return rest;
}

function sanitizeCollectionState(state) {
  if (!state) return null;
  return {
    status: state.status || 'idle',
    message: state.message || null,
    startedAt: state.startedAt || null,
    finishedAt: state.finishedAt || null,
    exitCode: state.exitCode ?? null,
    summary: state.summary || null
  };
}

function dateMs(value) {
  const ms = typeof value === 'string' && value ? Date.parse(value) : new Date(value || 0).getTime();
  return Number.isFinite(ms) ? ms : 0;
}

function number(value) {
  const n = Number(value || 0);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function envPositive(name, fallback) {
  const value = Number(globalThis.process?.env?.[name]);
  return Number.isFinite(value) && value > 0 ? value : fallback;
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function threshold(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 && number <= 1 ? number : fallback;
}

function hardThresholdValue(value) {
  const number = Number(value);
  return Number.isFinite(number) && number >= 0.5 && number <= 2 ? number : 1;
}

function isUnpricedModel(model, pricingData) {
  const value = String(model || '').trim();
  if (!value || value === 'unknown') return false;
  const pricing = resolveOfficialPricing(value, null, pricingData);
  return !pricing || !pricing.priced;
}

function isHeavyModel(model) {
  const value = String(model || '').toLowerCase();
  return value.includes('mythos') || value.includes('fable') || value.includes('opus') || /(?:^|[/:\s])gpt-6-astra(?:$|[-:])/.test(value) || value.includes('gpt-6-sol') || /gpt-6[.-]1-sol/.test(value) || value.includes('gpt-5.6-sol') || value.includes('gpt-5.5') || value.includes('gemini-2.5-pro-long-context');
}

function isLightModel(model) {
  const value = String(model || '').toLowerCase();
  return value.includes('haiku')
    || value.includes('flash')
    || value.includes('spark')
    || value.includes('gpt-5.6-luna')
    || value.includes('gpt-6-luna')
    || value.includes('deepseek')
    || value.includes('mimo')
    || value.includes('gemini-2.5-flash')
    || /kimi-k2[.-]5/.test(value);
}

function isMidModel(model) {
  const value = String(model || '').toLowerCase();
  return value.includes('sonnet')
    || value.includes('grok-4.5')
    || value.includes('grok-4-5')
    || value.includes('gpt-5.3')
    || value.includes('gpt-5.6-terra')
    || /gpt-6[.-]1-terra/.test(value)
    || value.includes('codex')
    || value.includes('gemini-2.5-pro')
    || /kimi-k2[.-][67]/.test(value)
    || /kimi-k3[.-]1/.test(value);
}

function modelMatchesGroup(model, modelGroup, pricingData) {
  const group = String(modelGroup || '').trim().toLowerCase();
  if (!group || group === 'all') return true;
  if (group === 'heavy') return isHeavyModel(model);
  if (group === 'light') return isLightModel(model);
  if (group === 'mid' || group === 'medium') return isMidModel(model) && !isHeavyModel(model);
  if (group === 'priced') return !isUnpricedModel(model, pricingData);
  if (group === 'unpriced') return isUnpricedModel(model, pricingData);
  return String(model || '').toLowerCase().includes(group);
}

function formatInt(value) {
  const count = Math.round(Number(value || 0));
  // 常规用量只需每三位加逗号，避免首个实时请求初始化区域格式器。
  if (!Number.isSafeInteger(count) || count < 0 || Object.is(count, -0)) return count.toLocaleString('en-US');
  const digits = String(count);
  let end = digits.length;
  let suffix = '';
  while (end > 3) {
    suffix = ',' + digits.slice(end - 3, end) + suffix;
    end -= 3;
  }
  return digits.slice(0, end) + suffix;
}

let bucketLabelFormatter: Intl.DateTimeFormat | undefined;

function formatBucketLabel(ms) {
  const date = new Date(ms);
  if (Number.isNaN(date.getTime())) return '';
  if (ms >= standardTimeStart) {
    const hour = (date.getUTCHours() + 8) % 24;
    return String(hour).padStart(2, '0') + ':' + String(date.getUTCMinutes()).padStart(2, '0');
  }
  bucketLabelFormatter ??= new Intl.DateTimeFormat('zh-CN', {
    timeZone: 'Asia/Shanghai', hour: '2-digit', minute: '2-digit', hour12: false
  });
  return bucketLabelFormatter.format(date);
}

export function prepareLiveEvents(events: Iterable<InputRecord>) {
  const rows: ReturnType<typeof normalizeEvent>[] = [];
  for (const event of events) {
    const row = normalizeEvent(event);
    if (row.model !== '<synthetic>' || row.totalTokens > 0) rows.push(row);
  }
  return rows;
}

// 复用本批行对象。只有本次新读取的数据才在读事务结束后补齐时间和成本。
export function priceLiveEvents(rows: ReturnType<typeof prepareLiveEvents>, pricingData: PricingData | null) {
  const price = livePricer(pricingData);
  for (const row of rows) price(row);
  return rows;
}

function livePricer(pricingData: PricingData | null) {
  // 时间相邻的事件往往同源同模型。只保留本次同步计价最近两种报价，跨日重新解析。
  let previous: { model: string; source: string; date: string | null; price: ReturnType<typeof resolveOfficialPricing> } | undefined;
  let alternate: typeof previous;
  let lastTimestamp: string | undefined;
  let lastMs = 0;
  return (row: LiveRows[number], parsed = false) => {
    if (!parsed && (typeof row.timestamp !== 'string' || row.timestamp !== lastTimestamp)) {
      lastTimestamp = typeof row.timestamp === 'string' ? row.timestamp : undefined;
      lastMs = dateMs(row.timestamp);
    }
    if (!parsed) row.timestampMs = lastMs;
    if (row.costUSD) return;
    // 现代毫秒时间戳可以直接复用，早期时间、秒值和非法输入仍按原规则转换。
    const time = row.timestampMs > 1e12 ? row.timestampMs : row.timestamp;
    const date = localDateFromTimestamp(time, null);
    if (!previous || row.model !== previous.model || row.source !== previous.source || date !== previous.date) {
      // 两个模型交错时复用上次切换前的报价，仍逐行计算费用。
      const match = alternate && row.model === alternate.model && row.source === alternate.source && date === alternate.date;
      const next = match ? alternate : {
        model: row.model, source: row.source, date,
        price: resolveOfficialPricing(row.model, providerFromSource(row.source), pricingData, date)
      };
      alternate = previous;
      previous = next;
    }
    row.costUSD = calculateResolvedCost(previous.price, {
      input: row.inputTokens,
      output: row.outputTokens,
      cacheRead: row.cacheReadTokens,
      cacheWrite: row.cacheCreationTokens,
      reasoning: row.reasoningTokens
    });
  };
}

export function normalizeLiveEvents(events: Iterable<InputRecord>, pricingData: PricingData | null) {
  return priceLiveEvents(prepareLiveEvents(events), pricingData);
}


// 两种输入共用同一字段顺序，热路径直接读取 SQLite 列，避免创建一份中间对象。
function liveEvent(eventId, device, source, sessionId, timestamp, model, inputTokens, outputTokens,
  cacheReadTokens, cacheCreationTokens, reasoningTokens, toolCategory, fileExtension, costUSD) {
  return {
    eventId: eventId || null,
    device: device || '',
    source: source || 'unknown',
    sessionId: sessionId || 'unknown-session',
    timestamp,
    timestampMs: 0,
    model,
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheCreationTokens,
    reasoningTokens,
    totalTokens: inputTokens + outputTokens + cacheReadTokens + cacheCreationTokens + reasoningTokens,
    costUSD,
    toolCategory: toolCategory || null,
    fileExtension: fileExtension || null
  };
}

export type LiveRows = ReturnType<typeof liveEvent>[];

export function appendLiveEvent(rows: LiveRows, id, device, source, session, time, model,
  input, output, read, write, reasoning, tool, extension) {
  const row = liveEvent(id, device, source, session, time || null, model || 'unknown',
    number(input), number(output), number(read), number(write), number(reasoning), tool, extension, 0);
  if (row.model === '<synthetic>' && !row.totalTokens) return;
  // SQLite 每行返回独立字符串。相邻记录的相同字段只保留前一份，减少跨页存活量。
  const prev = rows[rows.length - 1];
  if (prev) {
    if (row.device === prev.device) row.device = prev.device;
    if (row.source === prev.source) row.source = prev.source;
    if (row.sessionId === prev.sessionId) row.sessionId = prev.sessionId;
    if (row.model === prev.model) row.model = prev.model;
    if (row.timestamp === prev.timestamp) row.timestamp = prev.timestamp;
  }
  rows.push(row);
}

export function prepareLiveColumns(columns: Iterable<unknown>, rows: ReturnType<typeof liveEvent>[] = []) {
  for (const values of columns) {
    if (!Array.isArray(values)) throw new Error('实时事件列格式异常');
    const [id, device, source, session, time, model, input, output, read, write, reasoning, tool, extension] = values;
    appendLiveEvent(rows, id, device, source, session, time, model, input, output, read, write, reasoning, tool, extension);
  }
  return rows;
}

// 大窗口只保留前 25 条明细，其余指标按行存储，保留原行序和浮点计价顺序。
// 仅接收规范 UTC 毫秒时间。命中时所有行都已发生，缩短窗口只能从尾部移除。
export function compactLiveWindow(rows: LiveRows, prefix?: {
  length: number;
  oldest: number;
  visit: (since: number, add: (row: LiveRows[number]) => void) => number;
}) {
  const size = (prefix?.length ?? 0) + rows.length;
  const tail = size - 25;
  // 短窗沿用双精度。长窗按首行时间存毫秒差，五项用量必须能无损写入无符号整数。
  const narrow = size > 32_768;
  if (size <= 10_000 || tail * (narrow ? 36 : 64) > 2 * 1024 * 1024) return null;
  const recent: LiveRows = prefix ? [] : rows.slice(0, 25);
  // 前缀明细已在首次构建时验证。新窗口先限制字段长度，再分配数值数组。
  let detailSize = 0;
  for (const row of recent) {
    for (const value of Object.values(row)) {
      if (value != null && typeof value !== 'string' && typeof value !== 'number') return null;
      if (typeof value === 'string') detailSize += value.length;
    }
    if (detailSize > 32_768) return null;
  }
  // 字符串字典与数值列均有硬上限，不持有原始整行或文件。
  const dictionary: string[] = [];
  const ids = new Map<string, number>();
  const labels = narrow ? new Uint8Array(tail * 4) : new Uint16Array(tail * 4);
  const values = narrow ? new Uint32Array(tail * 6) : new Float64Array(tail * 6);
  const costs = new Float64Array(tail);
  let characters = 0;
  const intern = (text: string) => {
    const known = ids.get(text);
    if (known !== undefined) return known;
    characters += text.length;
    const id = dictionary.length;
    dictionary.push(text);
    ids.set(text, id);
    return id;
  };
  let index = 0;
  let origin = narrow && !prefix ? recent[0].timestampMs : 0;
  const append = (r: LiveRows[number]) => {
    const k = index * 4;
    labels[k] = intern(r.device);
    labels[k + 1] = intern(r.source);
    labels[k + 2] = intern(r.sessionId);
    labels[k + 3] = intern(r.model);
    if (characters > 65_536 || dictionary.length > (narrow ? 256 : 1024)) return false;
    const p = index * 6;
    values[p] = narrow ? origin - r.timestampMs : r.timestampMs;
    values[p + 1] = r.inputTokens;
    values[p + 2] = r.outputTokens;
    values[p + 3] = r.cacheReadTokens;
    values[p + 4] = r.cacheCreationTokens;
    values[p + 5] = r.reasoningTokens;
    costs[index++] = r.costUSD;
    return !narrow || (origin - values[p] === r.timestampMs
      && values[p + 1] === r.inputTokens && values[p + 2] === r.outputTokens
      && values[p + 3] === r.cacheReadTokens && values[p + 4] === r.cacheCreationTokens
      && values[p + 5] === r.reasoningTokens);
  };
  // 扩窗只复制已校验前缀的数值，绝不保留 visit 的临时尾行。
  if (prefix) {
    let valid = true;
    prefix.visit(prefix.oldest, row => {
      if (recent.length < 25) {
        recent.push(row);
        if (narrow && recent.length === 1) origin = row.timestampMs;
      } else if (valid) valid = append(row);
    });
    if (!valid || recent.length !== 25 || index !== prefix.length - 25) return null;
  }
  let last = prefix?.oldest ?? Infinity;
  for (let i = 0; i < rows.length; i++) {
    const r = rows[i];
    if ((!i || r.timestamp !== rows[i - 1].timestamp || r.timestampMs !== last)
      && (!Number.isFinite(r.timestampMs) || r.timestamp?.length !== 24
        || new Date(r.timestampMs).toISOString() !== r.timestamp || r.timestampMs > last)) return null;
    last = r.timestampMs;
    if (!prefix && i < recent.length) continue;
    if (typeof r.device !== 'string' || typeof r.source !== 'string'
      || typeof r.sessionId !== 'string' || typeof r.model !== 'string' || !append(r)) return null;
  }
  const time = (p: number) => narrow ? origin - values[p] : values[p];
  return {
    length: size,
    oldest: last,
    latest: recent[0].timestampMs,
    // 其他表提交也会改变 data_version。只在当前快照逐行验证后复用旧价格和数值列。
    // 更早的尾部只有落在新查询下界之外才允许省略。前 25 行必须连同明细完全相同。
    matches(current: LiveRows, since: number, hydrate = true) {
      if (current.length < recent.length || current.length > tail + recent.length) return false;
      const end = (current.length - recent.length) * 6;
      if (end < values.length && time(end) >= since) return false;
      for (let i = 0; i < recent.length; i++) {
        const a = recent[i], b = current[i];
        if (a.eventId !== b.eventId || a.device !== b.device || a.source !== b.source ||
          a.sessionId !== b.sessionId || a.timestamp !== b.timestamp || a.model !== b.model ||
          a.inputTokens !== b.inputTokens || a.outputTokens !== b.outputTokens ||
          a.cacheReadTokens !== b.cacheReadTokens || a.cacheCreationTokens !== b.cacheCreationTokens ||
          a.reasoningTokens !== b.reasoningTokens || a.toolCategory !== b.toolCategory ||
          a.fileExtension !== b.fileExtension) return false;
      }
      let lastMs = NaN, lastTime = '';
      for (let i = recent.length, p = 0, k = 0; i < current.length; i++, p += 6, k += 4) {
        const r = current[i];
        const ms = time(p);
        if (ms !== lastMs) {
          lastMs = ms;
          lastTime = new Date(lastMs).toISOString();
        }
        if (r.timestamp !== lastTime || r.device !== dictionary[labels[k]] ||
          r.source !== dictionary[labels[k + 1]] || r.sessionId !== dictionary[labels[k + 2]] ||
          r.model !== dictionary[labels[k + 3]] || r.inputTokens !== values[p + 1] ||
          r.outputTokens !== values[p + 2] || r.cacheReadTokens !== values[p + 3] ||
          r.cacheCreationTokens !== values[p + 4] || r.reasoningTokens !== values[p + 5]) return false;
      }
      if (!hydrate) return true;
      for (let i = 0; i < recent.length; i++) current[i] = recent[i];
      for (let i = recent.length, p = 0; i < current.length; i++, p += 6) {
        current[i].timestampMs = time(p);
        current[i].costUSD = costs[i - recent.length];
      }
      return true;
    },
    visit(since: number, add: (row: LiveRows[number]) => void) {
      let count = 0;
      for (const row of recent) {
        if (row.timestampMs < since) return count;
        add(row);
        count++;
      }
      const row = liveEvent(null, '', '', '', null, '', 0, 0, 0, 0, 0, null, null, 0);
      for (let p = 0, k = 0; p < values.length; p += 6, k += 4) {
        row.timestampMs = time(p);
        if (row.timestampMs < since) break;
        row.device = dictionary[labels[k]];
        row.source = dictionary[labels[k + 1]];
        row.sessionId = dictionary[labels[k + 2]];
        row.model = dictionary[labels[k + 3]];
        row.inputTokens = values[p + 1];
        row.outputTokens = values[p + 2];
        row.cacheReadTokens = values[p + 3];
        row.cacheCreationTokens = values[p + 4];
        row.reasoningTokens = values[p + 5];
        row.totalTokens = row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheCreationTokens + row.reasoningTokens;
        row.costUSD = costs[p / 6];
        add(row);
        count++;
      }
      return count;
    },
    read(since: number) {
      const events: LiveRows = [];
      this.visit(since, row => events.push({ ...row }));
      return events;
    }
  };
}

// 前 25 行保留明细。尾行包含双精度成本和 7 个或 6 个 32 位整数。
const columnBytes = 2 * 1024 * 1024;
export const liveRowLimit = 25 + Math.floor(columnBytes / 36);
export const packedLiveRowLimit = 25 + Math.floor(columnBytes / 32);

export function liveColumns(pricingData: PricingData | null, packed = false) {
  const stride = packed ? 6 : 7;
  const capacityLimit = (packed ? packedLiveRowLimit : liveRowLimit) - 25;
  // 仅在常规列放不下时合并输出和推理。首读与局部更正共用无损校验。
  function storeUsage(data: Uint32Array, p: number, row: LiveRows[number]) {
    data[p + 2] = row.inputTokens;
    data[p + 4] = row.cacheReadTokens;
    data[p + 5] = row.cacheCreationTokens;
    if (data[p + 2] !== row.inputTokens || data[p + 4] !== row.cacheReadTokens ||
        data[p + 5] !== row.cacheCreationTokens) return false;
    if (packed) {
      if ((row.outputTokens & 0xffff) !== row.outputTokens || (row.reasoningTokens & 0xffff) !== row.reasoningTokens) return false;
      data[p + 3] = row.outputTokens | (row.reasoningTokens << 16);
      return true;
    }
    data[p + 3] = row.outputTokens;
    data[p + 6] = row.reasoningTokens;
    return data[p + 3] === row.outputTokens && data[p + 6] === row.reasoningTokens;
  }

  const price = livePricer(pricingData);
  let day = '', midnight = 0;
  let priorDevice = '', priorSource = '', priorSession = '', priorModel = '', code = 0;
  const scratch = liveEvent(null, '', '', '', null, '', 0, 0, 0, 0, 0, null, null, 0);
  const recent: LiveRows = [];
  const blockSize = 2048;
  const blocks: { data: Uint32Array; costs: Float64Array }[] = [];
  const names: string[] = [], sessions: string[] = [];
  const ids = new Map<string, number>(), sessionIds = new Map<string, number>();
  let characters = 0, count = 0, latest = 0, oldest = Infinity, previous = '';
  const intern = (value: string, table = names, map = ids) => {
    const known = map.get(value);
    if (known !== undefined) return known;
    characters += value.length;
    const id = table.length;
    table.push(value);
    map.set(value, id);
    return id;
  };
  // 发布后分段只读。单页更正最多复制两个块，不影响仍在使用旧快照的请求。
  type Window = NonNullable<ReturnType<typeof compactLiveWindow>>;
  function publish(segments: typeof blocks): Window & {
    revise: (from: number, through: number, rows: LiveRows) => Window | null;
  } {
    function revise(from: number, through: number, rows: LiveRows) {
      if (segments !== blocks || recent.length !== 25 || through >= recent[24].timestampMs || !rows.length) return null;
      let low = 0, high = count;
      const at = (n: number) => latest - segments[Math.floor(n / blockSize)].data[n % blockSize * stride];
      while (low < high) {
        const mid = (low + high) >>> 1;
        if (at(mid) > through) low = mid + 1;
        else high = mid;
      }
      const end = low + rows.length;
      if (end > count || (end < count && at(end) >= from)) return null;
      const next = segments.slice();
      for (let n = low; n < end; n++) {
        const row = rows[n - low];
        if (row.timestampMs !== at(n)) return null;
        const block = Math.floor(n / blockSize), i = n % blockSize, p = i * stride;
        if (next[block] === segments[block]) {
          next[block] = { data: segments[block].data.slice(), costs: segments[block].costs.slice() };
        }
        const { data, costs } = next[block];
        const code = data[p + 1];
        if (row.device !== names[code & 127] || row.source !== names[(code >>> 7) & 127]
          || row.model !== names[(code >>> 14) & 127] || row.sessionId !== sessions[code >>> 21]) return null;
        if (!storeUsage(data, p, row)) return null;
        costs[i] = row.costUSD;
      }
      return publish(next);
    }
    const window = {
      revise,
      get length() { return count + recent.length; },
      get latest() { return latest; },
      get oldest() { return oldest; },
      // 只接受已核实的局部修正，不能用短查询证明旧尾部仍然有效。
      matches() { return false; },
      visit(since: number, add: (row: LiveRows[number]) => void) {
        let seen = 0;
        for (const row of recent) {
          if (row.timestampMs < since) return seen;
          add(row);
          seen++;
        }
        const row = liveEvent(null, '', '', '', null, '', 0, 0, 0, 0, 0, null, null, 0);
        for (const { data, costs } of segments) {
          for (let i = 0, p = 0; i < costs.length && seen < count + 25; i++, p += stride) {
            row.timestampMs = latest - data[p];
            if (row.timestampMs < since) return seen;
            const code = data[p + 1];
            row.device = names[code & 127];
            row.source = names[(code >>> 7) & 127];
            row.model = names[(code >>> 14) & 127];
            row.sessionId = sessions[code >>> 21];
            row.inputTokens = data[p + 2];
            row.outputTokens = packed ? data[p + 3] & 0xffff : data[p + 3];
            row.cacheReadTokens = data[p + 4];
            row.cacheCreationTokens = data[p + 5];
            row.reasoningTokens = packed ? data[p + 3] >>> 16 : data[p + 6];
            row.totalTokens = row.inputTokens + row.outputTokens + row.cacheReadTokens + row.cacheCreationTokens + row.reasoningTokens;
            row.costUSD = costs[i];
            add(row);
            seen++;
          }
        }
        return seen;
      },
      read(since: number) {
        const rows: LiveRows = [];
        this.visit(since, row => rows.push({ ...row }));
        return rows;
      }
    };
    return window;
  }
  const window = publish(blocks);
  return {
    window,
    get latest() { return latest; },
    get detailReady() { return recent.length === 25; },
    failed: false,
    push(id, device, source, session, time, model, input, output, read, write, reasoning, tool, extension) {
      if (this.failed) return;
      const row = recent.length < 25
        ? liveEvent(id, device, source, session, time, model || 'unknown',
          number(input), number(output), number(read), number(write), number(reasoning), tool, extension, 0)
        : scratch;
      if (row === scratch) {
        row.device = device || '';
        row.source = source || 'unknown';
        row.sessionId = session || 'unknown-session';
        row.timestamp = time;
        row.model = model || 'unknown';
        row.inputTokens = number(input);
        row.outputTokens = number(output);
        row.cacheReadTokens = number(read);
        row.cacheCreationTokens = number(write);
        row.reasoningTokens = number(reasoning);
        row.costUSD = 0;
      }
      if (row.model === '<synthetic>' && !(row.inputTokens + row.outputTokens + row.cacheReadTokens
        + row.cacheCreationTokens + row.reasoningTokens)) return;
      this.append(row);
    },
    append(row: LiveRows[number]) {
      if (this.failed) return;
      const time = row.timestamp;
      if (!time || time !== previous) {
        // 日界只转换一次。非标准格式、闰秒、24 时和溢出日期交给完整路径。
        if (typeof time !== 'string' || time.length !== 24 ||
          !/^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d\.\d{3}Z$/.test(time)) {
          this.failed = true;
          return;
        }
        if (!day || !time.startsWith(day)) {
          day = time.slice(0, 10);
          midnight = Date.parse(day);
          if (!Number.isFinite(midnight) || !new Date(midnight).toISOString().startsWith(day)) {
            this.failed = true;
            return;
          }
        }
        // 两位和三位十进制字符分别减去 48 × 11 和 48 × 111。
        const ms = midnight + ((time.charCodeAt(11) * 10 + time.charCodeAt(12) - 528) * 3600
          + (time.charCodeAt(14) * 10 + time.charCodeAt(15) - 528) * 60
          + time.charCodeAt(17) * 10 + time.charCodeAt(18) - 528) * 1000
          + time.charCodeAt(20) * 100 + time.charCodeAt(21) * 10 + time.charCodeAt(22) - 5328;
        if (ms > oldest) {
          this.failed = true;
          return;
        }
        oldest = ms;
        previous = time;
      }
      row.timestampMs = oldest;
      price(row, true);
      if (recent.length < 25) {
        if (!recent.length) latest = oldest;
        for (const field of Object.values(row)) {
          if (typeof field === 'string') characters += field.length;
          else if (field != null && typeof field !== 'number') this.failed = true;
        }
        if (characters > 32768) this.failed = true;
        recent.push(row);
        return;
      }
      if (count >= capacityLimit || typeof row.device !== 'string' || typeof row.source !== 'string'
        || typeof row.model !== 'string' || typeof row.sessionId !== 'string') {
        this.failed = true;
        return;
      }
      const index = count % blockSize;
      if (!index) {
        const capacity = Math.min(blockSize, capacityLimit - count);
        blocks.push({ data: new Uint32Array(capacity * stride), costs: new Float64Array(capacity) });
      }
      const { data, costs } = blocks[blocks.length - 1];
      const p = index * stride;
      data[p] = latest - oldest;
      if (row.device !== priorDevice || row.source !== priorSource ||
        row.sessionId !== priorSession || row.model !== priorModel) {
        code = intern(priorDevice = row.device) | (intern(priorSource = row.source) << 7)
          | (intern(priorModel = row.model) << 14) | (intern(priorSession = row.sessionId, sessions, sessionIds) << 21);
      }
      // 设备、来源、模型各占 7 位，会话占高 11 位。超限的页不会发布。
      data[p + 1] = code;
      costs[index] = row.costUSD;
      this.failed = characters > 65536 || names.length > 128 || sessions.length > 2048 ||
        latest - data[p] !== oldest || !storeUsage(data, p, row);
      count++;
    }
  };
}

export function prepareLiveSessions(sessions: InputRecord[], pricingData: PricingData | null) {
  return sessions.map(session => normalizeSession(session, pricingData))
    .filter(row => row.model !== '<synthetic>' || row.totalTokens > 0);
}


// 前缀已保留完整明细。尾页不保存行对象，预算请求仍需完整事件列表。
export function liveTail(input: BuildLiveSnapshotInput) {
  const snapshot = beginLiveSnapshot(input);
  const price = livePricer(input.pricingData ?? null);
  return {
    detailReady: true,
    finish: snapshot.finish,
    push(_id, device, source, session, time, model, tokens, output, read, write, reasoning) {
      const row = liveEvent(null, device, source, session, time || null, model || 'unknown',
        number(tokens), number(output), number(read), number(write), number(reasoning), null, null, 0);
      if (row.model === '<synthetic>' && !row.totalTokens) return;
      price(row);
      snapshot.addEvent(row);
    }
  };
}
