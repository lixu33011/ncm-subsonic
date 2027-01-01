import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const envPath = path.join(__dirname, '..', '.env')

if (fs.existsSync(envPath)) {
  const text = fs.readFileSync(envPath, 'utf8')

  for (const rawLine of text.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue

    const eq = line.indexOf('=')
    if (eq === -1) continue

    const key = line.slice(0, eq).trim()
    let value = line.slice(eq + 1).trim()

    if (
      (value.startsWith('"') && value.endsWith('"')) ||
      (value.startsWith("'") && value.endsWith("'"))
    ) {
      value = value.slice(1, -1)
    }

    if (process.env[key] === undefined) {
      process.env[key] = value
    }
  }
}

function bool(value, fallback = false) {
  if (value === undefined || value === null || value === '') return fallback
  return ['1', 'true', 'yes', 'on'].includes(String(value).toLowerCase())
}

export const config = {
  version: '1.4.2',
  host: process.env.HOST || '0.0.0.0',
  port: Number(process.env.PORT || 4533),

  ncmBase: (process.env.NCM_API_BASE || 'https://mi.330115558.cc.cd').replace(/\/+$/, ''),
  // 公开模式不使用 Cookie；保留字段仅用于兼容旧配置，不会主动发送。
  ncmCookie: '',

  username: process.env.NCM_USERNAME || 'admin',
  password: process.env.NCM_PASSWORD || 'change-me',

  pageSize: Math.min(500, Math.max(1, Number(process.env.PAGE_SIZE || 100))),
  maxLibraryItems: Number(process.env.MAX_LIBRARY_ITEMS || 5000),
  libraryTtlMs: Number(process.env.LIBRARY_TTL_MS || 5 * 60 * 1000),

  // 公开发现库。
  publicLibrary: bool(process.env.PUBLIC_LIBRARY, true),
  syncHotArtists: bool(process.env.SYNC_HOT_ARTISTS, true),
  syncNewAlbums: bool(process.env.SYNC_NEW_ALBUMS, true),
  syncNewSongs: bool(process.env.SYNC_NEW_SONGS, true),
  syncTopPlaylists: bool(process.env.SYNC_TOP_PLAYLISTS, true),
  syncToplists: bool(process.env.SYNC_TOPLISTS, true),

  // 以下账号同步项在 v1.2 中强制关闭，不再请求网易账号接口。
  syncPlaylists: false,
  syncLiked: false,
  syncRecent: false,
  syncAlbums: false,
  syncArtists: false,

  // 播放解析：/song/url/match
  matchSource: process.env.NCM_MATCH_SOURCE || '',
  streamProxy: process.env.STREAM_PROXY !== 'false',
  streamTimeoutMs: Number(process.env.STREAM_TIMEOUT_MS || 30000),
  ncmTimeoutMs: Number(process.env.NCM_TIMEOUT_MS || 15000),
  // 普通 Subsonic JSON 接口的总超时；音频流和封面代理不受此限制。
  requestTimeoutMs: Number(process.env.REQUEST_TIMEOUT_MS || 45000),
  lyricTimeoutMs: Number(process.env.LYRIC_TIMEOUT_MS || 10000),
  coverTimeoutMs: Number(process.env.COVER_TIMEOUT_MS || 15000),

  // 内置调试页：/debug；默认仅监听本机时开放，也可用 DEBUG_PANEL=true 强制开放。
  debugPanel: bool(process.env.DEBUG_PANEL, true),
  debugAllowRemote: bool(process.env.DEBUG_ALLOW_REMOTE, false),
  debugToken: process.env.DEBUG_TOKEN || '',
  logBufferSize: Number(process.env.LOG_BUFFER_SIZE || 1000),
  // 完整请求/响应日志文件；留空则只保留内存环形缓冲。
  logFile: process.env.LOG_FILE || 'logs/ncm-subsonic.log',
  logFullBody: bool(process.env.LOG_FULL_BODY, true),

  // 外部 ID（例如 Music Assistant 旧缓存中的 kg_xxx/kw_xxx）到网易云数字 ID 的持久映射。
  albumAliasFile: process.env.ALBUM_ALIAS_FILE || path.join(__dirname, '..', 'data', 'album-aliases.json'),
  songAliasFile: process.env.SONG_ALIAS_FILE || path.join(__dirname, '..', 'data', 'song-aliases.json'),
  artistAliasFile: process.env.ARTIST_ALIAS_FILE || path.join(__dirname, '..', 'data', 'artist-aliases.json'),
  // 非数字专辑 ID 无名称、无持久映射时，允许使用最近一次专辑搜索结果兜底的时间窗。
  albumRecentFallbackMs: Number(process.env.ALBUM_RECENT_FALLBACK_MS || 10 * 60 * 1000)
}
