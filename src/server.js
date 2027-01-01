import http from 'node:http'
import { URL } from 'node:url'
import { config } from './config.js'
import { handleSubsonic } from './subsonic.js'
import { refreshLibrary, getCache } from './library.js'
import './logger.js'
import { logger } from './logger.js'
import { debugAccessAllowed, debugHtml, handleDebugApi } from './debug.js'
import { requestContext } from './ncm.js'

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`)
  const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const startedAt = Date.now()
  const remoteAddress = req.socket.remoteAddress || ''
  const requestLine = `${req.method} ${url.pathname}${url.search || ''}`

  logger.info(`HTTP request [${requestId}] ${requestLine} from=${remoteAddress} ua=${req.headers['user-agent'] || ''}`)

  const requestController = new AbortController()
  const isStreamingRequest = /^\/rest\/(stream|download)(\.view)?($|\?)/.test(url.pathname)
  let timeoutTimer = null
  if (!isStreamingRequest && config.requestTimeoutMs > 0) {
    timeoutTimer = setTimeout(() => {
      if (!res.writableEnded) {
        logger.warn(`HTTP request timeout [${requestId}] ${requestLine} after ${config.requestTimeoutMs}ms`)
        requestController.abort(new Error(`Request timeout after ${config.requestTimeoutMs}ms`))
      }
    }, config.requestTimeoutMs)
  }

  const cleanupRequest = () => {
    if (timeoutTimer) clearTimeout(timeoutTimer)
  }

  res.on('finish', () => {
    cleanupRequest()
    logger.info(`HTTP response [${requestId}] ${requestLine} status=${res.statusCode} duration=${Date.now() - startedAt}ms`)
  })
  res.on('close', () => {
    cleanupRequest()
    if (!res.writableEnded) {
      logger.warn(`HTTP connection closed [${requestId}] ${requestLine} status=${res.statusCode} duration=${Date.now() - startedAt}ms`)
      requestController.abort(new Error('Client disconnected'))
    }
  })

  if (req.method === 'GET' && url.pathname === '/health') {
    const cache = getCache()
    res.writeHead(200, { 'Content-Type': 'application/json' })
    return res.end(JSON.stringify({
      ok: true,
      service: 'ncm-subsonic-adapter',
      version: config.version,
      mode: 'public-discover-no-account',
      ncmBase: config.ncmBase,
      matchSource: config.matchSource || 'auto',
      cookieConfigured: false,
      accountSync: {
        playlists: false,
        liked: false,
        recent: false,
        albums: false,
        artists: false
      },
      publicDiscovery: {
        hotArtists: config.syncHotArtists,
        newAlbums: config.syncNewAlbums,
        newSongs: config.syncNewSongs,
        topPlaylists: config.syncTopPlaylists,
        toplists: config.syncToplists
      },
      songs: cache.songs.size,
      albums: cache.albums.size,
      artists: cache.artists.size,
      playlists: cache.playlists.size,
      toplists: cache.toplists.size,
      updatedAt: cache.updatedAt
    }))
  }

  if (req.method === 'GET' && url.pathname === '/debug/auth') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    return res.end(JSON.stringify({
      username: config.username,
      passwordLength: config.password.length,
      passwordPreview: config.password.slice(0, 2) + '***',
      ncmBase: config.ncmBase,
      matchSource: config.matchSource || 'auto',
      cookieConfigured: false,
      mode: 'public-discover-no-account'
    }))
  }

  if (req.method === 'GET' && url.pathname === '/') {
    res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8' })
    return res.end(JSON.stringify({
      name: 'NCM Subsonic Adapter',
      version: config.version,
      mode: 'public-discover-no-account',
      subsonic: '/rest/ping',
      health: '/health',
      debug: '/debug',
      docs: 'https://github.com/NeteaseCloudMusicApiEnhanced/api-enhanced'
    }, null, 2))
  }

  if (url.pathname === '/debug' && req.method === 'GET') {
    if (!debugAccessAllowed(req, url)) {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' })
      return res.end('Debug panel is disabled or remote access is not allowed.')
    }
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' })
    return res.end(debugHtml())
  }

  if (url.pathname.startsWith('/debug/api/')) {
    return requestContext.run({ requestId, signal: requestController.signal }, () => handleDebugApi(req, res, url))
  }

  if (url.pathname.startsWith('/rest/')) {
    return requestContext.run({ requestId, signal: requestController.signal }, () => handleSubsonic(req, res, url, { requestId }))
  }

  logger.warn(`HTTP route not found [${requestId}] ${requestLine}`)
  res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' })
  res.end(JSON.stringify({ error: 'Not found' }))
})

server.listen(config.port, config.host, async () => {
  logger.info(`NCM Subsonic adapter listening on http://${config.host}:${config.port}`)
  logger.info(`NCM API: ${config.ncmBase}`)
  logger.info(`Playback: /song/url/match${config.matchSource ? ` source=${config.matchSource}` : ' (auto source)'}`)
  logger.info('Mode: public discovery, no account, no cookie, no private library sync')
  logger.info(`Album alias file: ${config.albumAliasFile}`)
  logger.info(`NCM request timeout: ${config.ncmTimeoutMs}ms; Subsonic request timeout: ${config.requestTimeoutMs}ms`)
  if (config.debugPanel) {
    logger.info(`Debug panel: http://127.0.0.1:${config.port}/debug${config.debugAllowRemote ? ' (remote enabled)' : ' (local only)'}`)
  }

  // 首次公开库刷新放后台，避免上游慢时阻塞 Music Assistant 的 ping、搜索和详情请求。
  refreshLibrary(true)
    .then(() => {
      const cache = getCache()
      logger.info(`Public discovery loaded: ${cache.songs.size} songs, ${cache.albums.size} albums, ${cache.artists.size} artists, ${cache.playlists.size} playlists, ${cache.toplists.size} toplists`)
    })
    .catch(err => {
      logger.warn(`Public discovery refresh skipped: ${err.message}`)
      logger.warn('Search, playback, lyrics, cover and detail endpoints remain available.')
    })
})
