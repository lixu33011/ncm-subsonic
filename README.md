# NCM Subsonic Adapter v1.4.7

把 **NeteaseCloudMusicApi Enhanced** 的公开搜索、发现、歌单、专辑、歌手、歌词和播放地址能力，包装成 Music Assistant 可识别的 **OpenSubsonic / Subsonic REST** 服务。

本项目定位为：

- **无账号、无 Cookie、无登录态**；
- 只使用公开搜索、公开发现和公开歌单等接口；
- 不提供红心、个人歌单、最近播放、收藏、云盘、评论、签到等账号私有能力；
- 不依赖第三方 npm 包，只需要 Node.js 运行时。

> 建议 Node.js `>= 26.0.0`，开发验证环境为 Node.js `26.15.1`。

---

## 1. 架构与数据流

```text
Music Assistant
      │  OpenSubsonic / Subsonic REST
      ▼
NCM Subsonic Adapter :4533
      │  HTTP / JSON
      ▼
NeteaseCloudMusicApi Enhanced
      │
      ▼
网易云公开搜索、歌单、专辑、歌手、歌词、音源匹配
```

适配层会把网易云字段转换成 Subsonic 字段，例如：

- `id` → `song_xxx` / `album_xxx` / `artist_xxx` / `playlist_xxx`；
- `dt` → `duration`；
- `picUrl`、`img1v1Url`、`coverImgUrl`、`picId` → `coverArt`；
- 歌单曲目同时写入 `playlist.entry` 和 `playlist.song`；
- 播放地址优先使用 `/song/url/match`，失败后回退 `/song/url/v1`；
- 音频和封面可由适配层代理，以兼容 Range、重定向和防盗链。

---

## 2. 功能边界

### 2.1 已支持

- 歌曲、专辑、歌手、公开歌单、榜单搜索；
- 热门歌手、新专辑、新歌、热门歌单、官方榜单；
- 歌手专辑、歌手热门歌曲、相似歌曲、相似歌手；
- 专辑详情、歌曲详情、歌手详情和歌手信息；
- 公开歌单详情及曲目补全；
- 歌词、封面、音频流代理；
- Music Assistant 所需的 `getArtists`、`getAlbumList2`、`getPlaylist`、`search3`、`stream` 等接口；
- 调试页面、完整请求日志、外部 ID 别名映射。

### 2.2 不支持或明确拒绝

以下账号私有能力不会调用网易云接口，写操作会返回 Subsonic 错误码 `70`：

- 登录、Cookie、账号信息；
- 红心、收藏、最近播放、个人歌单、云盘、评论、签到；
- 新建、删除、修改歌单，增删歌单歌曲；
- 评分、收藏、播放上报、书签写入等。

Music Assistant 仍可能探测 `getStarred2`、`getPodcasts`、`getBookmarks` 等接口。其中收藏类接口返回空集合；未实现的播客等接口返回 `404`，MA 通常会自动禁用对应能力。

---

## 3. 目录结构

```text
ncm-subsonic-v1.3.8/
├── src/
│   ├── server.js        # HTTP 服务、健康检查、调试页路由
│   ├── subsonic.js      # Subsonic REST 路由、响应封装、MA 接口
│   ├── library.js       # 搜索、缓存、歌单/专辑/歌手业务逻辑
│   ├── ncm.js           # NCM Enhanced HTTP 客户端和接口封装
│   ├── mapping.js       # ID 前缀、字段归一化、封面和时长处理
│   ├── auth.js          # 用户名密码、legacy token、API Key 校验
│   ├── config.js        # 环境变量和默认配置
│   ├── debug.js         # /debug 调试页面
│   └── logger.js        # 控制台、内存缓冲、文件日志
├── data/                # 外部 ID 别名持久化文件
├── logs/                # 运行日志
├── .env.example
├── Dockerfile
├── docker-compose.yml
├── package.json
└── README.md
```

---

## 4. 搭建前准备

### 4.1 准备 NCM API Enhanced

先确保 NeteaseCloudMusicApi Enhanced 已经运行，并能从适配层所在机器访问。

默认地址：

```env
NCM_API_BASE=https://mi.330115558.cc.cd
```

如果是本机自建，例如 NCM API 监听 `3000` 端口：

```env
NCM_API_BASE=http://127.0.0.1:3000
```

如果适配层运行在 Docker 中，而 NCM API 运行在宿主机，不能直接使用 `127.0.0.1`，应使用宿主机网关地址或 Docker 网络地址，例如：

```env
NCM_API_BASE=http://host.docker.internal:3000
```

建议先直接验证上游接口：

```bash
curl "https://mi.330115558.cc.cd/search?keywords=周杰伦&limit=5&offset=0"
curl "https://mi.330115558.cc.cd/playlist/detail?id=歌单ID"
curl "https://mi.330115558.cc.cd/song/url/match?id=歌曲ID"
```

如果这些接口本身返回非 JSON、`404`、`502` 或空数据，适配层也无法正常工作。

### 4.2 Node.js

需要 Node.js `>= 26.0.0`。本项目没有运行时第三方依赖，因此通常不需要执行 `npm install`。

检查版本：

```bash
node -v
```

---

## 5. 本地运行

### 5.1 Windows

```bat
cd ncm-subsonic-v1.3.8
copy .env.example .env
notepad .env
npm run check
npm start
```

启动成功后应看到类似日志：

```text
NCM Subsonic adapter listening on http://0.0.0.0:4533
NCM API: https://mi.330115558.cc.cd
```

### 5.2 Linux / macOS

```bash
cd ncm-subsonic-v1.3.8
cp .env.example .env
vi .env
npm run check
npm start
```

### 5.3 后台运行（systemd）

创建 `/etc/systemd/system/ncm-subsonic.service`：

```ini
[Unit]
Description=NCM Subsonic Adapter
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
WorkingDirectory=/opt/ncm-subsonic-v1.3.8
EnvironmentFile=/opt/ncm-subsonic-v1.3.8/.env
ExecStart=/usr/bin/node src/server.js
Restart=always
RestartSec=3

[Install]
WantedBy=multi-user.target
```

启用并查看日志：

```bash
sudo systemctl daemon-reload
sudo systemctl enable --now ncm-subsonic
sudo systemctl status ncm-subsonic
journalctl -u ncm-subsonic -f
```

---

## 6. Docker Compose

```bash
cd ncm-subsonic-v1.3.8
cp .env.example .env
docker compose up -d --build
docker compose logs -f
```

默认映射：

```text
0.0.0.0:4533 -> 4533
```

持久化目录：

```text
./data  -> /app/data
./logs  -> /app/logs
```

修改 `.env` 后重新创建容器：

```bash
docker compose up -d
```

如果修改了 `docker-compose.yml` 或 Dockerfile，建议重新构建：

```bash
docker compose up -d --build
```

---

## 7. 环境变量说明

| 变量 | 默认值 | 说明 |
|---|---:|---|
| `PORT` | `4533` | Subsonic 服务监听端口。 |
| `HOST` | `0.0.0.0` | 监听地址；只允许本机访问可改为 `127.0.0.1`。 |
| `NCM_API_BASE` | `https://mi.330115558.cc.cd` | NCM Enhanced 基础地址，末尾 `/` 会自动去除。 |
| `NCM_COOKIE` | 空 | 仅保留兼容字段；公开模式不会发送 Cookie。 |
| `NCM_USERNAME` | `admin` | MA 连接使用的 Subsonic 用户名。 |
| `NCM_PASSWORD` | `change-me` | MA 连接使用的 Subsonic 密码。 |
| `NCM_API_KEY` | 空 | 可选 OpenSubsonic API Key。填写后才会声明 `apiKeyAuthentication`。 |
| `PUBLIC_LIBRARY` | `true` | 是否启用公开发现库。 |
| `SYNC_HOT_ARTISTS` | `true` | 后台同步热门歌手。 |
| `SYNC_NEW_ALBUMS` | `true` | 后台同步新专辑。 |
| `SYNC_NEW_SONGS` | `true` | 后台同步新歌。 |
| `SYNC_TOP_PLAYLISTS` | `true` | 后台同步热门公开歌单。 |
| `SYNC_TOPLISTS` | `true` | 后台同步官方榜单。 |
| `PAGE_SIZE` | `100` | 普通分页大小，最大 `500`。 |
| `LIBRARY_TTL_MS` | `300000` | 发现库缓存时间，默认 5 分钟。 |
| `MAX_LIBRARY_ITEMS` | `5000` | 发现库最大条目数。 |
| `NCM_MATCH_SOURCE` | 空 | `/song/url/match` 的音源参数，如 `qq`、`kugou`、`kuwo`、`migu`、`bilibili`；留空由上游自动选择。 |
| `STREAM_PROXY` | `true` | 是否由适配层代理音频流。 |
| `STREAM_TIMEOUT_MS` | `30000` | 音频流连接超时。 |
| `NCM_TIMEOUT_MS` | `15000` | 普通 NCM 请求超时。 |
| `REQUEST_TIMEOUT_MS` | `45000` | 普通 Subsonic JSON 接口总超时；音频和封面代理不受此限制。 |
| `LYRIC_TIMEOUT_MS` | `10000` | 歌词请求超时。 |
| `COVER_TIMEOUT_MS` | `15000` | 封面请求超时。 |
| `DEBUG_PANEL` | `true` | 是否启用 `/debug` 调试页。 |
| `DEBUG_ALLOW_REMOTE` | `false` | 是否允许非本机访问调试页。 |
| `DEBUG_TOKEN` | 空 | 远程访问调试页所需 Token。 |
| `LOG_BUFFER_SIZE` | `1000` | 内存日志缓冲条数。 |
| `LOG_FILE` | `logs/ncm-subsonic.log` | 完整日志文件路径；留空则只保留内存日志。 |
| `LOG_FULL_BODY` | `true` | 是否记录完整请求/响应体；关闭后长响应会截断。 |
| `ALBUM_ALIAS_FILE` | `data/album-aliases.json` | 专辑外部 ID 别名文件。 |
| `SONG_ALIAS_FILE` | `data/song-aliases.json` | 歌曲外部 ID 别名文件。 |
| `ARTIST_ALIAS_FILE` | `data/artist-aliases.json` | 歌手外部 ID 别名文件。 |
| `ALBUM_RECENT_FALLBACK_MS` | `600000` | 无名称外部专辑 ID 使用最近搜索结果兜底的时间窗。 |

以下账号同步项在无账号模式下强制关闭，配置仅用于兼容旧版本：

```env
SYNC_PLAYLISTS=false
SYNC_LIKED=false
SYNC_RECENT=false
SYNC_ALBUMS=false
SYNC_ARTISTS=false
```

---

## 8. 认证方式

适配层支持三种认证输入：

1. **明文密码**

   ```text
   u=admin&p=change-me
   ```

2. **legacy token**

   ```text
   u=admin&t=MD5(password + salt)&s=salt
   ```

   其中 `t` 是 `md5(password + s)`。Music Assistant 开启 Legacy Auth 后会使用这种方式。

3. **OpenSubsonic API Key**

   在 `.env` 中设置：

   ```env
   NCM_API_KEY=一个足够随机的长字符串
   ```

   此时 `getOpenSubsonicExtensions` 才会声明：

   ```json
   {
     "name": "apiKeyAuthentication",
     "versions": [1]
   }
   ```

   Music Assistant 可以只填写 API Key，不填写用户名和密码。

> 注意：如果 `NCM_API_KEY` 为空，即使客户端发送 `apiKey`，适配层也不会接受；此时应使用用户名和密码，或开启 legacy auth。

日志中的 `p`、`t`、`s`、`apiKey`、`password`、`token`、`cookie` 等字段会自动脱敏。

---

## 9. 验证服务

### 9.1 健康检查

```bash
curl http://127.0.0.1:4533/health
```

正常返回类似：

```json
{
  "ok": true,
  "service": "ncm-subsonic-adapter",
  "version": "1.4.7",
  "mode": "public-discover-no-account",
  "ncmBase": "https://mi.330115558.cc.cd",
  "cookieConfigured": false
}
```

`/health` 不代表上游 NCM 一定可用；它只说明适配层进程已经启动。上游搜索、歌单或播放异常时，仍需检查 `/health` 中的计数、`/debug` 原始响应和日志。

### 9.2 Subsonic ping

明文密码：

```bash
curl "http://127.0.0.1:4533/rest/ping?u=admin&p=change-me&v=1.16.1&c=test&f=json"
```

API Key：

```bash
curl "http://127.0.0.1:4533/rest/ping?apiKey=你的APIKey&v=1.16.1&c=test&f=json"
```

### 9.3 搜索

```bash
curl "http://127.0.0.1:4533/rest/search3?u=admin&p=change-me&v=1.16.1&c=test&f=json&query=%E5%91%A8%E6%9D%B0%E4%BC%A6"
```

### 9.4 歌单详情

歌单 ID 在 Subsonic 层通常带 `playlist_` 前缀，例如 `playlist_123456`：

```bash
curl "http://127.0.0.1:4533/rest/getPlaylist?u=admin&p=change-me&v=1.16.1&c=test&f=json&id=playlist_123456"
```

重点检查：

```json
{
  "playlist": {
    "id": "playlist_123456",
    "name": "歌单名称",
    "entry": [],
    "song": []
  }
}
```

`entry` 和 `song` 必须同时存在。Music Assistant / py-opensonic 主要读取 `entry`，旧客户端可能读取 `song`。

### 9.5 调试页面

本机访问：

```text
http://127.0.0.1:4533/debug
```

远程访问需要：

```env
DEBUG_ALLOW_REMOTE=true
DEBUG_TOKEN=随机Token
```

然后访问：

```text
http://服务器IP:4533/debug?token=随机Token
```

调试页可测试搜索、歌曲、专辑、歌手、歌单、榜单、播放匹配、歌词和原始 NCM 接口，并查看请求 ID、耗时、状态码和响应体。

---

## 10. Music Assistant 接入

### 10.1 添加提供方

进入 Music Assistant：

```text
设置 → 添加提供方 → Open Subsonic / Subsonic
```

填写：

| 字段 | 内容 |
|---|---|
| Base URL | `http://适配层服务器IP` |
| Port | `4533` |
| Server Path | 留空，除非反向代理配置了子路径 |
| Username | `NCM_USERNAME` |
| Password | `NCM_PASSWORD` |
| API Key | 仅在设置了 `NCM_API_KEY` 时填写 |
| Enable Legacy Auth | 用户名密码连接失败时开启 |

如果 MA 与适配层不在同一台机器，不能填写 `127.0.0.1`，必须填写适配层所在机器的局域网 IP，例如：

```text
http://192.168.1.10:4533
```

### 10.2 连接后建议操作

1. 确认 MA 能成功执行 `ping`。
2. 手动触发一次音乐库同步。
3. 首次启动时，公开发现库在后台刷新；`/health` 中 `playlists`、`artists`、`albums` 等计数为 `0` 时，可等待刷新完成或在 `/debug` 手动执行 `refresh`。
4. 如果之前已经缓存过空歌单、空歌手或空专辑，执行：
   - 刷新提供方；
   - 必要时清除 MA 中该提供方的缓存；
   - 重启 Music Assistant 后重新同步。
5. 打开歌单后观察适配层日志中的 `requestId`、NCM 原始响应和 `mapped` 数量。

### 10.3 歌单有描述但歌曲为空

这是本项目重点处理过的兼容问题。

歌单描述来自 `/playlist/detail` 的 `playlist.description` 或 `playlist.copyWriter` 等字段；歌曲列表则需要额外解析。描述存在只能说明歌单元数据接口成功，不能证明曲目列表一定可返回。

当前曲目获取顺序：

1. 使用 `/playlist/detail` 中的 `playlist.tracks`；
2. 如果没有完整曲目，调用 `/playlist/track/all`；
3. 如果仍为空，但详情中有 `trackIds`、`trackIdsV2` 或 `trackIdList`，按每批 `100` 个 ID 调用 `/song/detail` 补全；
4. 最终同时写入 `playlist.entry` 和 `playlist.song`。

日志关键字：

```text
playlist tracks [歌单ID] source=detail.tracks raw=... mapped=...
playlist tracks [歌单ID] source=playlist/track/all raw=... mapped=...
playlist track/all failed [歌单ID]: ...
playlist song/detail failed [歌单ID] offset=...: ...
playlist tracks [歌单ID] source=song/detail ids=... mapped=...
playlist tracks empty [歌单ID] detailTracks=... trackIds=...
```

如果 `mapped=0`，需要区分：

- `/playlist/track/all` 报错：上游接口、部署版本或权限问题；
- `trackIds` 为空：该歌单详情未暴露曲目 ID，或属于账号私有/受限内容；
- `/song/detail` 报错：NCM API Enhanced 异常、ID 无效或上游限流；
- 原始接口有曲目但 `mapped=0`：字段结构不兼容，需要把原始 JSON 贴到调试页或日志中进一步适配；
- 适配层返回有 `entry`，但 MA 仍显示空：MA 缓存、py-opensonic 版本或 MA 读取字段问题，需要清缓存并重新同步。

可直接验证上游：

```bash
curl "https://NCM_API_BASE/playlist/detail?id=歌单ID"
curl "https://NCM_API_BASE/playlist/track/all?id=歌单ID&limit=1000&offset=0"
```

如果这两个接口本身都没有曲目，而歌单又是需要登录才能查看的私有歌单，无账号模式无法获取。

---

## 11. 调用的 NCM Enhanced 接口

以下路径均相对于 `NCM_API_BASE`。

| NCM 接口 | 主要参数 | 适配层用途 | 备注 |
|---|---|---|---|
| `/search` | `keywords`、`limit`、`offset`、`type` | 歌曲、专辑、歌手、歌单搜索 | `type=1` 歌曲，`10` 专辑，`100` 歌手，`1000` 歌单。 |
| `/cloudsearch` | 同上 | `/search` 失败、返回非 200 或空结果时兜底 | 部分部署中云搜索结果更完整。 |
| `/song/detail` | `ids=id1,id2` | 歌曲详情、歌单按 ID 批量补全、外部 ID 解析 | 歌单补全每批最多 100 个 ID。 |
| `/song/url/match` | `id`、可选 `source` | 优先解析可播放地址 | `source` 由 `NCM_MATCH_SOURCE` 控制。 |
| `/song/url/v1` | `id`、`level` | `/song/url/match` 失败后的播放兜底 | 默认 `exhigh`，部分客户端请求无损时使用 `lossless`。 |
| `/lyric` | `id` | 获取歌词 | 支持客户端断开和超时中止。 |
| `/album` | `id` | 专辑详情、专辑曲目、封面和描述 | 专辑歌曲为空时会尝试使用缓存补全。 |
| `/artists` | `id` | 歌手详情、热门歌曲、专辑等基础数据 | 歌手页会继续并发请求专辑和热门歌曲。 |
| `/artist/detail` | `id` | `/artists` 失败时的歌手详情兜底 | 用于兼容不同 NCM 部署结构。 |
| `/artist/songs` | `id`、`limit`、`offset`、`order=hot` | 歌手歌曲列表 | 兼容歌手歌曲分页。 |
| `/artist/top/song` | `id` | 歌手热门歌曲 | MA 歌手页和 `getTopSongs` 使用。 |
| `/artist/album` | `id`、`limit`、`offset` | 歌手专辑列表 | MA `getArtistAlbums` 使用。 |
| `/top/artists` | `limit`、`offset` | 热门歌手发现库 | 后台同步。 |
| `/album/newest` | `limit` | 新专辑发现库 | 后台同步。 |
| `/top/song` | `type=0` | 新歌速递 | `type=0` 为全部新歌。 |
| `/top/playlist` | `limit`、`cat=全部` | 热门公开歌单 | 后台同步。 |
| `/toplist` | 无 | 官方榜单列表 | 后台同步。 |
| `/playlist/detail` | `id` | 歌单元数据、描述、曲目 ID、封面 | 歌单详情主接口。 |
| `/playlist/track/all` | `id`、`limit`、`offset` | 歌单完整曲目 | 详情没有 `tracks` 时使用。 |
| `/simi/song` | `id`、`limit` | 相似歌曲 | MA `getSimilarSongs`。 |
| `/simi/artist` | `id`、`limit` | 相似歌手 | MA `getSimilarArtists`。 |

### 11.1 搜索类型

```text
type=1    歌曲
type=10   专辑
type=100  歌手
type=1000 歌单
```

空关键词不会调用关键词搜索，而是返回已缓存的公开发现内容，例如热门歌手、新专辑、新歌、热门歌单。

### 11.2 不调用的接口

当前无账号模式不调用：

- `/login`、`/login/qr`、`/login/status`；
- `/user/account`、`/user/detail`；
- `/playlist/my`、`/user/playlist`；
- `/like`、`/likelist`；
- `/song/like`、`/scrobble`；
- `/playlist/create`、`/playlist/delete`、`/playlist/update`；
- `/playlist/tracks/add`、`/playlist/tracks/del`；
- 评论、云盘、签到、私信等账号私有接口。

---

## 12. MA / Subsonic 接口

### 12.1 Music Assistant 常用接口

| Subsonic 接口 | 适配层行为 | 主要 NCM 来源 |
|---|---|---|
| `ping` | 连通性检查 | 不请求 NCM。 |
| `getOpenSubsonicExtensions` | 声明扩展能力 | 根据 `NCM_API_KEY` 决定是否声明 API Key 认证。 |
| `getMusicFolders` | 返回固定音乐目录 | 不请求 NCM。 |
| `getIndexes` | 返回歌手字母索引 | 来自热门歌手缓存。 |
| `getArtists` | 返回歌手索引和歌手列表 | `/top/artists`、缓存、搜索。 |
| `getArtist` | 歌手详情、专辑、热门歌曲 | `/artists`、`/artist/detail`、`/artist/album`、`/artist/top/song`。 |
| `getArtistInfo2` / `getArtistInfo` | 歌手介绍、封面、相似歌手 | `/artists`、`/artist/detail`、`/simi/artist`。 |
| `getAlbumList2` / `getAlbumList` | 专辑列表，支持 `newest`、`alphabeticalByName` 等 | `/album/newest`、缓存、搜索。 |
| `getAlbum` | 专辑详情和曲目 | `/album`、`/song/detail`、缓存。 |
| `getAlbumInfo2` / `getAlbumInfo` | 专辑介绍、封面 | `/album`、缓存。 |
| `getSong` | 单曲详情 | `/song/detail`、缓存、别名解析。 |
| `search3` | 同时搜索歌曲、专辑、歌手 | `/search`、`/cloudsearch`。 |
| `getPlaylists` | 公开歌单列表 | `/top/playlist`、缓存。 |
| `getPlaylist` | 歌单详情和曲目 | `/playlist/detail`、`/playlist/track/all`、`/song/detail`。 |
| `getToplists` | 榜单列表 | `/toplist`。 |
| `getToplist` | 榜单详情和曲目 | `/playlist/detail`。 |
| `getTopSongs` | 歌手热门歌曲 | `/artist/top/song`。 |
| `getSimilarSongs2` / `getSimilarSongs` | 相似歌曲 | `/simi/song`。 |
| `getSimilarArtists2` / `getSimilarArtists` | 相似歌手 | `/simi/artist`。 |
| `getArtistAlbums` | 歌手专辑 | `/artist/album`。 |
| `getCoverArt` | 封面代理或重定向 | 网易云封面 URL。 |
| `stream` | 音频流代理 | `/song/url/match`，失败回退 `/song/url/v1`。 |
| `download` | 下载/音频流兼容入口 | 同 `stream`。 |
| `getLyrics` | 歌词 | `/lyric`。 |
| `getStarred2` / `getStarred` | 返回收藏空集合 | 无账号模式不读取收藏。 |

### 12.2 兼容接口

适配层还实现了以下旧客户端、探测接口或其他 Subsonic 客户端可能调用的接口：

| 接口 | 行为 |
|---|---|
| `getLicense` | 返回基础许可证信息，不请求 NCM。 |
| `getMusicFolders` | 返回固定音乐目录，不请求 NCM。 |
| `getIndexes` | 返回歌手字母索引；数据来自公开歌手缓存。 |
| `getMusicDirectory` | 按目录 ID 返回歌手、专辑、歌单等层级；根目录可列出发现库。 |
| `getGenres` | 返回兼容的空/基础分类结构。 |
| `getArtistInfo` / `getArtistInfo2` | 歌手介绍、封面、相似歌手等；两者字段结构按 Subsonic 版本区分。 |
| `getAlbumInfo` / `getAlbumInfo2` | 专辑介绍、封面等；两者字段结构按 Subsonic 版本区分。 |
| `getAlbumList` / `getAlbumList2` | 旧版和新版专辑列表。 |
| `getSimilarSongs` / `getSimilarSongs2` | 相似歌曲。 |
| `getSimilarArtists` / `getSimilarArtists2` | 相似歌手。 |
| `getToplist` / `getToplists` | 榜单详情和榜单列表。 |
| `getArtistAlbums` | 歌手专辑列表。 |
| `getStarred` / `getStarred2` | 无账号模式返回空收藏集合。 |

未实现的播客、电台、视频、聊天、用户管理等接口通常返回 Subsonic 错误或 `404`；Music Assistant 会据此禁用对应能力，不影响音乐库、播放、歌词和封面等核心功能。

### 12.3 写操作

以下接口不会执行实际写入，统一返回 Subsonic 错误码 `70`：

```text
star
unstar
scrobble
createPlaylist
deletePlaylist
updatePlaylist
addPlaylistSong
removePlaylistSong
setRating
setBookmark
```

如果 MA 界面上的收藏、评分、播放上报等按钮不可用，这是无账号公开模式的预期行为。

---

## 13. 外部 ID 与别名

Music Assistant 旧缓存中可能存在 `kg_`、`kw_`、`alb_kg_`、`song_kw_`、外部歌手 hash 等非网易云数字 ID。适配层会把它们映射到真实网易云数字 ID。

### 13.1 自动归一化

以下前缀会被去除：

```text
song_
album_
alb_
al_
artist_
ar_
playlist_
pl_
toplist_
top_
```

对于 `alb_wy_24337`、`song_wy_123`、`artist_wy_456` 这类来源前缀，只要剩余部分是纯数字，也会识别为网易云 ID。

### 13.2 手动别名

如果自动映射没有记录，可在对应 JSON 中手动添加：

```json
{
  "kw_520299": "网易云数字歌曲ID",
  "song_kw_520299": "网易云数字歌曲ID",
  "alb_kg_559902": "网易云数字专辑ID",
  "kg_559902": "网易云数字专辑ID",
  "artist_5e8e24cbcb42dadab19a0b0578a": "网易云数字歌手ID"
}
```

文件位置：

```text
data/song-aliases.json
data/album-aliases.json
data/artist-aliases.json
```

修改后重启服务生效。

> `kg_`、`kw_` 等非数字外部 ID 不会被直接当作网易云 ID 发送给 `/song/detail` 或 `/song/url/match`，避免上游返回 500 或错误匹配。

---

## 14. 反向代理

Nginx 示例：

```nginx
location / {
    proxy_pass http://127.0.0.1:4533;
    proxy_set_header Host $host;
    proxy_set_header X-Real-IP $remote_addr;
    proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;
    proxy_set_header X-Forwarded-Proto $scheme;

    proxy_buffering off;
    proxy_read_timeout 300s;
    proxy_send_timeout 300s;
    proxy_http_version 1.1;
    proxy_set_header Connection "";
}
```

音频流支持 Range 和重定向，建议关闭响应缓冲并设置较长超时。

如果使用子路径，例如 `https://example.com/ncm/`，需要同时保证 MA 的 Server Path、Nginx 转发路径和适配层路由一致；当前默认按根路径部署。

---

## 15. 常见问题

### 15.1 MA 提示连接失败

检查顺序：

1. `curl /health` 是否正常；
2. `curl /rest/ping` 是否返回 `status=ok`；
3. 用户名、密码、API Key 是否与 `.env` 一致；
4. MA 是否填写了正确的局域网 IP 和端口；
5. 防火墙是否放行 `4533`；
6. 开启 Legacy Auth 后重试；
7. 查看 `logs/ncm-subsonic.log` 中的 `auth failed` 和请求参数。

### 15.2 搜索有结果，但歌曲无法播放

可能原因：

- 歌曲版权、地区或 VIP 限制；
- `/song/url/match` 没有返回 URL；
- `NCM_MATCH_SOURCE` 指定的音源不可用；
- 上游 NCM API 部署不完整；
- 上游返回 `403`、验证码、风控页或 HTML 错误页；
- 音频重定向或 Range 代理被反向代理缓冲。

如果 `/search`、`/cloudsearch` 直接用 curl 也返回 `403`，问题通常在 NCM Enhanced 的反代、访问控制、限流、请求头或上游风控，而不是 Subsonic 字段映射。无账号模式不能通过填写 Cookie 绕过账号私有接口；是否允许公开搜索以当前 NCM Enhanced 部署和网易云风控策略为准。

可在调试页执行播放匹配，或直接请求：

```bash
curl "https://NCM_API_BASE/song/url/match?id=歌曲ID"
curl "https://NCM_API_BASE/song/url/v1?id=歌曲ID&level=exhigh"
```

### 15.3 专辑或歌手列表为空

历史上常见原因是响应字段不完整，例如：

- `getArtists` 必须返回 `artists.index[].artist`；
- `AlbumID3` 缺少 `id`、`name`、`songCount`、`duration`、`created` 等字段；
- MA 缓存了旧的空结果。

当前版本已补齐这些字段。若仍为空，应查看日志中的原始 NCM 响应，并清除 MA 缓存后重新同步。

### 15.4 歌单描述存在但歌曲为空

见第 `10.3` 节。优先确认：

```bash
curl "https://NCM_API_BASE/playlist/detail?id=歌单ID"
curl "https://NCM_API_BASE/playlist/track/all?id=歌单ID&limit=1000&offset=0"
```

如果上游本身没有曲目，适配层无法凭空生成。

补充判断：

- 歌单列表中的 `duration=0` 通常是因为 `/top/playlist` 列表项没有返回总时长，不代表歌单为空；进入 `getPlaylist` 后会按曲目计算或返回详情。
- 歌单描述在 Subsonic 中通常映射为 `comment`，MA 详情页能显示描述但歌曲为空，说明元数据接口成功、曲目补全链路失败或 MA 仍在使用旧缓存。
- 若 `/playlist/track/all` 返回 `400`、`403`、非 JSON 或 HTML 页面，应优先检查 NCM Enhanced 的版本、部署地址、反代和上游限流，而不是只重启适配层。

### 15.5 封面不显示

封面 URL 可能来自：

- `album.picUrl`；
- `album.img1v1Url`；
- `song.al.picUrl`；
- `coverImgUrl`；
- `picId` 拼接地址。

如果 MA 所在网络无法访问网易图片域名，可让适配层代理封面；当前 `getCoverArt` 支持直接代理或重定向。

### 15.6 请求很慢或超时

公开发现库首次同步在后台执行，不会阻塞 `ping`。但大型歌单可能需要：

1. `/playlist/detail`；
2. `/playlist/track/all`；
3. 多批 `/song/detail`。

如果歌单很大，可适当调大：

```env
REQUEST_TIMEOUT_MS=90000
NCM_TIMEOUT_MS=20000
```

同时检查 NCM API Enhanced 的网络延迟、限流和部署资源。

### 15.7 调试页无法远程打开

默认只允许本机访问。远程访问需要：

```env
DEBUG_ALLOW_REMOTE=true
DEBUG_TOKEN=强随机Token
```

然后通过 `?token=...` 或 `X-Debug-Token` 访问。

---

## 16. 日志排查

默认日志文件：

```text
logs/ncm-subsonic.log
```

日志会记录：

- 请求 ID；
- 客户端 IP；
- Subsonic endpoint；
- 查询参数和请求体；
- NCM 请求 URL、状态码、耗时；
- NCM 原始响应或截断响应；
- 歌单曲目来源和映射数量；
- 播放匹配、歌词、封面、别名解析错误。

敏感字段会脱敏：

```text
u、p、t、s、apiKey、password、token、cookie、authorization
```

如果需要反馈问题，建议同时提供：

1. MA 中失败的操作和时间；
2. 对应 `requestId`；
3. `logs/ncm-subsonic.log` 中该请求前后的完整片段；
4. 调试页中原始 NCM 请求和响应；
5. NCM API Enhanced 的版本、部署方式和错误日志。

---

## 17. 安全建议

- 不要把 `4533` 直接暴露到公网，除非已配置强密码、API Key、HTTPS 和访问控制。
- 公网访问建议通过 Nginx、Cloudflare Tunnel、FRP 等反向代理，并启用 HTTPS。
- `DEBUG_TOKEN` 必须使用随机长字符串；不需要远程调试时保持 `DEBUG_ALLOW_REMOTE=false`。
- 不要在日志、截图或公开 Issue 中泄露真实密码、Token、Cookie 或完整内网地址。
- 本项目只用于个人学习和合法的个人音乐使用，不要用于批量抓取、商业分发或绕过版权限制。

---

## 18. 近期版本要点

### v1.4.7

- 新增可选 `NCM_API_KEY` 认证；设置后才向 MA 声明 `apiKeyAuthentication`。
- 修复调试页版本号仍显示旧版本的问题。
- Docker Compose 补充 `NCM_API_KEY`、`LOG_FILE`、`LOG_FULL_BODY`。

### v1.4.6

- 修复 MA 歌单详情有描述但歌曲区域显示“未找到项目”的问题。
- `getPlaylist` 同时返回 `entry` 和 `song`。
- `/playlist/track/all` 失败或为空时，按 `trackIds` 每 100 个一批调用 `/song/detail` 补全。

### v1.4.5

- 修复 `getArtists` 未按 `artists.index[].artist` 返回导致歌手列表为空的问题。
- 补齐 `AlbumID3` 的 `id`、`name`、`songCount`、`duration`、`created` 等字段。

### v1.4.2

- 兼容 `alb_wy_24337`、`song_wy_123`、`artist_wy_456` 等旧缓存来源前缀。
- `kg_`、`kw_` 等外部平台 ID 不再误当成网易云数字 ID，必须通过别名或精确名称匹配。

### v1.4.1

- 区分 `getAlbumInfo` 与 `getAlbumInfo2` 的响应字段。
- 区分 `getArtistInfo` 与 `getArtistInfo2` 的响应字段。
- 支持外部专辑、歌曲 ID 的精确名称匹配和别名写入。

### v1.4.0

- 增加歌曲、歌手外部 ID 持久别名文件。
- 上游详情失败时回退到本地缓存。
- 专辑歌曲为空时从缓存补全。
- 播放、歌词和详情解析统一使用别名。

### v1.3.9

- 修复 Node `fetch` 返回 Web ReadableStream 时音频代理中断的问题。
- 兼容更多 ID 参数名。
- 专辑外部 ID 只允许精确名称匹配，避免同名专辑串数据。
- 普通 JSON 响应增加禁止缓存头和 `X-NCM-Request-Id`。

### v1.3.8

- 修复日志只写文件、不输出到控制台的问题。
- 公开发现库改为后台刷新，避免阻塞 `ping` 和搜索。
- 增加普通接口总超时和客户端断连处理。
- 别名文件改为异步写入。

### v1.3.7

- 修复外部专辑 ID 被当成专辑名搜索的问题。
- 增加专辑别名持久化和最近搜索结果兜底。
- Docker 持久化 `data` 与 `logs`。

### v1.3.6

- 修复 `search3` 分页字段被默认值覆盖的问题。
- 空关键词返回公开发现列表。
- 调试页支持原始 NCM 请求、完整日志和请求 ID 关联。

### v1.3

- 增加 `/debug` 调试页。
- 支持热门歌手、新专辑、新歌、热门歌单、榜单等公开发现。
- 播放优先 `/song/url/match`，失败回退 `/song/url/v1`。
- 封面支持多种字段和 `picId` 拼接。

---

## 19. 合规说明

本项目仅用于个人学习、自建音乐库和合法的个人使用。请遵守网易云音乐服务条款、版权法律及相关规定，不要用于批量抓取、商业分发、绕过版权限制或其他侵权用途。

> （注：部分内容由豆包 AI 生成）