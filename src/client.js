'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const config = require('./config');

let ensured = false;

async function health(timeout = 700) {
  try {
    const res = await fetch(`${config.BASE_URL}/api/health`, {
      signal: AbortSignal.timeout(timeout),
    });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  }
}

async function ensureServer() {
  if (ensured) {
    const h = await health(500);
    if (h?.ok) return h;
    ensured = false;
  }
  let h = await health(900);
  if (h?.ok) {
    ensured = true;
    return h;
  }
  fs.mkdirSync(config.DATA_DIR, { recursive: true });
  const logPath = path.join(config.DATA_DIR, 'server.log');
  const logFd = fs.openSync(logPath, 'a');
  try {
    const child = spawn(process.execPath, [path.join(__dirname, 'server.js')], {
      detached: true,
      stdio: ['ignore', logFd, logFd],
      env: process.env,
    });
    child.on('error', () => {});
    child.unref();
  } finally {
    try {
      fs.closeSync(logFd);
    } catch {
      // ignore
    }
  }
  for (let i = 0; i < 80; i++) {
    await new Promise((r) => setTimeout(r, 150));
    h = await health(400);
    if (h?.ok) {
      ensured = true;
      return h;
    }
  }
  throw new Error(`music-agent server 启动超时，请查看 ${logPath}`);
}

async function api(pathname, { method = 'GET', body, timeout = 180000 } = {}) {
  await ensureServer();
  const res = await fetch(`${config.BASE_URL}${pathname}`, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : undefined,
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(timeout),
  });
  const text = await res.text();
  let data;
  try {
    data = text ? JSON.parse(text) : {};
  } catch {
    data = { raw: text };
  }
  if (!res.ok) {
    const err = new Error(data?.error || data?.message || `HTTP ${res.status}`);
    err.data = data;
    throw err;
  }
  return data;
}

module.exports = { api, ensureServer, health };
