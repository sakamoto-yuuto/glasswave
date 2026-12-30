'use strict';

const os = require('os');
const path = require('path');
const fs = require('fs');

const DATA_DIR = path.resolve(
  process.env.MUSIC_AGENT_DATA_DIR || path.join(os.homedir(), '.music-agent')
);

function readCookie() {
  if (process.env.NETEASE_COOKIE) return process.env.NETEASE_COOKIE.trim();
  try {
    return fs.readFileSync(path.join(DATA_DIR, 'netease-cookie.txt'), 'utf8').trim();
  } catch {
    return '';
  }
}

function parsePort(raw, fallback = 8765) {
  const n = Number(raw);
  return Number.isInteger(n) && n >= 1 && n <= 65535 ? n : fallback;
}

function parseHost(raw, fallback = '127.0.0.1') {
  const s = String(raw || '').trim();
  if (!s) return fallback;
  // 仅允许合法 IPv4 / IPv6 / 主机名，拒绝命令行元字符
  if (/^[a-zA-Z0-9._:-]+$/.test(s)) return s;
  return fallback;
}

const PORT = parsePort(process.env.MUSIC_AGENT_PORT || 8765, 8765);
const HOST = parseHost(process.env.MUSIC_AGENT_HOST, '127.0.0.1');
const PUBLIC_HOST = HOST === '0.0.0.0' || HOST === '::' ? '127.0.0.1' : HOST;
const BASE_URL = `http://${PUBLIC_HOST}:${PORT}`;

const DEFAULT_ALLOWED_ORIGINS = [
  `http://127.0.0.1:${PORT}`,
  `http://localhost:${PORT}`,
  'https://sakamoto-yuuto.github.io',
];
const EXTRA_ORIGINS = String(process.env.MUSIC_AGENT_ALLOWED_ORIGINS || '')
  .split(',')
  .map((s) => s.trim().replace(/\/+$/, ''))
  .filter(Boolean);

const DOWNLOAD_DIR = path.resolve(
  process.env.MUSIC_AGENT_DOWNLOAD_DIR || path.join(os.homedir(), 'Music', 'MusicAgent')
);

module.exports = {
  DATA_DIR,
  PORT,
  HOST,
  BASE_URL,
  ALLOWED_ORIGINS: [...new Set([...DEFAULT_ALLOWED_ORIGINS, ...EXTRA_ORIGINS])],
  DOWNLOAD_DIR,
  NETEASE_COOKIE: readCookie(),
  QUALITY: process.env.MUSIC_AGENT_QUALITY || 'exhigh',
  // 默认从补源尽量取无损；慢/大文件可设 MUSIC_AGENT_MP3_ONLY=1
  LOSSLESS: !['1', 'true'].includes(String(process.env.MUSIC_AGENT_MP3_ONLY || '').toLowerCase()),
  // 设为 1 时只用网易云官方接口，不调用第三方补源
  NO_FALLBACK: ['1', 'true'].includes(String(process.env.MUSIC_AGENT_NO_FALLBACK || '').toLowerCase()),
  SOURCES: String(process.env.MUSIC_AGENT_SOURCES || 'kugou,bodian,migu,kuwo')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean),
  NO_OPEN: ['1', 'true'].includes(String(process.env.MUSIC_AGENT_NO_OPEN || '').toLowerCase()),
  CHROME_APP: process.env.MUSIC_AGENT_CHROME || '/Applications/Google Chrome.app',
  VERSION: '0.2.0',
};
