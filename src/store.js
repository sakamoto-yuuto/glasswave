'use strict';

/**
 * 轻量级本地 JSON 持久化：
 *   - ~/.music-agent/state.json   播放器偏好（音量、循环/随机模式、已勾选来源、上次队列、播放历史）
 *   - ~/.music-agent/library.json 我的喜欢与自定义歌单
 *
 * 采用防抖 + 临时文件原子替换写入，避免频繁磁盘 IO 或写坏文件。
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const config = require('./config');

const STATE_FILE = path.join(config.DATA_DIR, 'state.json');
const LIBRARY_FILE = path.join(config.DATA_DIR, 'library.json');

const pendingWrites = new Map(); // filePath -> { timer, getData }

function readJsonSafe(filePath, fallback) {
  try {
    const raw = fs.readFileSync(filePath, 'utf8');
    const parsed = JSON.parse(raw);
    return parsed && typeof parsed === 'object' ? parsed : fallback;
  } catch {
    return fallback;
  }
}

function writeJsonAtomic(filePath, data) {
  const tmp = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
    fs.renameSync(tmp, filePath);
  } catch {
    try {
      if (fs.existsSync(tmp)) fs.unlinkSync(tmp);
    } catch {
      // ignore
    }
  }
}

function scheduleWrite(filePath, getData, delayMs = 250) {
  if (pendingWrites.has(filePath)) {
    clearTimeout(pendingWrites.get(filePath).timer);
  }
  const timer = setTimeout(() => {
    pendingWrites.delete(filePath);
    writeJsonAtomic(filePath, getData());
  }, delayMs);
  timer.unref?.();
  pendingWrites.set(filePath, { timer, getData });
}

function flushPendingWrites() {
  for (const [filePath, entry] of [...pendingWrites.entries()]) {
    clearTimeout(entry.timer);
    pendingWrites.delete(filePath);
    writeJsonAtomic(filePath, entry.getData());
  }
}

process.once('beforeExit', flushPendingWrites);
process.once('SIGINT', () => {
  flushPendingWrites();
  process.exit(0);
});
process.once('SIGTERM', () => {
  flushPendingWrites();
  process.exit(0);
});

function loadPlayerState() {
  const raw = readJsonSafe(STATE_FILE, {});
  const repeatMode = ['off', 'all', 'one'].includes(raw.repeatMode) ? raw.repeatMode : 'off';
  return {
    volume: typeof raw.volume === 'number' && Number.isFinite(raw.volume) ? Math.min(1, Math.max(0, raw.volume)) : 0.8,
    muted: Boolean(raw.muted),
    repeatMode,
    shuffle: Boolean(raw.shuffle),
    playSources: Array.isArray(raw.playSources) ? raw.playSources.filter((s) => typeof s === 'string') : null,
    searchSources: Array.isArray(raw.searchSources) ? raw.searchSources.filter((s) => typeof s === 'string') : null,
    queue: Array.isArray(raw.queue) ? raw.queue.slice(0, 500) : [],
    index: typeof raw.index === 'number' ? raw.index : -1,
    history: Array.isArray(raw.history) ? raw.history.slice(0, 100) : [],
  };
}

function savePlayerState(snapshotData) {
  scheduleWrite(STATE_FILE, () => ({
    version: 2,
    volume: snapshotData.volume,
    muted: snapshotData.muted,
    repeatMode: snapshotData.repeatMode,
    shuffle: snapshotData.shuffle,
    playSources: snapshotData.playSources || null,
    searchSources: snapshotData.searchSources || null,
    queue: (snapshotData.queue || []).slice(0, 500),
    index: snapshotData.index ?? -1,
    history: (snapshotData.history || []).slice(0, 100),
    savedAt: Date.now(),
  }));
}

function loadLibrary() {
  const raw = readJsonSafe(LIBRARY_FILE, {});
  const favorites = Array.isArray(raw.favorites) ? raw.favorites : [];
  const playlists = Array.isArray(raw.playlists) ? raw.playlists : [];
  return { favorites, playlists };
}

function saveLibrary(library) {
  scheduleWrite(
    LIBRARY_FILE,
    () => ({
      version: 1,
      favorites: library.favorites || [],
      playlists: library.playlists || [],
      savedAt: Date.now(),
    }),
    150
  );
}

function createPlaylistId() {
  return `pl_${crypto.randomBytes(6).toString('hex')}`;
}

module.exports = {
  STATE_FILE,
  LIBRARY_FILE,
  loadPlayerState,
  savePlayerState,
  loadLibrary,
  saveLibrary,
  flushPendingWrites,
  createPlaylistId,
};
