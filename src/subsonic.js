import { Readable } from 'node:stream'
import { config } from './config.js'
import { logger } from './logger.js'
import { checkAuth } from './auth.js'
import { ncm, requestContext } from './ncm.js'
import { decodeId } from './mapping.js'
import {
  refreshLibrary,
  getCache,
  searchSongs,
  searchAlbums,
  searchArtists,
  searchPlaylists,
  getSong,
  resolveSongReference,
  getAlbum,
  getArtist,
  getPlaylist,
  getToplist,
  getSimilarSongs,
  getSimilarArtists,
  getArtistAlbums,
  getArtistTopSongs,
  getArtistInfo,
  getAlbumInfo,
  rejectWrite
} from './library.js'

export const SUBSONIC_VERSION = '1.16.1'

function xmlEscape(value) {
  return String(value ?? '')
    .replaceAll('&', '&amp;')
    .replaceAll('<', '&lt;')
    .replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;')
    .replaceAll("'", '&apos;')
}

function toXml(value, tag) {
  if (value === undefined || value === null) return ''
  if (Array.isArray(value)) {
    return value.map(item => toXml(item, tag)).join('')
  }
  if (typeof value === 'object') {
    const attrs = Object.entries(value)
      .filter(([k, v]) => v !== undefined && v !== null && typeof v !== 'object')
      .map(([k, v]) => ` ${k}="${xmlEscape(v)}"`)
      .join('')
    const children = Object.entries(value)
      .filter(([, v]) => typeof v === 'object' && v !== null)
      .map(([k, v]) => toXml(v, k))
      .join('')
    return `<${tag}${attrs}>${children}</${tag}>`
  }
  return `<${tag}>${xmlEscape(value)}</${tag}>`
}

function envelope(body, format = 'json') {
  if (format === 'xml') {
    return `<?xml version="1.0" encoding="UTF-8"?>
<subsonic-response xmlns="http://subsonic.org/restapi" status="ok" version="${SUBSONIC_VERSION}">
${body}
</subsonic-response>`
  }

  return JSON.stringify({
    'subsonic-response': {
      status: 'ok',
      version: SUBSONIC_VERSION,
      type: 'ncm-subsonic-adapter',
      serverVersion: config.version,
      openSubsonic: true,
      ...body
    }
  })
}

function errorEnvelope(code, message, format = 'json') {
  const error = { code, message }
  if (format === 'xml') {
    return `<?xml version="1.0" encoding="UTF-8"?>
<subsonic-response xmlns="http://subsonic.org/restapi" status="failed" version="${SUBSONIC_VERSION}">
<error code="${code}" message="${xmlEscape(message)}"/>
</subsonic-response>`
  }

  return JSON.stringify({
    'subsonic-response': {
      status: 'failed',
      version: SUBSONIC_VERSION,
      error
    }
  })
}

function send(res, status, body, contentType = 'application/json; charset=utf-8') {
  if (res.writableEnded || res.destroyed) return
  const requestId = requestContext.getStore()?.requestId || '-'
  const bodyText = typeof body === 'string'
    ? body
    : Buffer.isBuffer(body)
      ? `<binary ${body.length} bytes>`
      : String(body)
  const loggedBody = config.logFullBody ? bodyText : bodyText.slice(0, 4000)
  logger.info(`Subsonic response body [${requestId}] status=${status} contentType=${contentType} body=${loggedBody}`)
  res.writeHead(status, {
    'Content-Type': contentType,
    'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
    'Pragma': 'no-cache',
    'Expires': '0',
    'X-NCM-Request-Id': requestId
  })
  res.end(body)
}

function parseCount(value, fallback = config.pageSize) {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(0, Math.trunc(number))
}

function parseOffset(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.max(0, Math.trunc(number))
}

function paginate(items, offset = 0, count = config.pageSize) {
  const start = parseOffset(offset)
  const size = parseCount(count)
  // 0 是显式分页语义：表示不返回/不请求该类结果，不能被默认值吞掉。
  if (size === 0) return []
  return items.slice(start, start + Math.min(500, size))
}

function sortBy(obj, key, desc = false) {
  return [...obj].sort((a, b) => {
    const av = a[key] || ''
    const bv = b[key] || ''
    if (typeof av === 'number' && typeof bv === 'number') return desc ? bv - av : av - bv
    return desc ? String(bv).localeCompare(String(av), 'zh-CN') : String(av).localeCompare(String(bv), 'zh-CN')
  })
}

function isImageUrl(value) {
  const text = String(value || '').trim()
  if (!/^https?:\/\//i.test(text)) return false
  return /\.(?:jpg|jpeg|png|webp|gif|bmp|avif)(?:[?#]|$)/i.test(text) ||
    /(?:music\.126\.net|imge\.kugou\.com|img\d*\.kuwo\.cn|kuwo\.cn|kugou\.com)/i.test(text)
}

function pickCachedCover(id, decodedId, map, fields = ['coverUrl', 'coverArt']) {
  const cache = getCache()
  const candidates = [id, decodedId]
  for (const key of candidates) {
    const item = map.get(key)
    for (const field of fields) {
      if (item?.[field] && isImageUrl(item[field])) return item[field]
    }
  }

  if (map === cache.songs) {
    for (const song of map.values()) {
      if (
        song.albumId === id ||
        song.albumId === decodedId ||
        song.id === id ||
        song.id === decodedId
      ) {
        for (const field of fields) {
          if (song?.[field] && isImageUrl(song[field])) return song[field]
        }
      }
    }
  }
  return ''
}

async function proxyCover(res, cover, requestId, id) {
  logger.info(`Cover upstream request [${requestId}] id=${id} url=${cover}`)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), config.coverTimeoutMs)
  try {
    const upstream = await fetch(cover, {
      signal: controller.signal,
      headers: {
        'User-Agent': `Mozilla/5.0 (compatible; NCM-Subsonic/${config.version})`
      }
    })
    logger.info(`Cover upstream response [${requestId}] status=${upstream.status} url=${cover}`)
    if (!upstream.ok) {
      logger.error(`Cover upstream HTTP ${upstream.status} [${requestId}] url=${cover}`)
      return send(res, upstream.status, 'Cover fetch failed')
    }

    const buffer = Buffer.from(await upstream.arrayBuffer())
    res.writeHead(200, {
      'Content-Type': upstream.headers.get('content-type') || 'image/jpeg',
      'Cache-Control': 'public, max-age=86400'
    })
    res.end(buffer)
  } catch (err) {
    logger.error(`Cover fetch failed [${requestId}] url=${cover}: ${err?.name === 'AbortError' ? `timeout after ${config.coverTimeoutMs}ms` : (err.stack || err.message)}`)
    if (!res.headersSent) send(res, 502, err?.name === 'AbortError' ? 'Cover fetch timeout' : err.message)
  } finally {
    clearTimeout(timer)
  }
}

async function handleCoverArt(res, params, context = {}) {
  const requestId = context.requestId || '-'
  const id = String(params.id || '')
  const albumId = decodeId(id, 'album')
  const artistId = decodeId(id, 'artist')
  const playlistId = decodeId(id, 'playlist')
  const toplistId = decodeId(id, 'toplist')
  const cache = getCache()

  // MA 可能直接把第三方图片 URL 作为 coverArt 传入；这种情况不能再请求 /album。
  if (isImageUrl(id)) {
    logger.info(`Cover direct image [${requestId}] id=${id}`)
    return proxyCover(res, id, requestId, id)
  }

  let cover = ''
  cover = pickCachedCover(id, albumId, cache.songs)
  if (!cover) cover = pickCachedCover(id, albumId, cache.albums)
  if (!cover) cover = pickCachedCover(id, artistId, cache.artists)
  if (!cover) cover = pickCachedCover(id, playlistId, cache.playlists)
  if (!cover) cover = pickCachedCover(id, toplistId, cache.toplists)

  if (!cover && albumId) {
    try {
      if (/^\d+$/.test(albumId)) {
        const data = await ncm.album(albumId)
        cover = data?.album?.picUrl || data?.album?.img1v1Url || ''
      } else {
        const album = await getAlbum(id)
        cover = album?.coverUrl || album?.picUrl || ''
      }
    } catch (err) {
      logger.warn(`Cover album resolve failed [${requestId}] id=${id} reason=${err.message}`)
    }
  }

  if (!cover && artistId) {
    try {
      const artist = await getArtist(id)
      cover = artist?.coverUrl || artist?.picUrl || ''
    } catch (err) {
      logger.warn(`Cover artist resolve failed [${requestId}] id=${id} reason=${err.message}`)
    }
  }

  if (!cover) {
    logger.warn(`Cover not found [${requestId}] id=${id}`)
    return send(res, 404, 'Cover not found')
  }

  return proxyCover(res, cover, requestId, id)
}

function inferAudioContentType(url, upstreamType) {
  const path = String(url || '').split('?')[0].toLowerCase()
  if (path.endsWith('.flac')) return 'audio/flac'
  if (path.endsWith('.mp3')) return 'audio/mpeg'
  if (path.endsWith('.m4a') || path.endsWith('.aac')) return 'audio/aac'
  if (path.endsWith('.ogg')) return 'audio/ogg'
  if (path.endsWith('.wav')) return 'audio/wav'
  if (path.endsWith('.opus')) return 'audio/opus'
  return upstreamType || 'audio/mpeg'
}

async function readUpstreamError(upstream) {
  try {
    const text = await upstream.text()
    return String(text || '').slice(0, 500)
  } catch {
    return '<unreadable error body>'
  }
}

async function handleStream(req, res, params, context = {}) {
  const requestId = context.requestId || '-'
  const id = params.id
  const songRef = await resolveSongReference(id, {
    title: params.title ?? params.name ?? params.songName,
    artist: params.artist ?? params.artistName
  })
  const ncmId = songRef.ncmId
  if (!songRef.numeric || !ncmId) {
    logger.warn(`Stream cannot resolve playable NCM song [${requestId}] rawId=${id}`)
    return send(res, 404, errorEnvelope(70, 'Song has no playable NCM mapping', params.f || 'json'))
  }

  let urlData
  try {
    logger.info(`Stream match start [${requestId}] ncmId=${ncmId} source=${params.source || config.matchSource || 'auto'} format=${params.format || ''}`)
    const match = await ncm.matchSongUrl(ncmId)
    urlData = { url: match.url }
    logger.info(`Stream match success [${requestId}] ncmId=${ncmId} url=${match.url}`)
  } catch (err) {
    if (req.aborted || res.destroyed) {
      logger.info(`Stream aborted before fallback [${requestId}] ncmId=${ncmId}: ${err.message}`)
      return
    }
    logger.warn(`Stream match failed [${requestId}] ncmId=${ncmId}: ${err.stack || err.message}; fallback song/url/v1`)
    const level = params.level || (params.format === 'flac' ? 'lossless' : 'exhigh')
    try {
      urlData = await ncm.songUrl(ncmId, level)
      logger.info(`Stream fallback success [${requestId}] ncmId=${ncmId} level=${level} url=${urlData?.url || ''}`)
    } catch (fallbackErr) {
      if (req.aborted || res.destroyed) {
        logger.info(`Stream fallback aborted [${requestId}] ncmId=${ncmId}: ${fallbackErr.message}`)
        return
      }
      logger.error(`Stream fallback failed [${requestId}] ncmId=${ncmId}: ${fallbackErr.stack || fallbackErr.message}`)
      if (!res.headersSent) {
        return send(res, 502, errorEnvelope(70, `Playable URL unavailable: ${fallbackErr.message}`, params.f || 'json'))
      }
      return res.destroy()
    }
  }

  if (!urlData?.url) {
    logger.error(`Stream playable URL missing [${requestId}] ncmId=${ncmId}`)
    return send(res, 404, errorEnvelope(70, 'Playable URL not found', params.f || 'json'))
  }

  if (!config.streamProxy) {
    logger.info(`Stream redirect [${requestId}] ncmId=${ncmId} location=${urlData.url}`)
    res.writeHead(302, {
      Location: urlData.url,
      'Cache-Control': 'no-store',
      'X-NCM-Request-Id': requestId
    })
    return res.end()
  }

  const upstreamController = new AbortController()
  let headersTimer = null
  let clientClosed = false
  let audioStream = null
  const onClientClose = () => {
    if (!res.writableEnded && !res.destroyed) {
      clientClosed = true
      logger.info(`Stream client disconnected [${requestId}] ncmId=${ncmId}; aborting upstream`)
      upstreamController.abort(new Error('client disconnected'))
      audioStream?.destroy(new Error('client disconnected'))
    }
  }
  // GET 请求的 req 流可能在请求头读完后立即 close；客户端断开必须监听 res。
  res.on('close', onClientClose)

  try {
    logger.info(`Stream proxy request [${requestId}] ncmId=${ncmId} range=${req.headers.range || ''} url=${urlData.url}`)
    const fetchHeaders = {
      Referer: 'https://music.163.com/',
      'User-Agent': 'Mozilla/5.0'
    }
    if (req.headers.range) fetchHeaders.Range = req.headers.range

    headersTimer = setTimeout(() => {
      if (!upstreamController.signal.aborted) {
        logger.warn(`Stream upstream header timeout [${requestId}] ncmId=${ncmId} after ${config.streamTimeoutMs}ms`)
        upstreamController.abort(new Error('upstream header timeout'))
      }
    }, config.streamTimeoutMs)

    const upstream = await fetch(urlData.url, {
      headers: fetchHeaders,
      signal: upstreamController.signal,
      redirect: 'follow'
    })
    clearTimeout(headersTimer)
    headersTimer = null

    if (!upstream.ok) {
      const errorBody = await readUpstreamError(upstream)
      logger.error(`Stream upstream error [${requestId}] ncmId=${ncmId} status=${upstream.status} body=${errorBody}`)
      if (!res.headersSent) {
        return send(res, 502, errorEnvelope(70, `Audio upstream HTTP ${upstream.status}`, params.f || 'json'))
      }
      return res.destroy()
    }

    logger.info(`Stream upstream response [${requestId}] status=${upstream.status} contentType=${upstream.headers.get('content-type') || ''} contentLength=${upstream.headers.get('content-length') || ''} contentRange=${upstream.headers.get('content-range') || ''} url=${urlData.url}`)

    const headers = {
      'Content-Type': inferAudioContentType(urlData.url, upstream.headers.get('content-type')),
      'Accept-Ranges': 'bytes',
      'Cache-Control': 'private, no-transform, max-age=0',
      'X-NCM-Request-Id': requestId
    }

    const contentLength = upstream.headers.get('content-length')
    const contentRange = upstream.headers.get('content-range')
    if (contentLength) headers['Content-Length'] = contentLength
    if (contentRange) headers['Content-Range'] = contentRange

    res.writeHead(upstream.status, headers)
    if (!upstream.body) {
      res.end()
      return
    }

    audioStream = Readable.fromWeb(upstream.body)
    audioStream.on('error', err => {
      if (clientClosed || upstreamController.signal.aborted) {
        logger.info(`Stream upstream body aborted [${requestId}] ncmId=${ncmId}: ${err.message}`)
        return
      }
      logger.error(`Stream upstream body error [${requestId}] ncmId=${ncmId}: ${err.message}`)
      if (!res.headersSent) {
        send(res, 502, errorEnvelope(70, 'Audio stream error', params.f || 'json'))
      } else if (!res.writableEnded) {
        res.destroy()
      }
    })

    audioStream.pipe(res)
  } catch (err) {
    if (clientClosed || upstreamController.signal.aborted) {
      logger.info(`Stream aborted [${requestId}] ncmId=${ncmId}: ${err.message}`)
    } else {
      logger.error(`Stream proxy failed [${requestId}] ncmId=${ncmId}: ${err.stack || err.message}`)
      if (!res.headersSent) {
        send(res, 502, errorEnvelope(70, `Stream proxy failed: ${err.message}`, params.f || 'json'))
      } else if (!res.writableEnded) {
        res.destroy()
      }
    }
  } finally {
    if (headersTimer) clearTimeout(headersTimer)
  }
}

function hasTimedLyrics(value) {
  return /\[\d{1,2}:\d{2}(?:[.:]\d{1,3})?\]/.test(String(value || ''))
}

async function handleLyrics(res, params, format, context = {}) {
  const requestId = context.requestId || '-'
  const req = context.req
  const ncmId = decodeId(params.id, 'song')
  const controller = new AbortController()
  let clientDisconnected = false
  const onClientClose = () => {
    if (!res.writableEnded && !res.destroyed) {
      clientDisconnected = true
      logger.info(`Lyrics client disconnected [${requestId}] ncmId=${ncmId}; aborting upstream`)
      controller.abort(new Error('client disconnected'))
    }
  }
  res?.on?.('close', onClientClose)
  logger.info(`Lyrics request [${requestId}] ncmId=${ncmId} timeout=${config.lyricTimeoutMs}ms`)
  let rawLyric = ''
  let lyricError = ''
  try {
    const data = await ncm.lyric(ncmId, {
      timeoutMs: config.lyricTimeoutMs,
      signal: controller.signal
    })
    rawLyric = data?.lrc?.lyric || data?.lyric || ''
  } catch (err) {
    lyricError = err?.message || String(err)
    if (clientDisconnected || controller.signal.aborted) {
      logger.info(`Lyrics aborted [${requestId}] ncmId=${ncmId} reason=${lyricError}`)
    } else {
      logger.warn(`Lyrics failed [${requestId}] ncmId=${ncmId} reason=${lyricError}`)
    }
  } finally {
    res?.off?.('close', onClientClose)
  }

  if (clientDisconnected || res.destroyed) {
    logger.info(`Lyrics skipped response [${requestId}] ncmId=${ncmId} length=${rawLyric.length} disconnected=${clientDisconnected}`)
    return
  }

  const timed = hasTimedLyrics(rawLyric)
  logger.info(`Lyrics result [${requestId}] ncmId=${ncmId} length=${rawLyric.length} timed=${timed}${lyricError ? ` error=${lyricError}` : ''}`)
  // MA 的同步歌词解析要求存在时间轴；失败、超时或无时间轴时返回空歌词，避免长时间挂起或 500。
  const value = timed ? rawLyric : ''

  return send(res, 200, envelope({
    lyrics: {
      artist: '',
      title: '',
      value
    }
  }, format))
}

function albumList(type, params) {
  const cache = getCache()
  let albums = [...cache.albums.values()]

  if (type === 'newest') {
    albums = [...cache.newAlbums]
  } else if (type === 'alphabeticalByName') {
    albums = sortBy(albums, 'name')
  } else if (type === 'alphabeticalByArtist') {
    albums = sortBy(albums, 'artist')
  } else if (type === 'frequent' || type === 'recent') {
    albums = sortBy(albums, 'created', true)
  } else {
    albums = sortBy(albums, 'created', true)
  }

  return paginate(albums, parseOffset(params.offset), parseCount(params.size ?? params.count))
}

async function readRequestBody(req) {
  return new Promise((resolve, reject) => {
    let data = ''
    req.on('data', chunk => {
      data += chunk
      if (data.length > 5 * 1024 * 1024) reject(new Error('Subsonic request body too large'))
    })
    req.on('end', () => resolve(data))
    req.on('error', reject)
  })
}

function parseBodyParams(body, contentType) {
  if (!body) return {}

  const type = String(contentType || '').toLowerCase()
  if (type.includes('application/json')) {
    try {
      const parsed = JSON.parse(body)
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : {}
    } catch {
      return {}
    }
  }

  // 默认按 form-urlencoded 解析；aiohttp 的 POST 通常使用该格式。
  const result = {}
  for (const [key, value] of new URLSearchParams(body).entries()) {
    if (result[key] === undefined) result[key] = value
    else if (Array.isArray(result[key])) result[key].push(value)
    else result[key] = [result[key], value]
  }
  return result
}

function mergeParams(queryParams, bodyParams) {
  // query 优先；body 用于兼容 MA/aiohttp 的 POST 鉴权和参数提交。
  return { ...bodyParams, ...queryParams }
}

function redactParams(params = {}) {
  const safe = { ...params }
  for (const key of ['u', 'p', 'password', 'token', 'salt', 'apiKey', 'api_key']) {
    if (safe[key] !== undefined) safe[key] = '***'
  }
  return safe
}

export async function handleSubsonic(req, res, url, context = {}) {
  const requestId = context.requestId || '-'
  const queryParams = Object.fromEntries(url.searchParams.entries())
  const endpoint = url.pathname.replace(/^\/rest\//, '').replace(/\.view$/, '')
  const startedAt = Date.now()

  let bodyText = ''
  let bodyParams = {}
  if (req.method === 'POST') {
    try {
      bodyText = await readRequestBody(req)
      bodyParams = parseBodyParams(bodyText, req.headers['content-type'])
    } catch (err) {
      logger.error(`Subsonic body read failed [${requestId}] endpoint=${endpoint}: ${err.stack || err.message}`)
      return send(res, 400, errorEnvelope(0, err.message || 'Invalid request body', queryParams.f || 'json'))
    }
  }

  const params = mergeParams(queryParams, bodyParams)
  const format = params.f || 'json'
  const safeQuery = redactParams(queryParams)
  const safeBody = redactParams(bodyParams)
  const safeParams = redactParams(params)

  logger.info(`Subsonic request [${requestId}] ${req.method} ${url.pathname}${url.search || ''} endpoint=${endpoint} query=${JSON.stringify(safeQuery)} body=${JSON.stringify(safeBody)} merged=${JSON.stringify(safeParams)} from=${req.socket.remoteAddress} contentType=${req.headers['content-type'] || ''}`)

  if (!checkAuth(params)) {
    logger.warn(`Subsonic auth failed [${requestId}] endpoint=${endpoint} queryHasUser=${queryParams.u !== undefined} bodyHasUser=${bodyParams.u !== undefined} queryHasPassword=${queryParams.p !== undefined} bodyHasPassword=${bodyParams.p !== undefined} from=${req.socket.remoteAddress}`)
    return send(res, 401, errorEnvelope(40, 'Wrong username or password', format))
  }

  try {
    if (!['ping', 'getLicense', 'getOpenSubsonicExtensions'].includes(endpoint)) {
      await refreshLibrary(false)
    }

    const cache = getCache()

    switch (endpoint) {
      case 'ping':
        return send(res, 200, envelope({}, format))

      case 'getLicense':
        return send(res, 200, envelope({ license: { valid: true } }, format))

      case 'getOpenSubsonicExtensions':
        return send(res, 200, envelope({
          openSubsonicExtensions: [
            { name: 'apiKeyAuthentication', versions: [1] },
            { name: 'songBookmark', versions: [1] },
            { name: 'transcodeOffset', versions: [1] }
          ]
        }, format))

      case 'getMusicFolders':
        return send(res, 200, envelope({
          musicFolders: {
            musicFolder: [{ id: 0, name: '网易云公开音乐' }]
          }
        }, format))

      case 'getArtists': {
        // getArtists 官方没有分页参数，MA 会一次性读取全部歌手；
        // 只有客户端显式传 count/offset 时才截断，避免默认 pageSize=100 丢歌手。
        const artistLimit = params.count === undefined
          ? Number.MAX_SAFE_INTEGER
          : parseCount(params.count)
        const artists = paginate(
          sortBy([...cache.artists.values()], 'name'),
          parseOffset(params.offset),
          artistLimit
        )
        // py-opensonic / Music Assistant 读取的是 artists.index[].artist，
        // 不能只返回 artists.artist，否则会被解析成空歌手库。
        const groups = new Map()
        for (const artist of artists) {
          const letter = String(artist.name || '#').trim().charAt(0).toUpperCase() || '#'
          if (!groups.has(letter)) groups.set(letter, [])
          groups.get(letter).push(artist)
        }
        const index = [...groups.entries()]
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([name, entries]) => ({ name, artist: entries }))
        return send(res, 200, envelope({
          artists: {
            ignoredArticles: '',
            index
          }
        }, format))
      }

      case 'getArtist': {
        const artistId = params.id ?? params.aid ?? params.artistId ?? params.artist
        if (!artistId) {
          logger.warn(`getArtist missing id [${requestId}] params=${JSON.stringify(redactParams(params))}`)
          return send(res, 400, errorEnvelope(10, 'Required parameter id is missing', format))
        }
        const artist = await getArtist(artistId)
        if (!artist) return send(res, 404, errorEnvelope(70, 'Artist not found', format))
        return send(res, 200, envelope({ artist }, format))
      }

      case 'getArtistInfo':
      case 'getArtistInfo2': {
        // OpenSubsonic/MA 对该接口使用 aid；旧客户端可能使用 id 或 artistId。
        const artistId = params.aid ?? params.id ?? params.artistId ?? params.artist
        if (!artistId) {
          logger.warn(`getArtistInfo missing aid/id [${requestId}] endpoint=${endpoint} params=${JSON.stringify(redactParams(params))}`)
          return send(res, 400, errorEnvelope(10, 'Required parameter aid is missing', format))
        }
        const artistInfo = await getArtistInfo(artistId)
        // 官方 Subsonic 中 getArtistInfo2 仍返回 artistInfo；
        // 同时保留 artistInfo2 以兼容部分 OpenSubsonic 客户端。
        return send(res, 200, envelope({
          artistInfo,
          artistInfo2: artistInfo
        }, format))
      }

      case 'getAlbumList2': {
        const albums = albumList(params.type || 'newest', params)
        return send(res, 200, envelope({
          albumList2: { album: albums }
        }, format))
      }

      case 'getAlbumList': {
        const albums = albumList(params.type || 'newest', params)
        return send(res, 200, envelope({ albumList: { album: albums } }, format))
      }

      case 'getAlbum': {
        const albumId = params.id ?? params.aid ?? params.albumId
        if (!albumId) {
          logger.warn(`getAlbum missing id [${requestId}] params=${JSON.stringify(redactParams(params))}`)
          return send(res, 400, errorEnvelope(10, 'Required parameter id is missing', format))
        }
        const album = await getAlbum(albumId, {
          name: params.name ?? params.albumName ?? params.title,
          artist: params.artist ?? params.artistName
        })
        if (!album) return send(res, 404, errorEnvelope(70, 'Album not found', format))
        return send(res, 200, envelope({ album }, format))
      }

      case 'getAlbumInfo':
      case 'getAlbumInfo2': {
        const albumId = params.id ?? params.aid ?? params.albumId
        if (!albumId) {
          logger.warn(`getAlbumInfo missing id [${requestId}] endpoint=${endpoint} params=${JSON.stringify(redactParams(params))}`)
          return send(res, 400, errorEnvelope(10, 'Required parameter id is missing', format))
        }
        const albumInfo = await getAlbumInfo(albumId, {
          name: params.name ?? params.albumName ?? params.title,
          artist: params.artist ?? params.artistName
        })
        // 官方 Subsonic 中 getAlbumInfo2 仍返回 albumInfo；
        // 同时保留 albumInfo2 以兼容部分 OpenSubsonic 客户端。
        return send(res, 200, envelope({
          albumInfo,
          albumInfo2: albumInfo
        }, format))
      }

      case 'getSong': {
        const songId = params.id ?? params.songId
        if (!songId) {
          logger.warn(`getSong missing id [${requestId}] params=${JSON.stringify(redactParams(params))}`)
          return send(res, 400, errorEnvelope(10, 'Required parameter id is missing', format))
        }
        const song = await getSong(songId, {
          title: params.title ?? params.name ?? params.songName,
          artist: params.artist ?? params.artistName
        })
        if (!song) return send(res, 404, errorEnvelope(70, 'Song not found', format))
        return send(res, 200, envelope({ song }, format))
      }

      case 'search3': {
        // 普通搜索关键词允许数字、文本和空字符串；只有 rawNcm.query 这类显式 JSON 字段才校验对象。
        const query = params.query ?? ''
        const keyword = String(query).trim()
        const songCount = parseCount(params.songCount)
        const albumCount = parseCount(params.albumCount)
        const artistCount = parseCount(params.artistCount)
        const songOffset = parseOffset(params.songOffset)
        const albumOffset = parseOffset(params.albumOffset)
        const artistOffset = parseOffset(params.artistOffset)
        let songs = []
        let albums = []
        let artists = []
        let searchError = null

        if (keyword) {
          try {
            const [songResult, albumResult, artistResult] = await Promise.allSettled([
              songCount === 0 ? Promise.resolve([]) : searchSongs(keyword, songCount, songOffset),
              albumCount === 0 ? Promise.resolve([]) : searchAlbums(keyword, albumCount, albumOffset),
              artistCount === 0 ? Promise.resolve([]) : searchArtists(keyword, artistCount, artistOffset)
            ])
            if (songResult.status === 'fulfilled') songs = songResult.value
            else searchError = songResult.reason?.message || 'song search failed'
            if (albumResult.status === 'fulfilled') albums = albumResult.value
            if (artistResult.status === 'fulfilled') artists = artistResult.value
          } catch (err) {
            searchError = err.message
            logger.error(`search3 failed: ${err.message}`)
          }
        } else {
          // 空关键词返回公开发现列表；count=0 表示显式不请求该分类。
          songs = songCount === 0 ? [] : paginate(cache.newSongs, songOffset, songCount)
          albums = albumCount === 0 ? [] : paginate(cache.newAlbums, albumOffset, albumCount)
          artists = artistCount === 0 ? [] : paginate(cache.hotArtists, artistOffset, artistCount)
        }

        if (!songs.length && searchError) {
          return send(res, 200, envelope({
            searchResult3: {
              artist: [],
              album: [],
              song: [],
              error: { code: 0, message: searchError }
            }
          }, format))
        }

        return send(res, 200, envelope({
          searchResult3: { artist: artists, album: albums, song: songs }
        }, format))
      }

      case 'getPlaylists': {
        const playlists = [...cache.playlists.values()]
        return send(res, 200, envelope({
          playlists: { playlist: playlists }
        }, format))
      }

      case 'getPlaylist': {
        const playlist = await getPlaylist(params.id)
        if (!playlist) return send(res, 404, errorEnvelope(70, 'Playlist not found', format))
        return send(res, 200, envelope({ playlist }, format))
      }

      case 'getToplists': {
        const lists = paginate([...cache.toplists.values()], parseOffset(params.offset), parseCount(params.count))
        return send(res, 200, envelope({ toplists: { toplist: lists } }, format))
      }

      case 'getToplist': {
        const toplist = await getToplist(params.id)
        if (!toplist) return send(res, 404, errorEnvelope(70, 'Toplist not found', format))
        return send(res, 200, envelope({ toplist }, format))
      }

      case 'getStarred2':
      case 'getStarred':
        return send(res, 200, envelope({
          starred2: { artist: [], album: [], song: [] }
        }, format))

      case 'star':
      case 'unstar':
      case 'scrobble':
      case 'createPlaylist':
      case 'deletePlaylist':
      case 'updatePlaylist':
      case 'addPlaylistSong':
      case 'removePlaylistSong':
      case 'setRating':
      case 'setBookmark':
        return send(res, 403, errorEnvelope(70, 'Public no-account mode does not support write operations', format))

      case 'getCoverArt':
        return await handleCoverArt(res, params, { requestId })

      case 'stream':
      case 'download':
        return await handleStream(req, res, params, { requestId })

      case 'getLyrics':
        return await handleLyrics(res, params, format, { requestId, req })

      case 'getTopSongs': {
        // 标准 Subsonic 参数是 artist（歌手名），部分客户端/旧实现可能传 id/aid/artistId。
        const artistQuery = params.artist ?? params.id ?? params.aid ?? params.artistId
        if (!artistQuery) {
          logger.warn(`getTopSongs missing artist [${requestId}] params=${JSON.stringify(redactParams(params))}`)
          return send(res, 400, errorEnvelope(10, 'Required parameter artist is missing', format))
        }
        const songs = await getArtistTopSongs(artistQuery)
        return send(res, 200, envelope({ topSongs: { song: songs } }, format))
      }

      case 'getSimilarSongs2':
      case 'getSimilarSongs': {
        const songs = params.id
          ? await getSimilarSongs(params.id, parseCount(params.count, 50))
          : []
        return send(res, 200, envelope({ similarSongs: { song: songs } }, format))
      }

      case 'getSimilarArtists2':
      case 'getSimilarArtists': {
        const artists = params.id
          ? await getSimilarArtists(params.id, parseCount(params.count, 50))
          : []
        return send(res, 200, envelope({ similarArtists: { artist: artists } }, format))
      }

      case 'getArtistAlbums': {
        const artistId = params.id ?? params.aid ?? params.artistId ?? params.artist
        if (!artistId) {
          logger.warn(`getArtistAlbums missing id [${requestId}] params=${JSON.stringify(redactParams(params))}`)
          return send(res, 400, errorEnvelope(10, 'Required parameter id is missing', format))
        }
        const albums = await getArtistAlbums(
          artistId,
          parseCount(params.count, 100),
          parseOffset(params.offset)
        )
        return send(res, 200, envelope({ artistAlbums: { album: albums } }, format))
      }

      case 'getGenres':
        return send(res, 200, envelope({ genres: { genre: [] } }, format))

      case 'getIndexes':
        return send(res, 200, envelope({ indexes: { shortcut: [], artist: [] } }, format))

      case 'getMusicDirectory': {
        const id = params.id || '0'
        const children = []

        if (id === '0') {
          children.push(
            ...cache.hotArtists.map(a => ({ ...a, parent: '0' })),
            ...cache.newAlbums.map(a => ({ ...a, parent: '0' })),
            ...cache.topPlaylists.map(p => ({ ...p, parent: '0' })),
            ...[...cache.toplists.values()].map(t => ({ ...t, parent: '0' }))
          )
        } else {
          const artistId = decodeId(id, 'artist')
          if (artistId) {
            const artist = await getArtist(id)
            if (artist) children.push(...(artist.album || []).map(a => ({ ...a, parent: id })))
          }

          const albumId = decodeId(id, 'album')
          if (albumId) {
            const album = await getAlbum(id)
            if (album) children.push(...(album.song || []).map(s => ({ ...s, parent: id })))
          }

          const playlistId = decodeId(id, 'playlist')
          if (playlistId) {
            const playlist = await getPlaylist(id)
            if (playlist) children.push(...(playlist.song || []).map(s => ({ ...s, parent: id })))
          }

          const toplistId = decodeId(id, 'toplist')
          if (toplistId) {
            const toplist = await getToplist(id)
            if (toplist) children.push(...(toplist.song || []).map(s => ({ ...s, parent: id })))
          }
        }

        return send(res, 200, envelope({
          directory: { id, name: id === '0' ? '网易云公开音乐' : '', child: children }
        }, format))
      }

      default:
        return send(res, 404, errorEnvelope(70, `Unsupported endpoint: ${endpoint}`, format))
    }
  } catch (err) {
    const aborted = err?.name === 'AbortError' || /aborted|timeout/i.test(String(err?.message || ''))
    if (aborted) {
      logger.warn(`Subsonic aborted [${requestId}] endpoint=${endpoint} duration=${Date.now() - startedAt}ms: ${err.message}`)
      return send(res, 504, errorEnvelope(0, 'Request timeout or aborted', format))
    }

    logger.error(`Subsonic failed [${requestId}] endpoint=${endpoint} duration=${Date.now() - startedAt}ms: ${err.stack || err.message}`)
    const code = err.code || 0
    // 未找到/无法解析的资源按 Subsonic 70 返回，HTTP 状态使用 404；其余业务错误保持 500。
    const httpStatus = code === 70 ? 404 : 500
    return send(res, httpStatus, errorEnvelope(code, err.message || 'Internal error', format))
  }
}
