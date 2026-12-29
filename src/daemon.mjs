#!/usr/bin/env node
// Zero-dependency CDP watcher daemon for LiftBar (浮力条).
// Uses Node.js built-in fetch + WebSocket (Node >= 22).

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_DIR = path.resolve(__dirname, '..');
const LAUNCHD_LABEL = 'com.qingcheng.lift-bar';
const PORT_FILE = process.env.AGY_DEVTOOLS_PORT_FILE ||
  path.join(os.homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
const POLL_MS = 2500;
const AUTO_UPDATE_ENABLED = process.env.LIFTBAR_AUTO_UPDATE !== '0';
const AUTO_RELAUNCH_ENABLED = process.env.LIFTBAR_AUTO_RELAUNCH !== '0';
const FRESH_LAUNCH_MAX_SEC = 20;
const UPDATE_CHECK_INTERVAL_MS = Math.max(
  60_000,
  Number(process.env.LIFTBAR_UPDATE_INTERVAL_MS || 6 * 60 * 60 * 1000),
);
const SOURCE_FILES = [
  path.join(__dirname, 'styles.css'),
  path.join(__dirname, 'capsule.js'),
  path.join(__dirname, 'metrics.js'),
];
const DAEMON_FILE = path.join(__dirname, 'daemon.mjs');

const args = new Set(process.argv.slice(2));
const MODE_ONCE = args.has('--once');
const MODE_REMOVE = args.has('--remove');
const MODE_STATUS = args.has('--status');
const MODE_UPDATE = args.has('--update');

let cachedBundle = null;
let cachedMtimeKey = '';

function getBundle() {
  try {
    const mtimeKey = SOURCE_FILES.map(f => `${fs.statSync(f).mtimeMs}:${fs.statSync(f).size}`).join('|');
    if (cachedBundle && mtimeKey === cachedMtimeKey) return cachedBundle;
    const css = fs.readFileSync(SOURCE_FILES[0], 'utf8');
    const capsuleSrc = fs.readFileSync(SOURCE_FILES[1], 'utf8').trim();
    const metricsRaw = fs.readFileSync(SOURCE_FILES[2], 'utf8');
    const metricsFactoryExpr =
      `(() => {\n${metricsRaw.replace(/^\s*export\s+function\s+createMetrics\b/m, 'function createMetrics')}\nreturn createMetrics;\n})()`;
    const hash = crypto
      .createHash('sha256')
      .update(css)
      .update(capsuleSrc)
      .update(metricsRaw)
      .digest('hex')
      .slice(0, 12);
    const version = `liftbar-${hash}`;
    const expression = `${capsuleSrc}(${JSON.stringify(version)}, ${JSON.stringify(css)}, ${metricsFactoryExpr})`;
    cachedBundle = { version, expression };
    cachedMtimeKey = mtimeKey;
    return cachedBundle;
  } catch (err) {
    if (cachedBundle) return cachedBundle;
    throw err;
  }
}

function readPort() {
  try {
    const first = fs.readFileSync(PORT_FILE, 'utf8').trim().split('\n')[0]?.trim();
    const port = Number(first);
    return Number.isInteger(port) && port > 0 && port < 65536 ? port : null;
  } catch {
    return null;
  }
}

async function listPageTargets(port) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 2000);
  try {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`, { signal: ctrl.signal });
    if (!res.ok) return [];
    const list = await res.json();
    return list.filter(item =>
      item?.type === 'page' &&
      typeof item.url === 'string' &&
      /^https?:\/\/127\.0\.0\.1:\d+\//.test(item.url) &&
      typeof item.webSocketDebuggerUrl === 'string',
    );
  } catch {
    return [];
  } finally {
    clearTimeout(t);
  }
}

async function evalOnTarget(wsUrl, expression) {
  const ws = new WebSocket(wsUrl);
  let openTimer = 0;
  let rpcTimer = 0;
  try {
    await new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(openTimer);
        fn(val);
      };
      openTimer = setTimeout(() => {
        try { ws.close(); } catch {}
        done(reject, new Error('ws_open_timeout'));
      }, 4000);
      ws.addEventListener('open', () => done(resolve), { once: true });
      ws.addEventListener('error', () => done(reject, new Error('ws_open_error')), { once: true });
      ws.addEventListener('close', () => done(reject, new Error('ws_closed')), { once: true });
    });
    const id = 1;
    const result = await new Promise((resolve, reject) => {
      let settled = false;
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        clearTimeout(rpcTimer);
        ws.removeEventListener('message', onMsg);
        fn(val);
      };
      rpcTimer = setTimeout(() => done(reject, new Error('ws_timeout')), 5000);
      const onMsg = ev => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.id !== id) return;
          if (msg.error) done(reject, new Error(msg.error.message || 'cdp_error'));
          else if (msg.result?.exceptionDetails) {
            done(reject, new Error(msg.result.exceptionDetails.text || 'js_exception'));
          } else {
            done(resolve, msg.result?.result?.value);
          }
        } catch (err) {
          done(reject, err);
        }
      };
      ws.addEventListener('message', onMsg);
      ws.addEventListener('close', () => done(reject, new Error('ws_closed')), { once: true });
      ws.send(JSON.stringify({
        id,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true, awaitPromise: false },
      }));
    });
    return result;
  } finally {
    clearTimeout(openTimer);
    clearTimeout(rpcTimer);
    try { ws.close(); } catch {}
  }
}

function readLaunchdStatus() {
  if (process.platform !== 'darwin') return { supported: false };
  try {
    const uid = os.userInfo().uid;
    const out = execFileSync('launchctl', ['print', `gui/${uid}/${LAUNCHD_LABEL}`], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    const state = /\bstate = (\S+)/.exec(out)?.[1] ?? null;
    const pid = Number(/\bpid = (\d+)/.exec(out)?.[1] ?? 0) || null;
    return { label: LAUNCHD_LABEL, loaded: true, state, pid };
  } catch {
    return { label: LAUNCHD_LABEL, loaded: false, state: null, pid: null };
  }
}

function gitExec(gitArgs, timeout = 15_000) {
  return execFileSync('git', gitArgs, {
    cwd: REPO_DIR,
    encoding: 'utf8',
    timeout,
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function checkAndApplyUpdate() {
  if (!fs.existsSync(path.join(REPO_DIR, '.git'))) {
    return { updated: false, reason: 'not_git_repo' };
  }
  try {
    const branch = gitExec(['rev-parse', '--abbrev-ref', 'HEAD']);
    if (branch !== 'main') return { updated: false, reason: `branch:${branch}` };
    const dirty = gitExec(['status', '--porcelain']);
    if (dirty) return { updated: false, reason: 'dirty_worktree' };

    const daemonHashBefore = crypto.createHash('sha256').update(fs.readFileSync(DAEMON_FILE)).digest('hex');
    gitExec(['fetch', '--quiet', 'origin', 'main']);
    const localHead = gitExec(['rev-parse', 'HEAD']);
    const remoteHead = gitExec(['rev-parse', 'origin/main']);
    if (localHead === remoteHead) {
      return { updated: false, reason: 'up_to_date', head: localHead.slice(0, 7) };
    }
    try {
      gitExec(['merge-base', '--is-ancestor', localHead, remoteHead]);
    } catch {
      return { updated: false, reason: 'diverged' };
    }
    gitExec(['pull', '--ff-only', '--quiet', 'origin', 'main']);
    const nextHead = gitExec(['rev-parse', 'HEAD']);
    const daemonHashAfter = crypto.createHash('sha256').update(fs.readFileSync(DAEMON_FILE)).digest('hex');
    return {
      updated: true,
      from: localHead.slice(0, 7),
      to: nextHead.slice(0, 7),
      restartRequired: daemonHashBefore !== daemonHashAfter,
    };
  } catch (err) {
    return { updated: false, reason: 'error', message: String(err?.message || err).split('\n')[0] };
  }
}

async function runStatus() {
  const daemon = readLaunchdStatus();
  let gitHead = null;
  try { gitHead = gitExec(['rev-parse', '--short', 'HEAD'], 3000); } catch {}
  const autoUpdate = {
    enabled: AUTO_UPDATE_ENABLED,
    intervalMinutes: Math.round(UPDATE_CHECK_INTERVAL_MS / 60_000),
    head: gitHead,
  };
  const autoRelaunch = {
    enabled: AUTO_RELAUNCH_ENABLED,
    freshLaunchMaxSec: FRESH_LAUNCH_MAX_SEC,
  };
  const port = readPort();
  if (!port) {
    console.log(JSON.stringify({ daemon, autoUpdate, autoRelaunch, port: null, targets: [] }, null, 2));
    return;
  }
  const targets = await listPageTargets(port);
  const states = [];
  for (const t of targets) {
    try {
      const v = await evalOnTarget(t.webSocketDebuggerUrl, 'window.__liftBar?.version || null');
      states.push({ id: t.id, title: t.title, mountedVersion: v });
    } catch (err) {
      states.push({ id: t.id, title: t.title, error: err.message });
    }
  }
  console.log(JSON.stringify({ daemon, autoUpdate, autoRelaunch, port, targets: states }, null, 2));
}

async function runRemove() {
  const port = readPort();
  if (!port) return;
  const targets = await listPageTargets(port);
  for (const t of targets) {
    try {
      await evalOnTarget(t.webSocketDebuggerUrl, 'window.__liftBar?.dispose?.(); window.__qcQuotaCapsule?.dispose?.(); true');
      console.log(`[lift-bar] removed from ${t.id}`);
    } catch (err) {
      console.error(`[lift-bar] remove failed on ${t.id}: ${err.message}`);
    }
  }
}

const targetVersions = new Map();
const attemptedRelaunchPids = new Set();
let relaunchTimestamps = [];
let relaunchBusy = false;
let lastStateNote = '';

function noteOnce(msg) {
  if (msg !== lastStateNote) {
    lastStateNote = msg;
    console.log(`[${new Date().toISOString()}] ${msg}`);
  }
}

function parseEtimeSeconds(etime) {
  const s = String(etime || '').trim();
  const m = /^(?:(\d+)-)?(?:(\d+):)?(\d+):(\d+)$/.exec(s);
  if (!m) return null;
  const days = Number(m[1] || 0);
  const hours = Number(m[2] || 0);
  const mins = Number(m[3] || 0);
  const secs = Number(m[4] || 0);
  return days * 86400 + hours * 3600 + mins * 60 + secs;
}

function findMainAntigravityProc() {
  if (process.platform !== 'darwin') return null;
  try {
    const out = execFileSync('ps', ['-axo', 'pid=,etime=,command='], {
      encoding: 'utf8',
      timeout: 3000,
      stdio: ['ignore', 'pipe', 'ignore'],
    });
    for (const line of out.split('\n')) {
      const m = /^\s*(\d+)\s+(\S+)\s+(.+)$/.exec(line);
      if (!m) continue;
      const [, pidStr, etime, cmd] = m;
      if (!cmd.startsWith('/Applications/Antigravity.app/Contents/MacOS/Antigravity')) continue;
      if (cmd.includes('Helper') || cmd.includes('--type=')) continue;
      return {
        pid: Number(pidStr),
        ageSec: parseEtimeSeconds(etime),
        hasCdp: cmd.includes('--remote-debugging-port'),
      };
    }
    return null;
  } catch {
    return null;
  }
}

async function maybeAutoRelaunchAntigravity() {
  if (!AUTO_RELAUNCH_ENABLED || relaunchBusy || process.platform !== 'darwin') return false;
  const proc = findMainAntigravityProc();
  if (!proc || proc.hasCdp) return false;
  if (attemptedRelaunchPids.has(proc.pid)) return false;
  if (proc.ageSec === null || proc.ageSec > FRESH_LAUNCH_MAX_SEC) return false;

  const now = Date.now();
  relaunchTimestamps = relaunchTimestamps.filter(ts => now - ts < 60_000);
  if (relaunchTimestamps.length >= 2) {
    noteOnce('auto-relaunch rate-limited (2/min); skipping');
    return false;
  }

  relaunchBusy = true;
  attemptedRelaunchPids.add(proc.pid);
  if (attemptedRelaunchPids.size > 50) {
    attemptedRelaunchPids.delete(attemptedRelaunchPids.values().next().value);
  }
  relaunchTimestamps.push(now);

  try {
    console.log(`[${new Date().toISOString()}] fresh Antigravity pid=${proc.pid} (age=${proc.ageSec}s) missing CDP port; relaunching`);
    try {
      execFileSync('osascript', ['-e', 'tell application "Antigravity" to quit'], {
        timeout: 4000,
        stdio: 'ignore',
      });
    } catch {}

    let exited = false;
    for (let i = 0; i < 24; i += 1) {
      await new Promise(r => setTimeout(r, 250));
      const still = findMainAntigravityProc();
      if (!still || still.pid !== proc.pid) {
        exited = true;
        break;
      }
    }
    if (!exited) {
      console.log(`[${new Date().toISOString()}] Antigravity pid=${proc.pid} did not exit within 6s; skipping relaunch`);
      return false;
    }
    await new Promise(r => setTimeout(r, 300));
    execFileSync('open', ['-a', 'Antigravity', '--args', '--remote-debugging-port=0'], {
      timeout: 5000,
      stdio: 'ignore',
    });
    return true;
  } catch (err) {
    console.error(`[${new Date().toISOString()}] auto-relaunch error: ${err?.message || err}`);
    return false;
  } finally {
    relaunchBusy = false;
  }
}

async function syncOnce() {
  const bundle = getBundle();
  const port = readPort();
  if (!port) {
    targetVersions.clear();
    const relaunched = await maybeAutoRelaunchAntigravity();
    if (!relaunched) {
      noteOnce(`waiting for DevToolsActivePort (${PORT_FILE})`);
    }
    return false;
  }
  const targets = await listPageTargets(port);
  if (!targets.length) {
    targetVersions.clear();
    const relaunched = await maybeAutoRelaunchAntigravity();
    if (!relaunched) {
      noteOnce(`port ${port} active, no Antigravity page target yet`);
    }
    return false;
  }
  const alive = new Set(targets.map(t => t.id));
  for (const id of targetVersions.keys()) {
    if (!alive.has(id)) targetVersions.delete(id);
  }
  let ok = false;
  for (const t of targets) {
    try {
      const current = await evalOnTarget(t.webSocketDebuggerUrl, 'window.__liftBar?.version || null');
      if (current === bundle.version) {
        if (targetVersions.get(t.id) !== `${bundle.version}:already-mounted`) {
          targetVersions.set(t.id, `${bundle.version}:already-mounted`);
          lastStateNote = `watching ${bundle.version}`;
        }
        ok = true;
        continue;
      }
      const res = await evalOnTarget(t.webSocketDebuggerUrl, bundle.expression);
      const status = res?.status || 'ok';
      if (status === 'mounted') {
        noteOnce(`mounted ${bundle.version} on target ${t.id}`);
      }
      targetVersions.set(t.id, `${bundle.version}:${status}`);
      ok = true;
    } catch (err) {
      noteOnce(`inject error on ${t.id}: ${err.message}`);
    }
  }
  return ok;
}

if (MODE_STATUS) {
  await runStatus();
} else if (MODE_UPDATE) {
  const res = checkAndApplyUpdate();
  console.log(JSON.stringify(res, null, 2));
  if (res.updated && res.restartRequired) {
    console.log('[lift-bar] daemon updated; restart launchd service to apply daemon.mjs changes.');
  }
} else if (MODE_REMOVE) {
  await runRemove();
} else if (MODE_ONCE) {
  const ok = await syncOnce();
  if (!ok) process.exit(1);
} else {
  let stopping = false;
  let nextUpdateAt = Date.now() + 60_000;
  const stop = () => { stopping = true; process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('uncaughtException', err => {
    console.error(`[${new Date().toISOString()}] uncaughtException: ${err?.message || err}`);
  });
  process.on('unhandledRejection', err => {
    console.error(`[${new Date().toISOString()}] unhandledRejection: ${err?.message || err}`);
  });
  console.log(`[${new Date().toISOString()}] lift-bar daemon started (${getBundle().version}, autoUpdate=${AUTO_UPDATE_ENABLED})`);
  while (!stopping) {
    try {
      if (AUTO_UPDATE_ENABLED && Date.now() >= nextUpdateAt) {
        nextUpdateAt = Date.now() + UPDATE_CHECK_INTERVAL_MS;
        const upd = checkAndApplyUpdate();
        if (upd.updated) {
          console.log(`[${new Date().toISOString()}] auto-updated ${upd.from} -> ${upd.to} (restart=${upd.restartRequired})`);
          if (upd.restartRequired) process.exit(0); // launchd KeepAlive brings up new daemon.mjs cleanly.
        }
      }
      await syncOnce();
    } catch (err) {
      noteOnce(`sync error: ${err?.message || err}`);
    }
    await new Promise(r => setTimeout(r, POLL_MS));
  }
}
