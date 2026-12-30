'use strict';

/**
 * music-agent MCP server (stdio, newline-delimited JSON-RPC).
 * 面向 Agent 优化：提供批量搜索、批量点歌/入队、批量下载、批量解析、多步批处理管道、
 * 队列管理、播放模式、收藏夹/歌单及歌词等工具，均支持可选 JSON 结构化输出。
 */

const readline = require('readline');
const { api, ensureServer } = require('./client');
const config = require('./config');
const { fmtTime, sourceLabel } = require('./utils');

const ITEM_SCHEMA = {
  description: '歌曲标识：可直接传字符串（歌名、uid 如 "kuwo:118980" 或网易云数字 ID），也可传对象 { query?, uid?, id?, source? }',
  oneOf: [
    { type: 'string' },
    {
      type: 'object',
      properties: {
        query: { type: 'string' },
        uid: { type: 'string' },
        id: { type: 'string' },
        source: { type: 'string' },
      },
    },
  ],
};

const FORMAT_PROP = {
  type: 'string',
  enum: ['text', 'json'],
  default: 'text',
  description: '输出格式：text（简洁易读）或 json（纯 JSON 便于程序解析）',
};

const TOOLS = [
  {
    name: 'music_search',
    description: '多源搜索：并行查网易云、酷狗、酷我、咪咕、QQ 音乐并轮询交错合并。返回 uid（格式 来源:ID）、来源、歌名、歌手、时长。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索关键词，例如 "Departures EGOIST"' },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
        source: { type: 'string', description: '可选来源过滤：netease / kugou / kuwo / migu / qq' },
        format: FORMAT_PROP,
      },
      required: ['query'],
    },
  },
  {
    name: 'music_batch_search',
    description: '【批量】一次并行搜索多个关键词（自动并发限流），适合 Agent 批量查找歌单/多首歌曲的 uid。',
    inputSchema: {
      type: 'object',
      properties: {
        queries: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          description: '搜索词列表（字符串数组，或 { query, source?, limit? } 对象数组）',
          items: {
            oneOf: [
              { type: 'string' },
              {
                type: 'object',
                properties: {
                  query: { type: 'string' },
                  source: { type: 'string' },
                  limit: { type: 'integer', minimum: 1, maximum: 30 },
                },
                required: ['query'],
              },
            ],
          },
        },
        limitPerQuery: { type: 'integer', minimum: 1, maximum: 20, default: 3, description: '每个关键词返回的最多结果数' },
        topOnly: { type: 'boolean', default: false, description: '为 true 时每个关键词只返回最相关的 1 条结果' },
        source: { type: 'string', description: '默认限定来源' },
        concurrency: { type: 'integer', minimum: 1, maximum: 6, default: 3 },
        format: FORMAT_PROP,
      },
      required: ['queries'],
    },
  },
  {
    name: 'music_play',
    description: '立即播放一首歌。可传 query（多源搜索第一首并排队）、uid 或网易云 id。没有播放器窗口时自动打开。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索词，播放搜索结果第一首' },
        uid: { type: 'string', description: 'music_search 返回的 uid，例如 kuwo:118980' },
        id: { type: 'string', description: '网易云歌曲 ID' },
        source: { type: 'string', description: '按 query 搜索时可选限定来源' },
        format: FORMAT_PROP,
      },
    },
  },
  {
    name: 'music_batch_play',
    description: '【批量】一次传入多首歌（歌名、uid 或 id 混合），并行匹配后替换队列播放（replace）、追加到队列末尾（append）或插播到下一首（next）。',
    inputSchema: {
      type: 'object',
      properties: {
        items: { type: 'array', minItems: 1, maxItems: 100, items: ITEM_SCHEMA },
        mode: {
          type: 'string',
          enum: ['replace', 'append', 'next'],
          default: 'replace',
          description: 'replace=替换队列并立即播放；append=追加到当前队列末尾；next=插播到当前歌曲之后',
        },
        index: { type: 'integer', minimum: 0, default: 0, description: 'mode=replace 时的起播序号' },
        autoplay: { type: 'boolean', default: true, description: 'mode=append/next 且当前未播放时是否自动起播' },
        dedupe: { type: 'boolean', default: true, description: '是否按 uid 自动去重' },
        source: { type: 'string', description: '默认搜索来源过滤' },
        concurrency: { type: 'integer', minimum: 1, maximum: 6, default: 3 },
        format: FORMAT_PROP,
      },
      required: ['items'],
    },
  },
  {
    name: 'music_batch_download',
    description: '【批量】并发下载多首歌到本地 ~/Music/MusicAgent（支持传入 items 数组或设置 fromQueue=true 下载整个播放队列）。自动跳过已存在文件，返回汇总与逐条结果。',
    inputSchema: {
      type: 'object',
      properties: {
        items: { type: 'array', maxItems: 100, items: ITEM_SCHEMA, description: '待下载歌曲列表' },
        fromQueue: { type: 'boolean', default: false, description: '为 true 时直接批量下载当前播放队列中的所有歌曲' },
        subdir: { type: 'string', description: '可选子目录名（保存在 ~/Music/MusicAgent/<subdir>）' },
        skipExisting: { type: 'boolean', default: true, description: '若目标目录已有同名音频则跳过' },
        concurrency: { type: 'integer', minimum: 1, maximum: 4, default: 2 },
        source: { type: 'string' },
        format: FORMAT_PROP,
      },
    },
  },
  {
    name: 'music_batch_resolve',
    description: '【批量】检查多首歌的实际可播放音源、格式、码率与直链（不触发播放和下载），便于 Agent 筛选最佳版本。',
    inputSchema: {
      type: 'object',
      properties: {
        items: { type: 'array', minItems: 1, maxItems: 50, items: ITEM_SCHEMA },
        forDownload: { type: 'boolean', default: false },
        concurrency: { type: 'integer', minimum: 1, maximum: 5, default: 3 },
        source: { type: 'string' },
        format: FORMAT_PROP,
      },
      required: ['items'],
    },
  },
  {
    name: 'music_batch',
    description: '【批处理管道】在单次工具调用中按顺序执行多项操作（如调整音量 + 设置循环模式 + 批量点歌），大幅减少 Agent 交互轮次。',
    inputSchema: {
      type: 'object',
      properties: {
        operations: {
          type: 'array',
          minItems: 1,
          maxItems: 30,
          description: '操作序列，每项包含 op（如 volume / mode / batch_play / queue_add / queue_remove / queue_shuffle / queue_clear / pause / resume / next / prev / seek / batch_search / batch_download / favorite_add / favorite_remove）及对应参数',
          items: {
            type: 'object',
            properties: {
              op: { type: 'string' },
            },
            required: ['op'],
          },
        },
        stopOnError: { type: 'boolean', default: false, description: '某一步出错时是否中断后续步骤' },
        format: FORMAT_PROP,
      },
      required: ['operations'],
    },
  },
  {
    name: 'music_queue_manage',
    description: '精细管理播放队列：查看队列（list）、批量追加/插播（add）、批量按索引或 uid 移除（remove）、调整顺序（reorder）、打乱队列（shuffle）、跳转播放（jump）、清空队列（clear）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'add', 'remove', 'reorder', 'shuffle', 'clear', 'jump'],
        },
        items: { type: 'array', items: ITEM_SCHEMA, description: 'action=add 时待加入的歌曲列表' },
        mode: { type: 'string', enum: ['append', 'next'], default: 'append', description: 'action=add 时的插入位置' },
        indices: { type: 'array', items: { type: 'integer', minimum: 0 }, description: 'action=remove 时要移除的 0-based 队列索引列表' },
        uids: { type: 'array', items: { type: 'string' }, description: 'action=remove 时要移除的 uid 列表' },
        from: { type: 'integer', minimum: 0, description: 'action=reorder 源索引' },
        to: { type: 'integer', minimum: 0, description: 'action=reorder 目标索引' },
        index: { type: 'integer', minimum: 0, description: 'action=jump 目标索引' },
        uid: { type: 'string', description: 'action=jump 目标 uid' },
        keepCurrent: { type: 'boolean', default: false, description: 'action=clear 时是否保留当前正在播放的歌曲' },
        format: FORMAT_PROP,
      },
      required: ['action'],
    },
  },
  {
    name: 'music_playback_mode',
    description: '设置播放模式：循环模式（off 顺序 / all 列表循环 / one 单曲循环）、随机播放开关（shuffle）、静音开关（muted）。',
    inputSchema: {
      type: 'object',
      properties: {
        repeatMode: { type: 'string', enum: ['off', 'all', 'one'] },
        shuffle: { type: 'boolean' },
        muted: { type: 'boolean' },
        format: FORMAT_PROP,
      },
    },
  },
  {
    name: 'music_sources',
    description: '查看或勾选启用的播放来源（netease / kugou / bodian / migu / kuwo）与搜索来源（netease / kugou / kuwo / migu / qq）。修改播放来源会自动清缓存并立即生效。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['get', 'set', 'reset'], default: 'get' },
        playSources: {
          type: 'array',
          items: { type: 'string', enum: ['netease', 'kugou', 'bodian', 'migu', 'kuwo'] },
          description: '勾选启用的播放/解析音源列表（至少 1 个）',
        },
        searchSources: {
          type: 'array',
          items: { type: 'string', enum: ['netease', 'kugou', 'kuwo', 'migu', 'qq'] },
          description: '勾选启用的多源搜索来源列表（至少 1 个）',
        },
        format: FORMAT_PROP,
      },
    },
  },
  {
    name: 'music_favorites',
    description: '管理“我的喜欢”收藏夹：查看（list）、批量喜欢（add）、批量取消（remove）、播放（play）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: { type: 'string', enum: ['list', 'add', 'remove', 'play'], default: 'list' },
        items: { type: 'array', items: ITEM_SCHEMA, description: 'action=add 时的歌曲列表（省略则收藏当前歌曲）' },
        uids: { type: 'array', items: { type: 'string' }, description: 'action=remove 时的 uid 列表' },
        index: { type: 'integer', minimum: 0, default: 0 },
        format: FORMAT_PROP,
      },
    },
  },
  {
    name: 'music_playlists',
    description: '管理自定义歌单：查看（list）、新建（create，可带初始批量歌曲）、导入网易云歌单（import，传 url 或 playlistId）、将当前队列存为歌单（from_queue）、重命名（rename）、批量加歌（add）、批量删歌（remove）、播放（play）、批量下载整个歌单（download）、删除歌单（delete）。',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'create', 'import', 'from_queue', 'rename', 'add', 'remove', 'play', 'download', 'delete'],
          default: 'list',
        },
        id: { type: 'string', description: '歌单 ID' },
        name: { type: 'string', description: '歌单名称' },
        newName: { type: 'string', description: 'rename 时的新名称' },
        url: { type: 'string', description: 'import 时的网易云歌单链接或 ID' },
        playlistId: { type: 'string', description: 'import 时的网易云歌单 ID' },
        description: { type: 'string', description: '歌单简介（create/import 时可选）' },
        items: { type: 'array', items: ITEM_SCHEMA, description: 'create / add 时的歌曲列表' },
        uids: { type: 'array', items: { type: 'string' }, description: 'remove 时的 uid 列表' },
        index: { type: 'integer', minimum: 0, default: 0 },
        subdir: { type: 'string', description: 'download 时的子目录名' },
        format: FORMAT_PROP,
      },
    },
  },
  {
    name: 'music_lyrics',
    description: '获取当前正在播放歌曲或指定歌曲的歌词（带时间戳 LRC）。',
    inputSchema: {
      type: 'object',
      properties: {
        uid: { type: 'string' },
        id: { type: 'string' },
        query: { type: 'string' },
        format: FORMAT_PROP,
      },
    },
  },
  {
    name: 'music_status',
    description: '查看当前播放状态：歌曲、歌手、播放/暂停、进度、音量、循环/随机模式、音源与音质、队列摘要及批量任务状态。',
    inputSchema: {
      type: 'object',
      properties: {
        includeQueue: { type: 'boolean', default: false, description: '是否附带完整队列列表' },
        format: FORMAT_PROP,
      },
    },
  },
  { name: 'music_pause', description: '暂停当前播放。', inputSchema: { type: 'object', properties: {} } },
  { name: 'music_resume', description: '继续播放。', inputSchema: { type: 'object', properties: {} } },
  { name: 'music_stop', description: '停止并清空当前队列。', inputSchema: { type: 'object', properties: {} } },
  { name: 'music_next', description: '播放队列中的下一首。', inputSchema: { type: 'object', properties: {} } },
  { name: 'music_previous', description: '播放队列中的上一首。', inputSchema: { type: 'object', properties: {} } },
  {
    name: 'music_seek',
    description: '跳转到当前歌曲的指定秒数。',
    inputSchema: {
      type: 'object',
      properties: { seconds: { type: 'number', minimum: 0 } },
      required: ['seconds'],
    },
  },
  {
    name: 'music_volume',
    description: '设置播放器音量（0-100）。',
    inputSchema: {
      type: 'object',
      properties: { volume: { type: 'integer', minimum: 0, maximum: 100 } },
      required: ['volume'],
    },
  },
  {
    name: 'music_download',
    description: '解析并下载单首歌曲到本地 ~/Music/MusicAgent，返回文件路径、大小、音源和音质。可用 query、uid 或网易云 id。',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string', description: '搜索词，下载搜索结果第一首' },
        uid: { type: 'string', description: 'music_search 返回的 uid，例如 kuwo:118980' },
        id: { type: 'string', description: '网易云歌曲 ID' },
        subdir: { type: 'string', description: '可选保存子目录' },
        skipExisting: { type: 'boolean', default: false },
        format: FORMAT_PROP,
      },
    },
  },
  {
    name: 'music_open_player',
    description: '打开或聚焦播放器窗口（独立 Chrome App 窗口）。',
    inputSchema: { type: 'object', properties: {} },
  },
];

const REPEAT_LABELS = { off: '顺序', all: '列表循环', one: '单曲循环' };

function formatOutput(args, data, textFn) {
  if (args?.format === 'json') return JSON.stringify(data, null, 2);
  return textFn(data);
}

function statusText(st, includeQueue = false) {
  const modeLine = `模式: ${REPEAT_LABELS[st.repeatMode] || '顺序'}${st.shuffle ? ' · 随机' : ''}${st.muted ? ' · 静音' : ''}  ·  收藏: ${st.favoritesCount ?? 0}  ·  歌单: ${st.playlistsCount ?? 0}`;
  if (!st.current) {
    const lines = [
      `当前没有播放中的歌曲。（队列中有 ${st.queue?.length || 0} 首）`,
      modeLine,
      `播放器连接: ${st.uiClients}  ·  界面: ${st.baseUrl}/`,
    ];
    if (includeQueue && st.queue?.length) {
      lines.push('', '队列:', ...st.queue.map((t, i) => `  ${i + 1}. [${t.uid}] ${t.name} — ${t.artistText}`));
    }
    return lines.join('\n');
  }
  const c = st.current;
  const audioLabel = c.audioSourceLabel || c.sourceLabel || sourceLabel(c.source);
  const lines = [
    `${st.isPlaying ? '▶ 正在播放' : '⏸ 已暂停'}：${c.name} — ${c.artistText}`,
    `UID: ${c.uid}${c.album ? `  ·  专辑: ${c.album}` : ''}`,
    `进度: ${fmtTime(st.position)} / ${fmtTime(c.duration)}  ·  音量: ${Math.round(st.volume * 100)}%${st.muted ? ' (静音)' : ''}`,
    `来源: ${c.sourceLabel || sourceLabel(c.source)}  ·  音源: ${audioLabel}  ·  音质: ${c.bitrateLabel || '未知'} ${c.format ? `(${c.format.toUpperCase()})` : ''}`,
    `队列: ${st.index + 1} / ${st.queue.length}  ·  ${modeLine}`,
    `播放器连接: ${st.uiClients}  ·  界面: ${st.baseUrl}/`,
  ];
  const runningJobs = (st.jobs || []).filter((j) => j.status === 'running');
  if (runningJobs.length) {
    lines.push(
      `进行中任务: ${runningJobs.map((j) => `${j.type}(${j.completed}/${j.total})`).join(', ')}`
    );
  }
  if (includeQueue && st.queue?.length) {
    lines.push(
      '',
      '当前队列:',
      ...st.queue.map((t, i) => `${i === st.index ? '▶' : ' '} ${i + 1}. [${t.uid}] ${t.name} — ${t.artistText} (${fmtTime(t.duration)})`)
    );
  }
  return lines.join('\n');
}

function searchText(data) {
  if (!data.results?.length) return `没有搜到结果：${data.query}`;
  return data.results
    .map(
      (r, i) =>
        `${i + 1}. [${r.uid}] ${r.name} — ${r.artistText} (${fmtTime(r.duration)}) · ${r.sourceLabel || sourceLabel(r.source)}`
    )
    .join('\n');
}

function batchDownloadText(r) {
  const lines = [
    `批量下载完成（任务 ${r.jobId}）：共 ${r.total} 首 · 成功 ${r.succeeded} · 跳过已存在 ${r.skipped} · 失败 ${r.failed} · 总计 ${(r.totalBytes / 1024 / 1024).toFixed(2)} MB`,
    `保存目录：${r.downloadDir}`,
  ];
  for (const item of r.results || []) {
    if (item.ok) {
      lines.push(
        `  ✓ ${item.name} — ${item.artistText} [${item.skipped ? '已跳过' : `${item.sourceLabel} · ${item.bitrateLabel}`}] -> ${item.path}`
      );
    } else {
      lines.push(`  ✗ ${item.input || `#${item.index + 1}`}: ${item.error}`);
    }
  }
  return lines.join('\n');
}

async function callTool(name, args = {}) {
  switch (name) {
    case 'music_search': {
      const source = args.source && args.source !== 'all' ? `&source=${encodeURIComponent(args.source)}` : '';
      const data = await api(`/api/search?q=${encodeURIComponent(args.query || '')}&limit=${args.limit || 20}${source}`);
      return formatOutput(args, data, searchText);
    }
    case 'music_batch_search': {
      const data = await api('/api/batch/search', {
        method: 'POST',
        body: {
          queries: args.queries,
          limitPerQuery: args.limitPerQuery ?? 3,
          topOnly: Boolean(args.topOnly),
          source: args.source,
          concurrency: args.concurrency ?? 3,
        },
      });
      return formatOutput(args, data, (d) => {
        const lines = [`批量搜索完成：共 ${d.total} 项 · 命中 ${d.matched} · 未命中 ${d.failed}`];
        for (const item of d.items) {
          if (!item.ok || !item.results.length) {
            lines.push(`\n[${item.index + 1}] "${item.query}" -> 未找到${item.error ? `（${item.error}）` : ''}`);
            continue;
          }
          lines.push(`\n[${item.index + 1}] "${item.query}" (${item.results.length} 条):`);
          item.results.forEach((r, idx) => {
            lines.push(`  ${idx + 1}. [${r.uid}] ${r.name} — ${r.artistText} (${fmtTime(r.duration)}) · ${r.sourceLabel}`);
          });
        }
        return lines.join('\n');
      });
    }
    case 'music_play': {
      const body = args.uid
        ? { uid: String(args.uid) }
        : args.id
          ? { id: String(args.id) }
          : { query: String(args.query || ''), source: args.source };
      if (!body.uid && !body.id && !body.query) throw new Error('需要 query、uid 或 id');
      const st = await api('/api/player/play', { method: 'POST', body });
      return formatOutput(args, st, (d) => statusText(d));
    }
    case 'music_batch_play': {
      const data = await api('/api/batch/play', {
        method: 'POST',
        body: {
          items: args.items,
          mode: args.mode || 'replace',
          index: args.index ?? 0,
          autoplay: args.autoplay !== false,
          dedupe: args.dedupe !== false,
          source: args.source,
          concurrency: args.concurrency ?? 3,
        },
        timeout: 300000,
      });
      return formatOutput(args, data, (d) => {
        const modeDesc = d.mode === 'replace' ? '替换并播放' : d.mode === 'next' ? '插播到下一首' : '追加到队列';
        const lines = [
          `批量点歌（${modeDesc}）：请求 ${d.requested} 首 · 匹配 ${d.matched} 首${d.skippedDuplicate ? ` · 去重 ${d.skippedDuplicate}` : ''}${d.failedCount ? ` · 失败 ${d.failedCount}` : ''}`,
          statusText(d.state),
        ];
        if (d.failed?.length) {
          lines.push('失败条目:', ...d.failed.map((f) => `  - ${typeof f.input === 'string' ? f.input : JSON.stringify(f.input)}: ${f.error}`));
        }
        return lines.join('\n');
      });
    }
    case 'music_batch_download': {
      const data = await api('/api/batch/download', {
        method: 'POST',
        body: {
          items: args.items,
          fromQueue: Boolean(args.fromQueue),
          subdir: args.subdir,
          skipExisting: args.skipExisting !== false,
          concurrency: args.concurrency ?? 2,
          source: args.source,
        },
        timeout: 1200000,
      });
      return formatOutput(args, data, batchDownloadText);
    }
    case 'music_batch_resolve': {
      const data = await api('/api/batch/resolve', {
        method: 'POST',
        body: {
          items: args.items,
          forDownload: Boolean(args.forDownload),
          concurrency: args.concurrency ?? 3,
          source: args.source,
        },
        timeout: 300000,
      });
      return formatOutput(args, data, (d) => {
        const lines = [`批量解析完成：共 ${d.total} 首 · 可用 ${d.resolved} · 失败 ${d.failed}`];
        for (const item of d.items) {
          if (item.ok) {
            lines.push(
              `  ✓ [${item.track.uid}] ${item.track.name} — ${item.track.artistText} | 音源: ${item.audio.sourceLabel} · ${item.audio.bitrateLabel} (${item.audio.format})`
            );
          } else {
            lines.push(`  ✗ #${item.index + 1}: ${item.error}`);
          }
        }
        return lines.join('\n');
      });
    }
    case 'music_batch': {
      const data = await api('/api/batch', {
        method: 'POST',
        body: {
          operations: args.operations,
          stopOnError: Boolean(args.stopOnError),
        },
        timeout: 600000,
      });
      return formatOutput(args, data, (d) => {
        const lines = [`批处理执行完成：共 ${d.total} 步 · 执行 ${d.executed} · 成功 ${d.succeeded} · 失败 ${d.failed}`];
        for (const r of d.results) {
          lines.push(`  ${r.ok ? '✓' : '✗'} [${r.index + 1}] ${r.op}${r.ok ? '' : `: ${r.error}`}`);
        }
        lines.push('', statusText(d.state));
        return lines.join('\n');
      });
    }
    case 'music_queue_manage': {
      const action = args.action;
      if (action === 'list') {
        const st = await api('/api/state');
        return formatOutput(args, { index: st.index, total: st.queue.length, queue: st.queue }, () => statusText(st, true));
      }
      if (action === 'add') {
        const data = await api('/api/queue/add', {
          method: 'POST',
          body: { items: args.items || [], mode: args.mode || 'append', autoplay: false },
        });
        return formatOutput(args, data, (d) => `已加入队列 ${d.added} 首（去重跳过 ${d.skippedDuplicate}），当前队列共 ${d.queueLength} 首。`);
      }
      if (action === 'remove') {
        const data = await api('/api/queue/remove', {
          method: 'POST',
          body: { indices: args.indices || [], uids: args.uids || [] },
        });
        return formatOutput(args, data, (d) => `已从队列移除 ${d.removed} 首，剩余 ${d.queueLength} 首。`);
      }
      if (action === 'reorder') {
        const st = await api('/api/queue/reorder', { method: 'POST', body: { from: args.from, to: args.to } });
        return formatOutput(args, st, (d) => `已移动队列条目 ${args.from} -> ${args.to}。\n${statusText(d)}`);
      }
      if (action === 'shuffle') {
        const st = await api('/api/queue/shuffle', { method: 'POST', body: {} });
        return formatOutput(args, st, (d) => `已打乱当前队列（共 ${d.queue.length} 首）。`);
      }
      if (action === 'clear') {
        const st = await api('/api/queue/clear', { method: 'POST', body: { keepCurrent: Boolean(args.keepCurrent) } });
        return formatOutput(args, st, (d) => `已清空队列（剩余 ${d.queue.length} 首）。`);
      }
      if (action === 'jump') {
        const st = await api('/api/queue/jump', { method: 'POST', body: { index: args.index, uid: args.uid } });
        return formatOutput(args, st, (d) => statusText(d));
      }
      throw new Error(`未知队列操作：${action}`);
    }
    case 'music_playback_mode': {
      const st = await api('/api/player/mode', {
        method: 'POST',
        body: {
          repeatMode: args.repeatMode,
          shuffle: args.shuffle,
          muted: args.muted,
        },
      });
      return formatOutput(args, st, (d) =>
        `播放模式已更新：循环=${REPEAT_LABELS[d.repeatMode] || d.repeatMode} · 随机=${d.shuffle ? '开' : '关'} · 静音=${d.muted ? '开' : '关'}`
      );
    }
    case 'music_sources': {
      const action = args.action || (args.playSources || args.searchSources ? 'set' : 'get');
      const data =
        action === 'get'
          ? await api('/api/sources')
          : await api('/api/sources', {
              method: 'POST',
              body: {
                playSources: args.playSources,
                searchSources: args.searchSources,
                reset: action === 'reset',
              },
            });
      return formatOutput(args, data, (d) =>
        [
          `播放来源：${d.availablePlaySources.map((s) => `${s.enabled ? '☑' : '☐'} ${s.label}`).join('  ')}`,
          `搜索来源：${d.availableSearchSources.map((s) => `${s.enabled ? '☑' : '☐'} ${s.label}`).join('  ')}`,
        ].join('\n')
      );
    }
    case 'music_favorites': {
      const action = args.action || 'list';
      if (action === 'list') {
        const data = await api('/api/favorites');
        return formatOutput(args, data, (d) =>
          d.items.length
            ? `收藏夹（共 ${d.total} 首）：\n` +
              d.items.map((t, i) => `${i + 1}. [${t.uid}] ${t.name} — ${t.artistText} (${fmtTime(t.duration)})`).join('\n')
            : '收藏夹为空。'
        );
      }
      if (action === 'add') {
        let items = args.items;
        if (!items?.length) {
          const st = await api('/api/state');
          if (!st.current) throw new Error('未传 items 且当前无播放歌曲');
          items = [st.current];
        }
        const data = await api('/api/favorites', { method: 'POST', body: { action: 'add', items } });
        return formatOutput(args, data, (d) => `已新增收藏 ${d.added} 首，当前共 ${d.total} 首收藏。`);
      }
      if (action === 'remove') {
        const data = await api('/api/favorites', { method: 'POST', body: { action: 'remove', uids: args.uids || [] } });
        return formatOutput(args, data, (d) => `已取消收藏 ${d.removed} 首，剩余 ${d.total} 首。`);
      }
      if (action === 'play') {
        const st = await api('/api/favorites', { method: 'POST', body: { action: 'play', index: args.index ?? 0 } });
        return formatOutput(args, st, (d) => statusText(d));
      }
      throw new Error(`未知收藏操作：${action}`);
    }
    case 'music_playlists': {
      const action = args.action || 'list';
      if (action === 'list') {
        const data = await api('/api/playlists');
        return formatOutput(args, data, (d) =>
          d.playlists.length
            ? `歌单（共 ${d.total} 个）：\n` +
              d.playlists.map((p, i) => `${i + 1}. [${p.id}] ${p.name} (${p.tracks.length} 首)${p.description ? ` — ${p.description}` : ''}`).join('\n')
            : '暂无自定义歌单。'
        );
      }
      const data = await api('/api/playlists', {
        method: 'POST',
        body: {
          action,
          id: args.id,
          name: args.name,
          newName: args.newName,
          url: args.url,
          playlistId: args.playlistId,
          description: args.description,
          items: args.items,
          uids: args.uids,
          index: args.index,
          subdir: args.subdir,
        },
        timeout: action === 'download' ? 1200000 : 180000,
      });
      if (action === 'download') return formatOutput(args, data, batchDownloadText);
      if (action === 'play') return formatOutput(args, data, (d) => statusText(d));
      if (action === 'create' || action === 'import' || action === 'from_queue') {
        return formatOutput(args, data, (d) => `已添加歌单「${d.playlist.name}」[${d.playlist.id}]，含 ${d.playlist.tracks.length} 首歌曲。`);
      }
      if (action === 'rename') return formatOutput(args, data, (d) => `歌单已重命名为「${d.playlist.name}」。`);
      if (action === 'add') return formatOutput(args, data, (d) => `已向「${d.playlist.name}」添加 ${d.added} 首，共 ${d.playlist.tracks.length} 首。`);
      if (action === 'remove') return formatOutput(args, data, (d) => `已从「${d.playlist.name}」移除 ${d.removed} 首，剩余 ${d.playlist.tracks.length} 首。`);
      if (action === 'delete') return formatOutput(args, data, (d) => `已删除歌单 ${d.deleted}。`);
      return JSON.stringify(data, null, 2);
    }
    case 'music_lyrics': {
      const qs = new URLSearchParams();
      if (args.uid) qs.set('uid', args.uid);
      else if (args.id) qs.set('id', args.id);
      else if (args.query) qs.set('q', args.query);
      const data = await api(`/api/lyrics${qs.toString() ? `?${qs}` : ''}`);
      return formatOutput(args, data, (d) => {
        if (!d.lines?.length && !d.raw) return `未找到「${d.name}」的歌词。`;
        if (d.lines?.length) {
          return (
            `《${d.name} — ${d.artistText}》歌词：\n` +
            d.lines.map((l) => `[${fmtTime(l.time)}] ${l.text}${l.translation ? ` / ${l.translation}` : ''}`).join('\n')
          );
        }
        return d.raw;
      });
    }
    case 'music_status': {
      const st = await api('/api/state');
      return formatOutput(args, st, (d) => statusText(d, Boolean(args.includeQueue)));
    }
    case 'music_pause':
      return statusText(await api('/api/player/pause', { method: 'POST', body: {} }));
    case 'music_resume':
      return statusText(await api('/api/player/resume', { method: 'POST', body: {} }));
    case 'music_stop': {
      await api('/api/player/stop', { method: 'POST', body: {} });
      return '已停止并清空播放队列。';
    }
    case 'music_next':
      return statusText(await api('/api/player/next', { method: 'POST', body: {} }));
    case 'music_previous':
      return statusText(await api('/api/player/prev', { method: 'POST', body: {} }));
    case 'music_seek': {
      const st = await api('/api/player/seek', { method: 'POST', body: { position: Number(args.seconds) } });
      return `已跳转到 ${fmtTime(st.position)}。`;
    }
    case 'music_volume': {
      const st = await api('/api/player/volume', { method: 'POST', body: { volume: Number(args.volume) } });
      return `音量已设为 ${Math.round(st.volume * 100)}%。`;
    }
    case 'music_download': {
      const body = args.uid
        ? { uid: String(args.uid) }
        : args.id
          ? { id: String(args.id) }
          : { query: String(args.query || '') };
      if (!body.uid && !body.id && !body.query) throw new Error('需要 query、uid 或 id');
      body.subdir = args.subdir;
      body.skipExisting = Boolean(args.skipExisting);
      const r = await api('/api/download', { method: 'POST', body, timeout: 600000 });
      return formatOutput(args, r, (d) =>
        `已下载：${d.name}\n文件：${d.path}\n音源：${d.sourceLabel} · ${d.bitrateLabel} · ${(d.bytes / 1024 / 1024).toFixed(2)} MB`
      );
    }
    case 'music_open_player': {
      const r = await api('/api/open-ui', { method: 'POST', body: {} });
      return `播放器地址：${r.url}`;
    }
    default:
      throw new Error(`未知工具：${name}`);
  }
}

function write(obj) {
  process.stdout.write(`${JSON.stringify(obj)}\n`);
}

function toolResult(id, text, isError = false) {
  write({
    jsonrpc: '2.0',
    id,
    result: {
      content: [{ type: 'text', text }],
      isError,
    },
  });
}

function rpcError(id, code, message) {
  write({ jsonrpc: '2.0', id: id ?? null, error: { code, message } });
}

function run() {
  const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
  rl.on('line', async (line) => {
    if (!line.trim()) return;
    let msg;
    try {
      msg = JSON.parse(line);
    } catch {
      return rpcError(null, -32700, 'Parse error');
    }
    if (msg.id === undefined || msg.id === null) return;
    const id = msg.id;
    try {
      switch (msg.method) {
        case 'initialize':
          write({
            jsonrpc: '2.0',
            id,
            result: {
              protocolVersion:
                typeof msg.params?.protocolVersion === 'string'
                  ? msg.params.protocolVersion
                  : '2024-11-05',
              capabilities: { tools: { listChanged: false } },
              serverInfo: { name: 'music-agent', version: config.VERSION },
              instructions:
                'A local multi-source music player optimized for agents. Supports single & batch search/play/download/resolve, multi-step batch pipelines, queue management, playback modes, favorites, playlists, and lyrics. Prefer batch tools (music_batch_search, music_batch_play, music_batch_download, music_batch) when operating on multiple tracks.',
            },
          });
          break;
        case 'ping':
          write({ jsonrpc: '2.0', id, result: {} });
          break;
        case 'tools/list':
          write({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
          break;
        case 'tools/call': {
          const name = msg.params?.name;
          const args = msg.params?.arguments || {};
          try {
            await ensureServer();
            const text = await callTool(name, args);
            toolResult(id, text);
          } catch (e) {
            toolResult(id, e.message || String(e), true);
          }
          break;
        }
        case 'resources/list':
          write({ jsonrpc: '2.0', id, result: { resources: [] } });
          break;
        case 'prompts/list':
          write({ jsonrpc: '2.0', id, result: { prompts: [] } });
          break;
        default:
          rpcError(id, -32601, `Method not found: ${msg.method}`);
      }
    } catch (e) {
      rpcError(id, -32603, e.message || String(e));
    }
  });
}

module.exports = { run, TOOLS, callTool };
