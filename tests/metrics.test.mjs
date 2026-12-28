import test from 'node:test';
import assert from 'node:assert/strict';
import { createMetrics } from '../src/metrics.js';

const m = createMetrics();

test('Image 3 exact session token math', () => {
  const rows = [
    {
      executionId: 'e1',
      chatModel: {
        modelDisplayName: 'Gemini Helium (XHigh)',
        timeToFirstToken: '1.2s',
        streamingDuration: '4.0s',
        usage: {
          responseId: 'r1',
          inputTokens: '110431',
          cacheReadTokens: '3974336',
          outputTokens: '11718',
        },
        chatStartMetadata: {
          contextWindowMetadata: { estimatedTokensUsed: 123649, maxContextTokens: 512000 },
        },
      },
    },
    {
      executionId: 'e2',
      chatModel: {
        modelDisplayName: 'Gemini Helium (XHigh)',
        timeToFirstToken: '2.0s',
        streamingDuration: '6.0s',
        usage: {
          responseId: 'r2',
          inputTokens: '100000',
          cacheReadTokens: '3000000',
          outputTokens: '10000',
        },
      },
    },
  ];
  const stats = m.computeSessionStats(rows, null, 'Gemini Helium (XHigh)');
  assert.equal(stats.input, 210431);
  assert.equal(stats.cacheRead, 6974336);
  assert.equal(stats.cacheWrite, 0);
  assert.equal(stats.output, 21718);
  assert.equal(stats.total, 7206485);
  assert.equal(m.formatTokensCompact(stats.total), '7.2M');
  assert.equal(m.formatTokensFull(stats.total), '7,206,485');
  assert.equal(m.formatCacheHit(stats.cacheHit), '97%');
  assert.equal(m.formatSeconds(stats.avgTtftSec), '1.6 秒');
  assert.equal(stats.context.used, 123649);
  assert.equal(stats.context.max, 512000);
});

test('Image 2 exact per-turn token math + 99.9% precision', () => {
  const rows = [
    {
      executionId: 'turn-0',
      stepIndices: [1, 2],
      chatModel: {
        modelDisplayName: 'deepseek-flash',
        timeToFirstToken: '500ms',
        streamingDuration: '1.5s',
        usage: {
          responseId: 'x1',
          inputTokens: '134',
          cacheReadTokens: '194432',
          cacheWriteTokens: '0',
          outputTokens: '317',
        },
      },
    },
  ];
  const steps = [
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { executionId: 'turn-0' } },
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { executionId: 'turn-0' } },
  ];
  const turns = m.computeTurnUsages(steps, rows);
  assert.equal(turns.length, 1);
  assert.equal(turns[0].total, 194883);
  assert.equal(m.formatTokensCompact(turns[0].total), '195K');
  assert.equal(m.formatCacheHit(turns[0].cacheHit), '99.9%');
  assert.equal(turns[0].modelName, 'deepseek-flash');
});

test('Deduplicates retryInfos and repeated responseIds without double counting', () => {
  const rows = [
    {
      executionId: 'e1',
      chatModel: {
        timeToFirstToken: '1.0s',
        streamingDuration: '2.0s',
        usage: { responseId: 'dup', inputTokens: '100', cacheReadTokens: '900', outputTokens: '50' },
        retryInfos: [
          { usage: { responseId: 'dup', inputTokens: '100', cacheReadTokens: '900', outputTokens: '250' } },
        ],
      },
    },
    {
      executionId: 'e1',
      chatModel: {
        timeToFirstToken: '1.0s',
        streamingDuration: '2.0s',
        usage: { responseId: 'dup', inputTokens: '100', cacheReadTokens: '900', outputTokens: '250' },
      },
    },
  ];
  const calls = m.dedupCalls(rows);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].output, 250);
  const stats = m.computeSessionStats(rows, null, '');
  assert.equal(stats.total, 1250);
  assert.equal(stats.tps, 125);
});

test('Merges background system wakeup execution into preceding user turn', () => {
  const steps = [
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { executionId: 'u1' } },
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { executionId: 'u1' } },
    { type: 'CORTEX_STEP_TYPE_SYSTEM_MESSAGE', metadata: { executionId: 'sys-wake' } },
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { executionId: 'sys-wake' } },
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { executionId: 'u2' } },
    { type: 'CORTEX_STEP_TYPE_PLANNER_RESPONSE', metadata: { executionId: 'u2' } },
  ];
  const rows = [
    { executionId: 'u1', chatModel: { usage: { responseId: 'a', inputTokens: '10', outputTokens: '20' } } },
    { executionId: 'sys-wake', chatModel: { usage: { responseId: 'b', inputTokens: '30', outputTokens: '40' } } },
    { executionId: 'u2', chatModel: { usage: { responseId: 'c', inputTokens: '100', outputTokens: '200' } } },
  ];
  const turns = m.computeTurnUsages(steps, rows);
  assert.equal(turns.length, 2);
  assert.equal(turns[0].total, 100);
  assert.equal(turns[1].total, 300);
});

test('Quota pool matching selects Gemini vs Claude/GPT cleanly and sorts 5h before weekly', () => {
  const summary = {
    response: {
      groups: [
        {
          displayName: 'Gemini Models',
          description: '',
          buckets: [
            { bucketId: 'gemini-weekly', window: 'weekly', remainingFraction: 0.88, resetTime: '2027-01-04T13:00:00Z' },
            { bucketId: 'gemini-5h', window: '5h', remainingFraction: 0.64, resetTime: '2026-12-28T18:00:00Z' },
          ],
        },
        {
          displayName: 'Claude and GPT models',
          description: '',
          buckets: [
            { bucketId: '3p-weekly', window: 'weekly', remainingFraction: 1, resetTime: null },
            { bucketId: '3p-5h', window: '5h', remainingFraction: 0.5, resetTime: '2026-12-28T17:00:00Z' },
          ],
        },
      ],
    },
  };
  const gWins = m.quotaWindows(summary, null, 'Gemini Helium (XHigh)');
  assert.deepEqual(gWins.map(w => [w.period, w.percent]), [['5h', 64], ['weekly', 88]]);
  const cWins = m.quotaWindows(summary, null, 'Claude Opus 4 (Thinking)');
  assert.deepEqual(cWins.map(w => [w.period, w.percent]), [['5h', 50], ['weekly', 100]]);
});

test('Relative reset formatting in Chinese', () => {
  const now = Date.parse('2026-12-28T12:00:00Z');
  assert.equal(m.formatResetRelative('2026-12-28T17:00:00Z', now), '5小时后');
  assert.equal(m.formatResetRelative('2027-01-04T12:00:00Z', now), '7天后');
  assert.equal(m.formatResetRelative('2026-12-28T12:15:00Z', now), '15分钟后');
  assert.equal(m.formatResetRelative('2026-12-28T12:00:10Z', now), '即将重置');
  assert.equal(m.formatResetRelative(null, now), null);
});

test('Context breakdown buckets and session model/tool durations merge overlaps', () => {
  const rows = [
    {
      executionId: 'u1',
      chatModel: {
        modelDisplayName: 'Gemini Helium (XHigh)',
        timeToFirstToken: '2.0s',
        streamingDuration: '4.0s',
        usage: { responseId: 'd1', inputTokens: '100', cacheReadTokens: '900', outputTokens: '200' },
        chatStartMetadata: {
          contextWindowMetadata: {
            estimatedTokensUsed: 195000,
            maxContextTokens: 1000000,
            tokenBreakdown: {
              groups: [
                { type: 'TOKEN_TYPE_SYSTEM_PROMPT', source: 'TOKEN_SOURCE_SYSTEM', numTokens: 3100 },
                { type: 'TOKEN_TYPE_TOOLS', source: 'TOKEN_SOURCE_SYSTEM', numTokens: 100000 },
                { type: 'TOKEN_TYPE_MCP_TOOLS', source: 'TOKEN_SOURCE_SYSTEM', numTokens: 20000 },
                { type: 'TOKEN_TYPE_CHAT_MESSAGES', numTokens: 35800 },
              ],
            },
          },
        },
      },
    },
  ];
  const steps = [
    { type: 'CORTEX_STEP_TYPE_USER_INPUT', metadata: { executionId: 'u1' } },
    { type: 'CORTEX_STEP_TYPE_GENERIC', metadata: { startedAt: '2026-12-28T10:00:00.000Z', completedAt: '2026-12-28T10:00:10.000Z' } },
    // Overlapping parallel tool call: 10:00:05..10:00:15 -> merged union is 15s, not 20s
    { type: 'CORTEX_STEP_TYPE_GENERIC', metadata: { startedAt: '2026-12-28T10:00:05.000Z', completedAt: '2026-12-28T10:00:15.000Z' } },
  ];
  const stats = m.computeSessionStats(rows, null, 'Gemini Helium (XHigh)', steps);
  assert.deepEqual(stats.context.breakdown, { system: 3100, tools: 120000, messages: 35800 });
  assert.equal(stats.userTurns, 1);
  assert.equal(stats.modelTimeSec, 6);
  assert.equal(stats.toolTimeSec, 15);
  assert.equal(m.formatSeconds(3665), '1时1分');
});

test('Placeholder model enum IDs fall back cleanly without leaking raw enums', () => {
  const rows = [
    {
      executionId: 'u1',
      chatModel: {
        model: 'MODEL_PLACEHOLDER_M559',
        usage: { responseId: 'p1', model: 'MODEL_PLACEHOLDER_M559', inputTokens: '10', outputTokens: '20' },
      },
    },
  ];
  const calls = m.dedupCalls(rows);
  assert.equal(calls[0].modelName, '');
});

test('Handles empty, malformed, and errored rows without throwing', () => {
  const stats = m.computeSessionStats(
    [null, {}, { chatModel: { error: 'boom', usage: { inputTokens: '999', outputTokens: '999' } } }],
    null,
    'Gemini Helium (XHigh)',
    [null, { type: 'CORTEX_STEP_TYPE_GENERIC', metadata: { startedAt: 'invalid', completedAt: '2026-12-28T10:00:00Z' } }],
  );
  assert.equal(stats.total, 0);
  assert.equal(stats.calls, 0);
  assert.equal(stats.toolTimeSec, null);
  assert.equal(stats.avgTtftSec, null);
  assert.equal(stats.tps, null);
  assert.equal(stats.cacheHit, null);
});
