#!/usr/bin/env node
// Zero-dependency CDP watcher daemon for QC Quota Capsule.
// Uses Node.js built-in fetch + WebSocket (Node >= 22).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createMetrics } from './metrics.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT_FILE = process.env.AGY_DEVTOOLS_PORT_FILE ||
  path.join(os.homedir(), 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort');
const POLL_MS = 2500;

const args = new Set(process.argv.slice(2));
const MODE_ONCE = args.has('--once');
const MODE_REMOVE = args.has('--remove');
const MODE_STATUS = args.has('--status');

function loadBundle() {
  const css = fs.readFileSync(path.join(__dirname, 'styles.css'), 'utf8');
  const capsuleSrc = fs.readFileSync(path.join(__dirname, 'capsule.js'), 'utf8').trim();
  const hash = crypto
    .createHash('sha256')
    .update(css)
    .update(capsuleSrc)
    .update(createMetrics.toString())
    .digest('hex')
    .slice(0, 12);
  const version = `qc-cap-${hash}`;
  const expression = `${capsuleSrc}(${JSON.stringify(version)}, ${JSON.stringify(css)}, ${createMetrics.toString()})`;
  return { version, expression };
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
  let seq = 1;
  const openTimer = setTimeout(() => ws.close(), 4000);
  try {
    await new Promise((resolve, reject) => {
      ws.addEventListener('open', resolve, { once: true });
      ws.addEventListener('error', () => reject(new Error('ws_open_error')), { once: true });
      ws.addEventListener('close', () => reject(new Error('ws_closed')), { once: true });
    });
    clearTimeout(openTimer);
    const id = seq++;
    const result = await new Promise((resolve, reject) => {
      const rpcTimer = setTimeout(() => reject(new Error('ws_timeout')), 5000);
      const onMsg = ev => {
        try {
          const msg = JSON.parse(String(ev.data));
          if (msg.id !== id) return;
          clearTimeout(rpcTimer);
          ws.removeEventListener('message', onMsg);
          if (msg.error) reject(new Error(msg.error.message || 'cdp_error'));
          else if (msg.result?.exceptionDetails) {
            reject(new Error(msg.result.exceptionDetails.text || 'js_exception'));
          } else {
            resolve(msg.result?.result?.value);
          }
        } catch (err) {
          clearTimeout(rpcTimer);
          reject(err);
        }
      };
      ws.addEventListener('message', onMsg);
      ws.send(JSON.stringify({
        id,
        method: 'Runtime.evaluate',
        params: { expression, returnByValue: true, awaitPromise: false },
      }));
    });
    return result;
  } finally {
    clearTimeout(openTimer);
    try { ws.close(); } catch {}
  }
}

async function runStatus() {
  const port = readPort();
  if (!port) {
    console.log(JSON.stringify({ port: null, targets: 0, mounted: false }));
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
  console.log(JSON.stringify({ port, targets: states }, null, 2));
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

const bundle = loadBundle();
const targetVersions = new Map();
let lastStateNote = '';

function noteOnce(msg) {
  if (msg !== lastStateNote) {
    lastStateNote = msg;
    console.log(`[${new Date().toISOString()}] ${msg}`);
  }
}

async function syncOnce() {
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
  console.log(`[${new Date().toISOString()}] qc-quota-capsule daemon started (${bundle.version})`);
  while (!stopping) {
    await syncOnce();
    await new Promise(r => setTimeout(r, POLL_MS));
  }
}
