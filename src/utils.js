'use strict';

/**
 * 共享工具函数与常量，避免各模块重复定义。
 */

const SOURCE_LABELS = {
  netease: '网易云',
  kugou: '酷狗',
  kuwo: '酷我',
  migu: '咪咕',
  qq: 'QQ 音乐',
  bodian: '波点',
  'netease-player': '网易云',
  'netease-download': '网易云下载',
  ytdlp: 'YouTube',
};

const KNOWN_SEARCH_SOURCES = new Set(['netease', 'kugou', 'kuwo', 'migu', 'qq']);

function sourceLabel(source) {
  return Object.hasOwn(SOURCE_LABELS, source) ? SOURCE_LABELS[source] : source || '未知来源';
}

function clamp(n, min, max) {
  const num = Number(n);
  if (!Number.isFinite(num)) return min;
  return Math.min(max, Math.max(min, num));
}

function fmtTime(sec) {
  const s = Math.max(0, Math.floor(Number(sec) || 0));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}

function isUidLike(s) {
  const text = String(s || '').trim();
  const idx = text.indexOf(':');
  if (idx <= 0 || idx === text.length - 1) return false;
  const prefix = text.slice(0, idx).toLowerCase();
  return Object.hasOwn(SOURCE_LABELS, prefix) && !/\s/.test(text);
}

function isNumericId(s) {
  return /^\d{5,}$/.test(String(s || '').trim());
}

/**
 * 将任意条目输入（字符串或对象）标准化为 { uid, id, query, source, track }。
 */
function normalizeItemSpec(input) {
  if (!input) return null;
  if (typeof input === 'string') {
    const trimmed = input.trim();
    if (!trimmed) return null;
    if (isUidLike(trimmed)) return { uid: trimmed };
    if (isNumericId(trimmed)) return { id: trimmed };
    return { query: trimmed };
  }
  if (typeof input === 'object') {
    if (input.name && (input.uid || input.sourceId || input.id)) {
      return { track: input, uid: input.uid, id: input.id };
    }
    if (input.uid) return { uid: String(input.uid).trim(), source: input.source };
    if (input.id) return { id: String(input.id).trim(), source: input.source };
    if (input.query) {
      return {
        query: String(input.query).trim(),
        source: input.source && input.source !== 'all' ? String(input.source).trim() : undefined,
        limit: input.limit ? clamp(input.limit, 1, 50) : undefined,
      };
    }
  }
  return null;
}

function sanitizeFilename(name) {
  return (
    String(name || '')
      .replace(/[\\/:*?"<>|\x00-\x1f]/g, '_')
      .replace(/\s+/g, ' ')
      .trim()
      .replace(/^\.+/, '')
      .slice(0, 160) || 'unknown'
  );
}

/**
 * 带并发上限的异步映射，保持输出顺序与输入一致。
 */
async function mapWithConcurrency(items, concurrency, worker) {
  const list = Array.isArray(items) ? items : [];
  if (!list.length) return [];
  const limit = clamp(Math.floor(Number(concurrency) || 1), 1, list.length);
  const results = new Array(list.length);
  let cursor = 0;

  async function runWorker() {
    while (true) {
      const idx = cursor++;
      if (idx >= list.length) break;
      results[idx] = await worker(list[idx], idx);
    }
  }

  await Promise.all(Array.from({ length: limit }, () => runWorker()));
  return results;
}

/**
 * 简单有界 LRU Map（超限时淘汰最早插入/访问的项）。
 */
class BoundedCache {
  constructor(maxSize = 500, ttlMs = 0) {
    this.maxSize = maxSize;
    this.ttlMs = ttlMs;
    this.map = new Map();
  }

  get(key) {
    const entry = this.map.get(key);
    if (!entry) return undefined;
    if (this.ttlMs > 0 && Date.now() - entry.ts >= this.ttlMs) {
      this.map.delete(key);
      return undefined;
    }
    // refresh recency
    this.map.delete(key);
    this.map.set(key, entry);
    return entry.value;
  }

  set(key, value) {
    if (this.map.has(key)) this.map.delete(key);
    this.map.set(key, { value, ts: Date.now() });
    while (this.map.size > this.maxSize) {
      const oldestKey = this.map.keys().next().value;
      if (oldestKey === undefined) break;
      this.map.delete(oldestKey);
    }
  }

  delete(key) {
    return this.map.delete(key);
  }

  deleteByPrefix(prefix) {
    for (const k of this.map.keys()) {
      if (k.startsWith(prefix)) this.map.delete(k);
    }
  }

  clear() {
    this.map.clear();
  }
}

module.exports = {
  SOURCE_LABELS,
  KNOWN_SEARCH_SOURCES,
  sourceLabel,
  clamp,
  fmtTime,
  isUidLike,
  isNumericId,
  normalizeItemSpec,
  sanitizeFilename,
  mapWithConcurrency,
  BoundedCache,
};
