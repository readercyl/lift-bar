// Pure calculation and formatting helpers for QC Quota Capsule.
// Works both as an ES module (Node tests) and embedded as a browser factory.

export function createMetrics() {
  function modelKey(value) {
    if (typeof value !== 'string') return '';
    return value
      .replace(/\s*·\s*\d+\s*[km]\b.*$/i, '')
      .split(' · ')
      .at(-1)
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
      .replace(/(?: (?:extra high|x high|xhigh|extra|minimal|low|medium|high|max|thinking|tiered|none))+$/, '')
      .replace(/^gemini (?=\d)/, '')
      .trim();
  }

  function nonNegativeInt(value) {
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
      const n = Number(value.trim());
      return Number.isSafeInteger(n) && n >= 0 ? n : 0;
    }
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }

  function optionalNonNegativeInt(value) {
    if (value == null || value === '') return null;
    if (typeof value === 'string' && /^\d+$/.test(value.trim())) {
      const n = Number(value.trim());
      return Number.isSafeInteger(n) && n >= 0 ? n : null;
    }
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }

  function parseDurationSeconds(value) {
    if (typeof value === 'number') {
      return Number.isFinite(value) && value >= 0 ? value : null;
    }
    if (typeof value !== 'string') return null;
    const trimmed = value.trim();
    const msMatch = /^(\d+(?:\.\d+)?)ms$/i.exec(trimmed);
    if (msMatch) {
      const s = Number(msMatch[1]) / 1000;
      return Number.isFinite(s) && s >= 0 ? s : null;
    }
    const secMatch = /^(\d+(?:\.\d+)?)s$/i.exec(trimmed);
    if (secMatch) {
      const s = Number(secMatch[1]);
      return Number.isFinite(s) && s >= 0 ? s : null;
    }
    return null;
  }

  function modelConfigs(status) {
    return status?.userStatus?.cascadeModelConfigData?.clientModelConfigs ??
      status?.cascadeModelConfigData?.clientModelConfigs ??
      [];
  }

  function configNames(config) {
    return [
      config?.label,
      config?.modelDisplayName,
      config?.modelId,
      config?.model,
      config?.modelOrAlias?.model,
      config?.modelOrAlias?.alias,
    ].map(modelKey).filter(Boolean);
  }

  function aliases(label, status) {
    const key = modelKey(label);
    const configs = modelConfigs(status);
    const matching = key ? configs.filter(cfg => configNames(cfg).includes(key)) : [];
    return new Set([key, ...matching.flatMap(configNames)].filter(Boolean));
  }

  function modelFamily(value) {
    const key = modelKey(value);
    if (!key) return null;
    if (/^(3p|claude|gpt)( |$)/.test(key)) return '3p';
    if (/^(?:gemini )?(?:\d+(?: \d+)* )?carbon( |$)/.test(key)) return 'carbon';
    if (/^gemini( |$)|^\d+(?: \d+)* (?:neon|helium|argon|hydrogen|flash|pro|ultra)( |$)/.test(key)) {
      return 'gemini';
    }
    if (/^(?:neon|helium|argon|hydrogen)( |$)/.test(key)) return 'gemini';
    return null;
  }

  function isRetiredArgonBucket(id) {
    const raw = String(id ?? '').trim().toLowerCase();
    return raw === 'argon:weekly' ||
      raw === 'argon:5h' ||
      (raw.startsWith('gemini-argon-') && (raw.endsWith('-weekly') || raw.endsWith('-5h')));
  }

  function isSharedGeminiBucket(id) {
    const raw = String(id ?? '').trim().toLowerCase();
    return raw === 'gemini-5h' || raw === 'gemini:5h' || raw === 'gemini-weekly' || raw === 'gemini:weekly';
  }

  function isRetiredArgonGroup(group) {
    const buckets = group?.buckets ?? [];
    return buckets.length > 0 && buckets.every(b => isRetiredArgonBucket(b.bucketId));
  }

  function normalizeQuotaLabel(label) {
    if (typeof label !== 'string') return '';
    const base = label.trim().split(' · ')[0];
    const planner = /^Orchestrator\s+(.+)$/i.exec(base)?.[1];
    if (!planner) return label;
    if (planner.startsWith('(')) return base;
    return /^(?:Default \(Gemini Pro\)|The Orchestrator's own planner)$/i.test(planner)
      ? 'Orchestrator'
      : planner;
  }

  function individualQuotaWindows(status, selected) {
    const candidates = modelConfigs(status).filter(cfg =>
      configNames(cfg).some(name => selected.has(name)),
    );
    const own = candidates[0]?.quotaInfo;
    if (
      !own ||
      !Number.isFinite(own.remainingFraction) ||
      own.remainingFraction < 0 ||
      own.remainingFraction > 1
    ) {
      return [];
    }
    const allMatch = candidates.every(({ quotaInfo }) =>
      quotaInfo?.remainingFraction === own.remainingFraction &&
      quotaInfo?.resetTime === own.resetTime,
    );
    if (!allMatch) return [];
    return [{
      period: 'quota',
      percent: Math.round(own.remainingFraction * 100),
      reset: own.resetTime ?? null,
    }];
  }

  function groupIdentities(group) {
    const descMatch = /^\s*Models within this group:\s*(.+)$/i.exec(group?.description ?? '');
    const fromDesc = descMatch ? descMatch[1].split(',') : [];
    return [...(group?.modelIds ?? []), ...fromDesc].map(modelKey).filter(Boolean);
  }

  function quotaWindows(summary, status, label) {
    const groups = summary?.response?.groups ?? summary?.groups ?? [];
    const normalizedLabel = normalizeQuotaLabel(label);
    const standalone = /^orchestrator (neon|carbon|argon|helium)$/.exec(modelKey(normalizedLabel))?.[1];
    let selected = aliases(normalizedLabel, status);
    if (standalone) selected.add(modelKey(`gemini-pro-orchestrator-${standalone}`));

    const activeGroups = groups.filter(g => !isRetiredArgonGroup(g));
    const groupsFor = names => activeGroups.filter(g => groupIdentities(g).some(id => names.has(id)));
    let explicit = groupsFor(selected);

    if (standalone && !explicit.length) {
      const own = individualQuotaWindows(status, selected);
      if (own.length) return own;
      selected = aliases(`Gemini 4 ${standalone}`, status);
      explicit = groupsFor(selected);
    }

    const family = [...selected].map(modelFamily).find(Boolean);
    const inferred = activeGroups.filter(g =>
      family &&
      !groupIdentities(g).length &&
      (g.buckets ?? []).some(b => modelFamily(b.bucketId) === family),
    );
    const displayFallback = family
      ? activeGroups.filter(g => {
          const dn = String(g.displayName ?? '').toLowerCase();
          if (family === '3p') return dn.includes('claude') || dn.includes('gpt');
          if (family === 'carbon') return dn.includes('carbon');
          if (family === 'gemini') return dn.includes('gemini');
          return false;
        })
      : [];

    let group = explicit.length === 1
      ? explicit[0]
      : !explicit.length && inferred.length === 1
        ? inferred[0]
        : !explicit.length && !inferred.length && displayFallback.length === 1
          ? displayFallback[0]
          : null;

    if (!group && !explicit.length && !inferred.length && family === 'gemini' && groups.some(isRetiredArgonGroup)) {
      group = activeGroups.find(item => (item.buckets ?? []).some(b => isSharedGeminiBucket(b.bucketId))) ?? null;
    }

    const byPeriod = new Map();
    for (const bucket of group?.buckets ?? []) {
      if (isRetiredArgonBucket(bucket.bucketId)) continue;
      const period = bucket.window ||
        (/5h$/i.test(bucket.bucketId ?? '') ? '5h'
          : /weekly$/i.test(bucket.bucketId ?? '') ? 'weekly' : null);
      const fraction = bucket.remainingFraction;
      if (!period || !Number.isFinite(fraction) || fraction < 0 || fraction > 1) continue;
      const win = { period, percent: Math.round(fraction * 100), reset: bucket.resetTime ?? null };
      if (!byPeriod.has(period) || win.percent < byPeriod.get(period).percent) {
        byPeriod.set(period, win);
      }
    }

    if (byPeriod.size) {
      const order = p => (p === '5h' ? 0 : p === 'weekly' ? 1 : 2);
      return [...byPeriod.values()].sort((a, b) => order(a.period) - order(b.period));
    }

    return explicit.length || inferred.length ? [] : individualQuotaWindows(status, selected);
  }

  function parseIsoMs(value) {
    if (typeof value !== 'string' || !value.trim()) return null;
    const ms = Date.parse(value);
    return Number.isFinite(ms) ? ms : null;
  }

  function mergeIntervalsMs(intervals) {
    if (!intervals.length) return 0;
    const sorted = intervals
      .filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b >= a)
      .sort((x, y) => x[0] - y[0]);
    if (!sorted.length) return 0;
    let total = 0;
    let [curStart, curEnd] = sorted[0];
    for (let i = 1; i < sorted.length; i += 1) {
      const [s, e] = sorted[i];
      if (s <= curEnd) {
        if (e > curEnd) curEnd = e;
      } else {
        total += curEnd - curStart;
        curStart = s;
        curEnd = e;
      }
    }
    total += curEnd - curStart;
    return total;
  }

  function extractContextBreakdown(ctxWin) {
    const groups = ctxWin?.tokenBreakdown?.groups;
    if (!Array.isArray(groups) || !groups.length) return null;
    let system = 0;
    let tools = 0;
    let messages = 0;
    for (const g of groups) {
      const tokens = nonNegativeInt(g?.numTokens);
      if (tokens <= 0) continue;
      const type = String(g?.type ?? '');
      const source = String(g?.source ?? '');
      if (type === 'TOKEN_TYPE_TOOLS' || type === 'TOKEN_TYPE_MCP_TOOLS') {
        tools += tokens;
      } else if (type === 'TOKEN_TYPE_CHAT_MESSAGES') {
        messages += tokens;
      } else if (
        type === 'TOKEN_TYPE_SYSTEM_PROMPT' ||
        type === 'TOKEN_TYPE_RULES' ||
        type === 'TOKEN_TYPE_SKILLS' ||
        type === 'TOKEN_TYPE_PLUGINS' ||
        type === 'TOKEN_TYPE_SUBAGENTS' ||
        source === 'TOKEN_SOURCE_SYSTEM'
      ) {
        system += tokens;
      } else {
        messages += tokens;
      }
    }
    if (system + tools + messages <= 0) return null;
    return { system, tools, messages };
  }

  function extractCallRecord(row, fallbackIndex) {
    const model = row?.chatModel;
    if (!model) return null;
    const retries = Array.isArray(model.retryInfos) ? model.retryInfos : [];
    const lastRetry = retries.length ? retries.at(-1) : null;
    if (model.error || lastRetry?.error || row.error) return null;

    const usage = lastRetry?.usage ?? model.usage;
    if (!usage) return null;

    const input = nonNegativeInt(usage.inputTokens);
    const cacheRead = nonNegativeInt(usage.cacheReadTokens ?? usage.cachedContentTokenCount);
    const cacheWrite = nonNegativeInt(
      usage.cacheWriteTokens ?? usage.cacheCreationTokens ?? usage.cacheCreationInputTokens,
    );
    const output = nonNegativeInt(usage.outputTokens);
    const thinking = nonNegativeInt(usage.thinkingOutputTokens ?? usage.thinkingTokens);
    const total = input + cacheRead + cacheWrite + output;

    const ttftSec = parseDurationSeconds(model.timeToFirstToken);
    const streamSec = parseDurationSeconds(model.streamingDuration);
    const isStreaming = Boolean(row.isStreaming || row.status === 'streaming');
    const isCompleted = !isStreaming && (streamSec !== null || Boolean(model.finishReason) || row.done === true);

    const ctxWin = model.chatStartMetadata?.contextWindowMetadata;
    const ctxUsed = optionalNonNegativeInt(ctxWin?.estimatedTokensUsed);
    const ctxMax = optionalNonNegativeInt(ctxWin?.maxContextTokens);

    const dedupKey =
      usage.responseId ||
      usage.providerAssignedMessageId ||
      usage.messageId ||
      lastRetry?.traceId ||
      `row:${fallbackIndex}`;

    const modelName = [
      model.modelDisplayName,
      model.responseModel,
      model.chatStartMetadata?.model,
      usage.model,
      model.model,
    ].find(v => typeof v === 'string' && v.trim() && !/^MODEL_PLACEHOLDER_/i.test(v.trim())) || '';

    return {
      key: String(dedupKey),
      executionId: row.executionId ? String(row.executionId) : '',
      stepIndices: Array.isArray(row.stepIndices) ? row.stepIndices : [],
      modelName: String(modelName || ''),
      input,
      cacheRead,
      cacheWrite,
      output,
      thinking,
      total,
      ttftSec,
      streamSec,
      isCompleted,
      context: ctxUsed !== null && ctxMax !== null && ctxMax > 0
        ? { used: ctxUsed, max: ctxMax, breakdown: extractContextBreakdown(ctxWin) }
        : null,
    };
  }

  function dedupCalls(rows) {
    const byKey = new Map();
    const list = Array.isArray(rows) ? rows : [];
    for (let i = 0; i < list.length; i += 1) {
      const rec = extractCallRecord(list[i], i);
      if (!rec) continue;
      // Later record wins if the same responseId appears again (e.g. finished streaming state).
      byKey.set(rec.key, rec);
    }
    return [...byKey.values()];
  }

  function aggregateCalls(calls) {
    let input = 0;
    let cacheRead = 0;
    let cacheWrite = 0;
    let output = 0;
    let thinking = 0;
    let ttftSum = 0;
    let ttftCount = 0;
    let speedOutputSum = 0;
    let speedStreamSum = 0;
    let modelTimeSec = 0;
    let lastModelName = '';

    for (const c of calls) {
      input += c.input;
      cacheRead += c.cacheRead;
      cacheWrite += c.cacheWrite;
      output += c.output;
      thinking += c.thinking;
      if (c.modelName) lastModelName = c.modelName;

      if (c.isCompleted && c.ttftSec !== null && Number.isFinite(c.ttftSec) && c.ttftSec >= 0) {
        ttftSum += c.ttftSec;
        ttftCount += 1;
        modelTimeSec += c.ttftSec;
      }
      if (c.isCompleted && c.streamSec !== null && Number.isFinite(c.streamSec) && c.streamSec >= 0) {
        modelTimeSec += c.streamSec;
      }
      if (c.isCompleted && c.streamSec !== null && c.streamSec >= 0.05 && c.output > 0) {
        speedOutputSum += c.output;
        speedStreamSum += c.streamSec;
      }
    }

    const total = input + cacheRead + cacheWrite + output;
    const promptTotal = input + cacheRead + cacheWrite;
    const cacheHit = promptTotal > 0 ? cacheRead / promptTotal : null;
    const avgTtftSec = ttftCount > 0 ? ttftSum / ttftCount : null;
    const tps = speedStreamSum > 0 ? speedOutputSum / speedStreamSum : null;

    return {
      total,
      input,
      cacheRead,
      cacheWrite,
      output,
      thinking,
      cacheHit,
      avgTtftSec,
      tps,
      modelTimeSec: modelTimeSec > 0 ? modelTimeSec : null,
      calls: calls.length,
      modelName: lastModelName,
    };
  }

  function computeToolDurationSec(steps) {
    const list = Array.isArray(steps) ? steps : [];
    const intervals = [];
    for (const st of list) {
      if (!st || st.type !== 'CORTEX_STEP_TYPE_GENERIC') continue;
      const md = st.metadata;
      const start = parseIsoMs(md?.startedAt ?? md?.createdAt);
      const end = parseIsoMs(md?.completedAt);
      if (start !== null && end !== null && end >= start) {
        intervals.push([start, end]);
      }
    }
    const ms = mergeIntervalsMs(intervals);
    return ms > 0 ? ms / 1000 : null;
  }

  function computeSessionStats(rows, status, selectedModelLabel, steps) {
    const calls = dedupCalls(rows);
    const agg = aggregateCalls(calls);
    const selected = aliases(selectedModelLabel, status);

    let preferredContext = null;
    let fallbackContext = null;
    for (let i = calls.length - 1; i >= 0; i -= 1) {
      const c = calls[i];
      if (!c.context) continue;
      if (!fallbackContext) fallbackContext = c.context;
      const k = modelKey(c.modelName);
      if (selected.size && k && selected.has(k)) {
        preferredContext = c.context;
        break;
      }
    }

    let userTurns = 0;
    if (Array.isArray(steps)) {
      for (const st of steps) {
        if (st?.type === 'CORTEX_STEP_TYPE_USER_INPUT') userTurns += 1;
      }
    }

    return {
      context: preferredContext ?? fallbackContext,
      userTurns,
      toolTimeSec: computeToolDurationSec(steps),
      ...agg,
    };
  }

  // Group calls into user turns using trajectory steps:
  // Each CORTEX_STEP_TYPE_USER_INPUT opens a new turn; subsequent system wakeup
  // executions (e.g. background task notifications) stay inside that same turn,
  // matching the visible DOM order between [data-testid="user-message"] markers.
  function computeTurnUsages(steps, rows) {
    const calls = dedupCalls(rows);
    const stepExecIds = new Map();
    const execToTurn = new Map();
    let currentTurn = -1;

    const list = Array.isArray(steps) ? steps : [];
    for (let i = 0; i < list.length; i += 1) {
      const st = list[i];
      if (!st || typeof st !== 'object') continue;
      if (st.type === 'CORTEX_STEP_TYPE_USER_INPUT') {
        currentTurn += 1;
      }
      const eid = st.metadata?.executionId ? String(st.metadata.executionId) : '';
      if (eid) {
        stepExecIds.set(i, eid);
        if (currentTurn >= 0 && !execToTurn.has(eid)) {
          execToTurn.set(eid, currentTurn);
        }
      }
    }

    if (currentTurn < 0) return [];

    const buckets = Array.from({ length: currentTurn + 1 }, () => []);
    for (const c of calls) {
      let turn = c.executionId && execToTurn.has(c.executionId) ? execToTurn.get(c.executionId) : -1;
      if (turn < 0 && c.stepIndices.length) {
        for (const sIdx of c.stepIndices) {
          const eid = stepExecIds.get(sIdx);
          if (eid && execToTurn.has(eid)) {
            turn = execToTurn.get(eid);
            break;
          }
        }
      }
      if (turn >= 0 && turn < buckets.length) {
        buckets[turn].push(c);
      }
    }

    return buckets.map((turnCalls, index) => ({
      turnIndex: index,
      ...aggregateCalls(turnCalls),
    }));
  }

  function formatTokensCompact(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return '—';
    if (n >= 1_000_000) {
      const m = n / 1_000_000;
      return `${m >= 100 ? Math.round(m) : Number(m.toFixed(1))}M`;
    }
    if (n >= 1_000) {
      const k = n / 1_000;
      return `${k >= 10 ? Math.round(k) : Number(k.toFixed(1))}K`;
    }
    return String(Math.round(n));
  }

  function formatTokensFull(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n < 0) return '—';
    return Math.round(n).toLocaleString('en-US');
  }

  function formatCacheHit(ratio) {
    if (!Number.isFinite(ratio) || ratio < 0) return '—';
    const pct = Math.min(100, Math.max(0, ratio * 100));
    if (pct >= 99 && pct < 100) return `${pct.toFixed(1)}%`;
    return `${Math.round(pct)}%`;
  }

  function formatSeconds(sec) {
    if (!Number.isFinite(sec) || sec < 0) return '—';
    if (sec >= 3600) {
      const h = Math.floor(sec / 3600);
      const m = Math.round((sec % 3600) / 60);
      return `${h}时${m}分`;
    }
    if (sec >= 60) {
      const m = Math.floor(sec / 60);
      const s = Math.round(sec % 60);
      return `${m}分${s}秒`;
    }
    return `${Number(sec.toFixed(1))} 秒`;
  }

  function formatTps(rate) {
    if (!Number.isFinite(rate) || rate <= 0) return '—';
    const rounded = rate >= 100 ? Math.round(rate) : Number(rate.toFixed(1));
    return `${rounded} tok/s`;
  }

  function formatResetRelative(resetTime, now = Date.now()) {
    if (resetTime == null || resetTime === '') return null;
    const ts = new Date(resetTime).getTime();
    if (!Number.isFinite(ts)) return null;
    const diffSec = Math.max(0, (ts - now) / 1000);
    if (diffSec < 30) return '即将重置';
    if (diffSec >= 86400) return `${Math.max(1, Math.round(diffSec / 86400))}天后`;
    if (diffSec >= 3600) return `${Math.max(1, Math.round(diffSec / 3600))}小时后`;
    return `${Math.max(1, Math.round(diffSec / 60))}分钟后`;
  }

  function quotaTone(percent) {
    if (!Number.isFinite(percent)) return 'muted';
    if (percent >= 80) return 'high';
    if (percent >= 40) return 'medium';
    if (percent >= 10) return 'low';
    return 'critical';
  }

  return {
    modelKey,
    quotaWindows,
    dedupCalls,
    aggregateCalls,
    computeSessionStats,
    computeTurnUsages,
    computeToolDurationSec,
    formatTokensCompact,
    formatTokensFull,
    formatCacheHit,
    formatSeconds,
    formatTps,
    formatResetRelative,
    quotaTone,
  };
}
