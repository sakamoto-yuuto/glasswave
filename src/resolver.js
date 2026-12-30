'use strict';

/**
 * API 聚合层。
 *
 * 搜索：网易云、酷狗、酷我、咪咕、QQ 音乐并行查询，轮询交错合并（每个来源权重相同）。
 * 批量：支持批量搜索（并发限流）、批量解析条目元数据与歌词获取。
 * 播放/下载：
 *   - 网易云条目：官方 player/url（可选 Cookie）→ 失败时用 UNM provider matcher 补源；
 *   - 外部来源条目：先按该来源的 track API 直接解析，失败再按“歌名 - 歌手”跨来源兜底。
 *   - 下载：网易云先试官方 download/url；其它来源直接取解析到的音频直链。
 */

const crypto = require('crypto');
const config = require('./config');
const {
  SOURCE_LABELS,
  sourceLabel,
  clamp,
  normalizeItemSpec,
  mapWithConcurrency,
  BoundedCache,
} = require('./utils');

// provider 模块在加载时读取这两个环境变量
process.env.ENABLE_FLAC = config.LOSSLESS ? 'true' : 'false';
process.env.LOG_LEVEL = 'silent';

const UA =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) ' +
  'Chrome/120.0.0.0 Safari/537.36';

const ALL_SEARCH_SOURCES = ['netease', 'kugou', 'kuwo', 'migu', 'qq'];
const ALL_PLAY_SOURCES = ['netease', 'kugou', 'bodian', 'migu', 'kuwo'];

const DEFAULT_SEARCH_SOURCES = String(
  process.env.MUSIC_AGENT_SEARCH_SOURCES || ALL_SEARCH_SOURCES.join(',')
)
  .split(',')
  .map((s) => s.trim())
  .filter((s) => ALL_SEARCH_SOURCES.includes(s));

const DEFAULT_PLAY_SOURCES = config.NO_FALLBACK
  ? ['netease']
  : ['netease', ...config.SOURCES.filter((s) => ALL_PLAY_SOURCES.includes(s) && s !== 'netease')];

let activeSearchSources = DEFAULT_SEARCH_SOURCES.length ? [...DEFAULT_SEARCH_SOURCES] : [...ALL_SEARCH_SOURCES];
let activePlaySources = DEFAULT_PLAY_SOURCES.length ? [...DEFAULT_PLAY_SOURCES] : [...ALL_PLAY_SOURCES];

const SEARCH_SOURCES = activeSearchSources;

function getSourcesConfig() {
  return {
    playSources: [...activePlaySources],
    searchSources: [...activeSearchSources],
    availablePlaySources: ALL_PLAY_SOURCES.map((id) => ({
      id,
      label: id === 'netease' ? '网易云官方' : sourceLabel(id),
      enabled: activePlaySources.includes(id),
    })),
    availableSearchSources: ALL_SEARCH_SOURCES.map((id) => ({
      id,
      label: sourceLabel(id),
      enabled: activeSearchSources.includes(id),
    })),
  };
}

function setSourcesConfig({ playSources, searchSources, reset } = {}) {
  if (reset) {
    activePlaySources = DEFAULT_PLAY_SOURCES.length ? [...DEFAULT_PLAY_SOURCES] : [...ALL_PLAY_SOURCES];
    activeSearchSources = DEFAULT_SEARCH_SOURCES.length ? [...DEFAULT_SEARCH_SOURCES] : [...ALL_SEARCH_SOURCES];
    audioCache.clear();
    return getSourcesConfig();
  }
  if (Array.isArray(playSources)) {
    const filtered = [...new Set(playSources.map((s) => String(s).trim()).filter((s) => ALL_PLAY_SOURCES.includes(s)))];
    if (!filtered.length) throw new Error('至少需要勾选 1 个播放来源');
    const changed = filtered.join(',') !== activePlaySources.join(',');
    activePlaySources = filtered;
    if (changed) audioCache.clear();
  }
  if (Array.isArray(searchSources)) {
    const filtered = [...new Set(searchSources.map((s) => String(s).trim()).filter((s) => ALL_SEARCH_SOURCES.includes(s)))];
    if (!filtered.length) throw new Error('至少需要勾选 1 个搜索来源');
    activeSearchSources = filtered;
  }
  return getSourcesConfig();
}

const SEARCH_FUNCTIONS = {};
const providerModules = new Map();
let providerMatch = null;

const AUDIO_TTL = 8 * 60 * 1000;
const TRACK_TTL = 2 * 60 * 60 * 1000;
const LYRIC_TTL = 60 * 60 * 1000;

const audioCache = new BoundedCache(400, AUDIO_TTL);
const netTrackCache = new BoundedCache(1000, TRACK_TTL);
const refTrackCache = new BoundedCache(3000, TRACK_TTL);
const lyricCache = new BoundedCache(300, LYRIC_TTL);

function buildHeaders(extra = {}) {
  return { 'User-Agent': UA, ...extra };
}

async function requestJson(url, options = {}) {
  const { headers: extraHeaders, timeout = 10000, ...rest } = options;
  const target = new URL(url);
  const h = buildHeaders(extraHeaders);
  if (target.hostname === 'music.163.com' || target.hostname.endsWith('.music.163.com')) {
    if (config.NETEASE_COOKIE) h.Cookie = config.NETEASE_COOKIE;
    if (!h.Referer) h.Referer = 'https://music.163.com/';
  }
  const res = await fetch(url, {
    ...rest,
    headers: h,
    signal: rest.signal || AbortSignal.timeout(timeout),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status}: ${url}`);
  return res.json();
}

function stripHtml(s) {
  return String(s || '')
    .replace(/<[^>]*>/g, '')
    .replace(/&amp;/g, '&')
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .trim();
}

function makeTrack({ source, sourceId, name, artists, album, coverUrl, duration, fee, extra }) {
  const list = (artists || [])
    .map((a) => (typeof a === 'string' ? a : a && a.name))
    .map((s) => String(s || '').trim())
    .filter(Boolean);
  const sid = String(sourceId);
  const track = {
    id: sid,
    sourceId: sid,
    source,
    sourceLabel: sourceLabel(source),
    uid: `${source}:${sid}`,
    name: stripHtml(name) || '(未知歌曲)',
    artists: list,
    artistText: list.join(' / ') || '(未知歌手)',
    album: stripHtml(album || ''),
    coverUrl: coverUrl || '',
    duration: Math.max(0, Math.round(Number(duration) || 0)),
    fee: fee ?? null,
  };
  if (extra && Object.keys(extra).length) track.extra = extra;
  refTrackCache.set(track.uid, track);
  return track;
}

function seedTrackCache(tracks) {
  if (!Array.isArray(tracks)) return;
  for (const t of tracks) {
    if (!t || !t.uid) continue;
    refTrackCache.set(t.uid, t);
    if (t.source === 'netease' && t.id) {
      netTrackCache.set(String(t.id), t);
    }
  }
}

function normalizeNetease(song) {
  const al = song.al || song.album || {};
  return makeTrack({
    source: 'netease',
    sourceId: song.id,
    name: song.name,
    artists: (song.ar || song.artists || []).map((a) => a && a.name),
    album: al.name || '',
    coverUrl: al.picUrl || song.coverUrl || '',
    duration: Number(song.dt ?? song.duration ?? 0) / 1000,
    fee: song.fee ?? null,
  });
}

// ---------------------------------------------------------------------------
// Search adapters
// ---------------------------------------------------------------------------

async function searchNetease(query, limit) {
  const form = new URLSearchParams({
    s: query,
    type: '1',
    limit: String(limit),
    offset: '0',
    total: 'true',
  });
  try {
    const data = await requestJson('https://music.163.com/api/cloudsearch/pc', {
      method: 'POST',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: form.toString(),
    });
    const songs = data?.result?.songs;
    if (Array.isArray(songs)) return songs.map(normalizeNetease);
  } catch {
    // fall through to backup
  }
  const data = await requestJson('https://music.163.com/api/search/get/web', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form.toString(),
  });
  return (data?.result?.songs || []).map(normalizeNetease);
}

async function searchKugou(query, limit) {
  const url =
    'http://mobilecdn.kugou.com/api/v3/search/song?keyword=' +
    encodeURIComponent(query) +
    `&page=1&pagesize=${limit}`;
  const data = await requestJson(url, { timeout: 10000 });
  const list = data?.data?.info || [];
  return list.slice(0, limit).map((x) =>
    makeTrack({
      source: 'kugou',
      sourceId: x.hash,
      name: x.songname,
      artists: String(x.singername || '').split('、'),
      album: x.album_name,
      duration: x.duration,
      fee: x.pay_type ?? null,
      extra: {
        hash: x.hash,
        hqhash: x['320hash'] || '',
        sqhash: x.sqhash || '',
        albumId: x.album_id || '',
      },
    })
  );
}

async function searchKuwo(query, limit) {
  const keyword = encodeURIComponent(String(query).replace(' - ', ' '));
  const url =
    'http://search.kuwo.cn/r.s?&correct=1&vipver=1&stype=comprehensive&encoding=utf8' +
    '&rformat=json&mobi=1&show_copyright_off=1&searchapi=6&all=' +
    keyword;
  const data = await requestJson(url, { timeout: 10000 });
  const page = (data?.content || []).find((x) => x && x.musicpage)?.musicpage;
  const list = page?.abslist || [];
  return list.slice(0, limit).map((x) => {
    const id = String(x.MUSICRID || '').split('_').pop();
    const cover =
      x.web_albumpic_short &&
      `https://img1.kuwo.cn/star/albumcover/${String(x.web_albumpic_short).replace(/^\/+/, '')}`;
    return makeTrack({
      source: 'kuwo',
      sourceId: id,
      name: x.SONGNAME,
      artists: String(x.ARTIST || '').split('&'),
      album: x.ALBUM,
      coverUrl: cover || '',
      duration: x.DURATION,
      extra: { rid: id, mInfo: x.MINFO || '' },
    });
  });
}

function miguCover(x) {
  const imgs = x.imgItems || [];
  const item = imgs.find((i) => i.imgSizeType === '02') || imgs[0];
  return item?.img || '';
}

async function searchMigu(query, limit) {
  const searchSwitch = JSON.stringify({
    song: 1,
    album: 0,
    singer: 0,
    tagSong: 1,
    mvSong: 0,
    bestShow: 1,
  });
  const qs = new URLSearchParams({
    text: query,
    pageNo: '1',
    pageSize: String(limit),
    isCopyright: '1',
    sort: '1',
    searchSwitch,
  });
  const headers = {
    'User-Agent': 'Android_migu',
    channel: '014000D',
    Referer: 'https://h5.nf.migu.cn/',
  };
  if (process.env.MIGU_COOKIE) headers.aversionid = process.env.MIGU_COOKIE;
  const data = await requestJson(
    `https://c.musicapp.migu.cn/v1.0/content/search_all.do?${qs.toString()}`,
    { headers, timeout: 10000 }
  );
  const list = data?.songResultData?.result || [];
  return list.slice(0, limit).map((x) =>
    makeTrack({
      source: 'migu',
      sourceId: x.id,
      name: x.name,
      artists: (x.singers || []).map((s) => s.name),
      album: (x.albums || [])[0]?.name || '',
      coverUrl: miguCover(x),
      duration: x.duration || x.songTime || 0,
      extra: { contentId: x.contentId || '', vipType: x.vipType ?? null },
    })
  );
}

async function searchQQ(query, limit) {
  const payload = {
    search: {
      method: 'DoSearchForQQMusicDesktop',
      module: 'music.search.SearchCgiService',
      param: { num_per_page: limit, page_num: 1, query, search_type: 0 },
    },
  };
  const url =
    'https://u.y.qq.com/cgi-bin/musicu.fcg?data=' +
    encodeURIComponent(JSON.stringify(payload));
  let data = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    data = await requestJson(url, {
      headers: { Referer: 'https://y.qq.com/', Origin: 'https://y.qq.com' },
      timeout: 10000,
    });
    const code = data?.search?.code;
    if (code === 0 || code === undefined) break;
    await new Promise((resolve) => setTimeout(resolve, 350 * (attempt + 1)));
  }
  let list = data?.search?.data?.body?.song?.list || [];
  if (!list.length) {
    try {
      const suggest = await requestJson(
        'https://c.y.qq.com/splcloud/fcgi-bin/smartbox_new.fcg?key=' +
          encodeURIComponent(query) +
          '&format=json',
        {
          headers: { Referer: 'https://y.qq.com/' },
          timeout: 10000,
        }
      );
      list = (suggest?.data?.song?.itemlist || []).map((x) => ({
        mid: x.mid,
        name: x.name,
        title: x.name,
        singer: x.singer ? [{ name: x.singer }] : [],
        album: { name: '', mid: '' },
        interval: 0,
        pay: {},
        file: { media_mid: x.mid },
      }));
    } catch {
      // keep empty list
    }
  }
  return list.slice(0, limit).map((x) => {
    const album = x.album || {};
    const cover = album.mid
      ? `https://y.qq.com/music/photo_new/T002R300x300M000${album.mid}.jpg`
      : '';
    return makeTrack({
      source: 'qq',
      sourceId: x.mid,
      name: x.name || x.title,
      artists: (x.singer || []).map((s) => s.name),
      album: album.name || '',
      coverUrl: cover,
      duration: x.interval,
      fee: x.pay?.pay_play ?? null,
      extra: {
        mid: x.mid,
        mediaMid: x.file?.media_mid || x.mid,
        payPlay: x.pay?.pay_play ?? null,
        payDown: x.pay?.pay_down ?? null,
      },
    });
  });
}

Object.assign(SEARCH_FUNCTIONS, {
  netease: searchNetease,
  kugou: searchKugou,
  kuwo: searchKuwo,
  migu: searchMigu,
  qq: searchQQ,
});

function relevanceScore(track, query) {
  const q = String(query || '').toLowerCase();
  const terms = q
    .split(/\s+/)
    .map((s) => s.trim())
    .filter(Boolean);
  const name = String(track.name || '').toLowerCase();
  const artist = String(track.artistText || '').toLowerCase();
  const album = String(track.album || '').toLowerCase();
  let score = 0;
  const exactName = terms.some((term) => name === term);
  for (const term of terms) {
    if (name.includes(term)) score += 3;
    if (artist.includes(term)) score += 4;
    if (album.includes(term)) score += 1;
  }
  if (exactName) score += 8;
  const markers = [
    'cover', '翻唱', '翻自', '钢琴版', '钢琴曲', '纯音乐', 'instrumental',
    'live', '现场', '伴奏', 'remix', '铃声', 'dj版', '女版', '男版', '钢琴',
    '演唱会', '串烧', 'medley',
  ];
  for (const marker of markers) {
    if (name.includes(marker) && !q.includes(marker)) score -= 2;
  }
  return score;
}

/**
 * 多源搜索，轮询交错合并。
 */
async function searchAll(query, opts = {}) {
  const q = String(query || '').trim();
  if (!q) return { query: q, results: [], sources: [] };
  const limit = clamp(Number(opts.limit) || 20, 1, 50);
  let wanted = opts.sources && opts.sources.length ? opts.sources : activeSearchSources;
  if (opts.source && opts.source !== 'all') wanted = [opts.source];
  wanted = wanted.filter((s) => Object.hasOwn(SEARCH_FUNCTIONS, s));
  if (!wanted.length) wanted = activeSearchSources.filter((s) => Object.hasOwn(SEARCH_FUNCTIONS, s));

  const settled = await Promise.all(
    wanted.map(async (source) => {
      try {
        const results = await SEARCH_FUNCTIONS[source](q, limit);
        return { source, count: results.length, results };
      } catch (e) {
        return { source, count: 0, error: e.message || String(e), results: [] };
      }
    })
  );

  for (const group of settled) {
    group.results.forEach((t) => {
      t._searchScore = relevanceScore(t, q);
    });
    group.results.sort((a, b) => b._searchScore - a._searchScore);
    group._best = group.results[0]?._searchScore ?? -Infinity;
  }
  settled.sort((a, b) => b._best - a._best);

  const results = [];
  let round = 0;
  while (results.length < limit && settled.some((g) => g.results.length > round)) {
    for (const group of settled) {
      if (results.length >= limit) break;
      const item = group.results[round];
      if (item) results.push(item);
    }
    round++;
  }
  for (const group of settled) {
    for (const t of group.results) {
      delete t._searchScore;
      refTrackCache.set(t.uid, t);
    }
  }
  return {
    query: q,
    results,
    sources: settled.map(({ source, count, error }) => ({
      source,
      label: sourceLabel(source),
      count,
      error,
    })),
  };
}

/**
 * 批量多源搜索（并发限流，对 Agent 友好）。
 */
async function searchBatch(queries, opts = {}) {
  const list = Array.isArray(queries) ? queries : [];
  const limitPerQuery = clamp(Number(opts.limitPerQuery ?? opts.limit) || 5, 1, 30);
  const concurrency = clamp(Number(opts.concurrency) || 3, 1, 6);
  const defaultSource = opts.source && opts.source !== 'all' ? opts.source : undefined;

  const items = await mapWithConcurrency(list, concurrency, async (entry, index) => {
    const q = typeof entry === 'string' ? entry.trim() : String(entry?.query || '').trim();
    const source = typeof entry === 'object' && entry?.source ? entry.source : defaultSource;
    const limit = typeof entry === 'object' && entry?.limit ? clamp(entry.limit, 1, 30) : limitPerQuery;
    if (!q) {
      return { index, query: '', ok: false, error: '空查询词', results: [], topMatch: null };
    }
    try {
      const data = await searchAll(q, { limit, source });
      return {
        index,
        query: q,
        ok: true,
        count: data.results.length,
        topMatch: data.results[0] || null,
        results: opts.topOnly ? data.results.slice(0, 1) : data.results,
        sources: data.sources,
      };
    } catch (e) {
      return {
        index,
        query: q,
        ok: false,
        error: e.message || String(e),
        count: 0,
        topMatch: null,
        results: [],
      };
    }
  });

  const matched = items.filter((x) => x.ok && x.topMatch).length;
  return {
    total: items.length,
    matched,
    failed: items.length - matched,
    items,
  };
}

// ---------------------------------------------------------------------------
// Track lookup & smart item resolution
// ---------------------------------------------------------------------------

async function getTrack(id) {
  const key = String(id);
  const cached = netTrackCache.get(key);
  if (cached) return cached;

  const list = encodeURIComponent(`[${key}]`);
  let data = null;
  try {
    data = await requestJson(`https://music.163.com/api/song/detail/?ids=${list}`);
  } catch {
    data = null;
  }
  let song = data?.songs?.[0];
  if (!song) {
    const found = await searchNetease(key, 1);
    if (!found.length) throw new Error(`找不到歌曲 ${key}`);
    return found[0];
  }
  const track = normalizeNetease(song);
  netTrackCache.set(key, track);
  return track;
}

async function getTrackByUid(uid) {
  const key = String(uid);
  const [source, ...rest] = key.split(':');
  const id = rest.join(':');
  if (source === 'netease' && id) {
    const t = await getTrack(id);
    netTrackCache.set(id, t);
    refTrackCache.set(t.uid, t);
    return t;
  }
  const cached = refTrackCache.get(key);
  if (cached) return cached;
  if (source && SOURCE_LABELS[source] && id) {
    throw new Error(`没有 ${key} 的本地元数据，请先搜索一次再操作（结果缓存约 2 小时）。`);
  }
  throw new Error(`未知歌曲引用：${key}`);
}

/**
 * 智能将 string / { uid, id, query, source, track } 解析为标准 Track 对象。
 */
async function resolveTrackItem(input, opts = {}) {
  const spec = normalizeItemSpec(input);
  if (!spec) throw new Error('无效的歌曲参数');
  if (spec.track) {
    const t = spec.track;
    if (t.uid) refTrackCache.set(t.uid, t);
    return t;
  }
  if (spec.uid) return getTrackByUid(spec.uid);
  if (spec.id) return getTrack(spec.id);
  if (spec.query) {
    const found = await searchAll(spec.query, {
      limit: spec.limit || opts.searchLimit || 5,
      source: spec.source || opts.source,
    });
    if (!found.results.length) {
      throw new Error(`没有搜到：${spec.query}`);
    }
    return found.results[0];
  }
  throw new Error('需要 query、uid 或 id');
}

// ---------------------------------------------------------------------------
// Lyrics lookup (LRC parser + NetEase lyric API)
// ---------------------------------------------------------------------------

function parseLrc(lrcText, tLrcText) {
  const parseRaw = (raw) => {
    const map = new Map();
    const lines = String(raw || '').split(/\r?\n/);
    const tagRe = /\[(\d{1,2}):(\d{1,2})(?:\.(\d{1,3}))?\]/g;
    for (const line of lines) {
      const times = [];
      let match;
      tagRe.lastIndex = 0;
      while ((match = tagRe.exec(line)) !== null) {
        const min = Number(match[1]);
        const sec = Number(match[2]);
        const ms = match[3] ? Number(match[3].padEnd(3, '0')) : 0;
        times.push(Math.round((min * 60 + sec + ms / 1000) * 100) / 100);
      }
      const text = line.replace(tagRe, '').trim();
      if (!times.length || !text) continue;
      for (const time of times) {
        const prev = map.get(time);
        map.set(time, prev ? `${prev}\n${text}` : text);
      }
    }
    return map;
  };

  const mainMap = parseRaw(lrcText);
  const transEntries = [...parseRaw(tLrcText).entries()].sort((a, b) => a[0] - b[0]);
  const findTrans = (time) => {
    let best = '';
    let bestDiff = 0.09; // 容忍 90ms 内时间戳偏差
    for (const [t, text] of transEntries) {
      const diff = Math.abs(t - time);
      if (diff < bestDiff) {
        bestDiff = diff;
        best = text;
      }
      if (t > time + 0.09) break;
    }
    return best;
  };
  const entries = [...mainMap.entries()]
    .sort((a, b) => a[0] - b[0])
    .map(([time, text]) => ({
      time,
      text,
      translation: findTrans(time),
    }));
  return entries;
}

async function fetchNeteaseLyricById(neteaseId) {
  const url = `https://music.163.com/api/song/lyric?id=${encodeURIComponent(neteaseId)}&lv=1&tv=1&os=pc`;
  const data = await requestJson(url, { timeout: 8000 });
  const lrc = data?.lrc?.lyric || '';
  const tlyric = data?.tlyric?.lyric || '';
  if (!lrc.trim()) return null;
  const lines = parseLrc(lrc, tlyric);
  if (!lines.length && !lrc.trim()) return null;
  return {
    synced: lines.length > 0,
    lines,
    raw: lrc,
    translation: tlyric,
    source: 'netease',
  };
}

async function fetchKuwoLyricById(rid) {
  const data = await requestJson(
    `https://m.kuwo.cn/newh5/singles/songinfoandlrc?musicId=${encodeURIComponent(rid)}`,
    { timeout: 8000 }
  );
  const list = data?.data?.lrclist;
  if (!Array.isArray(list) || !list.length) return null;
  const lines = list
    .map((item) => ({
      time: Math.max(0, Math.round(Number(item.time) * 100) / 100),
      text: stripHtml(item.lineLyric || ''),
      translation: '',
    }))
    .filter((l) => Number.isFinite(l.time) && l.text);
  if (!lines.length) return null;
  return {
    synced: true,
    lines,
    raw: lines.map((l) => l.text).join('\n'),
    translation: '',
    source: 'kuwo',
  };
}

async function fetchKugouLyricByKeyword(keyword, durationSec) {
  const durMs = Math.max(0, Math.round((Number(durationSec) || 0) * 1000));
  const searchUrl =
    'http://krcs.kugou.com/search?ver=1&man=yes&client=mobi&keyword=' +
    encodeURIComponent(keyword) +
    (durMs ? `&duration=${durMs}` : '');
  const data = await requestJson(searchUrl, { timeout: 8000 });
  const cand = (data?.candidates || [])[0];
  if (!cand || !cand.id || !cand.accesskey) return null;
  const dl = await requestJson(
    `http://lyrics.kugou.com/download?ver=1&client=pc&id=${encodeURIComponent(cand.id)}&accesskey=${encodeURIComponent(cand.accesskey)}&fmt=lrc&charset=utf8`,
    { timeout: 8000 }
  );
  if (!dl?.content) return null;
  const lrc = Buffer.from(dl.content, 'base64').toString('utf8');
  if (!lrc.trim()) return null;
  const lines = parseLrc(lrc, '');
  return {
    synced: lines.length > 0,
    lines,
    raw: lrc,
    translation: '',
    source: 'kugou',
  };
}

async function getLyrics(ref) {
  const track = await resolveTrackItem(ref);
  const cacheKey = track.uid;
  const cached = lyricCache.get(cacheKey);
  if (cached) return cached;

  let result = null;
  // 1. 来源直取
  if (track.source === 'netease') {
    try { result = await fetchNeteaseLyricById(track.sourceId || track.id); } catch { result = null; }
  } else if (track.source === 'kuwo') {
    try { result = await fetchKuwoLyricById(track.sourceId || track.id); } catch { result = null; }
  }

  let neteaseCandidates = [];
  // 2. 网易云按歌名+歌手匹配（仅当歌手名与歌名匹配时采纳，优先保留带双语翻译的原版歌词）
  if (!result || !result.lines.length) {
    try {
      const targetArtist = String(track.artistText || '').toLowerCase();
      const targetName = String(track.name || '').toLowerCase();
      neteaseCandidates = await searchNetease(`${track.name} ${track.artistText}`, 4);
      const matchedCand = neteaseCandidates.find((c) => {
        const a = String(c.artistText || '').toLowerCase();
        const n = String(c.name || '').toLowerCase();
        const artistOk = targetArtist && (a.includes(targetArtist) || targetArtist.includes(a));
        const nameOk = !targetName || n.includes(targetName) || targetName.includes(n);
        return artistOk && nameOk;
      });
      if (matchedCand) {
        const lyr = await fetchNeteaseLyricById(matchedCand.sourceId || matchedCand.id);
        if (lyr && lyr.lines.length) result = lyr;
      }
    } catch {
      // ignore
    }
  }

  // 3. 酷狗歌词兜底（覆盖网易云无版权原唱曲目）
  if (!result || !result.lines.length) {
    try {
      const kg = await fetchKugouLyricByKeyword(`${track.artistText} - ${track.name}`, track.duration);
      if (kg && (kg.lines.length || kg.raw)) result = kg;
    } catch {
      // ignore
    }
  }

  // 4. 若仍无歌词，复用第 2 步候选放宽匹配
  if (!result || !result.lines.length) {
    try {
      for (const cand of neteaseCandidates.slice(0, 2)) {
        const lyr = await fetchNeteaseLyricById(cand.sourceId || cand.id);
        if (lyr && lyr.lines.length) {
          result = lyr;
          break;
        }
      }
    } catch {
      // ignore
    }
  }

  const out = result
    ? { uid: track.uid, name: track.name, artistText: track.artistText, ...result }
    : {
        uid: track.uid,
        name: track.name,
        artistText: track.artistText,
        synced: false,
        lines: [],
        raw: '',
        translation: '',
        source: null,
      };
  // 仅缓存有歌词的结果，避免临时网络失败后空结果被长时间缓存
  if (out.lines.length || out.raw) lyricCache.set(cacheKey, out);
  return out;
}

// ---------------------------------------------------------------------------
// Audio resolution
// ---------------------------------------------------------------------------

function inferFormat(url, br) {
  const p = String(url || '').split('?')[0];
  const m = p.match(/\.(flac|mp3|m4a|aac|ogg|wav|opus)$/i);
  if (m) return m[1].toLowerCase();
  if (/flac/i.test(p) || Number(br) >= 999000) return 'flac';
  if (/\.m4s$/i.test(p)) return 'm4a';
  return 'mp3';
}

function guessBitrate(url, format) {
  if (format === 'flac') return 999000;
  const u = String(url || '').toLowerCase();
  if (/\/m800|m800|320k|_320|320mp3/.test(u)) return 320000;
  if (/\/m500|m500|128k|mp3_128|_128/.test(u)) return 128000;
  if (/192k/.test(u)) return 192000;
  return null;
}

function extractUrl(value) {
  if (typeof value === 'string') return value;
  if (value && typeof value.url === 'string') return value.url;
  return '';
}

function getProvider(name) {
  if (!providerModules.has(name)) {
    providerModules.set(
      name,
      require(`@unblockneteasemusic/server/src/provider/${name}.js`)
    );
  }
  return providerModules.get(name);
}

function ensureProviderMatch() {
  if (!providerMatch) {
    providerMatch = require('@unblockneteasemusic/server');
  }
  return providerMatch;
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeoutPromise = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} 超时`)), ms);
  });
  return Promise.race([promise, timeoutPromise]).finally(() => clearTimeout(timer));
}

/**
 * 防止 SSRF：仅允许公网 http/https 音频地址，拒绝回环与私网 IP。
 */
function isSafeExternalAudioUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || ''));
  } catch {
    return false;
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '::') {
    return false;
  }
  if (/^(?:127\.|10\.|0\.|169\.254\.|192\.168\.)/.test(host)) return false;
  if (/^172\.(?:1[6-9]|2\d|3[01])\./.test(host)) return false;
  if (/^(?:fc|fd|fe[89ab])[0-9a-f]*:/i.test(host)) return false;
  return true;
}

let kuwoCrypto = null;
function getKuwoCrypto() {
  if (kuwoCrypto === null) {
    try {
      const c = require('@unblockneteasemusic/server/src/crypto.js');
      kuwoCrypto = c?.kuwoapi || false;
    } catch {
      kuwoCrypto = false;
    }
  }
  return kuwoCrypto || null;
}

/**
 * 识别酷我“登录状态已过期”等语音提示假音频 URL。
 */
function isKuwoErrorVoiceUrl(url) {
  const u = String(url || '');
  if (!u) return true;
  if (/\/lx\/resource\//i.test(u)) return true;
  if (/bitrate(?:\$|%24|=)1(?:&|$)/i.test(u)) return true;
  if (/\/(?:5160115\.flac|3057408327\.mp3|2675572139\.aac)(?:\?|$)/i.test(u)) return true;
  return false;
}

/**
 * 校验解析得到的音频直链是否真实有效（过滤酷我过期提示音、HTML 错误页、极小试听/提示片段）。
 */
async function validateAudioCandidate(url, track) {
  if (!url || !isSafeExternalAudioUrl(url) || isKuwoErrorVoiceUrl(url)) {
    return { ok: false, reason: '无效地址或酷我过期提示音' };
  }
  const format = inferFormat(url, null);
  const duration = Number(track?.duration) || 0;
  try {
    const res = await fetch(url, {
      method: 'HEAD',
      headers: { 'User-Agent': UA, 'Accept-Encoding': 'identity' },
      redirect: 'follow',
      signal: AbortSignal.timeout(5000),
    });
    if (res.status === 405 || res.status === 501) return { ok: true, size: null };
    if (!res.ok) return { ok: false, reason: `HTTP ${res.status}` };
    if (res.url && !isSafeExternalAudioUrl(res.url)) return { ok: false, reason: '不安全的重定向地址' };
    const ct = String(res.headers.get('content-type') || '').toLowerCase();
    if (ct && /(text\/html|application\/json|text\/plain|application\/xml)/.test(ct)) {
      return { ok: false, reason: `非音频类型 ${ct}` };
    }
    const lenHeader = res.headers.get('content-length');
    const size = lenHeader !== null ? Number(lenHeader) : null;
    if (size === 0) return { ok: false, reason: '空音频文件 (0B)' };
    if (Number.isFinite(size) && size > 0) {
      if (duration >= 40 && size < 250 * 1024) {
        return { ok: false, reason: `文件过小 (${size}B)，疑似试听或提示音` };
      }
      if (format === 'flac' && (duration === 0 || duration >= 25) && size < 550 * 1024) {
        return { ok: false, reason: `FLAC 文件过小 (${size}B)，疑似提示音` };
      }
    }
    return { ok: true, size: Number.isFinite(size) && size > 0 ? size : null };
  } catch {
    return { ok: true, size: null };
  }
}

/**
 * 安全的酷我单曲解析：解析 mobi.s 返回字段，明确拒绝 type=1 / bitrate<=1 / rid 错配（如 399760698 登录过期语音）。
 */
async function kuwoTrackSafe(id) {
  const rid = String(id || '').trim();
  if (!rid) return '';
  const api = getKuwoCrypto();
  const formatParam = config.LOSSLESS ? 'flac|mp3' : 'mp3';
  const reqUrl = api
    ? 'http://mobi.kuwo.cn/mobi.s?f=kuwo&q=' +
      api.encryptQuery(
        `user=0&corp=kuwo&source=kwplayer_ar_5.1.0.0_B_jiakong_vh.apk&p2p=1&type=convert_url2&sig=0&format=${formatParam}&rid=${rid}`
      )
    : `http://antiserver.kuwo.cn/anti.s?type=convert_url&format=mp3&response=url&rid=MUSIC_${rid}`;

  const res = await fetch(reqUrl, {
    headers: { 'User-Agent': 'okhttp/3.10.0' },
    signal: AbortSignal.timeout(10000),
  });
  if (!res.ok) return '';
  const body = await res.text();
  const fields = {};
  for (const line of body.split(/\r?\n/)) {
    const idx = line.indexOf('=');
    if (idx > 0) fields[line.slice(0, idx).trim().toLowerCase()] = line.slice(idx + 1).trim();
  }
  const url = (fields.url || (body.match(/http[^\s$"]+/) || [])[0] || '').split('$')[0];
  if (!url) return '';
  if (fields.type === '1') return '';
  if (fields.bitrate !== undefined && Number(fields.bitrate) <= 1) return '';
  if (fields.rid && fields.rid.replace(/^MUSIC_/i, '') !== rid) return '';
  if (isKuwoErrorVoiceUrl(url)) return '';
  return url;
}

async function kugouTrack(track) {
  const extra = track.extra || {};
  const formats = config.LOSSLESS ? ['sqhash', 'hqhash', 'hash'] : ['hqhash', 'hash'];
  for (const key of formats) {
    const hash = key === 'hash' ? extra.hash || track.sourceId : extra[key];
    if (!hash) continue;
    const md5 = crypto.createHash('md5').update(`${hash}kgcloudv2`).digest('hex');
    const url =
      'http://trackercdn.kugou.com/i/v2/?key=' +
      md5 +
      `&hash=${hash}&appid=1005&pid=2&cmd=25&behavior=play&album_id=${extra.albumId || ''}`;
    try {
      const data = await requestJson(url, { timeout: 8000 });
      const u = Array.isArray(data.url) ? data.url[0] : data.url;
      if (u) return u;
    } catch {
      // try next quality
    }
  }
  return '';
}

function activeFallbackProviders() {
  if (config.NO_FALLBACK) return [];
  return activePlaySources.filter((s) => s !== 'netease');
}

async function providerDirect(source, track) {
  const id = track.sourceId || track.id;
  const enabled = new Set(activePlaySources);
  if (source === 'kuwo' || source === 'bodian') {
    const order = (source === 'bodian' ? ['bodian', 'kuwo'] : ['kuwo', 'bodian']).filter((p) => enabled.has(p));
    for (const p of order) {
      try {
        const url =
          p === 'kuwo'
            ? await withTimeout(kuwoTrackSafe(id), 15000, 'kuwo')
            : extractUrl(await withTimeout(getProvider('bodian').track(id), 20000, 'bodian'));
        if (!url) continue;
        const check = await validateAudioCandidate(url, track);
        if (check.ok) return { url, provider: p, size: check.size };
      } catch {
        // next provider
      }
    }
  } else if (source === 'migu' && enabled.has('migu')) {
    try {
      const url = extractUrl(await withTimeout(getProvider('migu').track(id), 20000, 'migu'));
      if (url) {
        const check = await validateAudioCandidate(url, track);
        if (check.ok) return { url, provider: 'migu', size: check.size };
      }
    } catch {
      // fall through
    }
  } else if (source === 'kugou' && enabled.has('kugou')) {
    try {
      const url = await withTimeout(kugouTrack(track), 20000, 'kugou');
      if (url) {
        const check = await validateAudioCandidate(url, track);
        if (check.ok) return { url, provider: 'kugou', size: check.size };
      }
    } catch {
      // fall through
    }
  }
  return null;
}

async function keywordFallback(track) {
  const keyword = `${track.name} - ${track.artistText}`;
  const info = { keyword, duration: (Number(track.duration) || 0) * 1000 };
  const providers = activeFallbackProviders();
  for (const name of providers) {
    if (name === 'qq' && !process.env.QQ_COOKIE) continue;
    try {
      let url = '';
      if (name === 'kuwo') {
        const hits = await searchKuwo(keyword, 5);
        for (const h of hits.slice(0, 3)) {
          const candUrl = await withTimeout(kuwoTrackSafe(h.sourceId), 12000, 'kuwo');
          if (!candUrl) continue;
          const check = await validateAudioCandidate(candUrl, track);
          if (check.ok) return { url: candUrl, provider: 'kuwo', size: check.size };
        }
        continue;
      } else {
        const provider = getProvider(name);
        if (!provider || typeof provider.check !== 'function') continue;
        url = extractUrl(
          await withTimeout(provider.check(info), 25000, `provider ${name}`)
        );
      }
      if (!url) continue;
      const check = await validateAudioCandidate(url, track);
      if (check.ok) return { url, provider: name, size: check.size };
    } catch {
      // next provider
    }
  }
  return null;
}

async function resolveExternal(track, opts = {}) {
  let found = opts.source === 'bodian' ? { url: '', provider: 'bodian' } : null;
  try {
    const p = await providerDirect(track.source, track);
    if (p && p.url) found = p;
  } catch {
    // fallback
  }
  if (!found || !found.url) {
    try {
      found = await keywordFallback(track);
    } catch {
      found = null;
    }
  }
  if (!found || !found.url) {
    throw new Error(
      `无法解析「${track.name} - ${track.artistText}」：${track.sourceLabel} 没有给出可播放地址，其它已勾选来源也未匹配到。`
    );
  }
  const format = inferFormat(found.url, null);
  return {
    url: found.url,
    br: guessBitrate(found.url, format),
    size: found.size || null,
    format,
    source: found.provider,
    md5: null,
    level: null,
  };
}

async function officialPlayerAudio(id) {
  const list = encodeURIComponent(`[${id}]`);
  const level = encodeURIComponent(config.QUALITY);
  const url =
    `https://music.163.com/api/song/enhance/player/url/v1?ids=${list}` +
    `&level=${level}&encodeType=mp3`;
  let data;
  try {
    data = await requestJson(url);
  } catch {
    return null;
  }
  const item = Array.isArray(data?.data) ? data.data[0] : data?.data;
  if (!item || item.code !== 200 || !item.url || item.freeTrialInfo) return null;
  return {
    url: item.url,
    br: Number(item.br) || null,
    size: Number(item.size) || null,
    format: item.type || item.encodeType || inferFormat(item.url, item.br),
    source: 'netease-player',
    md5: item.md5 || null,
    level: item.level || null,
  };
}

async function officialDownloadAudio(id) {
  const tries = [
    `https://music.163.com/api/song/enhance/download/url/v1?id=${encodeURIComponent(id)}` +
      `&level=${encodeURIComponent(config.QUALITY)}`,
    `https://music.163.com/api/song/enhance/download/url?id=${encodeURIComponent(id)}&br=320000`,
  ];
  for (const url of tries) {
    try {
      const data = await requestJson(url);
      const item = Array.isArray(data?.data) ? data.data[0] : data?.data;
      if (item && item.url && !item.freeTrialInfo) {
        return {
          url: item.url,
          br: Number(item.br) || null,
          size: Number(item.size) || null,
          format: item.type || inferFormat(item.url, item.br),
          source: 'netease-download',
          md5: item.md5 || null,
          level: item.level || null,
        };
      }
    } catch {
      // try next endpoint
    }
  }
  return null;
}

async function neteaseFallbackAudio(id, track) {
  const providers = activeFallbackProviders();
  if (!providers.length) return null;
  // 排除 UNM 内置未校验的 kuwo，避免拿到酷我“登录已过期”假语音；后续由安全的 keywordFallback(kuwoTrackSafe) 接管
  const safeMatchProviders = providers.filter((p) => p !== 'kuwo');
  if (safeMatchProviders.length) {
    try {
      const match = ensureProviderMatch();
      const result = await withTimeout(match(id, safeMatchProviders), 45000, '补源匹配');
      if (result && result.url) {
        const check = await validateAudioCandidate(result.url, track);
        if (check.ok) {
          const format = inferFormat(result.url, result.br);
          return {
            url: result.url,
            br: Number(result.br) || guessBitrate(result.url, format),
            size: check.size || Number(result.size) || null,
            format,
            source: result.source || 'provider',
            md5: result.md5 || null,
            level: null,
            duration: result.duration || null,
          };
        }
      }
    } catch {
      // fall through to keywordFallback
    }
  }
  // 兜底：使用带酷我防伪校验的 keywordFallback（含 kuwoTrackSafe）
  try {
    let t = track;
    if (!t) t = await getTrack(id).catch(() => null);
    if (t) {
      const found = await keywordFallback(t);
      if (found && found.url) {
        const format = inferFormat(found.url, null);
        return {
          url: found.url,
          br: guessBitrate(found.url, format),
          size: found.size || null,
          format,
          source: found.provider,
          md5: null,
          level: null,
        };
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function parseRef(ref) {
  if (ref && typeof ref === 'object') {
    const source = ref.source || 'netease';
    const sourceId = String(ref.sourceId ?? ref.id ?? '');
    return {
      uid: ref.uid || `${source}:${sourceId}`,
      source,
      sourceId,
      track: ref,
    };
  }
  const s = String(ref);
  const i = s.indexOf(':');
  if (i > 0 && Object.hasOwn(SOURCE_LABELS, s.slice(0, i))) {
    return { uid: s, source: s.slice(0, i), sourceId: s.slice(i + 1), track: null };
  }
  return { uid: `netease:${s}`, source: 'netease', sourceId: s, track: null };
}

async function resolveAudio(ref, opts = {}) {
  const parsed = parseRef(ref);
  const { source, sourceId, uid } = parsed;
  const cacheKey = `${uid}:${opts.forDownload ? 'dl' : 'play'}`;
  const cached = !opts.force ? audioCache.get(cacheKey) : undefined;
  if (cached) {
    return { ...cached, cached: true };
  }

  let audio = null;
  const allowNeteaseOfficial = activePlaySources.includes('netease');
  if (source === 'netease') {
    if (allowNeteaseOfficial && opts.forDownload) audio = await officialDownloadAudio(sourceId);
    if (allowNeteaseOfficial && !audio) audio = await officialPlayerAudio(sourceId);
    if (!audio) audio = await neteaseFallbackAudio(sourceId, parsed.track);
  } else {
    let track = parsed.track;
    if (!track) {
      try {
        track = await getTrackByUid(uid);
      } catch {
        track = null;
      }
    }
    if (!track) throw new Error(`缺少 ${uid} 的元数据，无法解析`);
    audio = await resolveExternal(track, opts);
  }
  if (!audio) {
    const enabledList = activePlaySources.map((s) => (s === 'netease' ? '网易云官方' : sourceLabel(s))).join(' / ');
    const hint = `已勾选的播放来源（${enabledList || '无'}）均未返回完整地址`;
    throw new Error(`无法解析歌曲 ${source}:${sourceId} 的音频：${hint}`);
  }

  const out = {
    id: sourceId,
    uid,
    url: audio.url,
    br: audio.br || null,
    size: audio.size || null,
    format: audio.format || inferFormat(audio.url, audio.br),
    source: audio.source || 'provider',
    md5: audio.md5 || null,
    level: audio.level || null,
    cached: false,
  };
  audioCache.set(cacheKey, out);
  return out;
}

function clearCache(id) {
  audioCache.deleteByPrefix(`${String(id)}:`);
}

function formatLabel(br) {
  const n = Number(br) || 0;
  if (n >= 999000) return 'FLAC';
  if (n >= 320000) return '320k';
  if (n >= 192000) return '192k';
  if (n >= 128000) return '128k';
  return n ? `${Math.round(n / 1000)}k` : '未知音质';
}

// ---------------------------------------------------------------------------
// NetEase Playlist Import
// ---------------------------------------------------------------------------

function parseNeteasePlaylistId(input) {
  const s = String(input || '').trim();
  if (!s) return '';
  if (/^\d{4,}$/.test(s)) return s;
  const m = s.match(/[?&]id=(\d{4,})/) || s.match(/playlist\/(\d{4,})/);
  return m ? m[1] : '';
}

async function fetchNeteasePlaylist(idOrUrl, { maxTracks = 200 } = {}) {
  const playlistId = parseNeteasePlaylistId(idOrUrl);
  if (!playlistId) throw new Error('无法识别网易云歌单 ID 或链接');
  const limit = clamp(Number(maxTracks) || 200, 1, 500);
  const data = await requestJson(
    `https://music.163.com/api/v6/playlist/detail?id=${encodeURIComponent(playlistId)}&n=${limit}`,
    { timeout: 15000 }
  );
  const pl = data?.playlist;
  if (!pl) throw new Error(`获取网易云歌单 ${playlistId} 失败`);

  let songs = Array.isArray(pl.tracks) ? pl.tracks : [];
  const allIds = Array.isArray(pl.trackIds) ? pl.trackIds.map((x) => x.id).slice(0, limit) : [];
  if (allIds.length > songs.length) {
    const have = new Set(songs.map((s) => String(s.id)));
    const missing = allIds.filter((id) => !have.has(String(id)));
    for (let i = 0; i < missing.length; i += 100) {
      const chunk = missing.slice(i, i + 100);
      try {
        const detail = await requestJson(
          `https://music.163.com/api/song/detail/?ids=${encodeURIComponent(JSON.stringify(chunk))}`,
          { timeout: 12000 }
        );
        if (Array.isArray(detail?.songs)) songs = songs.concat(detail.songs);
      } catch {
        // ignore partial chunk failure
      }
    }
  }

  const tracks = songs.slice(0, limit).map(normalizeNetease);
  return {
    externalId: `netease:${playlistId}`,
    name: stripHtml(pl.name || `网易云歌单 ${playlistId}`),
    description: stripHtml(pl.description || '').slice(0, 240),
    coverUrl: pl.coverImgUrl || tracks[0]?.coverUrl || '',
    tracks,
  };
}

module.exports = {
  searchAll,
  searchBatch,
  searchTracks: searchNetease,
  getTrack,
  getTrackByUid,
  resolveTrackItem,
  getLyrics,
  resolveAudio,
  fetchNeteasePlaylist,
  getSourcesConfig,
  setSourcesConfig,
  seedTrackCache,
  clearCache,
  formatLabel,
  sourceLabel,
  UA,
  isSafeExternalAudioUrl,
  SEARCH_SOURCES,
  ALL_PLAY_SOURCES,
  ALL_SEARCH_SOURCES,
};
