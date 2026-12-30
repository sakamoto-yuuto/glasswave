#!/usr/bin/env node
'use strict';

const fs = require('fs');
const readline = require('readline');
const { api, ensureServer } = require('./client');
const config = require('./config');
const { fmtTime, sourceLabel, isUidLike, isNumericId } = require('./utils');

const REPEAT_LABELS = { off: '顺序', all: '列表循环', one: '单曲循环' };

function stateText(st, showHint = true) {
  const modeStr = `${REPEAT_LABELS[st.repeatMode] || '顺序'}${st.shuffle ? ' · 随机' : ''}${st.muted ? ' · 静音' : ''}`;
  if (!st.current) {
    return st.isPlaying
      ? '正在准备播放…'
      : `当前没有播放中的歌曲。（队列 ${st.queue?.length || 0} 首 · 模式: ${modeStr}）`;
  }
  const c = st.current;
  const audioLabel = c.audioSourceLabel || sourceLabel(c.audioSource) || c.sourceLabel || sourceLabel(c.source);
  const listedLabel = c.sourceLabel || sourceLabel(c.source);
  const origin = listedLabel && listedLabel !== audioLabel ? `（条目来源: ${listedLabel}）` : '';
  const lines = [
    `${st.isPlaying ? '▶ 正在播放' : '⏸ 已暂停'}：${c.name} — ${c.artistText}`,
    `  UID: ${c.uid}${c.album ? `  ·  专辑: ${c.album}` : ''}`,
    `  音源: ${audioLabel}${origin}  ·  音质: ${c.bitrateLabel || '未知'}  ·  进度: ${fmtTime(st.position)} / ${fmtTime(c.duration)}`,
    `  音量: ${Math.round(st.volume * 100)}%  ·  模式: ${modeStr}  ·  队列: ${st.index + 1}/${st.queue.length}`,
    `  界面: ${st.baseUrl}/`,
  ];
  if (showHint && st.uiClients === 0) {
    lines.push('  提示: 播放器窗口尚未连接，运行 `music-agent ui` 打开。');
  }
  return lines.join('\n');
}

function printHelp() {
  console.log(`music-agent ${config.VERSION} — 本地 API 聚合音乐播放器（支持批量与 Agent 编排）

基本:
  music-agent serve                          前台运行播放器服务
  music-agent ui                             打开播放器窗口
  music-agent search <关键词>                多源搜索（网易云/酷狗/酷我/咪咕/QQ）
  music-agent play <关键词|uid|歌曲ID>        搜索并播放
  music-agent download <关键词|uid|歌曲ID>    下载到 ~/Music/MusicAgent
  music-agent resolve <关键词|uid|歌曲ID>     查看解析到的音源与音频地址
  music-agent lyrics [关键词|uid]            查看当前歌曲或指定歌曲歌词

批量操作 (Agent / 脚本友好):
  music-agent batch-search <词1> <词2> ... [--file list.txt] [--top] [--json]
  music-agent batch-play <项1> <项2> ... [--mode replace|append|next] [--file list.txt]
  music-agent batch-download <项1> <项2> ... [--from-queue] [--subdir 目录] [--concurrency 2] [--file list.txt]
  music-agent batch-resolve <项1> <项2> ... [--file list.txt] [--json]

队列与模式:
  music-agent queue [list | add <项...> | rm <索引或uid...> | clear | shuffle | jump <索引>]
  music-agent mode [--repeat off|all|one] [--shuffle on|off] [--mute on|off]
  music-agent pause | resume | stop | next | prev
  music-agent seek <秒>
  music-agent volume <0-100>
  music-agent status [--json]

收藏与歌单:
  music-agent fav [list | add [项...] | rm <uid...> | play]
  music-agent playlist [list | create <名> [项...] | import <网易云链接或ID> | save-queue <名> | add <名> <项...> | play <名> | download <名> | delete <名>]
  music-agent sources [--play netease,kugou,bodian,migu,kuwo] [--search netease,kugou,kuwo,migu,qq] [--reset]

Agent / 交互:
  music-agent mcp                            stdio MCP 服务器（23 个工具，含批量工具）
  music-agent chat                           中文/英文自然语言命令 REPL

通用选项:
  --json           输出 JSON
  --id             将参数解释为网易云歌曲 ID
  --uid            使用搜索结果的 uid（格式 来源:ID）
  --source         仅搜索某个来源（netease/kugou/kuwo/migu/qq）
  --limit N        搜索条数（默认 20）
  --file PATH      从文本文件按行读取批量条目（支持 # 注释）
  --mode M         batch-play 模式：replace / append / next
  --from-queue     batch-download 直接下载当前整个播放队列
  --subdir NAME    下载保存子目录
  --concurrency N  批量并发数
`);
}

function parse(argv) {
  const out = {
    json: false,
    id: null,
    uid: null,
    source: null,
    limit: 20,
    file: null,
    mode: null,
    subdir: null,
    concurrency: null,
    fromQueue: false,
    top: false,
    keepCurrent: false,
    repeat: null,
    shuffle: null,
    mute: null,
    playSources: null,
    searchSources: null,
    reset: false,
    name: null,
    rest: [],
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--json') out.json = true;
    else if (a === '--from-queue') out.fromQueue = true;
    else if (a === '--top') out.top = true;
    else if (a === '--keep-current') out.keepCurrent = true;
    else if (a === '--reset') out.reset = true;
    else if (a === '--id') out.id = String(argv[++i] ?? '');
    else if (a === '--uid') out.uid = String(argv[++i] ?? '');
    else if (a === '--source') out.source = String(argv[++i] ?? '');
    else if (a === '--play') out.playSources = String(argv[++i] ?? '');
    else if (a === '--search') out.searchSources = String(argv[++i] ?? '');
    else if (a === '--name') out.name = String(argv[++i] ?? '');
    else if (a === '--limit') out.limit = Number(argv[++i] ?? 10);
    else if (a === '--file' || a === '-f') out.file = String(argv[++i] ?? '');
    else if (a === '--mode') out.mode = String(argv[++i] ?? '');
    else if (a === '--subdir') out.subdir = String(argv[++i] ?? '');
    else if (a === '--concurrency') out.concurrency = Number(argv[++i] ?? 2);
    else if (a === '--repeat') out.repeat = String(argv[++i] ?? '');
    else if (a === '--shuffle') out.shuffle = String(argv[++i] ?? '');
    else if (a === '--mute') out.mute = String(argv[++i] ?? '');
    else out.rest.push(a);
  }
  return out;
}

function readBatchItems(opts) {
  const items = [...opts.rest];
  if (opts.file) {
    const raw = fs.readFileSync(opts.file, 'utf8');
    for (const line of raw.split(/\r?\n/)) {
      const s = line.trim();
      if (s && !s.startsWith('#')) items.push(s);
    }
  }
  return items;
}

async function cmdSearch(query, limit, asJson, source) {
  if (!query) throw new Error('用法: music-agent search <关键词>');
  const sourceParam = source && source !== 'all' ? `&source=${encodeURIComponent(source)}` : '';
  const data = await api(`/api/search?q=${encodeURIComponent(query)}&limit=${limit}${sourceParam}`);
  if (asJson) return console.log(JSON.stringify(data, null, 2));
  if (!data.results.length) return console.log(`没有搜到：${query}`);
  data.results.forEach((r, i) => {
    console.log(
      `${String(i + 1).padStart(2)}. [${r.uid}] ${r.name} — ${r.artistText}  (${fmtTime(r.duration)})  · ${r.sourceLabel || sourceLabel(r.source)}${r.album ? `  · ${r.album}` : ''}`
    );
  });
  const counts = (data.sources || [])
    .map((s) => `${s.label || sourceLabel(s.source)} ${s.count}${s.error ? ' (失败)' : ''}`)
    .join(' · ');
  if (counts) console.log(`\n来源: ${counts}`);
}

async function cmdBatchSearch(opts) {
  const queries = readBatchItems(opts);
  if (!queries.length) throw new Error('用法: music-agent batch-search <词1> <词2> ... [--file list.txt]');
  const data = await api('/api/batch/search', {
    method: 'POST',
    body: {
      queries,
      limitPerQuery: opts.limit === 20 ? 3 : opts.limit,
      topOnly: opts.top,
      source: opts.source,
      concurrency: opts.concurrency || 3,
    },
  });
  if (opts.json) return console.log(JSON.stringify(data, null, 2));
  console.log(`批量搜索：共 ${data.total} 项 · 命中 ${data.matched} · 未命中 ${data.failed}`);
  for (const item of data.items) {
    if (!item.ok || !item.results.length) {
      console.log(`\n[${item.index + 1}] "${item.query}" -> 未找到`);
      continue;
    }
    console.log(`\n[${item.index + 1}] "${item.query}"`);
    item.results.forEach((r, idx) => {
      console.log(`  ${idx + 1}. [${r.uid}] ${r.name} — ${r.artistText} (${fmtTime(r.duration)}) · ${r.sourceLabel}`);
    });
  }
}

async function cmdPlay(opts, query) {
  let body;
  if (opts.uid) body = { uid: opts.uid };
  else if (opts.id) body = { id: opts.id };
  else if (!query) throw new Error('用法: music-agent play <关键词|uid|歌曲ID>');
  else if (isUidLike(query)) body = { uid: query.trim() };
  else if (isNumericId(query)) body = { id: query.trim() };
  else body = { query, limit: opts.limit, source: opts.source };
  const st = await api('/api/player/play', { method: 'POST', body });
  if (opts.json) return console.log(JSON.stringify(st, null, 2));
  console.log(stateText(st, false));
}

async function cmdBatchPlay(opts) {
  const items = readBatchItems(opts);
  if (!items.length) throw new Error('用法: music-agent batch-play <项1> <项2> ... [--mode replace|append|next]');
  const data = await api('/api/batch/play', {
    method: 'POST',
    body: {
      items,
      mode: opts.mode || 'replace',
      source: opts.source,
      concurrency: opts.concurrency || 3,
    },
    timeout: 300000,
  });
  if (opts.json) return console.log(JSON.stringify(data, null, 2));
  console.log(`批量点歌：请求 ${data.requested} · 匹配 ${data.matched} · 失败 ${data.failedCount}`);
  console.log(stateText(data.state, false));
}

async function cmdDownload(opts, query, asJson) {
  let body;
  if (opts.uid) body = { uid: opts.uid };
  else if (opts.id) body = { id: opts.id };
  else if (!query) throw new Error('用法: music-agent download <关键词|uid|歌曲ID>');
  else if (isUidLike(query)) body = { uid: query.trim() };
  else body = isNumericId(query) ? { id: query.trim() } : { query, source: opts.source };
  body.subdir = opts.subdir || undefined;
  if (!asJson) console.error('正在解析音源并下载…');
  const r = await api('/api/download', { method: 'POST', body, timeout: 600000 });
  if (asJson) return console.log(JSON.stringify(r, null, 2));
  console.log(`已下载：${r.name}`);
  console.log(`文件：${r.path}`);
  console.log(`音源：${r.sourceLabel} · ${r.bitrateLabel} · ${(r.bytes / 1024 / 1024).toFixed(2)} MB`);
}

async function cmdBatchDownload(opts) {
  const items = readBatchItems(opts);
  if (!opts.fromQueue && !items.length) {
    throw new Error('用法: music-agent batch-download <项1> <项2> ... 或 --from-queue');
  }
  if (!opts.json) console.error('正在批量解析并下载…');
  const data = await api('/api/batch/download', {
    method: 'POST',
    body: {
      items: opts.fromQueue ? undefined : items,
      fromQueue: opts.fromQueue,
      subdir: opts.subdir || '',
      concurrency: opts.concurrency || 2,
      source: opts.source,
    },
    timeout: 1200000,
  });
  if (opts.json) return console.log(JSON.stringify(data, null, 2));
  console.log(
    `批量下载完成：共 ${data.total} · 成功 ${data.succeeded} · 跳过 ${data.skipped} · 失败 ${data.failed} · ${(data.totalBytes / 1024 / 1024).toFixed(2)} MB`
  );
  console.log(`目录：${data.downloadDir}`);
  for (const r of data.results) {
    if (r.ok) console.log(`  ✓ ${r.name} -> ${r.path}${r.skipped ? ' (已跳过)' : ''}`);
    else console.log(`  ✗ ${r.input}: ${r.error}`);
  }
}

async function cmdBatchResolve(opts) {
  const items = readBatchItems(opts);
  if (!items.length) throw new Error('用法: music-agent batch-resolve <项1> <项2> ...');
  const data = await api('/api/batch/resolve', {
    method: 'POST',
    body: { items, concurrency: opts.concurrency || 3, source: opts.source },
    timeout: 300000,
  });
  if (opts.json) return console.log(JSON.stringify(data, null, 2));
  console.log(`批量解析：共 ${data.total} · 可用 ${data.resolved} · 失败 ${data.failed}`);
  for (const r of data.items) {
    if (r.ok) {
      console.log(`  ✓ [${r.track.uid}] ${r.track.name} — ${r.track.artistText} · ${r.audio.sourceLabel} · ${r.audio.bitrateLabel}`);
    } else {
      console.log(`  ✗ #${r.index + 1}: ${r.error}`);
    }
  }
}

async function cmdResolve(opts, query) {
  let id = opts.id;
  let uid = opts.uid;
  if (!id && !uid) {
    if (!query) throw new Error('用法: music-agent resolve <关键词|uid|歌曲ID>');
    if (isUidLike(query)) uid = query.trim();
    else if (isNumericId(query)) id = query.trim();
    else {
      const found = await api(`/api/search?q=${encodeURIComponent(query)}&limit=5`);
      if (!found.results.length) throw new Error(`没有搜到：${query}`);
      uid = found.results[0].uid;
    }
  }
  const data = await api(uid ? `/api/resolve?uid=${encodeURIComponent(uid)}` : `/api/resolve?id=${encodeURIComponent(id)}`);
  if (opts.json) return console.log(JSON.stringify(data, null, 2));
  console.log(`${data.track.name} — ${data.track.artistText}`);
  console.log(`来源: ${data.track.sourceLabel || sourceLabel(data.track.source)}  ·  音源: ${sourceLabel(data.audio.source)}  ·  ${data.audio.format}  ·  ${Math.round((data.audio.br || 0) / 1000) || '?'} kbps`);
  console.log(`地址: ${data.audio.url}`);
}

async function cmdQueue(opts) {
  const sub = (opts.rest[0] || 'list').toLowerCase();
  const args = opts.rest.slice(1);
  if (sub === 'list') {
    const st = await api('/api/state');
    if (opts.json) return console.log(JSON.stringify({ index: st.index, queue: st.queue }, null, 2));
    if (!st.queue.length) return console.log('播放队列为空。');
    st.queue.forEach((t, i) => {
      console.log(`${i === st.index ? '▶' : ' '} ${String(i + 1).padStart(2)}. [${t.uid}] ${t.name} — ${t.artistText} (${fmtTime(t.duration)})`);
    });
    return;
  }
  if (sub === 'add') {
    const items = opts.file ? [...args, ...readBatchItems({ ...opts, rest: [] })] : args;
    if (!items.length) throw new Error('用法: music-agent queue add <项1> [项2...]');
    const data = await api('/api/queue/add', { method: 'POST', body: { items, mode: opts.mode || 'append' } });
    if (opts.json) return console.log(JSON.stringify(data, null, 2));
    console.log(`已加入队列 ${data.added} 首，当前共 ${data.queueLength} 首。`);
    return;
  }
  if (sub === 'rm' || sub === 'remove') {
    const indices = [];
    const uids = [];
    for (const a of args) {
      if (isUidLike(a)) uids.push(a);
      else if (/^\d+$/.test(a)) indices.push(Number(a) - 1); // CLI 1-based 转 0-based
    }
    const data = await api('/api/queue/remove', { method: 'POST', body: { indices, uids } });
    if (opts.json) return console.log(JSON.stringify(data, null, 2));
    console.log(`已移除 ${data.removed} 首，剩余 ${data.queueLength} 首。`);
    return;
  }
  if (sub === 'clear') {
    const st = await api('/api/queue/clear', { method: 'POST', body: { keepCurrent: opts.keepCurrent } });
    if (opts.json) return console.log(JSON.stringify(st, null, 2));
    console.log(`队列已清空（剩余 ${st.queue.length} 首）。`);
    return;
  }
  if (sub === 'shuffle') {
    const st = await api('/api/queue/shuffle', { method: 'POST', body: {} });
    if (opts.json) return console.log(JSON.stringify(st, null, 2));
    console.log(`已打乱队列（共 ${st.queue.length} 首）。`);
    return;
  }
  if (sub === 'jump') {
    const target = args[0];
    const body = isUidLike(target) ? { uid: target } : { index: Math.max(0, Number(target) - 1) };
    const st = await api('/api/queue/jump', { method: 'POST', body });
    if (opts.json) return console.log(JSON.stringify(st, null, 2));
    console.log(stateText(st, false));
    return;
  }
  throw new Error(`未知 queue 子命令：${sub}`);
}

async function cmdMode(opts) {
  const body = {};
  if (opts.repeat) body.repeatMode = opts.repeat;
  if (opts.shuffle !== null) body.shuffle = ['1', 'true', 'on', 'yes'].includes(opts.shuffle.toLowerCase());
  if (opts.mute !== null) body.muted = ['1', 'true', 'on', 'yes'].includes(opts.mute.toLowerCase());
  const st = await api('/api/player/mode', { method: 'POST', body });
  if (opts.json) return console.log(JSON.stringify(st, null, 2));
  console.log(`模式：循环=${REPEAT_LABELS[st.repeatMode]} · 随机=${st.shuffle ? '开' : '关'} · 静音=${st.muted ? '开' : '关'}`);
}

async function cmdFav(opts) {
  const sub = (opts.rest[0] || 'list').toLowerCase();
  const args = opts.rest.slice(1);
  if (sub === 'list') {
    const data = await api('/api/favorites');
    if (opts.json) return console.log(JSON.stringify(data, null, 2));
    if (!data.items.length) return console.log('收藏夹为空。');
    data.items.forEach((t, i) => console.log(`${String(i + 1).padStart(2)}. [${t.uid}] ${t.name} — ${t.artistText}`));
    return;
  }
  if (sub === 'add') {
    let items = args;
    if (!items.length) {
      const st = await api('/api/state');
      if (!st.current) throw new Error('当前无播放歌曲，请指定歌名或 uid');
      items = [st.current];
    }
    const data = await api('/api/favorites', { method: 'POST', body: { action: 'add', items } });
    if (opts.json) return console.log(JSON.stringify(data, null, 2));
    console.log(`已收藏 ${data.added} 首，共 ${data.total} 首。`);
    return;
  }
  if (sub === 'rm' || sub === 'remove') {
    const data = await api('/api/favorites', { method: 'POST', body: { action: 'remove', uids: args } });
    if (opts.json) return console.log(JSON.stringify(data, null, 2));
    console.log(`已取消收藏 ${data.removed} 首，剩余 ${data.total} 首。`);
    return;
  }
  if (sub === 'play') {
    const st = await api('/api/favorites', { method: 'POST', body: { action: 'play', index: 0 } });
    if (opts.json) return console.log(JSON.stringify(st, null, 2));
    console.log(stateText(st, false));
    return;
  }
  throw new Error(`未知 fav 子命令：${sub}`);
}

async function cmdSources(opts) {
  const hasChange = Boolean(opts.reset || opts.playSources || opts.searchSources);
  const data = hasChange
    ? await api('/api/sources', {
        method: 'POST',
        body: {
          playSources: opts.playSources ? opts.playSources.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
          searchSources: opts.searchSources ? opts.searchSources.split(',').map((s) => s.trim()).filter(Boolean) : undefined,
          reset: opts.reset,
        },
      })
    : await api('/api/sources');
  if (opts.json) return console.log(JSON.stringify(data, null, 2));
  console.log(`播放来源：${data.availablePlaySources.map((s) => `${s.enabled ? '☑' : '☐'} ${s.label}`).join('  ')}`);
  console.log(`搜索来源：${data.availableSearchSources.map((s) => `${s.enabled ? '☑' : '☐'} ${s.label}`).join('  ')}`);
}

async function cmdPlaylist(opts) {
  const sub = (opts.rest[0] || 'list').toLowerCase();
  const args = opts.rest.slice(1);
  if (sub === 'list') {
    const data = await api('/api/playlists');
    if (opts.json) return console.log(JSON.stringify(data, null, 2));
    if (!data.playlists.length) return console.log('暂无歌单。');
    data.playlists.forEach((p, i) => console.log(`${i + 1}. [${p.id}] ${p.name} (${p.tracks.length} 首)`));
    return;
  }
  if (sub === 'import') {
    const url = args[0];
    if (!url) throw new Error('用法: music-agent playlist import <网易云歌单链接或ID> [--name 名称]');
    const data = await api('/api/playlists', { method: 'POST', body: { action: 'import', url, name: opts.name || undefined } });
    if (opts.json) return console.log(JSON.stringify(data, null, 2));
    console.log(`已导入歌单「${data.playlist.name}」[${data.playlist.id}]，共 ${data.playlist.tracks.length} 首。`);
    return;
  }
  if (sub === 'save-queue' || sub === 'from-queue') {
    const data = await api('/api/playlists', { method: 'POST', body: { action: 'from_queue', name: args[0] || opts.name || undefined } });
    if (opts.json) return console.log(JSON.stringify(data, null, 2));
    console.log(`已将当前队列存为歌单「${data.playlist.name}」[${data.playlist.id}]，共 ${data.playlist.tracks.length} 首。`);
    return;
  }
  const name = args[0];
  const restItems = args.slice(1);
  const data = await api('/api/playlists', {
    method: 'POST',
    body: { action: sub, name, id: name, items: restItems, subdir: opts.subdir },
    timeout: sub === 'download' ? 1200000 : 180000,
  });
  if (opts.json) return console.log(JSON.stringify(data, null, 2));
  if (sub === 'play') console.log(stateText(data, false));
  else if (sub === 'download') console.log(`歌单批量下载完成：成功 ${data.succeeded} · 跳过 ${data.skipped} · 失败 ${data.failed}`);
  else if (data.playlist) console.log(`歌单「${data.playlist.name}」[${data.playlist.id}]，共 ${data.playlist.tracks.length} 首。`);
  else console.log(JSON.stringify(data));
}

async function cmdLyrics(opts, query) {
  const qs = new URLSearchParams();
  if (opts.uid) qs.set('uid', opts.uid);
  else if (opts.id) qs.set('id', opts.id);
  else if (query) {
    if (isUidLike(query)) qs.set('uid', query);
    else if (isNumericId(query)) qs.set('id', query);
    else qs.set('q', query);
  }
  const data = await api(`/api/lyrics${qs.toString() ? `?${qs}` : ''}`);
  if (opts.json) return console.log(JSON.stringify(data, null, 2));
  if (!data.lines?.length && !data.raw) return console.log(`未找到「${data.name}」的歌词。`);
  console.log(`《${data.name} — ${data.artistText}》`);
  if (data.lines?.length) {
    data.lines.forEach((l) => console.log(`[${fmtTime(l.time)}] ${l.text}${l.translation ? `  ${l.translation}` : ''}`));
  } else {
    console.log(data.raw);
  }
}

async function cmdControl(pathname, body, asJson, message) {
  const data = await api(pathname, { method: 'POST', body: body || {} });
  if (asJson) return console.log(JSON.stringify(data, null, 2));
  if (message) console.log(message);
  if (data.current) console.log(stateText(data));
}

function parseTimeValue(s) {
  if (/^\d+(\.\d+)?$/.test(s)) return Number(s);
  const m = String(s).match(/^(\d+):(\d{1,2})$/);
  if (!m) return NaN;
  return Number(m[1]) * 60 + Number(m[2]);
}

async function chat() {
  console.log(`music-agent ${config.VERSION} 交互模式 · 输入“帮助”查看可用指令，“退出”结束。`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: process.stdin.isTTY });
  if (process.stdin.isTTY) rl.setPrompt('music-agent > ');
  if (process.stdin.isTTY) rl.prompt();
  for await (const raw of rl) {
    const text = raw.trim();
    if (!text) {
      if (process.stdin.isTTY) rl.prompt();
      continue;
    }
    try {
      let m;
      if (/^(退出|再见|exit|quit|q)$/i.test(text)) break;
      if (/^(帮助|help|\?)$/i.test(text)) {
        console.log(`可用指令:
  播放 <歌名> / 批量播放 <歌1, 歌2, ...> / 加入队列 <歌1, 歌2>
  搜索 <歌名> / 下载 <歌名或“这首”> / 批量下载 <歌1, 歌2> / 下载队列
  暂停 / 继续 / 停止 / 下一首 / 上一首 / 队列 / 打乱队列 / 清空队列
  单曲循环 / 列表循环 / 顺序播放 / 随机播放 / 收藏 / 歌词
  状态 / 音量 <0-100> / 快进 <秒> / 打开播放器 / 退出`);
      } else if (/^(暂停|pause)$/i.test(text)) {
        console.log(stateText(await api('/api/player/pause', { method: 'POST', body: {} })));
      } else if (/^(继续|继续播放|恢复|resume)$/i.test(text)) {
        console.log(stateText(await api('/api/player/resume', { method: 'POST', body: {} })));
      } else if (/^(停止|stop)$/i.test(text)) {
        await api('/api/player/stop', { method: 'POST', body: {} });
        console.log('已停止并清空队列。');
      } else if (/^(下一首|下一曲|next)$/i.test(text)) {
        console.log(stateText(await api('/api/player/next', { method: 'POST', body: {} })));
      } else if (/^(上一首|上一曲|prev|previous)$/i.test(text)) {
        console.log(stateText(await api('/api/player/prev', { method: 'POST', body: {} })));
      } else if (/^(单曲循环)$/i.test(text)) {
        await api('/api/player/mode', { method: 'POST', body: { repeatMode: 'one' } });
        console.log('已设为单曲循环。');
      } else if (/^(列表循环|全部循环)$/i.test(text)) {
        await api('/api/player/mode', { method: 'POST', body: { repeatMode: 'all' } });
        console.log('已设为列表循环。');
      } else if (/^(顺序播放|取消循环)$/i.test(text)) {
        await api('/api/player/mode', { method: 'POST', body: { repeatMode: 'off', shuffle: false } });
        console.log('已设为顺序播放。');
      } else if (/^(随机播放|随机)$/i.test(text)) {
        const cur = await api('/api/state');
        const nextSt = await api('/api/player/mode', { method: 'POST', body: { shuffle: !cur.shuffle } });
        console.log(`随机播放：${nextSt.shuffle ? '已开启' : '已关闭'}。`);
      } else if (/^(队列|queue)$/i.test(text)) {
        const st = await api('/api/state');
        if (!st.queue.length) console.log('队列为空。');
        else st.queue.forEach((t, i) => console.log(`${i === st.index ? '▶' : ' '} ${i + 1}. [${t.uid}] ${t.name} — ${t.artistText}`));
      } else if (/^(打乱队列|shuffle)$/i.test(text)) {
        await api('/api/queue/shuffle', { method: 'POST', body: {} });
        console.log('已打乱队列。');
      } else if (/^(清空队列)$/i.test(text)) {
        await api('/api/queue/clear', { method: 'POST', body: { keepCurrent: true } });
        console.log('已清空后续队列。');
      } else if (/^(收藏|喜欢|fav)$/i.test(text)) {
        const st = await api('/api/state');
        if (!st.current) throw new Error('当前没有歌曲');
        const r = await api('/api/favorites', { method: 'POST', body: { action: 'toggle', track: st.current } });
        console.log(r.favorited ? `已收藏：${st.current.name}` : `已取消收藏：${st.current.name}`);
      } else if (/^(歌词|lyrics)$/i.test(text)) {
        await cmdLyrics({ json: false }, '');
      } else if (/^(下载队列)$/i.test(text)) {
        console.error('正在批量下载当前队列…');
        const r = await api('/api/batch/download', { method: 'POST', body: { fromQueue: true }, timeout: 1200000 });
        console.log(`批量下载完成：成功 ${r.succeeded} · 跳过 ${r.skipped} · 失败 ${r.failed}\n目录：${r.downloadDir}`);
      } else if ((m = text.match(/^(?:批量播放|批量点歌)\s+(.+)$/i))) {
        const items = m[1].split(/[,，、;；]+/).map((s) => s.trim()).filter(Boolean);
        const r = await api('/api/batch/play', { method: 'POST', body: { items, mode: 'replace' }, timeout: 300000 });
        console.log(`批量匹配 ${r.matched}/${r.requested} 首。`);
        console.log(stateText(r.state));
      } else if ((m = text.match(/^(?:加入队列|排队|enqueue)\s+(.+)$/i))) {
        const items = m[1].split(/[,，、;；]+/).map((s) => s.trim()).filter(Boolean);
        const r = await api('/api/queue/add', { method: 'POST', body: { items, mode: 'append' } });
        console.log(`已加入队列 ${r.added} 首，当前共 ${r.queueLength} 首。`);
      } else if ((m = text.match(/^(?:批量下载)\s+(.+)$/i))) {
        const items = m[1].split(/[,，、;；]+/).map((s) => s.trim()).filter(Boolean);
        console.error(`正在批量下载 ${items.length} 首…`);
        const r = await api('/api/batch/download', { method: 'POST', body: { items }, timeout: 1200000 });
        console.log(`批量下载完成：成功 ${r.succeeded} · 跳过 ${r.skipped} · 失败 ${r.failed}\n目录：${r.downloadDir}`);
      } else if (/^(状态|现在播什么|status)$/i.test(text)) {
        console.log(stateText(await api('/api/state')));
      } else if (/^(打开播放器|播放器|界面|ui)$/i.test(text)) {
        const r = await api('/api/open-ui', { method: 'POST', body: {} });
        console.log(`播放器: ${r.url}`);
      } else if ((m = text.match(/^(?:音量|volume)\s*(\d+)$/i))) {
        const st = await api('/api/player/volume', { method: 'POST', body: { volume: Number(m[1]) } });
        console.log(`音量已设为 ${Math.round(st.volume * 100)}%。`);
      } else if ((m = text.match(/^(?:快进|跳到|跳转|seek)\s*([0-9:]+)\s*秒?$/i))) {
        const pos = parseTimeValue(m[1]);
        if (!Number.isFinite(pos)) throw new Error('时间格式应为秒数或 mm:ss');
        const st = await api('/api/player/seek', { method: 'POST', body: { position: pos } });
        console.log(`已跳转到 ${fmtTime(st.position)}。`);
      } else if ((m = text.match(/^(?:搜索|搜|search)\s+(.+)$/i))) {
        const data = await api(`/api/search?q=${encodeURIComponent(m[1])}&limit=20`);
        if (!data.results.length) console.log(`没有搜到：${m[1]}`);
        else data.results.forEach((r, i) => console.log(`${String(i + 1).padStart(2)}. [${r.uid}] ${r.name} — ${r.artistText}  (${fmtTime(r.duration)})  · ${r.sourceLabel || sourceLabel(r.source)}`));
      } else if ((m = text.match(/^(?:下载|download)(?:\s+(.*))?$/i))) {
        const q = (m[1] || '').trim();
        let body = null;
        if (!q || /^(这首|当前|这首歌|current)$/i.test(q)) {
          const st = await api('/api/state');
          if (!st.current) throw new Error('当前没有歌曲，请给一个歌名。');
          body = { uid: st.current.uid };
        } else if (isUidLike(q)) body = { uid: q };
        else body = { query: q };
        console.error('正在解析音源并下载…');
        const r = await api('/api/download', { method: 'POST', body, timeout: 600000 });
        console.log(`已下载：${r.name}\n文件：${r.path}\n音源：${r.sourceLabel} · ${r.bitrateLabel}`);
      } else if ((m = text.match(/^(?:播放|放一首|放|来一首|我想听|play)\s+(.+)$/i))) {
        const q = m[1].trim();
        if (/^(这首|当前|这首歌|current)$/i.test(q)) {
          console.log(stateText(await api('/api/player/resume', { method: 'POST', body: {} })));
        } else {
          const st = await api('/api/player/play', {
            method: 'POST',
            body: isUidLike(q)
              ? { uid: q }
              : isNumericId(q)
                ? { id: q }
                : { query: q, limit: 20 },
          });
          console.log(stateText(st));
        }
      } else if (/^(播放|play)$/i.test(text)) {
        console.log(stateText(await api('/api/player/resume', { method: 'POST', body: {} })));
      } else {
        console.log('我还不太懂这句。输入“帮助”查看全部指令。');
      }
    } catch (e) {
      console.log(`出错：${e.message}`);
    }
    if (process.stdin.isTTY) rl.prompt();
  }
}

async function main() {
  const argv = process.argv.slice(2);
  if (!argv.length) return printHelp();
  const cmd = argv.shift();
  const opts = parse(argv);
  const query = opts.rest.join(' ').trim();

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') return printHelp();
  if (cmd === 'version' || cmd === '--version' || cmd === '-v') return console.log(config.VERSION);
  if (cmd === 'serve') {
    const { start } = require('./server');
    await start();
    return;
  }
  if (cmd === 'mcp') {
    require('./mcp').run();
    return;
  }
  if (cmd === 'chat') return chat();

  if (cmd === 'search') return cmdSearch(query, opts.limit, opts.json, opts.source);
  if (cmd === 'batch-search') return cmdBatchSearch(opts);
  if (cmd === 'play') return cmdPlay(opts, query);
  if (cmd === 'batch-play') return cmdBatchPlay(opts);
  if (cmd === 'download') return cmdDownload(opts, query, opts.json);
  if (cmd === 'batch-download') return cmdBatchDownload(opts);
  if (cmd === 'resolve') return cmdResolve(opts, query);
  if (cmd === 'batch-resolve') return cmdBatchResolve(opts);
  if (cmd === 'queue') return cmdQueue(opts);
  if (cmd === 'mode') return cmdMode(opts);
  if (cmd === 'fav' || cmd === 'favorites') return cmdFav(opts);
  if (cmd === 'playlist' || cmd === 'playlists') return cmdPlaylist(opts);
  if (cmd === 'sources') return cmdSources(opts);
  if (cmd === 'lyrics') return cmdLyrics(opts, query);

  if (cmd === 'ui') {
    const r = await api('/api/open-ui', { method: 'POST', body: {} });
    return console.log(`播放器: ${r.url}`);
  }
  if (cmd === 'status') {
    const st = await api('/api/state');
    return console.log(opts.json ? JSON.stringify(st, null, 2) : stateText(st));
  }
  if (cmd === 'pause') return cmdControl('/api/player/pause', {}, opts.json, '已暂停。');
  if (cmd === 'resume') return cmdControl('/api/player/resume', {}, opts.json);
  if (cmd === 'stop') return cmdControl('/api/player/stop', {}, opts.json, '已停止并清空播放队列。');
  if (cmd === 'next') return cmdControl('/api/player/next', {}, opts.json);
  if (cmd === 'prev') return cmdControl('/api/player/prev', {}, opts.json);
  if (cmd === 'seek') {
    if (!query) throw new Error('用法: music-agent seek <秒或mm:ss>');
    const pos = parseTimeValue(query);
    if (!Number.isFinite(pos)) throw new Error('时间格式应为秒数或 mm:ss');
    return cmdControl('/api/player/seek', { position: pos }, opts.json, `已跳转到 ${fmtTime(pos)}。`);
  }
  if (cmd === 'volume') {
    if (!query) throw new Error('用法: music-agent volume <0-100>');
    const st = await api('/api/player/volume', { method: 'POST', body: { volume: Number(query) } });
    return console.log(opts.json ? JSON.stringify(st, null, 2) : `音量已设为 ${Math.round(st.volume * 100)}%。`);
  }

  await ensureServer();
  throw new Error(`未知命令：${cmd}\n用 \`music-agent help\` 查看用法。`);
}

main().catch((e) => {
  console.error(`music-agent: ${e.message || e}`);
  process.exit(1);
});
