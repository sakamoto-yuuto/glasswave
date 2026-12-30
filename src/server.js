'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { Readable } = require('stream');
const { spawn } = require('child_process');

const config = require('./config');
const resolver = require('./resolver');
const store = require('./store');
const {
  sourceLabel,
  clamp,
  sanitizeFilename,
  mapWithConcurrency,
} = require('./utils');

const INDEX_HTML = path.join(__dirname, '..', 'public', 'index.html');

const sseClients = new Map(); // res -> { id, connectedAt }
const streamTokens = new Map(); // token -> { track, id, audio, created }
const jobs = new Map();
const inFlightPaths = new Set();
const MAX_SSE_CLIENTS = 50;
let playSeq = 0;
let lastOpenAttempt = 0;
let lastManualOpenUi = 0;

// 载入持久化数据
const savedState = store.loadPlayerState();
const library = store.loadLibrary();

// 恢复用户勾选的播放/搜索来源
if (savedState.playSources?.length || savedState.searchSources?.length) {
  try {
    resolver.setSourcesConfig({
      playSources: savedState.playSources?.length ? savedState.playSources : undefined,
      searchSources: savedState.searchSources?.length ? savedState.searchSources : undefined,
    });
  } catch {
    // 忽略非法持久化配置，回退默认来源
  }
}

// 将持久化歌曲元数据回填至解析器缓存，确保重启后 uid 仍可直接操作
resolver.seedTrackCache([
  ...savedState.queue,
  ...savedState.history,
  ...library.favorites,
  ...library.playlists.flatMap((p) => p.tracks || []),
]);

const state = {
  revision: 0,
  current: null,
  queue: savedState.queue.map(publicTrack).filter(Boolean),
  index: savedState.queue.length ? clamp(savedState.index, -1, savedState.queue.length - 1) : -1,
  isPlaying: false,
  position: 0,
  volume: savedState.volume,
  muted: savedState.muted,
  repeatMode: savedState.repeatMode, // 'off' | 'all' | 'one'
  shuffle: savedState.shuffle,
  history: savedState.history.map(publicTrack).filter(Boolean),
  seekId: 0,
  seekTo: null,
  error: null,
  audioClientId: null,
  uiClients: 0,
  updatedAt: Date.now(),
};

function hasSseClientId(clientId) {
  if (!clientId) return false;
  for (const meta of sseClients.values()) {
    if (meta.id === clientId) return true;
  }
  return false;
}

function ensureAudioClient(preferredId = null) {
  if (preferredId && hasSseClientId(preferredId)) {
    state.audioClientId = preferredId;
    return;
  }
  if (state.audioClientId && hasSseClientId(state.audioClientId)) return;
  // 优先选择最近连接的活跃页面作为唯一发声端
  let newest = null;
  for (const meta of sseClients.values()) {
    if (!newest || meta.connectedAt > newest.connectedAt) newest = meta;
  }
  state.audioClientId = newest ? newest.id : null;
}

function publicTrack(track) {
  if (!track) return null;
  const source = track.source || 'netease';
  const sourceId = String(track.sourceId ?? track.id ?? '');
  if (!sourceId) return null;
  return {
    id: sourceId,
    sourceId,
    source,
    sourceLabel: track.sourceLabel || sourceLabel(source),
    uid: track.uid || `${source}:${sourceId}`,
    name: track.name || '(未知歌曲)',
    artists: Array.isArray(track.artists) ? track.artists : [],
    artistText: track.artistText || (Array.isArray(track.artists) ? track.artists.join(' / ') : ''),
    album: track.album || '',
    coverUrl: track.coverUrl || '',
    duration: Number(track.duration) || 0,
    fee: track.fee ?? null,
    extra: track.extra || undefined,
  };
}

function summarizeJobs() {
  return [...jobs.values()]
    .sort((a, b) => b.createdAt - a.createdAt)
    .slice(0, 8)
    .map((j) => ({
      id: j.id,
      type: j.type,
      status: j.status,
      total: j.total,
      completed: j.completed,
      succeeded: j.succeeded,
      failed: j.failed,
      skipped: j.skipped,
      currentItem: j.currentItem,
      createdAt: j.createdAt,
      updatedAt: j.updatedAt,
    }));
}

function snapshot() {
  const srcCfg = resolver.getSourcesConfig();
  return {
    revision: state.revision,
    current: state.current,
    queue: state.queue.map(publicTrack),
    index: state.index,
    isPlaying: state.isPlaying,
    position: Math.round(state.position * 100) / 100,
    volume: state.volume,
    muted: state.muted,
    repeatMode: state.repeatMode,
    shuffle: state.shuffle,
    playSources: srcCfg.playSources,
    searchSources: srcCfg.searchSources,
    availablePlaySources: srcCfg.availablePlaySources,
    availableSearchSources: srcCfg.availableSearchSources,
    favoritesCount: library.favorites.length,
    favoriteUids: library.favorites.map((t) => t.uid),
    playlistsCount: library.playlists.length,
    recentCount: state.history.length,
    jobs: summarizeJobs(),
    seekId: state.seekId,
    seekTo: state.seekTo,
    error: state.error,
    audioClientId: state.audioClientId,
    uiClients: sseClients.size,
    baseUrl: config.BASE_URL,
    downloadDir: config.DOWNLOAD_DIR,
    updatedAt: state.updatedAt,
  };
}

function broadcast(eventName = 'state', dataObj = null) {
  if (!sseClients.size) return;
  const payload = `event: ${eventName}\ndata: ${JSON.stringify(dataObj ?? snapshot())}\n\n`;
  for (const res of [...sseClients.keys()]) {
    try {
      res.write(payload);
    } catch {
      sseClients.delete(res);
      try { res.destroy(); } catch {}
    }
  }
}

function persistState() {
  const srcCfg = resolver.getSourcesConfig();
  store.savePlayerState({
    volume: state.volume,
    muted: state.muted,
    repeatMode: state.repeatMode,
    shuffle: state.shuffle,
    playSources: srcCfg.playSources,
    searchSources: srcCfg.searchSources,
    queue: state.queue,
    index: state.index,
    history: state.history,
  });
}

function bump({ persist = true } = {}) {
  state.revision++;
  state.updatedAt = Date.now();
  state.uiClients = sseClients.size;
  if (persist) persistState();
  broadcast();
}

function recordHistory(track) {
  const pt = publicTrack(track);
  if (!pt) return;
  state.history = [pt, ...state.history.filter((x) => x.uid !== pt.uid)].slice(0, 100);
}

function sendJson(res, status, obj) {
  const body = JSON.stringify(obj);
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Content-Length', Buffer.byteLength(body));
  res.end(body);
}

function readJson(req) {
  return new Promise((resolve, reject) => {
    let data = '';
    req.setEncoding('utf8');
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 5 * 1024 * 1024) {
        reject(new Error('请求体过大'));
        req.destroy();
      }
    });
    req.on('end', () => {
      if (!data) return resolve({});
      try {
        resolve(JSON.parse(data));
      } catch {
        reject(new Error('请求体不是合法 JSON'));
      }
    });
    req.on('error', reject);
  });
}

function spawnDetachedSafe(cmd, args) {
  const child = spawn(cmd, args, { detached: true, stdio: 'ignore' });
  child.on('error', () => {});
  child.unref();
}

function openUi() {
  if (config.NO_OPEN) return false;
  let url;
  try {
    const parsed = new URL(`${config.BASE_URL}/`);
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
    url = parsed.toString();
  } catch {
    return false;
  }
  try {
    if (process.platform === 'darwin') {
      if (fs.existsSync(config.CHROME_APP)) {
        const args = [
          '-na',
          config.CHROME_APP,
          '--args',
          `--app=${url}`,
          '--autoplay-policy=no-user-gesture-required',
          `--user-data-dir=${path.join(config.DATA_DIR, 'chrome-profile')}`,
          '--no-first-run',
          '--no-default-browser-check',
        ];
        spawnDetachedSafe('open', args);
      } else {
        spawnDetachedSafe('open', [url]);
      }
    } else if (process.platform === 'win32') {
      spawnDetachedSafe('cmd', ['/c', 'start', '', url]);
    } else {
      spawnDetachedSafe('xdg-open', [url]);
    }
    return true;
  } catch {
    return false;
  }
}

function maybeOpenUi() {
  if (sseClients.size > 0) return false;
  const now = Date.now();
  if (now - lastOpenAttempt < 6000) return false;
  lastOpenAttempt = now;
  return openUi();
}

function setCurrent(track, audio) {
  const token = crypto.randomBytes(12).toString('hex');
  streamTokens.set(token, { track, id: track.id, audio, created: Date.now() });
  if (streamTokens.size > 24) {
    const oldest = [...streamTokens.entries()].sort((a, b) => a[1].created - b[1].created)[0];
    if (oldest) streamTokens.delete(oldest[0]);
  }
  const pt = publicTrack(track);
  state.current = {
    ...pt,
    audioSource: audio.source,
    audioSourceLabel: sourceLabel(audio.source),
    bitrate: audio.br || null,
    bitrateLabel: resolver.formatLabel(audio.br),
    format: audio.format || 'mp3',
    level: audio.level || null,
    streamToken: token,
    streamUrl: `/api/stream/${token}`,
  };
  recordHistory(pt);
  state.isPlaying = true;
  state.position = 0;
  state.seekTo = null;
  state.error = null;
  bump();
  maybeOpenUi();
}

async function playQueue(queue, index, { wrap = false } = {}) {
  if (!Array.isArray(queue) || !queue.length) throw new Error('播放队列为空');
  const cleanQueue = queue.map(publicTrack).filter(Boolean);
  if (!cleanQueue.length) throw new Error('播放队列为空');
  const start = clamp(Number(index) || 0, 0, cleanQueue.length - 1);
  const seq = ++playSeq;

  const order = [];
  for (let i = start; i < cleanQueue.length; i++) order.push(i);
  if (wrap) {
    for (let i = 0; i < start; i++) order.push(i);
  }

  const errors = [];
  for (const i of order) {
    const track = cleanQueue[i];
    try {
      const audio = await resolver.resolveAudio(track);
      if (seq !== playSeq) return { cancelled: true, state: snapshot() };
      state.queue = cleanQueue;
      state.index = i;
      setCurrent(track, audio);
      return { cancelled: false, state: snapshot() };
    } catch (e) {
      errors.push(`${track.name || track.id}: ${e.message}`);
    }
  }
  throw new Error(errors[errors.length - 1] || '没有可播放的歌曲');
}

function pickNextIndex({ fromEnded = false } = {}) {
  const len = state.queue.length;
  if (!len) return -1;
  if (fromEnded && state.repeatMode === 'one' && state.index >= 0 && state.index < len) {
    return state.index;
  }
  if (state.shuffle && len > 1) {
    let candidate = Math.floor(Math.random() * len);
    if (candidate === state.index) candidate = (candidate + 1) % len;
    return candidate;
  }
  if (state.index + 1 < len) return state.index + 1;
  if (state.repeatMode === 'all') return 0;
  return -1;
}

async function next({ fromEnded = false } = {}) {
  if (!state.queue.length) throw new Error('播放队列为空');
  const target = pickNextIndex({ fromEnded });
  if (target < 0) {
    state.isPlaying = false;
    state.position = 0;
    state.seekTo = null;
    bump();
    return snapshot();
  }
  if (fromEnded && state.repeatMode === 'one' && state.current && target === state.index) {
    state.position = 0;
    state.seekTo = 0;
    state.seekId++;
    state.isPlaying = true;
    bump();
    return snapshot();
  }
  const out = await playQueue(state.queue, target, { wrap: state.repeatMode === 'all' });
  return out.state;
}

async function prev() {
  if (!state.queue.length) throw new Error('播放队列为空');
  if (state.current && state.position > 4) {
    state.position = 0;
    state.seekTo = 0;
    state.seekId++;
    bump();
    return snapshot();
  }
  let target = state.index - 1;
  if (target < 0) {
    if (state.repeatMode === 'all') {
      target = state.queue.length - 1;
    } else if (state.current) {
      state.position = 0;
      state.seekTo = 0;
      state.seekId++;
      bump();
      return snapshot();
    } else {
      target = 0;
    }
  }
  const out = await playQueue(state.queue, target);
  return out.state;
}

// ---------------------------------------------------------------------------
// Queue management helpers
// ---------------------------------------------------------------------------

function addTracksToQueue(tracks, { mode = 'append', dedupe = true } = {}) {
  const incoming = tracks.map(publicTrack).filter(Boolean);
  const existingUids = new Set(state.queue.map((t) => t.uid));
  const toInsert = [];
  let skippedDuplicate = 0;

  for (const t of incoming) {
    if (dedupe && existingUids.has(t.uid)) {
      skippedDuplicate++;
      continue;
    }
    existingUids.add(t.uid);
    toInsert.push(t);
  }

  if (mode === 'next' && state.index >= 0 && state.index < state.queue.length) {
    state.queue.splice(state.index + 1, 0, ...toInsert);
  } else {
    state.queue.push(...toInsert);
  }
  bump();
  return { added: toInsert.length, skippedDuplicate, queueLength: state.queue.length };
}

function removeFromQueue({ indices = [], uids = [] } = {}) {
  const indexSet = new Set(
    (Array.isArray(indices) ? indices : []).map((n) => Number(n)).filter((n) => Number.isInteger(n) && n >= 0)
  );
  const uidSet = new Set((Array.isArray(uids) ? uids : []).map((u) => String(u)));
  if (!indexSet.size && !uidSet.size) return { removed: 0, queueLength: state.queue.length };

  const currentUid = state.current?.uid || null;
  let removed = 0;
  let removedBeforeCurrent = 0;
  let currentRemoved = false;

  const nextQueue = [];
  state.queue.forEach((t, i) => {
    const shouldRemove = indexSet.has(i) || uidSet.has(t.uid);
    if (shouldRemove) {
      removed++;
      if (i < state.index) removedBeforeCurrent++;
      if (i === state.index) currentRemoved = true;
    } else {
      nextQueue.push(t);
    }
  });

  state.queue = nextQueue;
  if (!nextQueue.length) {
    state.index = -1;
    if (currentRemoved) {
      state.isPlaying = false;
      state.current = null;
      state.position = 0;
    }
  } else if (currentRemoved) {
    // 保持当前播放不被打断，只修正索引指向最近位置；或若想切歌由调用方触发
    state.index = clamp(state.index - removedBeforeCurrent, 0, nextQueue.length - 1);
    if (currentUid && nextQueue[state.index]?.uid !== currentUid) {
      state.index = -1;
    }
  } else if (state.index >= 0) {
    state.index = clamp(state.index - removedBeforeCurrent, 0, nextQueue.length - 1);
  }
  bump();
  return { removed, queueLength: state.queue.length };
}

function reorderQueue(from, to) {
  const len = state.queue.length;
  const f = Number(from);
  const t = Number(to);
  if (!Number.isInteger(f) || !Number.isInteger(t) || f < 0 || f >= len || t < 0 || t >= len) {
    throw new Error('无效的队列索引');
  }
  if (f === t) return snapshot();
  const [moved] = state.queue.splice(f, 1);
  state.queue.splice(t, 0, moved);
  if (state.index === f) {
    state.index = t;
  } else if (f < state.index && t >= state.index) {
    state.index--;
  } else if (f > state.index && t <= state.index) {
    state.index++;
  }
  bump();
  return snapshot();
}

function shuffleQueueInPlace() {
  if (state.queue.length <= 1) return snapshot();
  const currentTrack = state.index >= 0 && state.index < state.queue.length ? state.queue[state.index] : null;
  const rest = currentTrack
    ? state.queue.filter((_, i) => i !== state.index)
    : [...state.queue];
  for (let i = rest.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [rest[i], rest[j]] = [rest[j], rest[i]];
  }
  if (currentTrack) {
    state.queue = [currentTrack, ...rest];
    state.index = 0;
  } else {
    state.queue = rest;
  }
  bump();
  return snapshot();
}

// ---------------------------------------------------------------------------
// Batch resolution & download helpers
// ---------------------------------------------------------------------------

async function resolveItemsBatch(items, { concurrency = 3, source } = {}) {
  const list = Array.isArray(items) ? items : [];
  return mapWithConcurrency(list, clamp(concurrency, 1, 6), async (item, index) => {
    try {
      const track = await resolver.resolveTrackItem(item, { source });
      return { index, input: item, ok: true, track: publicTrack(track) };
    } catch (e) {
      return { index, input: item, ok: false, error: e.message || String(e), track: null };
    }
  });
}

async function fetchAudioForDownload(ref, options) {
  let audio = await resolver.resolveAudio(ref, options);
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!resolver.isSafeExternalAudioUrl(audio.url)) {
      throw new Error('不安全的音频下载地址');
    }
    const up = await fetch(audio.url, {
      headers: {
        'User-Agent': resolver.UA,
        'Accept-Encoding': 'identity',
      },
      redirect: 'follow',
      signal: AbortSignal.timeout(60000),
    });
    if (up.url && !resolver.isSafeExternalAudioUrl(up.url)) {
      throw new Error('不安全的音频重定向地址');
    }
    if ([403, 404, 410].includes(up.status)) {
      audio = await resolver.resolveAudio(ref, { ...options, force: true });
      continue;
    }
    if (!up.ok) throw new Error(`下载源返回 HTTP ${up.status}`);
    return { audio, response: up };
  }
  throw new Error('下载地址多次失效');
}

function extFromContentType(ct) {
  if (!ct) return null;
  if (/audio\/flac|flac/i.test(ct)) return 'flac';
  if (/audio\/mpeg|audio\/mp3|mpeg/i.test(ct)) return 'mp3';
  if (/mp4|m4a|aac/i.test(ct)) return 'm4a';
  if (/ogg/i.test(ct)) return 'ogg';
  if (/wav/i.test(ct)) return 'wav';
  return null;
}

function reserveUniquePath(dir, base, ext) {
  let candidate = path.join(dir, `${base}.${ext}`);
  for (let i = 2; fs.existsSync(candidate) || inFlightPaths.has(candidate); i++) {
    candidate = path.join(dir, `${base} (${i}).${ext}`);
  }
  inFlightPaths.add(candidate);
  return candidate;
}

function resolveDownloadDir(subdir) {
  if (!subdir) return config.DOWNLOAD_DIR;
  const clean = String(subdir)
    .split(/[\\/]+/)
    .map((seg) => seg.trim())
    .filter((seg) => seg && seg !== '.' && seg !== '..')
    .map((seg) => sanitizeFilename(seg))
    .filter(Boolean)
    .join(path.sep);
  if (!clean) return config.DOWNLOAD_DIR;
  const resolved = path.resolve(config.DOWNLOAD_DIR, clean);
  if (resolved !== config.DOWNLOAD_DIR && !resolved.startsWith(config.DOWNLOAD_DIR + path.sep)) {
    return config.DOWNLOAD_DIR;
  }
  return resolved;
}

function findExistingAudioFile(dir, base) {
  for (const ext of ['flac', 'mp3', 'm4a', 'ogg', 'wav', 'aac']) {
    const p = path.join(dir, `${base}.${ext}`);
    if (fs.existsSync(p)) {
      const stat = fs.statSync(p);
      if (stat.size > 0) return { path: p, bytes: stat.size, format: ext };
    }
  }
  return null;
}

async function downloadTrack(track, options = {}) {
  const targetDir = resolveDownloadDir(options.subdir);
  const base = sanitizeFilename(`${track.name} - ${track.artistText}`);
  fs.mkdirSync(targetDir, { recursive: true });

  if (options.skipExisting) {
    const existing = findExistingAudioFile(targetDir, base);
    if (existing) {
      return {
        path: existing.path,
        bytes: existing.bytes,
        name: track.name,
        artistText: track.artistText,
        id: track.id,
        uid: track.uid,
        source: track.source,
        sourceLabel: sourceLabel(track.source),
        bitrate: null,
        bitrateLabel: existing.format.toUpperCase(),
        format: existing.format,
        skipped: true,
      };
    }
  }

  const { audio, response } = await fetchAudioForDownload(track, { forDownload: true, ...options });
  const contentType = response.headers.get('content-type');
  const ext = audio.format || extFromContentType(contentType) || 'mp3';
  const outPath = reserveUniquePath(targetDir, base, ext);
  const tmpPath = `${outPath}.${crypto.randomBytes(4).toString('hex')}.part`;
  const body = response.body;
  if (!body) {
    inFlightPaths.delete(outPath);
    throw new Error('下载源没有返回内容');
  }

  const nodeStream = Readable.fromWeb(body);
  const out = fs.createWriteStream(tmpPath);
  let bytes = 0;
  nodeStream.on('data', (chunk) => (bytes += chunk.length));
  try {
    await new Promise((resolve, reject) => {
      out.on('error', reject);
      nodeStream.on('error', reject);
      out.on('finish', resolve);
      nodeStream.pipe(out);
    });
    fs.renameSync(tmpPath, outPath);
  } catch (err) {
    try { out.destroy(); } catch {}
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
    throw err;
  } finally {
    inFlightPaths.delete(outPath);
  }
  return {
    path: outPath,
    bytes,
    name: track.name,
    artistText: track.artistText,
    id: track.id,
    uid: track.uid,
    source: audio.source,
    sourceLabel: sourceLabel(audio.source),
    bitrate: audio.br,
    bitrateLabel: resolver.formatLabel(audio.br),
    format: ext,
    skipped: false,
  };
}

function createJob(type, total) {
  const id = `job_${crypto.randomBytes(5).toString('hex')}`;
  const job = {
    id,
    type,
    status: 'running',
    total,
    completed: 0,
    succeeded: 0,
    failed: 0,
    skipped: 0,
    currentItem: '',
    results: [],
    createdAt: Date.now(),
    updatedAt: Date.now(),
  };
  jobs.set(id, job);
  if (jobs.size > 30) {
    const oldest = [...jobs.values()].sort((a, b) => a.createdAt - b.createdAt)[0];
    if (oldest) jobs.delete(oldest.id);
  }
  bump({ persist: false });
  return job;
}

async function runBatchDownload(items, opts = {}) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) throw new Error('批量下载列表为空');
  const concurrency = clamp(Number(opts.concurrency) || 2, 1, 4);
  const skipExisting = opts.skipExisting !== false; // 默认跳过已存在文件
  const subdir = opts.subdir || '';
  const job = createJob('batch_download', list.length);

  const results = await mapWithConcurrency(list, concurrency, async (item, index) => {
    try {
      const track = await resolver.resolveTrackItem(item, { source: opts.source });
      job.currentItem = `${track.name} — ${track.artistText}`;
      job.updatedAt = Date.now();
      bump({ persist: false });

      const r = await downloadTrack(track, { skipExisting, subdir });
      job.completed++;
      if (r.skipped) job.skipped++;
      else job.succeeded++;
      job.updatedAt = Date.now();
      bump({ persist: false });
      return { index, ok: true, ...r };
    } catch (e) {
      job.completed++;
      job.failed++;
      job.updatedAt = Date.now();
      bump({ persist: false });
      const label =
        typeof item === 'string'
          ? item
          : item?.name || item?.query || item?.uid || item?.id || `#${index + 1}`;
      return { index, ok: false, input: label, error: e.message || String(e) };
    }
  });

  job.status = job.failed === job.total ? 'failed' : 'done';
  job.currentItem = '';
  job.results = results;
  job.updatedAt = Date.now();
  bump({ persist: false });

  const totalBytes = results.reduce((sum, r) => sum + (r.ok ? Number(r.bytes) || 0 : 0), 0);
  return {
    jobId: job.id,
    status: job.status,
    total: job.total,
    succeeded: job.succeeded,
    skipped: job.skipped,
    failed: job.failed,
    totalBytes,
    downloadDir: resolveDownloadDir(subdir),
    results,
  };
}

// ---------------------------------------------------------------------------
// Favorites & Playlists helpers
// ---------------------------------------------------------------------------

function addFavorites(tracks) {
  const existing = new Set(library.favorites.map((t) => t.uid));
  let added = 0;
  for (const raw of tracks) {
    const t = publicTrack(raw);
    if (!t || existing.has(t.uid)) continue;
    existing.add(t.uid);
    library.favorites.unshift({ ...t, addedAt: Date.now() });
    added++;
  }
  store.saveLibrary(library);
  bump({ persist: false });
  return { added, total: library.favorites.length, favorites: library.favorites };
}

function removeFavorites(uids) {
  const set = new Set((Array.isArray(uids) ? uids : []).map(String));
  const before = library.favorites.length;
  library.favorites = library.favorites.filter((t) => !set.has(t.uid));
  const removed = before - library.favorites.length;
  store.saveLibrary(library);
  bump({ persist: false });
  return { removed, total: library.favorites.length, favorites: library.favorites };
}

function findPlaylist(idOrName) {
  const key = String(idOrName || '').trim();
  if (!key) return null;
  return (
    library.playlists.find((p) => p.id === key) ||
    library.playlists.find((p) => p.name.toLowerCase() === key.toLowerCase()) ||
    null
  );
}

// ---------------------------------------------------------------------------
// Audio streaming
// ---------------------------------------------------------------------------

function copyAudioHeaders(up, res, audio) {
  res.statusCode = up.status;
  const rawCt = String(up.headers.get('content-type') || '').trim().toLowerCase();
  const safeCt = /^(?:audio\/[a-z0-9.+-]+|application\/octet-stream)(?:;.*)?$/i.test(rawCt)
    ? rawCt
    : `audio/${audio.format || 'mpeg'}`;
  res.setHeader('Content-Type', safeCt);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Content-Security-Policy', 'sandbox');
  for (const [name, target] of [
    ['content-length', 'Content-Length'],
    ['content-range', 'Content-Range'],
    ['accept-ranges', 'Accept-Ranges'],
    ['last-modified', 'Last-Modified'],
    ['etag', 'ETag'],
  ]) {
    const v = up.headers.get(name);
    if (v) res.setHeader(target, v);
  }
  res.setHeader('Cache-Control', 'no-store');
}

async function streamAudio(token, req, res) {
  const meta = streamTokens.get(token);
  if (!meta) {
    res.statusCode = 404;
    res.end('stream token not found');
    return;
  }
  let audio = meta.audio;
  for (let attempt = 0; attempt < 2; attempt++) {
    if (!resolver.isSafeExternalAudioUrl(audio.url)) {
      res.statusCode = 403;
      res.end('blocked unsafe upstream url');
      return;
    }
    const headers = {
      'User-Agent': resolver.UA,
      'Accept-Encoding': 'identity',
    };
    if (req.headers.range) headers.Range = req.headers.range;
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), 30000);
    const onReqClose = () => ac.abort();
    req.once('close', onReqClose);
    let up;
    try {
      up = await fetch(audio.url, {
        method: req.method === 'HEAD' ? 'HEAD' : 'GET',
        headers,
        redirect: 'follow',
        signal: ac.signal,
      });
    } catch (e) {
      clearTimeout(timer);
      req.removeListener('close', onReqClose);
      if (!res.writableEnded) {
        res.statusCode = 502;
        res.end(`upstream fetch failed: ${e.message}`);
      }
      return;
    }
    clearTimeout(timer);
    req.removeListener('close', onReqClose);
    if (up.url && !resolver.isSafeExternalAudioUrl(up.url)) {
      res.statusCode = 403;
      res.end('blocked unsafe upstream redirect');
      return;
    }
    if ([403, 404, 410].includes(up.status) && attempt === 0) {
      try {
        audio = await resolver.resolveAudio(meta.track || meta.id, { force: true });
        meta.audio = audio;
        continue;
      } catch {
        // fall through
      }
    }
    if (up.status >= 400) {
      res.statusCode = up.status;
      res.end(`upstream returned HTTP ${up.status}`);
      return;
    }
    copyAudioHeaders(up, res, audio);
    if (req.method === 'HEAD' || !up.body) {
      res.end();
      return;
    }
    const nodeStream = Readable.fromWeb(up.body);
    res.on('close', () => {
      try {
        nodeStream.destroy();
      } catch {
        // ignore
      }
    });
    nodeStream.on('error', () => {
      try {
        res.destroy();
      } catch {
        // ignore
      }
    });
    nodeStream.pipe(res);
    return;
  }
  res.statusCode = 502;
  res.end('unable to fetch audio');
}

// ---------------------------------------------------------------------------
// Unified Agent batch operation executor
// ---------------------------------------------------------------------------

async function executeBatchOp(opObj) {
  const op = String(opObj?.op || opObj?.action || '').trim().toLowerCase();
  switch (op) {
    case 'search':
      return resolver.searchAll(opObj.query || '', {
        limit: opObj.limit || 10,
        source: opObj.source,
      });
    case 'batch_search':
      return resolver.searchBatch(opObj.queries || [], {
        limitPerQuery: opObj.limitPerQuery || opObj.limit || 5,
        source: opObj.source,
        topOnly: opObj.topOnly,
        concurrency: opObj.concurrency,
      });
    case 'play': {
      const track = await resolver.resolveTrackItem(opObj);
      const out = await playQueue([track], 0);
      return out.state;
    }
    case 'batch_play':
    case 'queue_add': {
      const resolved = await resolveItemsBatch(opObj.items || [], {
        concurrency: opObj.concurrency || 3,
        source: opObj.source,
      });
      const tracks = resolved.filter((r) => r.ok && r.track).map((r) => r.track);
      const failed = resolved.filter((r) => !r.ok);
      if (!tracks.length) throw new Error('批量条目均未匹配到有效歌曲');
      const mode = op === 'queue_add' ? (opObj.mode || 'append') : (opObj.mode || 'replace');
      if (mode === 'replace') {
        const out = await playQueue(tracks, clamp(Number(opObj.index) || 0, 0, tracks.length - 1));
        return { matched: tracks.length, failed, state: out.state };
      }
      const addRes = addTracksToQueue(tracks, { mode, dedupe: opObj.dedupe !== false });
      if (opObj.autoplay && !state.current && state.queue.length) {
        await playQueue(state.queue, 0);
      }
      return { matched: tracks.length, failed, ...addRes, state: snapshot() };
    }
    case 'queue_remove':
      return removeFromQueue({ indices: opObj.indices, uids: opObj.uids });
    case 'queue_clear': {
      const keepCurrent = Boolean(opObj.keepCurrent);
      if (keepCurrent && state.current && state.index >= 0 && state.queue[state.index]) {
        state.queue = [state.queue[state.index]];
        state.index = 0;
      } else {
        state.queue = [];
        state.index = -1;
      }
      bump();
      return { queueLength: state.queue.length };
    }
    case 'queue_shuffle':
      return shuffleQueueInPlace();
    case 'queue_reorder':
      return reorderQueue(opObj.from, opObj.to);
    case 'pause':
      state.isPlaying = false;
      bump();
      return snapshot();
    case 'resume':
      if (!state.current) throw new Error('当前没有歌曲');
      state.isPlaying = true;
      bump();
      return snapshot();
    case 'stop':
      playSeq++;
      state.isPlaying = false;
      state.current = null;
      state.queue = [];
      state.index = -1;
      state.position = 0;
      state.seekTo = null;
      state.error = null;
      bump();
      return snapshot();
    case 'next':
      return next();
    case 'prev':
      return prev();
    case 'seek': {
      if (!state.current) throw new Error('当前没有歌曲');
      const pos = clamp(Number(opObj.position ?? opObj.seconds) || 0, 0, Number(state.current.duration) || 24 * 3600);
      state.position = pos;
      state.seekTo = pos;
      state.seekId++;
      bump();
      return snapshot();
    }
    case 'volume': {
      const v = clamp(Number(opObj.volume), 0, 100);
      state.volume = v / 100;
      if (v > 0 && state.muted) state.muted = false;
      bump();
      return snapshot();
    }
    case 'mode':
    case 'playback_mode': {
      if (opObj.repeatMode && ['off', 'all', 'one'].includes(opObj.repeatMode)) {
        state.repeatMode = opObj.repeatMode;
      }
      if (typeof opObj.shuffle === 'boolean') state.shuffle = opObj.shuffle;
      if (typeof opObj.muted === 'boolean') state.muted = opObj.muted;
      bump();
      return snapshot();
    }
    case 'batch_download': {
      const items = (opObj.fromQueue ? [...state.queue] : Array.isArray(opObj.items) ? [...opObj.items] : []).slice(0, 100);
      return runBatchDownload(items, {
        concurrency: opObj.concurrency,
        skipExisting: opObj.skipExisting,
        subdir: opObj.subdir,
        source: opObj.source,
      });
    }
    case 'favorite_add': {
      const resolved = await resolveItemsBatch(opObj.items || [], { concurrency: 3 });
      const tracks = resolved.filter((r) => r.ok && r.track).map((r) => r.track);
      return addFavorites(tracks);
    }
    case 'favorite_remove':
      return removeFavorites(opObj.uids || []);
    case 'set_sources': {
      const cfg = resolver.setSourcesConfig({
        playSources: opObj.playSources,
        searchSources: opObj.searchSources,
        reset: Boolean(opObj.reset),
      });
      bump();
      return cfg;
    }
    case 'playlist_import': {
      const imported = await resolver.fetchNeteasePlaylist(opObj.url || opObj.playlistId || opObj.id);
      const pl = {
        id: store.createPlaylistId(),
        name: String(opObj.name || '').trim() || imported.name,
        description: imported.description,
        coverUrl: imported.coverUrl,
        externalId: imported.externalId,
        tracks: imported.tracks.map(publicTrack).filter(Boolean),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      library.playlists.unshift(pl);
      store.saveLibrary(library);
      bump({ persist: false });
      return { playlist: pl };
    }
    default:
      throw new Error(`未知批量操作：${op || '(空)'}`);
  }
}

// ---------------------------------------------------------------------------
// HTTP router
// ---------------------------------------------------------------------------

function isAllowedOrigin(origin) {
  if (!origin) return true;
  const normalized = String(origin).trim().replace(/\/+$/, '');
  return config.ALLOWED_ORIGINS.includes(normalized);
}

async function handleRequest(req, res) {
  const origin = req.headers.origin;
  const originAllowed = origin ? isAllowedOrigin(origin) : false;
  res.setHeader('Vary', 'Origin');
  if (origin && originAllowed) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET,POST,PUT,DELETE,OPTIONS');
    res.setHeader('Access-Control-Allow-Private-Network', 'true');
  }
  if (req.method === 'OPTIONS') {
    res.statusCode = origin && !originAllowed ? 403 : 204;
    res.end();
    return;
  }
  // 拦截来自未授权第三方网页的跨站状态修改请求（允许无 Origin 的本地 CLI / MCP / 同源调用）
  if (origin && !originAllowed && req.method !== 'GET' && req.method !== 'HEAD') {
    return sendJson(res, 403, { error: `Origin 不在允许列表内：${origin}` });
  }

  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const pathname = url.pathname;

  if (pathname === '/' || pathname === '/index.html') {
    try {
      const html = fs.readFileSync(INDEX_HTML);
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Content-Length', html.length);
      res.end(html);
    } catch {
      res.statusCode = 500;
      res.end('public/index.html missing');
    }
    return;
  }

  if (pathname === '/api/health') {
    return sendJson(res, 200, {
      ok: true,
      name: 'music-agent',
      version: config.VERSION,
      baseUrl: config.BASE_URL,
      uiClients: sseClients.size,
      capabilities: [
        'multi-source-search',
        'batch-search',
        'batch-play',
        'batch-download',
        'batch-resolve',
        'batch-pipeline',
        'queue-management',
        'playback-modes',
        'favorites',
        'playlists',
        'lyrics',
      ],
    });
  }

  if (pathname === '/api/search') {
    const query = url.searchParams.get('q') || url.searchParams.get('query') || '';
    const limit = Number(url.searchParams.get('limit') || 20);
    const sourceParam = url.searchParams.get('source');
    const sourcesParam = url.searchParams.get('sources');
    const sources = sourcesParam
      ? sourcesParam.split(',').map((s) => s.trim()).filter(Boolean)
      : undefined;
    const data = await resolver.searchAll(query, {
      limit,
      source: !sources?.length && sourceParam && sourceParam !== 'all' ? sourceParam : undefined,
      sources,
    });
    return sendJson(res, 200, data);
  }

  if (pathname === '/api/sources' && req.method === 'GET') {
    return sendJson(res, 200, resolver.getSourcesConfig());
  }

  if (pathname === '/api/state') {
    return sendJson(res, 200, snapshot());
  }

  if (pathname === '/api/history') {
    const limit = clamp(Number(url.searchParams.get('limit') || 50), 1, 100);
    return sendJson(res, 200, { total: state.history.length, items: state.history.slice(0, limit) });
  }

  if (pathname === '/api/jobs') {
    const id = url.searchParams.get('id');
    if (id) {
      const job = jobs.get(id);
      if (!job) return sendJson(res, 404, { error: `找不到任务：${id}` });
      return sendJson(res, 200, job);
    }
    return sendJson(res, 200, { jobs: summarizeJobs() });
  }

  if (pathname === '/api/resolve') {
    const id = url.searchParams.get('id');
    const uid = url.searchParams.get('uid');
    if (!id && !uid) return sendJson(res, 400, { error: '缺少 id 或 uid' });
    const track = uid ? await resolver.getTrackByUid(uid) : await resolver.getTrack(id);
    const audio = await resolver.resolveAudio(track, {
      forDownload: url.searchParams.get('download') === '1',
    });
    return sendJson(res, 200, { track, audio });
  }

  if (pathname === '/api/lyrics') {
    const uid = url.searchParams.get('uid');
    const id = url.searchParams.get('id');
    const query = url.searchParams.get('q') || url.searchParams.get('query');
    let ref = null;
    if (uid) ref = { uid };
    else if (id) ref = { id };
    else if (query) ref = { query };
    else if (state.current) ref = state.current;
    if (!ref) return sendJson(res, 400, { error: '当前没有歌曲，且未提供 uid / id / query' });
    const lyrics = await resolver.getLyrics(ref);
    return sendJson(res, 200, lyrics);
  }

  if (pathname === '/api/favorites' && req.method === 'GET') {
    return sendJson(res, 200, { total: library.favorites.length, items: library.favorites });
  }

  if (pathname === '/api/playlists' && req.method === 'GET') {
    return sendJson(res, 200, { total: library.playlists.length, playlists: library.playlists });
  }

  if (pathname === '/api/events') {
    if (sseClients.size >= MAX_SSE_CLIENTS) {
      return sendJson(res, 503, { error: 'SSE 连接数已达上限' });
    }
    const rawCid = String(url.searchParams.get('clientId') || '').trim();
    const clientId = /^[a-zA-Z0-9_-]{4,64}$/.test(rawCid)
      ? rawCid
      : `cli_${crypto.randomBytes(6).toString('hex')}`;
    res.statusCode = 200;
    res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
    res.setHeader('Cache-Control', 'no-cache, no-transform');
    res.setHeader('Connection', 'keep-alive');
    res.flushHeaders?.();
    sseClients.set(res, { id: clientId, connectedAt: Date.now() });
    state.uiClients = sseClients.size;
    // 只有当前没有发声端时才自动指定；已有其他标签页在发声则新标签页保持静音遥控，绝不重音
    const prevLeader = state.audioClientId;
    ensureAudioClient();
    res.write(`event: state\ndata: ${JSON.stringify(snapshot())}\n\n`);
    if (prevLeader !== state.audioClientId) {
      bump({ persist: false });
    }
    const ping = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        cleanup();
      }
    }, 20000);
    ping.unref?.();
    const cleanup = () => {
      clearInterval(ping);
      if (!sseClients.has(res)) return;
      sseClients.delete(res);
      state.uiClients = sseClients.size;
      const oldLeader = state.audioClientId;
      ensureAudioClient();
      if (oldLeader !== state.audioClientId) {
        bump({ persist: false });
      }
    };
    req.on('close', cleanup);
    res.on('error', cleanup);
    return;
  }

  if (pathname === '/api/stream/' || pathname.startsWith('/api/stream/')) {
    const token = pathname.split('/').pop();
    return streamAudio(token, req, res);
  }

  if (req.method !== 'POST' && req.method !== 'DELETE') {
    res.statusCode = 404;
    res.end('not found');
    return;
  }

  if (pathname === '/api/open-ui') {
    const now = Date.now();
    if (now - lastManualOpenUi < 3000) {
      return sendJson(res, 200, { opened: false, throttled: true, url: `${config.BASE_URL}/`, uiClients: sseClients.size });
    }
    lastManualOpenUi = now;
    const opened = openUi();
    return sendJson(res, 200, { opened, url: `${config.BASE_URL}/`, uiClients: sseClients.size });
  }

  const body = await readJson(req);
  const reqClientId = typeof body.clientId === 'string' && /^[a-zA-Z0-9_-]{4,64}$/.test(body.clientId)
    ? body.clientId
    : null;

  // 显式接管唯一发声端
  if (pathname === '/api/player/claim-audio') {
    if (reqClientId) ensureAudioClient(reqClientId);
    bump({ persist: false });
    return sendJson(res, 200, snapshot());
  }

  // --- Player controls ---
  if (pathname === '/api/player/play') {
    if (reqClientId) ensureAudioClient(reqClientId);
    let queue;
    let index = Number(body.index) || 0;
    if (Array.isArray(body.queue) && body.queue.length) {
      queue = body.queue.map(publicTrack).filter(Boolean);
    } else if (body.uid) {
      const track = await resolver.getTrackByUid(body.uid);
      queue = [publicTrack(track)];
      index = 0;
    } else if (body.id) {
      const track = await resolver.getTrack(body.id);
      queue = [publicTrack(track)];
      index = 0;
    } else if (body.query) {
      const searched = await resolver.searchAll(body.query, {
        limit: body.limit || 20,
        source: body.source,
      });
      queue = searched.results;
      if (!queue.length) return sendJson(res, 404, { error: `没有搜到：${body.query}` });
    } else {
      return sendJson(res, 400, { error: '需要 query、uid 或 id' });
    }
    const out = await playQueue(queue, index);
    return sendJson(res, 200, { ...out.state, openedUi: maybeOpenUi() });
  }

  if (pathname === '/api/player/pause') {
    state.isPlaying = false;
    bump();
    return sendJson(res, 200, snapshot());
  }
  if (pathname === '/api/player/resume') {
    if (reqClientId) ensureAudioClient(reqClientId);
    if (!state.current) {
      if (state.queue.length) {
        const out = await playQueue(state.queue, Math.max(0, state.index));
        return sendJson(res, 200, { ...out.state, openedUi: maybeOpenUi() });
      }
      return sendJson(res, 400, { error: '当前没有歌曲' });
    }
    state.isPlaying = true;
    bump();
    return sendJson(res, 200, { ...snapshot(), openedUi: maybeOpenUi() });
  }
  if (pathname === '/api/player/stop') {
    playSeq++;
    state.isPlaying = false;
    state.current = null;
    state.queue = [];
    state.index = -1;
    state.position = 0;
    state.seekTo = null;
    state.error = null;
    bump();
    return sendJson(res, 200, snapshot());
  }
  if (pathname === '/api/player/next') {
    if (reqClientId) ensureAudioClient(reqClientId);
    return sendJson(res, 200, await next());
  }
  if (pathname === '/api/player/prev') {
    if (reqClientId) ensureAudioClient(reqClientId);
    return sendJson(res, 200, await prev());
  }
  if (pathname === '/api/player/seek') {
    if (reqClientId) ensureAudioClient(reqClientId);
    if (!state.current) return sendJson(res, 400, { error: '当前没有歌曲' });
    const pos = clamp(Number(body.position) || 0, 0, Number(state.current.duration) || 24 * 3600);
    state.position = pos;
    state.seekTo = pos;
    state.seekId++;
    bump();
    return sendJson(res, 200, snapshot());
  }
  if (pathname === '/api/player/volume') {
    const v = clamp(Number(body.volume), 0, 100);
    state.volume = v / 100;
    if (v > 0 && state.muted) state.muted = false;
    bump();
    return sendJson(res, 200, snapshot());
  }
  if (pathname === '/api/player/mode') {
    if (body.repeatMode !== undefined) {
      if (!['off', 'all', 'one'].includes(body.repeatMode)) {
        return sendJson(res, 400, { error: 'repeatMode 须为 off / all / one' });
      }
      state.repeatMode = body.repeatMode;
    }
    if (typeof body.shuffle === 'boolean') state.shuffle = body.shuffle;
    if (typeof body.muted === 'boolean') state.muted = body.muted;
    bump();
    return sendJson(res, 200, snapshot());
  }
  if (pathname === '/api/player/report') {
    if (state.audioClientId && reqClientId && reqClientId !== state.audioClientId) {
      return sendJson(res, 200, { ok: true, ignored: true });
    }
    const pos = Number(body.position);
    if (Number.isFinite(pos) && pos >= 0) {
      state.position = pos;
      state.updatedAt = Date.now();
    }
    return sendJson(res, 200, { ok: true });
  }
  if (pathname === '/api/player/ended') {
    if (state.audioClientId && reqClientId && reqClientId !== state.audioClientId) {
      return sendJson(res, 200, snapshot());
    }
    return sendJson(res, 200, await next({ fromEnded: true }));
  }

  // --- Queue management endpoints ---
  if (pathname === '/api/queue/add') {
    const rawItems = Array.isArray(body.items) ? body.items : body.track ? [body.track] : [body];
    const resolved = await resolveItemsBatch(rawItems, {
      concurrency: body.concurrency || 3,
      source: body.source,
    });
    const tracks = resolved.filter((r) => r.ok && r.track).map((r) => r.track);
    const failed = resolved.filter((r) => !r.ok).map((r) => ({ index: r.index, input: r.input, error: r.error }));
    if (!tracks.length) {
      return sendJson(res, 404, { error: failed[0]?.error || '没有找到可加入队列的歌曲', failed });
    }
    const mode = body.mode === 'next' ? 'next' : 'append';
    const resAdd = addTracksToQueue(tracks, { mode, dedupe: body.dedupe !== false });
    if (body.autoplay && !state.current && state.queue.length) {
      await playQueue(state.queue, 0);
    }
    return sendJson(res, 200, { ...resAdd, matched: tracks.length, failed, state: snapshot() });
  }

  if (pathname === '/api/queue/remove') {
    const result = removeFromQueue({ indices: body.indices, uids: body.uids });
    return sendJson(res, 200, { ...result, state: snapshot() });
  }

  if (pathname === '/api/queue/reorder') {
    const st = reorderQueue(body.from, body.to);
    return sendJson(res, 200, st);
  }

  if (pathname === '/api/queue/clear') {
    if (body.keepCurrent && state.current && state.index >= 0 && state.queue[state.index]) {
      state.queue = [state.queue[state.index]];
      state.index = 0;
    } else {
      state.queue = [];
      state.index = -1;
    }
    bump();
    return sendJson(res, 200, snapshot());
  }

  if (pathname === '/api/queue/shuffle') {
    return sendJson(res, 200, shuffleQueueInPlace());
  }

  if (pathname === '/api/queue/jump') {
    if (reqClientId) ensureAudioClient(reqClientId);
    if (!state.queue.length) return sendJson(res, 400, { error: '播放队列为空' });
    let idx = Number(body.index);
    if (!Number.isInteger(idx) && body.uid) {
      idx = state.queue.findIndex((t) => t.uid === body.uid);
    }
    if (!Number.isInteger(idx) || idx < 0 || idx >= state.queue.length) {
      return sendJson(res, 400, { error: '队列中找不到指定歌曲' });
    }
    const out = await playQueue(state.queue, idx);
    return sendJson(res, 200, out.state);
  }

  // --- Single Download ---
  if (pathname === '/api/download') {
    let track = null;
    if (body.uid) track = await resolver.getTrackByUid(body.uid);
    else if (body.id) track = await resolver.getTrack(body.id);
    else if (body.query) {
      const searched = await resolver.searchAll(body.query, { limit: 3, source: body.source });
      if (!searched.results.length) {
        return sendJson(res, 404, { error: `没有搜到：${body.query}` });
      }
      track = searched.results[0];
    }
    if (!track) return sendJson(res, 400, { error: '需要 query、uid 或 id' });
    const result = await downloadTrack(track, {
      skipExisting: Boolean(body.skipExisting),
      subdir: body.subdir,
    });
    return sendJson(res, 200, result);
  }

  // --- Batch endpoints (Agent-friendly) ---
  if (pathname === '/api/batch/search') {
    if (!Array.isArray(body.queries) || !body.queries.length) {
      return sendJson(res, 400, { error: '需要非空 queries 数组' });
    }
    const data = await resolver.searchBatch(body.queries.slice(0, 50), {
      limitPerQuery: body.limitPerQuery ?? body.limit ?? 5,
      source: body.source,
      topOnly: Boolean(body.topOnly),
      concurrency: body.concurrency || 3,
    });
    return sendJson(res, 200, data);
  }

  if (pathname === '/api/batch/play') {
    if (!Array.isArray(body.items) || !body.items.length) {
      return sendJson(res, 400, { error: '需要非空 items 数组' });
    }
    const resolved = await resolveItemsBatch(body.items.slice(0, 100), {
      concurrency: body.concurrency || 3,
      source: body.source,
    });
    const tracks = resolved.filter((r) => r.ok && r.track).map((r) => r.track);
    const failed = resolved.filter((r) => !r.ok).map((r) => ({ index: r.index, input: r.input, error: r.error }));
    if (!tracks.length) {
      return sendJson(res, 404, { error: '所有条目均未匹配到歌曲', failed });
    }
    const mode = ['replace', 'append', 'next'].includes(body.mode) ? body.mode : 'replace';
    if (mode === 'replace') {
      // 去重保持顺序
      const seen = new Set();
      const uniqueTracks =
        body.dedupe === false
          ? tracks
          : tracks.filter((t) => {
              if (seen.has(t.uid)) return false;
              seen.add(t.uid);
              return true;
            });
      const startIndex = clamp(Number(body.index) || 0, 0, uniqueTracks.length - 1);
      const out = await playQueue(uniqueTracks, startIndex);
      return sendJson(res, 200, {
        mode,
        requested: body.items.length,
        matched: uniqueTracks.length,
        failedCount: failed.length,
        failed,
        tracks: uniqueTracks,
        openedUi: maybeOpenUi(),
        state: out.state,
      });
    }
    const addRes = addTracksToQueue(tracks, { mode, dedupe: body.dedupe !== false });
    let openedUi = false;
    if (body.autoplay && !state.current && state.queue.length) {
      await playQueue(state.queue, 0);
      openedUi = maybeOpenUi();
    }
    return sendJson(res, 200, {
      mode,
      requested: body.items.length,
      matched: tracks.length,
      ...addRes,
      failedCount: failed.length,
      failed,
      tracks,
      openedUi,
      state: snapshot(),
    });
  }

  if (pathname === '/api/batch/download') {
    const items = body.fromQueue ? [...state.queue] : body.items;
    if (!Array.isArray(items) || !items.length) {
      return sendJson(res, 400, { error: body.fromQueue ? '当前播放队列为空' : '需要非空 items 数组或设置 fromQueue: true' });
    }
    const result = await runBatchDownload(items.slice(0, 100), {
      concurrency: body.concurrency || 2,
      skipExisting: body.skipExisting !== false,
      subdir: body.subdir || '',
      source: body.source,
    });
    return sendJson(res, 200, result);
  }

  if (pathname === '/api/batch/resolve') {
    if (!Array.isArray(body.items) || !body.items.length) {
      return sendJson(res, 400, { error: '需要非空 items 数组' });
    }
    const concurrency = clamp(Number(body.concurrency) || 3, 1, 5);
    const items = await mapWithConcurrency(body.items.slice(0, 50), concurrency, async (item, index) => {
      try {
        const track = await resolver.resolveTrackItem(item, { source: body.source });
        const audio = await resolver.resolveAudio(track, { forDownload: Boolean(body.forDownload) });
        return {
          index,
          ok: true,
          track: publicTrack(track),
          audio: {
            source: audio.source,
            sourceLabel: sourceLabel(audio.source),
            format: audio.format,
            bitrate: audio.br,
            bitrateLabel: resolver.formatLabel(audio.br),
            url: audio.url,
          },
        };
      } catch (e) {
        return { index, ok: false, input: item, error: e.message || String(e) };
      }
    });
    const resolvedCount = items.filter((x) => x.ok).length;
    return sendJson(res, 200, {
      total: items.length,
      resolved: resolvedCount,
      failed: items.length - resolvedCount,
      items,
    });
  }

  if (pathname === '/api/batch') {
    if (!Array.isArray(body.operations) || !body.operations.length) {
      return sendJson(res, 400, { error: '需要非空 operations 数组' });
    }
    const stopOnError = Boolean(body.stopOnError);
    const results = [];
    for (let i = 0; i < Math.min(body.operations.length, 30); i++) {
      const opObj = body.operations[i];
      try {
        const data = await executeBatchOp(opObj);
        results.push({ index: i, op: opObj.op || opObj.action, ok: true, data });
      } catch (e) {
        results.push({ index: i, op: opObj?.op || opObj?.action, ok: false, error: e.message || String(e) });
        if (stopOnError) break;
      }
    }
    const succeeded = results.filter((r) => r.ok).length;
    return sendJson(res, 200, {
      total: body.operations.length,
      executed: results.length,
      succeeded,
      failed: results.length - succeeded,
      results,
      state: snapshot(),
    });
  }

  // --- Favorites endpoints ---
  if (pathname === '/api/favorites') {
    const action = String(body.action || 'add').toLowerCase();
    if (action === 'remove') {
      const uids = Array.isArray(body.uids) ? body.uids : body.uid ? [body.uid] : [];
      return sendJson(res, 200, removeFavorites(uids));
    }
    if (action === 'toggle') {
      const track = await resolver.resolveTrackItem(body.track || body);
      const exists = library.favorites.some((t) => t.uid === track.uid);
      if (exists) {
        return sendJson(res, 200, { favorited: false, ...removeFavorites([track.uid]) });
      }
      return sendJson(res, 200, { favorited: true, ...addFavorites([track]) });
    }
    if (action === 'play') {
      if (!library.favorites.length) return sendJson(res, 404, { error: '收藏夹为空' });
      const out = await playQueue(library.favorites, clamp(Number(body.index) || 0, 0, library.favorites.length - 1));
      return sendJson(res, 200, { ...out.state, openedUi: maybeOpenUi() });
    }
    // default: add (supports single or batch items)
    const rawItems = Array.isArray(body.items) ? body.items : body.track ? [body.track] : [body];
    const resolved = await resolveItemsBatch(rawItems, { concurrency: 3 });
    const tracks = resolved.filter((r) => r.ok && r.track).map((r) => r.track);
    const failed = resolved.filter((r) => !r.ok);
    return sendJson(res, 200, { ...addFavorites(tracks), failed });
  }

  if (pathname === '/api/sources') {
    const cfg = resolver.setSourcesConfig({
      playSources: body.playSources,
      searchSources: body.searchSources,
      reset: Boolean(body.reset),
    });
    bump();
    return sendJson(res, 200, { ...cfg, state: snapshot() });
  }

  // --- Playlists endpoints ---
  if (pathname === '/api/playlists') {
    const action = String(body.action || 'create').toLowerCase();
    if (action === 'create') {
      const name = String(body.name || '').trim();
      if (!name) return sendJson(res, 400, { error: '需要歌单名称 name' });
      let tracks = [];
      if (Array.isArray(body.items) && body.items.length) {
        const resolved = await resolveItemsBatch(body.items, { concurrency: 3 });
        tracks = resolved.filter((r) => r.ok && r.track).map((r) => r.track);
      }
      const pl = {
        id: store.createPlaylistId(),
        name,
        description: String(body.description || '').trim(),
        coverUrl: tracks[0]?.coverUrl || '',
        tracks,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      library.playlists.unshift(pl);
      store.saveLibrary(library);
      bump({ persist: false });
      return sendJson(res, 200, { playlist: pl, playlists: library.playlists });
    }

    if (action === 'import') {
      const sourceRef = body.url || body.playlistId || body.externalId || '';
      if (!sourceRef) return sendJson(res, 400, { error: '需要网易云歌单链接或 ID' });
      const imported = await resolver.fetchNeteasePlaylist(sourceRef, { maxTracks: body.maxTracks || 200 });
      const pl = {
        id: store.createPlaylistId(),
        name: String(body.name || '').trim() || imported.name,
        description: String(body.description || '').trim() || imported.description,
        coverUrl: imported.coverUrl,
        externalId: imported.externalId,
        tracks: imported.tracks.map(publicTrack).filter(Boolean),
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      library.playlists.unshift(pl);
      store.saveLibrary(library);
      bump({ persist: false });
      return sendJson(res, 200, { playlist: pl, playlists: library.playlists });
    }

    if (action === 'from_queue') {
      if (!state.queue.length) return sendJson(res, 400, { error: '当前播放队列为空' });
      const name = String(body.name || '').trim() || `队列歌单 ${new Date().toLocaleDateString('zh-CN')}`;
      const tracks = state.queue.map(publicTrack).filter(Boolean);
      const pl = {
        id: store.createPlaylistId(),
        name,
        description: String(body.description || '').trim(),
        coverUrl: tracks[0]?.coverUrl || '',
        tracks,
        createdAt: Date.now(),
        updatedAt: Date.now(),
      };
      library.playlists.unshift(pl);
      store.saveLibrary(library);
      bump({ persist: false });
      return sendJson(res, 200, { playlist: pl, playlists: library.playlists });
    }

    const pl = findPlaylist(body.id || body.name);
    if (!pl) return sendJson(res, 404, { error: `找不到歌单：${body.id || body.name || '(空)'}` });

    if (action === 'delete') {
      library.playlists = library.playlists.filter((p) => p.id !== pl.id);
      store.saveLibrary(library);
      bump({ persist: false });
      return sendJson(res, 200, { deleted: pl.id, playlists: library.playlists });
    }
    if (action === 'rename' || action === 'update') {
      const nextName = String(body.newName ?? body.name ?? '').trim();
      if (nextName) pl.name = nextName;
      if (body.description !== undefined) pl.description = String(body.description || '').trim();
      pl.updatedAt = Date.now();
      store.saveLibrary(library);
      bump({ persist: false });
      return sendJson(res, 200, { playlist: pl, playlists: library.playlists });
    }
    if (action === 'add') {
      const rawItems = Array.isArray(body.items) ? body.items : body.track ? [body.track] : [];
      if (!rawItems.length) return sendJson(res, 400, { error: '需要 items 数组' });
      const resolved = await resolveItemsBatch(rawItems, { concurrency: 3 });
      const existing = new Set(pl.tracks.map((t) => t.uid));
      let added = 0;
      for (const r of resolved) {
        if (r.ok && r.track && !existing.has(r.track.uid)) {
          existing.add(r.track.uid);
          pl.tracks.push(r.track);
          added++;
        }
      }
      if (!pl.coverUrl && pl.tracks[0]?.coverUrl) pl.coverUrl = pl.tracks[0].coverUrl;
      pl.updatedAt = Date.now();
      store.saveLibrary(library);
      bump({ persist: false });
      return sendJson(res, 200, { added, playlist: pl });
    }
    if (action === 'remove') {
      const uidSet = new Set((Array.isArray(body.uids) ? body.uids : body.uid ? [body.uid] : []).map(String));
      const before = pl.tracks.length;
      pl.tracks = pl.tracks.filter((t) => !uidSet.has(t.uid));
      pl.updatedAt = Date.now();
      store.saveLibrary(library);
      bump({ persist: false });
      return sendJson(res, 200, { removed: before - pl.tracks.length, playlist: pl });
    }
    if (action === 'play') {
      if (!pl.tracks.length) return sendJson(res, 404, { error: `歌单「${pl.name}」为空` });
      const out = await playQueue(pl.tracks, clamp(Number(body.index) || 0, 0, pl.tracks.length - 1));
      return sendJson(res, 200, { ...out.state, openedUi: maybeOpenUi() });
    }
    if (action === 'download') {
      if (!pl.tracks.length) return sendJson(res, 404, { error: `歌单「${pl.name}」为空` });
      const resDl = await runBatchDownload([...pl.tracks].slice(0, 100), {
        concurrency: body.concurrency || 2,
        skipExisting: body.skipExisting !== false,
        subdir: body.subdir ?? pl.name,
      });
      return sendJson(res, 200, resDl);
    }
    return sendJson(res, 400, { error: `未知歌单操作：${action}` });
  }

  res.statusCode = 404;
  res.end('not found');
}

const server = http.createServer((req, res) => {
  handleRequest(req, res).catch((err) => {
    if (res.headersSent) {
      try {
        res.destroy();
      } catch {
        // ignore
      }
      return;
    }
    sendJson(res, 500, { error: err.message || String(err) });
  });
});

function start() {
  return new Promise((resolve, reject) => {
    fs.mkdirSync(config.DATA_DIR, { recursive: true });
    server.once('error', reject);
    server.listen(config.PORT, config.HOST, () => {
      server.removeListener('error', reject);
      console.log(`music-agent listening at ${config.BASE_URL}/`);
      resolve();
    });
  });
}

if (require.main === module) {
  start().catch((e) => {
    console.error('music-agent server failed to start:', e.message);
    process.exit(1);
  });
}

module.exports = { server, start, state, snapshot, openUi };
