#!/usr/bin/env node
// Zero-dependency CDP watcher daemon for QC Quota Capsule.
// Uses Node.js built-in fetch + WebSocket (Node >= 22).

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const LAUNCHD_LABEL = 'com.qingcheng.qc-quota-capsule';
const PORT_FILE = process.env.AGY_DEVTOOLS_PORT_FILE ||
  path.join(os.homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
const POLL_MS = 2500;
const SOURCE_FILES = [
  path.join(__dirname, 'styles.css'),
  path.join(__dirname, 'capsule.js'),
  path.join(__dirname, 'metrics.js'),
];

const args = new Set(process.argv.slice(2));
const MODE_ONCE = args.has('--once');
const MODE_REMOVE = args.has('--remove');
const MODE_STATUS = args.has('--status');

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
    const version = `qc-cap-${hash}`;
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

async function runStatus() {
  const daemon = readLaunchdStatus();
  const port = readPort();
  if (!port) {
    console.log(JSON.stringify({ daemon, port: null, targets: [] }, null, 2));
    return;
  }
  const targets = await listPageTargets(port);
  const states = [];
  for (const t of targets) {
    try {
      const v = await evalOnTarget(t.webSocketDebuggerUrl, 'window.__qcQuotaCapsule?.version || null');
      states.push({ id: t.id, title: t.title, mountedVersion: v });
    } catch (err) {
      states.push({ id: t.id, title: t.title, error: err.message });
    }
  }
  console.log(JSON.stringify({ daemon, port, targets: states }, null, 2));
}

async function runRemove() {
  const port = readPort();
  if (!port) return;
  const targets = await listPageTargets(port);
  for (const t of targets) {
    try {
      await evalOnTarget(t.webSocketDebuggerUrl, 'window.__qcQuotaCapsule?.dispose?.(); true');
      console.log(`[qc-capsule] removed from ${t.id}`);
    } catch (err) {
      console.error(`[qc-capsule] remove failed on ${t.id}: ${err.message}`);
    }
  }
}

const targetVersions = new Map();
let lastStateNote = '';

function noteOnce(msg) {
  if (msg !== lastStateNote) {
    lastStateNote = msg;
    console.log(`[${new Date().toISOString()}] ${msg}`);
  }
}

async function syncOnce() {
  const bundle = getBundle();
  const port = readPort();
  if (!port) {
    targetVersions.clear();
    noteOnce(`waiting for DevToolsActivePort (${PORT_FILE})`);
    return false;
  }
  const targets = await listPageTargets(port);
  if (!targets.length) {
    targetVersions.clear();
    noteOnce(`port ${port} active, no Antigravity page target yet`);
    return false;
  }
  const alive = new Set(targets.map(t => t.id));
  for (const id of targetVersions.keys()) {
    if (!alive.has(id)) targetVersions.delete(id);
  }
  let ok = false;
  for (const t of targets) {
    try {
      const current = await evalOnTarget(t.webSocketDebuggerUrl, 'window.__qcQuotaCapsule?.version || null');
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
} else if (MODE_REMOVE) {
  await runRemove();
} else if (MODE_ONCE) {
  const ok = await syncOnce();
  if (!ok) process.exit(1);
} else {
  let stopping = false;
  const stop = () => { stopping = true; process.exit(0); };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  process.on('uncaughtException', err => {
    console.error(`[${new Date().toISOString()}] uncaughtException: ${err?.message || err}`);
  });
  process.on('unhandledRejection', err => {
    console.error(`[${new Date().toISOString()}] unhandledRejection: ${err?.message || err}`);
  });
  console.log(`[${new Date().toISOString()}] qc-quota-capsule daemon started (${getBundle().version})`);
  while (!stopping) {
    try {
      await syncOnce();
    } catch (err) {
      noteOnce(`sync error: ${err?.message || err}`);
    }
    await new Promise(r => setTimeout(r, POLL_MS));
  }
}
