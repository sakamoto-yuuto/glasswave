# GlassWave (`music-agent`)

> 一个极简大气的 **SVG 液态玻璃** 本地多源聚合音乐播放器，内置 **Web UI、CLI 与 MCP Server（23 个工具）**，面向人与 AI Agent 的批量编排场景设计。

- **在线静态前端（GitHub Pages）**：https://sakamoto-yuuto.github.io/glasswave/
- **仓库地址**：https://github.com/sakamoto-yuuto/glasswave

## 两种使用方式（纯本地 · 无中心服务器）

本项目没有公共云端服务器，所有个人数据（我的喜欢、自定义歌单、播放历史、队列、下载音频）均保存在你自己的设备上：

1. **开箱即用 · 浏览器本地模式（默认，零配置）**
   - 直接打开 https://sakamoto-yuuto.github.io/glasswave/ 即可立刻搜歌、播放、看滚动歌词、收藏「我的喜欢」、创建歌单与浏览历史；
   - **轻量数据保存在你的浏览器本地**（`localStorage`，支持在右上角状态面板一键 **导出/导入 JSON 备份**）；
   - 支持**直接拖拽本机 `.mp3 / .flac / .m4a / .wav / .ogg` 文件**到页面播放（不上传服务器），点击下载默认通过浏览器保存到你本机的下载目录。
2. **本机多源引擎模式（可选高级模式）**
   - 在本机运行 `npm start` 后，页面会自动识别并无缝升级到本机引擎（也可在右上角状态面板随时切换），解锁网易云 / 酷狗 / 酷我 / 咪咕 / QQ 五源完整无损、可选「浏览器下载 / 本机引擎直存硬盘」、CLI 与 23 个 MCP Agent 工具。

---

## 核心特性

### 1. SVG 液态玻璃 UI & 精致播放体验
- **全矢量 SVG 液态玻璃设计**：SVG 光学液态背景、高光折射玻璃质感、自定义线性 SVG 图标集，支持**深色曜石 / 浅色霜白**一键切换。
- **网易云音乐风格滚动歌词**：右侧卡片内置平滑居中滚动歌词 + 一键展开**沉浸式黑胶旋转大屏歌词页**（支持双语翻译、上下柔焦淡出、点击跳转、逐句复制、手动滚动暂缓自动居中）。
- **6 款内置 SVG 默认唱片封面**：曜石黑胶、冰川棱镜、暮光琥珀、珍珠晨雾、极夜声波、落霞石英；无封面或加载失败时自动应用，支持**随机展示**或**手动指定**。
- **灵活复制功能**：支持原生划词选中，以及一键复制曲名、歌手、专辑、组合格式、UID、完整歌词（纯文本 / LRC / 双语）、单句歌词与批量多格式导出。
- **我的喜欢 & 歌单管理**：一键红心收藏、新建歌单、批量加歌、将当前队列存为歌单、**导入网易云公开歌单**。
- **可勾选播放来源与搜索来源**：随时勾选启用/禁用音源；浏览器模式内置 Audius（完整直链）+ iTunes + 本机拖入音频，本机引擎模式支持网易云 / 酷狗 / 波点 / 咪咕 / 酷我 / QQ，自动过滤酷我过期提示音并无缝切源。
- **开箱即用的效率细节**：全屏拖拽导入本地音频、最近搜索历史胶囊、睡眠定时停止（15/30/45/60 分钟或播完本首）、浏览器下载/硬盘直存双下载选项、以及「我的喜欢」与歌单 JSON 一键导出/导入备份。

### 2. Agent 友好的批量能力（Web / CLI / MCP）
- **批量搜索**（`music_batch_search` / `batch-search` / `POST /api/batch/search`）
- **批量点歌与组队**（`music_batch_play` / `batch-play` / `POST /api/batch/play`，支持 `replace` / `append` / `next`）
- **批量并发下载**（`music_batch_download` / `batch-download` / `POST /api/batch/download`，支持整队下载、自动跳过已存在文件与实时进度）
- **批量音源预检**（`music_batch_resolve` / `batch-resolve` / `POST /api/batch/resolve`）
- **多步批处理管道**（`music_batch` / `POST /api/batch`）：单次调用顺序执行多项操作，大幅减少 Agent 交互轮次

---

## 本地安装与启动

环境要求：`Node.js >= 18`

```bash
git clone https://github.com/sakamoto-yuuto/glasswave.git
cd glasswave
npm install

# 方式一：直接启动本地服务（访问 http://127.0.0.1:8765/）
npm start

# 方式二（可选）：全局链接 `music-agent` CLI 命令
npm link
music-agent ui
```

启动本地服务后，你可以：
- 直接打开本地界面：http://127.0.0.1:8765/
- 或访问在线前端：https://sakamoto-yuuto.github.io/glasswave/（点击右上角状态胶囊可随时修改后端地址，亦支持 `?api=http://127.0.0.1:8765` 参数）

---

## 常用 CLI 命令

```bash
music-agent ui                                         # 打开播放器窗口
music-agent search "周杰伦 夜曲"                        # 多源搜索
music-agent play "周杰伦 夜曲"                          # 直接播放最相关结果
music-agent batch-search "周杰伦 夜曲" "稻香" --top     # 批量搜索
music-agent batch-play "周杰伦 夜曲" "晴天" "七里香"    # 批量点歌组队播放
music-agent batch-play "稻香" "青花瓷" --mode append    # 批量追加到当前队列
music-agent batch-download --from-queue --subdir Jay   # 批量下载当前队列
music-agent sources --play netease,bodian,kugou,kuwo   # 勾选启用的播放来源
music-agent queue list | add | rm | shuffle | clear    # 队列管理
music-agent mode --repeat all --shuffle on             # 循环与随机模式
music-agent fav list | add | rm | play                 # 我的喜欢
music-agent playlist list | create | import | save-queue | play | download
music-agent lyrics                                     # 查看当前歌词
music-agent chat                                       # 中文/英文自然语言 REPL
```

所有批量命令均支持 `--file songs.txt`（按行读取，忽略 `#` 注释）及 `--json` 输出。

---

## 接入 AI Agent（MCP）

通过 stdio 运行，使用换行分隔的 JSON-RPC，不依赖外部 MCP SDK，共暴露 **23 个工具**（支持 `format: "json"`）：

```json
{
  "mcpServers": {
    "music-agent": {
      "command": "music-agent",
      "args": ["mcp"]
    }
  }
}
```

| 分类 | 工具 | 说明 |
| --- | --- | --- |
| 批量编排 | `music_batch_search` / `music_batch_play` / `music_batch_download` / `music_batch_resolve` / `music_batch` | 多曲并行检索、批量组队、并发下载、音源预检与多步管道 |
| 搜索与播放 | `music_search` / `music_play` / `music_status` | 多源搜索、播放与详细状态 |
| 播控与模式 | `music_pause` / `music_resume` / `music_stop` / `music_next` / `music_previous` / `music_seek` / `music_volume` / `music_playback_mode` | 播控、循环（`off`/`all`/`one`）、随机与静音 |
| 队列与来源 | `music_queue_manage` / `music_sources` | 队列增删重排打乱清空；动态勾选播放与搜索来源 |
| 曲库与歌词 | `music_favorites` / `music_playlists` / `music_lyrics` | 我的喜欢、自定义歌单（新建/导入网易云歌单/队列存单/整单下载）、同步歌词 |
| 下载与窗口 | `music_download` / `music_open_player` | 单曲下载、打开播放器窗口 |

---

## 快捷键（Web UI）

- `Space`：播放 / 暂停
- `/` 或 `⌘K` / `Ctrl+K`：聚焦搜索框
- `←` / `→`：快退 / 快进 5 秒；`Shift + ←/→`：上一首 / 下一首
- `↑` / `↓`：音量 ±5%
- `M`：静音；`L`：循环模式；`S`：随机播放；`G`：展开/收起沉浸滚动歌词；`Esc`：收起歌词页或清空多选
- 复选框支持 `Shift + Click` 区间多选

---

## 环境变量配置

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `MUSIC_AGENT_PORT` | `8765` | HTTP 端口 |
| `MUSIC_AGENT_HOST` | `127.0.0.1` | 绑定地址（默认只监听本机） |
| `MUSIC_AGENT_DATA_DIR` | `~/.music-agent` | 本地数据目录（状态、歌单、我的喜欢） |
| `MUSIC_AGENT_DOWNLOAD_DIR` | `~/Music/MusicAgent` | 本地下载目录 |
| `MUSIC_AGENT_QUALITY` | `exhigh` | 网易云官方接口音质档位 |
| `MUSIC_AGENT_MP3_ONLY` | 未设置 | 设为 `1` 时补源只取 MP3（默认尽量取 FLAC） |
| `MUSIC_AGENT_NO_FALLBACK` | 未设置 | 设为 `1` 时仅使用网易云官方接口 |
| `MUSIC_AGENT_NO_OPEN` | 未设置 | 设为 `1` 时不在播放时自动开浏览器窗口 |
| `NETEASE_COOKIE` | 无 | 可选：网易云登录 Cookie（或写入 `~/.music-agent/netease-cookie.txt`） |

## 免责声明

- 本项目仅供个人学习与本地自用，非网易云或任何音乐平台官方产品。
- 请遵守各音乐平台服务条款，勿用于任何商业或侵权用途。
- 开源协议：[MIT](LICENSE)
