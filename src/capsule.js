// Renderer-side injected capsule UI (self-contained, idempotent, zero external deps).
// Expects (version, cssText, metricsFactory) passed by daemon.mjs.

((version, cssText, createMetricsFn) => {
  window.__qcQuotaCapsule?.dispose?.();
  const prev = window.__liftBar;
  if (prev && prev.version === version) {
    prev.refresh?.();
    return { status: 'already-mounted', version };
  }
  prev?.dispose?.();

  const metrics = createMetricsFn();
  const lifecycle = new AbortController();
  const { signal } = lifecycle;

  const FOOTER_SELECTOR = '[data-agent-composer-root].agy-composer-footer';
  const PICKER_SELECTOR = '[data-testid="model-selector-trigger"]';
  const SIDE_PANEL_SELECTOR = '[data-side-panel-focus-scope="true"]';
  const VIEW_SELECTOR = '[data-testid="conversation-view"][data-cascade-id]';
  const CONTROL_SELECTOR = 'button, a[href], input, [role="button"], [role="combobox"]';
  const USER_MSG_SELECTOR = '[data-testid="user-message"]';
  const TOOLBAR_SELECTOR = '[data-testid="cascade-system-message-toolbar"]';

  const DB_SVG =
    '<svg data-liftbar-db-icon viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<ellipse cx="8" cy="3.5" rx="5" ry="1.9"></ellipse>' +
    '<path d="M3 3.5v4.5c0 1.05 2.24 1.9 5 1.9s5-.85 5-1.9V3.5"></path>' +
    '<path d="M3 8v4.5c0 1.05 2.24 1.9 5 1.9s5-.85 5-1.9V8"></path>' +
    '</svg>';

  const GAUGE_SVG =
    '<svg data-liftbar-mini-icon viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<path d="M3.05 11.5a6 6 0 1 1 9.9 0"></path>' +
    '<path d="M8 8.5l2.8-2.8"></path>' +
    '<circle cx="8" cy="9" r="0.8" fill="currentColor"></circle>' +
    '</svg>';

  const QUOTA_SVG =
    '<svg data-liftbar-mini-icon viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' +
    '<circle cx="8" cy="8" r="5.5"></circle>' +
    '<path d="M8 2.5V8l3.9 2.3"></path>' +
    '</svg>';

  const styleEl = document.createElement('style');
  styleEl.setAttribute('data-liftbar-capsule-style', version);
  styleEl.textContent = cssText;
  document.head.append(styleEl);

  // Build dual-capsule floating bar
  const bar = document.createElement('div');
  bar.hidden = true;
  bar.setAttribute('data-liftbar-capsule-bar', '');

  const quotaPill = document.createElement('button');
  quotaPill.type = 'button';
  quotaPill.setAttribute('data-liftbar-pill', 'quota');
  quotaPill.setAttribute('aria-haspopup', 'dialog');
  quotaPill.setAttribute('aria-expanded', 'false');

  const tokenPill = document.createElement('button');
  tokenPill.type = 'button';
  tokenPill.setAttribute('data-liftbar-pill', 'tokens');
  tokenPill.setAttribute('aria-haspopup', 'dialog');
  tokenPill.setAttribute('aria-expanded', 'false');

  bar.append(quotaPill, tokenPill);

  // Build shared popover
  const popover = document.createElement('div');
  popover.hidden = true;
  popover.setAttribute('data-liftbar-capsule-popover', '');
  popover.setAttribute('role', 'dialog');
  const popHeader = document.createElement('div');
  popHeader.setAttribute('data-liftbar-popover-header', '');
  const popTitle = document.createElement('span');
  popTitle.setAttribute('data-liftbar-popover-title', '');
  const popRight = document.createElement('span');
  popRight.style.display = 'inline-flex';
  popRight.style.alignItems = 'center';
  popRight.style.gap = '8px';
  const popTotal = document.createElement('span');
  popTotal.setAttribute('data-liftbar-popover-total', '');
  const popClose = document.createElement('button');
  popClose.type = 'button';
  popClose.setAttribute('data-liftbar-popover-close', '');
  popClose.textContent = '关闭';
  popRight.append(popTotal, popClose);
  popHeader.append(popTitle, popRight);
  const popDl = document.createElement('dl');
  popDl.setAttribute('data-liftbar-popover-dl', '');
  popover.append(popHeader, popDl);

  document.body.append(bar, popover);

  // State
  let csrfToken = null;
  let quotaState = { summary: null, status: null, lastAt: 0, nextAt: 0, busy: false };
  const sessionCache = new Map(); // cascadeId -> session (LRU capped at 50)
  const MAX_CACHED_SESSIONS = 50;
  let active = null; // { id, model, rawRows, offset, steps, numTotalSteps, numTotalGm, runStatus, loaded, nextAt, busy, stats, turns }
  let observedFooter = null;
  let lastQuotaSig = '';
  let lastTokenSig = '';
  let showTokenInQuotaPopover = false;
  let renderQueued = false;

  // Popover interaction state
  // activePop: { kind: 'quota' | 'tokens' | 'turn', anchor: Element, turnIndex?: number, pinned: boolean }
  let activePop = null;
  let openTimer = 0;
  let closeTimer = 0;

  function isVisible(el, ignoreInert = false) {
    return Boolean(
      el &&
      el.isConnected &&
      el.getClientRects().length > 0 &&
      (ignoreInert || !el.closest('[inert], [aria-hidden="true"]')) &&
      getComputedStyle(el).visibility === 'visible',
    );
  }

  function isOwnNode(node) {
    if (!node) return false;
    const el = node.nodeType === 1 ? node : node.parentElement;
    return Boolean(
      el && (
        el.closest?.('[data-liftbar-capsule-bar], [data-liftbar-capsule-popover], [data-liftbar-turn-badge], [data-liftbar-capsule-style]')
      ),
    );
  }

  function readCsrfToken() {
    try {
      return window.__APP_CONFIG__?.csrfToken || localStorage.getItem('agy_session_csrf_token') || null;
    } catch {
      return null;
    }
  }

  async function lsRequest(method, body, token) {
    const resp = await fetch('/exa.language_server_pb.LanguageServerService/' + method, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Connect-Protocol-Version': '1',
        'x-codeium-csrf-token': token,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.any([signal, AbortSignal.timeout(6000)]),
    });
    if (!resp.ok) throw new Error(`RPC ${method} HTTP ${resp.status}`);
    return resp.json();
  }

  function findChatScope() {
    const footers = [...document.querySelectorAll(FOOTER_SELECTOR)].filter(f =>
      !f.closest(SIDE_PANEL_SELECTOR) && isVisible(f, true) && isVisible(f.querySelector(PICKER_SELECTOR), true),
    );
    if (footers.length !== 1) return null;
    const footer = footers[0];
    const dimmed = Boolean(footer.closest('[inert], [aria-hidden="true"]'));
    const picker = footer.querySelector(PICKER_SELECTOR);
    const model =
      picker?.getAttribute('data-model-label')?.trim() ||
      picker?.innerText?.replace(/\s+/g, ' ').trim() ||
      picker?.textContent?.replace(/\s+/g, ' ').trim() ||
      '';
    for (let pane = footer.parentElement; pane && pane !== document.body; pane = pane.parentElement) {
      const views = [...pane.querySelectorAll(VIEW_SELECTOR)].filter(v => !v.closest(SIDE_PANEL_SELECTOR) && isVisible(v, true));
      if (!views.length) continue;
      const view = views.length === 1 ? views[0] : null;
      const id = view?.getAttribute('data-cascade-id') || null;
      return { footer, view, model, dimmed, id: id === 'conversation' ? null : id };
    }
    return { footer, view: null, model, dimmed, id: null };
  }

  function createSession(id, model) {
    return {
      id,
      model,
      rawRows: [],
      offset: 0,
      steps: [],
      numTotalSteps: -1,
      numTotalGm: -1,
      runStatus: '',
      loaded: false,
      nextAt: 0,
      busy: false,
      stats: {
        context: null,
        userTurns: 0,
        toolTimeSec: null,
        modelTimeSec: null,
        total: 0,
        input: 0,
        cacheRead: 0,
        cacheWrite: 0,
        output: 0,
        thinking: 0,
        cacheHit: null,
        avgTtftSec: null,
        tps: null,
        calls: 0,
        modelName: '',
      },
      turns: [],
    };
  }

  function touchCache(session) {
    if (!session?.id) return;
    if (sessionCache.has(session.id)) sessionCache.delete(session.id);
    sessionCache.set(session.id, session);
    if (sessionCache.size > MAX_CACHED_SESSIONS) {
      const oldestKey = sessionCache.keys().next().value;
      sessionCache.delete(oldestKey);
    }
  }

  function syncScope(scope, token) {
    if (token !== csrfToken) {
      csrfToken = token;
      quotaState = { summary: null, status: null, lastAt: 0, nextAt: 0, busy: false };
      sessionCache.clear();
      active = null;
    }
    const nextId = scope?.id || null;
    const nextModel = scope?.model || '';
    if (!nextId) {
      active = null;
      return false;
    }
    if (!active || active.id !== nextId) {
      closePopover(false);
      const cached = sessionCache.get(nextId);
      if (cached) {
        active = cached;
        if (active.model !== nextModel) {
          active.model = nextModel;
          active.stats = metrics.computeSessionStats(active.rawRows, quotaState.status, active.model, active.steps);
        }
        active.nextAt = 0; // Immediate silent background sync for fresh updates.
      } else {
        active = createSession(nextId, nextModel);
      }
      touchCache(active);
      return true;
    }
    if (active.model !== nextModel) {
      active.model = nextModel;
      active.stats = metrics.computeSessionStats(active.rawRows, quotaState.status, active.model, active.steps);
    }
    return false;
  }

  function refreshQuota(token) {
    if (!token || quotaState.busy || Date.now() < quotaState.nextAt) return;
    quotaState.busy = true;
    quotaState.nextAt = Date.now() + 30_000;
    void Promise.allSettled([
      lsRequest('RetrieveUserQuotaSummary', {}, token),
      lsRequest('GetUserStatus', {}, token),
    ]).then(([summaryRes, statusRes]) => {
      if (token !== csrfToken || signal.aborted) return;
      if (summaryRes.status === 'fulfilled') quotaState.summary = summaryRes.value;
      if (statusRes.status === 'fulfilled') quotaState.status = statusRes.value;
      if (summaryRes.status === 'fulfilled' || statusRes.status === 'fulfilled') {
        quotaState.lastAt = Date.now();
        if (active) {
          active.stats = metrics.computeSessionStats(active.rawRows, quotaState.status, active.model, active.steps);
        }
      }
      if (!quotaState.summary) quotaState.nextAt = Date.now() + 5_000;
      scheduleRender();
    }).finally(() => {
      quotaState.busy = false;
    });
  }

  async function refreshSession(session, token) {
    if (!session || !token || session.busy || Date.now() < session.nextAt) return;
    session.busy = true;
    session.nextAt = Date.now() + 2_000;
    try {
      const trajRes = await lsRequest('GetCascadeTrajectory', {
        cascadeId: session.id,
        trajectoryVerbosity: 'CLIENT_TRAJECTORY_VERBOSITY_PROD_UI',
        disableRehydration: true,
      }, token);
      if (session !== active || token !== csrfToken || signal.aborted) return;

      const numSteps = Number(trajRes.numTotalSteps ?? trajRes.trajectory?.steps?.length ?? 0);
      const numGm = Number(trajRes.numTotalGeneratorMetadata ?? 0);
      const runStatus = String(trajRes.status ?? '');
      const steps = Array.isArray(trajRes.trajectory?.steps) ? trajRes.trajectory.steps : session.steps;
      const reverted =
        (session.numTotalSteps >= 0 && numSteps < session.numTotalSteps) ||
        (session.numTotalGm >= 0 && numGm < session.numTotalGm);
      if (reverted) {
        session.rawRows = [];
        session.offset = 0;
      }
      const statusChanged = runStatus !== session.runStatus;
      const stillRunning = runStatus !== '' && runStatus !== 'CASCADE_RUN_STATUS_IDLE';
      const stepsChanged = numSteps !== session.numTotalSteps || steps.length !== session.steps.length;
      const gmChanged = numGm !== session.numTotalGm || session.rawRows.length === 0;

      // Refresh metadata incrementally: always re-fetch the tail window (last 2 rows)
      // while running, on status transitions (e.g. RUNNING -> IDLE), or after reverts.
      if (reverted || gmChanged || stepsChanged || statusChanged || stillRunning) {
        let fetchOffset = reverted
          ? 0
          : Math.max(0, Math.min(session.offset, Math.max(0, session.rawRows.length - 2)));
        let rowsAcc = fetchOffset === 0 ? [] : session.rawRows.slice(0, fetchOffset);
        for (let page = 0; page < 10; page += 1) {
          const gmRes = await lsRequest('GetCascadeTrajectoryGeneratorMetadata', {
            cascadeId: session.id,
            generatorMetadataOffset: fetchOffset,
            includeMessages: false,
          }, token);
          if (session !== active || token !== csrfToken || signal.aborted) return;

          const batch = Array.isArray(gmRes.generatorMetadata) ? gmRes.generatorMetadata : [];
          if (!batch.length) {
            if (fetchOffset > numGm) {
              rowsAcc = [];
              fetchOffset = 0;
            }
            break;
          }
          rowsAcc = rowsAcc.concat(batch);
          fetchOffset += batch.length;
          if (fetchOffset >= numGm) break;
        }
        session.rawRows = rowsAcc;
        session.offset = session.rawRows.length;
        session.steps = steps;
        session.numTotalSteps = numSteps;
        session.numTotalGm = numGm;
        session.runStatus = runStatus;
        session.loaded = true;
        session.stats = metrics.computeSessionStats(session.rawRows, quotaState.status, session.model, session.steps);
        session.turns = metrics.computeTurnUsages(session.steps, session.rawRows);
        touchCache(session);
        scheduleRender();
      } else if (!session.loaded) {
        session.loaded = true;
        scheduleRender();
      }
    } catch {
      // Transient RPC / auth rotation; keep last known values and retry on next tick.
    } finally {
      session.busy = false;
    }
  }

  function makeSpan(attr, value, extra = {}) {
    const el = document.createElement('span');
    el.setAttribute(attr, '');
    if (extra.tone) el.setAttribute('data-liftbar-tone', extra.tone);
    if (extra.key) el.setAttribute(attr, extra.key);
    el.textContent = value;
    return el;
  }

  function buildQuotaPill(windows, stats) {
    const frag = [];
    const iconWrap = document.createElement('span');
    iconWrap.style.display = 'inline-flex';
    iconWrap.innerHTML = QUOTA_SVG;
    const icon = iconWrap.firstChild;
    icon?.setAttribute('data-liftbar-pill-icon', '');
    if (icon) frag.push(icon);

    if (windows.length) {
      for (const w of windows) {
        const labelText = w.period === '5h' ? '5h' : w.period === 'weekly' ? '周' : '额';
        const wrap = document.createElement('span');
        wrap.setAttribute('data-liftbar-metric', w.period);
        wrap.append(
          makeSpan('data-liftbar-metric-label', labelText),
          makeSpan('data-liftbar-metric-val', `${w.percent}%`, { tone: metrics.quotaTone(w.percent) }),
        );
        frag.push(wrap);
      }
    } else {
      const wrap = document.createElement('span');
      wrap.setAttribute('data-liftbar-metric', 'quota');
      wrap.append(
        makeSpan('data-liftbar-metric-label', '额度'),
        makeSpan('data-liftbar-metric-val', '—'),
      );
      frag.push(wrap);
    }

    const hasSessionSlot = Boolean(active && (!active.loaded || stats.total > 0));
    const sep = document.createElement('span');
    sep.setAttribute('data-liftbar-sep', '');
    sep.setAttribute('data-liftbar-opt', 'sep');
    sep.hidden = !hasSessionSlot;
    frag.push(sep);

    const ring = document.createElement('span');
    ring.setAttribute('data-liftbar-ring', '');
    ring.setAttribute('data-liftbar-opt', 'ring');
    ring.hidden = !hasSessionSlot;
    const ctxPct = stats.context?.max > 0
      ? Math.min(100, Math.max(0, (stats.context.used / stats.context.max) * 100))
      : 0;
    ring.style.setProperty('--lb-pct', String(ctxPct));
    ring.title = stats.context
      ? `上下文 ≈ ${metrics.formatTokensFull(stats.context.used)} / ${metrics.formatTokensFull(stats.context.max)}`
      : '上下文暂无数据';
    frag.push(ring);

    const tps = document.createElement('span');
    tps.setAttribute('data-liftbar-tps', '');
    tps.setAttribute('data-liftbar-opt', 'tps');
    tps.hidden = !hasSessionSlot;
    tps.textContent = metrics.formatTps(stats.tps);
    frag.push(tps);

    const ariaParts = windows.length
      ? windows.map(w => `${w.period === '5h' ? '5小时额度' : w.period === 'weekly' ? '周额度' : '额度'} ${w.percent}%`)
      : ['额度暂无数据'];
    if (hasSessionSlot && stats.tps) ariaParts.push(`输出速度 ${metrics.formatTps(stats.tps)}`);
    quotaPill.setAttribute('aria-label', ariaParts.join('，'));

    quotaPill.replaceChildren(...frag);
  }

  function buildTokenPill(stats) {
    const iconWrap = document.createElement('span');
    iconWrap.style.display = 'inline-flex';
    iconWrap.innerHTML = DB_SVG;
    const totalText = stats.total > 0 ? `${metrics.formatTokensCompact(stats.total)} tok` : '— tok';
    const hitText = metrics.formatCacheHit(stats.cacheHit);
    const hitPct = Number.isFinite(stats.cacheHit) ? stats.cacheHit * 100 : NaN;
    const totalSpan = makeSpan('data-liftbar-token-text', totalText);
    const sep = document.createElement('span');
    sep.setAttribute('data-liftbar-sep', '');
    sep.setAttribute('data-liftbar-opt', 'hit-sep');
    const hitWrap = document.createElement('span');
    hitWrap.setAttribute('data-liftbar-token-hit', '');
    hitWrap.setAttribute('data-liftbar-opt', 'hit');
    const hitLabel = makeSpan('data-liftbar-metric-label', '命中');
    const hitVal = makeSpan('data-liftbar-token-hit-val', hitText, {
      tone: Number.isFinite(hitPct) ? metrics.quotaTone(hitPct) : undefined,
    });
    hitWrap.append(hitLabel, hitVal);
    tokenPill.setAttribute('aria-label', `Token 总用量 ${totalText}，命中 ${hitText}`);
    tokenPill.replaceChildren(iconWrap.firstChild, totalSpan, sep, hitWrap);
  }

  function positionBar(footer) {
    const [left, right] = footer.children;
    if (!left || !right) return false;
    const bounds = footer.getBoundingClientRect();
    const occupied = [...left.querySelectorAll(CONTROL_SELECTOR)].filter(n => isVisible(n, true));
    const lo = Math.max(bounds.left, ...occupied.map(n => n.getBoundingClientRect().right)) + 8;
    const hi = right.getBoundingClientRect().left - 8;
    const available = hi - lo;
    if (available <= 60) return false;

    const hitEl = tokenPill.querySelector('[data-liftbar-opt="hit"]');
    const hitSepEl = tokenPill.querySelector('[data-liftbar-opt="hit-sep"]');
    const tpsEl = quotaPill.querySelector('[data-liftbar-opt="tps"]');
    const ringEl = quotaPill.querySelector('[data-liftbar-opt="ring"]');
    const sepEl = quotaPill.querySelector('[data-liftbar-opt="sep"]');
    const hasSessionSlot = Boolean(active && (!active.loaded || active.stats?.total > 0));

    // Reset all optional parts visible before measuring
    tokenPill.hidden = !hasSessionSlot;
    if (hitEl) hitEl.hidden = !hasSessionSlot;
    if (hitSepEl) hitSepEl.hidden = !hasSessionSlot;
    if (tpsEl) tpsEl.hidden = !hasSessionSlot;
    if (ringEl) ringEl.hidden = !hasSessionSlot;
    if (sepEl) sepEl.hidden = !hasSessionSlot;
    showTokenInQuotaPopover = false;

    const steps = hasSessionSlot
      ? [
          () => { if (hitEl) hitEl.hidden = true; if (hitSepEl) hitSepEl.hidden = true; },
          () => { tokenPill.hidden = true; showTokenInQuotaPopover = true; },
          () => { if (tpsEl) tpsEl.hidden = true; },
          () => { if (ringEl) ringEl.hidden = true; if (sepEl) sepEl.hidden = true; },
        ]
      : [];

    let fits = bar.getBoundingClientRect().width <= available;
    for (const shrink of steps) {
      if (fits) break;
      shrink();
      fits = bar.getBoundingClientRect().width <= available;
    }
    if (!fits) return false;

    const width = bar.getBoundingClientRect().width;
    const center = Math.max(lo + width / 2, Math.min((bounds.left + bounds.right) / 2, hi - width / 2));
    bar.style.left = `${center}px`;
    bar.style.top = `${bounds.top + bounds.height / 2}px`;
    return true;
  }

  function renderTurnBadges(scope) {
    const view = scope?.view;
    if (!view || !active) {
      document.querySelectorAll('[data-liftbar-turn-badge]').forEach(el => el.remove());
      return;
    }
    const turns = active.turns || [];
    const nodes = [...view.querySelectorAll(`${USER_MSG_SELECTOR}, ${TOOLBAR_SELECTOR}`)];
    let currentTurn = -1;
    const turnToolbars = new Map();
    for (const node of nodes) {
      if (node.matches(USER_MSG_SELECTOR)) {
        currentTurn += 1;
      } else if (node.matches(TOOLBAR_SELECTOR) && currentTurn >= 0) {
        // If multiple toolbars exist inside a single user turn, attach badge to the last one.
        turnToolbars.set(currentTurn, node);
      }
    }

    const validTargets = new Set(turnToolbars.values());
    for (const existing of view.querySelectorAll('[data-liftbar-turn-badge]')) {
      const owner = existing.closest(TOOLBAR_SELECTOR);
      if (!owner || !validTargets.has(owner)) existing.remove();
    }

    for (const [turnIndex, toolbar] of turnToolbars.entries()) {
      const turn = turns[turnIndex];
      const existing = toolbar.querySelector('[data-liftbar-turn-badge]');
      if (!turn || turn.total <= 0) {
        existing?.remove();
        continue;
      }
      const actionRow = toolbar.firstElementChild;
      if (!actionRow) continue;

      const label = `用量 ${metrics.formatTokensCompact(turn.total)} tok`;
      const badge = existing || document.createElement('button');
      if (!existing) {
        badge.type = 'button';
        badge.setAttribute('data-liftbar-turn-badge', '');
        badge.setAttribute('aria-haspopup', 'dialog');
        badge.setAttribute('aria-expanded', 'false');
        badge.innerHTML = DB_SVG + '<span data-liftbar-turn-label></span>';
        bindTriggerEvents(badge, () => ({ kind: 'turn', anchor: badge, turnIndex }));
        actionRow.append(badge);
      }
      badge.setAttribute('data-liftbar-turn-index', String(turnIndex));
      const labelSpan = badge.querySelector('[data-liftbar-turn-label]');
      if (labelSpan && labelSpan.textContent !== label) labelSpan.textContent = label;
    }
  }

  function appendRows(pairs) {
    const els = [];
    for (const entry of pairs) {
      if (entry === 'divider') {
        const div = document.createElement('div');
        div.setAttribute('data-liftbar-popover-divider', '');
        els.push(div);
        continue;
      }
      if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
        if (entry.nodeType === 1) els.push(entry);
        continue;
      }
      const [k, v] = entry;
      const dt = document.createElement('dt');
      if (k && typeof k === 'object' && k.swatch) {
        dt.setAttribute('data-liftbar-legend-label', '');
        const sw = document.createElement('span');
        sw.setAttribute('data-liftbar-swatch', k.swatch);
        dt.append(sw, document.createTextNode(k.label));
      } else {
        dt.textContent = k;
      }
      const dd = document.createElement('dd');
      dd.textContent = v;
      els.push(dt, dd);
    }
    popDl.replaceChildren(...els);
  }

  function buildContextSection(ctx) {
    const items = [];
    if (!ctx || !ctx.max) {
      items.push(['上下文', '暂无数据']);
      return items;
    }
    const pct = Math.min(100, Math.max(0, (ctx.used / ctx.max) * 100));
    const pctText = `${Math.round(pct)}%`;
    const head = document.createElement('div');
    head.setAttribute('data-liftbar-popover-section-head', '');
    const title = document.createElement('span');
    title.setAttribute('data-liftbar-popover-section-title', '');
    const pctStrong = document.createElement('strong');
    pctStrong.textContent = pctText;
    title.append(document.createTextNode('上下文已用 '), pctStrong);
    const meta = document.createElement('span');
    meta.setAttribute('data-liftbar-popover-section-meta', '');
    meta.textContent = `~${metrics.formatTokensCompact(ctx.used)} / ${metrics.formatTokensCompact(ctx.max)}`;
    head.append(title, meta);
    items.push(head);

    if (ctx.breakdown) {
      const barEl = document.createElement('div');
      barEl.setAttribute('data-liftbar-ctx-bar', '');
      const segments = [
        ['system', ctx.breakdown.system, '系统提示词'],
        ['tools', ctx.breakdown.tools, '工具定义'],
        ['messages', ctx.breakdown.messages, '对话消息'],
      ];
      for (const [key, val] of segments) {
        if (val <= 0) continue;
        const seg = document.createElement('span');
        seg.setAttribute('data-liftbar-ctx-seg', key);
        seg.style.width = `${Math.max(0.5, (val / ctx.max) * 100)}%`;
        barEl.append(seg);
      }
      items.push(barEl);
      for (const [key, val, label] of segments) {
        items.push([{ swatch: key, label }, `~${metrics.formatTokensCompact(val)}`]);
      }
    } else {
      items.push(['已用 / 上限', `≈ ${metrics.formatTokensFull(ctx.used)} / ${metrics.formatTokensFull(ctx.max)}`]);
    }
    return items;
  }

  function renderPopoverContent(windows, stats) {
    if (!activePop) return;
    if (!activePop.anchor?.isConnected || !isVisible(activePop.anchor)) {
      closePopover(false);
      return;
    }

    if (activePop.kind === 'quota') {
      popTitle.innerHTML = QUOTA_SVG + '<span>额度与用量</span>';
      popTotal.hidden = true;
      popClose.hidden = true;
      const rows = windows.length
        ? windows.map(w => {
            const label = w.period === '5h' ? '5h' : w.period === 'weekly' ? '周' : '额度';
            const reset = metrics.formatResetRelative(w.reset);
            return [label, reset ? `${w.percent}% · ${reset}` : `${w.percent}%`];
          })
        : [['额度', '暂无数据']];
      rows.push(
        ['首 token 平均 (TTFT)', metrics.formatSeconds(stats.avgTtftSec)],
        ['输出速度 (TPS)', metrics.formatTps(stats.tps)],
        'divider',
        ...buildContextSection(stats.context),
        'divider',
      );
      const statHead = document.createElement('div');
      statHead.setAttribute('data-liftbar-popover-section-head', '');
      const sTitle = document.createElement('span');
      sTitle.setAttribute('data-liftbar-popover-section-title', '');
      const sIconWrap = document.createElement('span');
      sIconWrap.style.display = 'inline-flex';
      sIconWrap.innerHTML = GAUGE_SVG;
      const sLabel = document.createElement('strong');
      sLabel.textContent = '会话统计';
      sTitle.append(sIconWrap.firstChild, sLabel);
      const sMeta = document.createElement('span');
      sMeta.setAttribute('data-liftbar-popover-section-meta', '');
      sMeta.textContent = `${stats.userTurns || active?.turns?.length || 0} 轮 ${stats.calls || 0} 步`;
      statHead.append(sTitle, sMeta);
      rows.push(
        statHead,
        ['模型用时', metrics.formatSeconds(stats.modelTimeSec)],
        ['工具调用用时', metrics.formatSeconds(stats.toolTimeSec)],
      );
      if (showTokenInQuotaPopover && stats.total > 0) {
        rows.push(
          'divider',
          ['Token 总用量', `${metrics.formatTokensFull(stats.total)} tok`],
          ['缓存命中', metrics.formatCacheHit(stats.cacheHit)],
          ['未缓存输入', `${metrics.formatTokensFull(stats.input)} tok`],
          ['缓存读取', `${metrics.formatTokensFull(stats.cacheRead)} tok`],
        );
        if (stats.cacheWrite > 0) rows.push(['缓存写入', `${metrics.formatTokensFull(stats.cacheWrite)} tok`]);
        rows.push(['输出', `${metrics.formatTokensFull(stats.output)} tok`]);
      }
      appendRows(rows);
    } else if (activePop.kind === 'tokens') {
      popTitle.innerHTML = DB_SVG + '<span>Token 用量</span>';
      popTotal.hidden = false;
      popTotal.textContent = `${metrics.formatTokensFull(stats.total)} tok`;
      popClose.hidden = true;
      const rows = [
        ['命中', metrics.formatCacheHit(stats.cacheHit)],
        ['未缓存输入', `${metrics.formatTokensFull(stats.input)} tok`],
        ['缓存读取', `${metrics.formatTokensFull(stats.cacheRead)} tok`],
      ];
      if (stats.cacheWrite > 0) rows.push(['缓存写入', `${metrics.formatTokensFull(stats.cacheWrite)} tok`]);
      rows.push(['输出', `${metrics.formatTokensFull(stats.output)} tok`]);
      appendRows(rows);
    } else if (activePop.kind === 'turn') {
      const turn = active?.turns?.[activePop.turnIndex];
      if (!turn) {
        closePopover(false);
        return;
      }
      popTitle.innerHTML = DB_SVG + '<span>本轮用量</span>';
      popTotal.hidden = false;
      popTotal.textContent = `${metrics.formatTokensFull(turn.total)} tok`;
      popClose.hidden = true;
      const rows = [];
      const displayModel = turn.modelName || active?.model || '';
      if (displayModel) rows.push(['模型', displayModel]);
      rows.push(
        ['缓存命中', metrics.formatCacheHit(turn.cacheHit)],
        ['未缓存输入', `${metrics.formatTokensFull(turn.input)} tok`],
        ['缓存读取', `${metrics.formatTokensFull(turn.cacheRead)} tok`],
      );
      if (turn.cacheWrite > 0) rows.push(['缓存写入', `${metrics.formatTokensFull(turn.cacheWrite)} tok`]);
      rows.push(['输出', `${metrics.formatTokensFull(turn.output)} tok`]);
      appendRows(rows);
    }

    const rect = activePop.anchor.getBoundingClientRect();
    if (activePop.kind === 'turn') {
      const view = activePop.anchor.closest(VIEW_SELECTOR);
      const bounds = view ? view.getBoundingClientRect() : { top: 0, bottom: window.innerHeight };
      if (rect.bottom < bounds.top + 8 || rect.top > bounds.bottom - 8) {
        closePopover(false);
        return;
      }
    }
    popover.hidden = false;
    const popRect = popover.getBoundingClientRect();
    const left = Math.max(12, Math.min((rect.left + rect.right - popRect.width) / 2, window.innerWidth - popRect.width - 12));
    popover.style.left = `${left}px`;
    // Prefer opening above anchor; fall back below if close to top edge.
    const spaceAbove = rect.top - 16;
    if (spaceAbove >= Math.min(popRect.height, 140) || rect.bottom + popRect.height > window.innerHeight) {
      popover.style.bottom = `${window.innerHeight - rect.top + 8}px`;
      popover.style.top = 'auto';
      popover.style.maxHeight = `${Math.max(80, spaceAbove)}px`;
    } else {
      popover.style.top = `${rect.bottom + 8}px`;
      popover.style.bottom = 'auto';
      popover.style.maxHeight = `${Math.max(80, window.innerHeight - rect.bottom - 16)}px`;
    }
  }

  function clearPopTimers() {
    if (openTimer) { clearTimeout(openTimer); openTimer = 0; }
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = 0; }
  }

  function openPopover(spec, pinned) {
    clearPopTimers();
    if (activePop && activePop.anchor !== spec.anchor) {
      activePop.anchor.setAttribute('aria-expanded', 'false');
    }
    activePop = { ...spec, pinned };
    activePop.anchor.setAttribute('aria-expanded', 'true');
    scheduleRender();
  }

  function closePopover(restoreFocus) {
    clearPopTimers();
    if (!activePop) return;
    const prevAnchor = activePop.anchor;
    prevAnchor.setAttribute('aria-expanded', 'false');
    activePop = null;
    popover.hidden = true;
    if (restoreFocus && prevAnchor.isConnected) {
      prevAnchor.focus({ preventScroll: true });
    }
  }

  function bindTriggerEvents(el, getSpec) {
    el.addEventListener('pointerenter', () => {
      if (activePop?.pinned) return;
      clearPopTimers();
      openTimer = window.setTimeout(() => {
        openTimer = 0;
        openPopover(getSpec(), false);
      }, 120);
    }, { signal });

    el.addEventListener('pointerleave', () => {
      if (activePop?.pinned) return;
      if (openTimer) { clearTimeout(openTimer); openTimer = 0; }
      closeTimer = window.setTimeout(() => {
        closeTimer = 0;
        if (activePop && !activePop.pinned) closePopover(false);
      }, 180);
    }, { signal });

    el.addEventListener('click', ev => {
      if (bar.hasAttribute('data-liftbar-dimmed') && bar.contains(el)) return;
      ev.stopPropagation();
      const spec = getSpec();
      if (activePop?.anchor === el && activePop.pinned) {
        closePopover(true);
      } else {
        openPopover(spec, true);
      }
    }, { signal });
  }

  bindTriggerEvents(quotaPill, () => ({ kind: 'quota', anchor: quotaPill }));
  bindTriggerEvents(tokenPill, () => ({ kind: 'tokens', anchor: tokenPill }));

  popover.addEventListener('pointerenter', () => {
    if (closeTimer) { clearTimeout(closeTimer); closeTimer = 0; }
  }, { signal });
  popover.addEventListener('pointerleave', () => {
    if (activePop && !activePop.pinned) {
      closeTimer = window.setTimeout(() => {
        closeTimer = 0;
        if (activePop && !activePop.pinned) closePopover(false);
      }, 180);
    }
  }, { signal });
  popClose.addEventListener('click', ev => {
    ev.stopPropagation();
    closePopover(true);
  }, { signal });

  document.addEventListener('pointerdown', ev => {
    if (!activePop) return;
    const t = ev.target;
    if (popover.contains(t) || activePop.anchor.contains(t)) return;
    closePopover(false);
  }, { signal, capture: true });

  document.addEventListener('keydown', ev => {
    if (ev.key === 'Escape' && activePop) closePopover(true);
  }, { signal });

  const resizeObserver = new ResizeObserver(scheduleRender);

  function render() {
    if (signal.aborted) return;
    const scope = findChatScope();
    const token = readCsrfToken();
    const switched = syncScope(scope, token);
    if (switched && token && active) {
      void refreshSession(active, token);
    }

    if (observedFooter !== scope?.footer) {
      resizeObserver.disconnect();
      observedFooter = scope?.footer || null;
      if (observedFooter) {
        resizeObserver.observe(observedFooter);
        for (const child of observedFooter.children) resizeObserver.observe(child);
      }
    }

    if (!scope) {
      bar.hidden = true;
      closePopover(false);
      return;
    }

    const windows = metrics.quotaWindows(quotaState.summary, quotaState.status, scope.model).slice(0, 2);
    const stats = active?.stats ?? {
      context: null,
      total: 0,
      input: 0,
      cacheRead: 0,
      cacheWrite: 0,
      output: 0,
      cacheHit: null,
      avgTtftSec: null,
      tps: null,
    };

    const qSig = JSON.stringify({ has: Boolean(active && (!active.loaded || stats.total > 0)), w: windows, c: stats.context, t: stats.tps });
    if (qSig !== lastQuotaSig) {
      buildQuotaPill(windows, stats);
      lastQuotaSig = qSig;
    }

    const tSig = JSON.stringify({ tot: stats.total, hit: stats.cacheHit });
    if (tSig !== lastTokenSig) {
      buildTokenPill(stats);
      lastTokenSig = tSig;
    }

    bar.hidden = false;
    if (scope.dimmed) {
      bar.setAttribute('data-liftbar-dimmed', '');
      closePopover(false);
    } else {
      bar.removeAttribute('data-liftbar-dimmed');
    }
    const placed = positionBar(scope.footer);
    bar.hidden = !placed;

    renderTurnBadges(scope);

    if (activePop) {
      renderPopoverContent(windows, stats);
    }
  }

  function scheduleRender() {
    if (renderQueued || signal.aborted) return;
    renderQueued = true;
    requestAnimationFrame(() => {
      renderQueued = false;
      render();
    });
  }

  const mutationObserver = new MutationObserver(records => {
    if (records.every(rec => isOwnNode(rec.target))) return;
    scheduleRender();
  });
  mutationObserver.observe(document.body, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-cascade-id', 'data-model-label', 'hidden', 'class', 'inert', 'aria-hidden'],
  });

  window.addEventListener('resize', scheduleRender, { signal });
  document.addEventListener('scroll', () => {
    if (activePop) scheduleRender();
  }, { signal, capture: true, passive: true });

  function tick() {
    if (signal.aborted) return;
    const token = readCsrfToken();
    const scope = findChatScope();
    syncScope(scope, token);
    if (token) {
      refreshQuota(token);
      if (active) void refreshSession(active, token);
    }
    scheduleRender();
  }

  const intervalId = window.setInterval(tick, 2000);

  function dispose() {
    lifecycle.abort();
    clearPopTimers();
    window.clearInterval(intervalId);
    resizeObserver.disconnect();
    mutationObserver.disconnect();
    bar.remove();
    popover.remove();
    styleEl.remove();
    document.querySelectorAll('[data-liftbar-turn-badge]').forEach(el => el.remove());
    sessionCache.clear();
    if (window.__liftBar?.version === version) {
      delete window.__liftBar;
    }
  }

  window.__liftBar = { version, refresh: tick, dispose };
  tick();
  return { status: 'mounted', version };
})
