import { AsyncLocalStorage } from 'node:async_hooks'
import { config } from './config.js'
import { logger } from './logger.js'
async 
export const requestContext = new AsyncLocalStorage()

async function request(path, params = {}, options = {}) {
  const url = new URL(path, config.ncmBase)

  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue
    if (Array.isArray(value)) {
      for (const item of value) url.searchParams.append(key, String(item))
    } else {
      url.searchParams.set(key, String(value))
    }
  }

  const timeoutMs = options.timeoutMs || config.ncmTimeoutMs
  const controller = new AbortController()
  let timedOut = false
  const timer = setTimeout(() => {
    timedOut = true
    controller.abort(new Error(`NCM timeout after ${timeoutMs}ms`))
  }, timeoutMs)
  const externalSignal = options.signal || requestContext.getStore()?.signal
  const onExternalAbort = () => controller.abort(externalSignal?.reason || new Error('request aborted'))
  if (externalSignal) {
    if (externalSignal.aborted) onExternalAbort()
    else externalSignal.addEventListener('abort', onExternalAbort, { once: true })
  }
  const startedAt = Date.now()
  const requestId = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`
  const parentRequestId = options.requestId || requestContext.getStore()?.requestId || ''
  const traceId = parentRequestId && parentRequestId !== requestId
    ? `${requestId} parent=${parentRequestId}`
    : requestId
  logger.info(`NCM request [${traceId}] ${options.method || 'GET'} ${url.toString()} params=${JSON.stringify(params)}`)
  if (options.body) logger.debug(`NCM request body [${traceId}] ${String(options.body).slice(0, 2000)}`)

  try {
    const headers = {
      'User-Agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/120 Safari/537.36',
      Referer: 'https://music.163.com/'
    }

    if (options.headers) Object.assign(headers, options.headers)

    const res = await fetch(url, {
      method: options.method || 'GET',
      headers,
      body: options.body,
      signal: controller.signal
    })

    const text = await res.text()
    let data
    try {
      data = JSON.parse(text)
    } catch {
      data = { raw: text }
    }

    const responseBody = config.logFullBody ? text : text.slice(0, 4000)
    logger.info(`NCM response [${traceId}] HTTP ${res.status} ${Date.now() - startedAt}ms body=${responseBody}`)

    if (!res.ok) {
      const message = `NCM HTTP ${res.status}: ${text.slice(0, 500)}`
      logger.error(`NCM failed [${traceId}] ${url.toString()} in ${Date.now() - startedAt}ms: ${message}`)
      throw new Error(message)
    }

    if (data && data.code !== undefined && data.code !== 200) {
      const error = new Error(`NCM code ${data.code}: ${data.msg || data.message || 'unknown error'}`)
      error.ncmCode = data.code
      error.ncmData = data
      logger.error(`NCM business error [${traceId}] ${url.toString()} code=${data.code} msg=${data.msg || data.message || 'unknown'} body=${text.slice(0, 2000)}`)
      throw error
    }

    logger.info(`NCM ok [${traceId}] ${url.toString()} in ${Date.now() - startedAt}ms`)
    return data
  } catch (err) {
    if (timedOut) {
      logger.error(`NCM timeout [${traceId}] ${url.toString()} after ${timeoutMs}ms`)
    } else if (externalSignal?.aborted) {
      logger.warn(`NCM aborted by client [${traceId}] ${url.toString()} after ${Date.now() - startedAt}ms`)
    } else if (!err.ncmCode && !/^NCM HTTP|^NCM code/.test(err.message)) {
      logger.error(`NCM network error [${traceId}] ${url.toString()}: ${err.stack || err.message}`)
    }
    throw err
  } finally {
    clearTimeout(timer)
    if (externalSignal) externalSignal.removeEventListener('abort', onExternalAbort)
  }
}

function pickArray(data, paths) {
  for (const path of paths) {
    let value = data
    for (const key of path) {
      value = value?.[key]
      if (value === undefined || value === null) break
    }
    if (Array.isArray(value) && value.length) return value
  }
  return []
}

export const ncm = {
  request,

  async search(keywords, limit = 50, offset = 0) {
    const attempts = [
      {
        name: '/search',
        path: '/search',
        params: { keywords, limit, offset, type: 1 }
      },
      {
        name: '/cloudsearch',
        path: '/cloudsearch',
        params: { keywords, limit, offset, type: 1 }
      }
    ]

    const errors = []

    for (const attempt of attempts) {
      try {
        const data = await request(attempt.path, attempt.params)
        const songs = pickArray(data, [
          ['result', 'songs'],
          ['songs'],
          ['data', 'songs']
        ])

        if (songs.length) {
          if (attempt.name === '/cloudsearch') {
            logger.warn('/search unavailable or empty, used /cloudsearch')
          }
          return songs
        }

        errors.push(`${attempt.name}: empty result`)
      } catch (err) {
        errors.push(`${attempt.name}: ${err.message}`)
        logger.warn(`${attempt.name} failed: ${err.message}`)
      }
    }

    throw new Error(`Search failed: ${errors.join(' | ')}`)
  },

  async songDetail(ids) {
    const list = Array.isArray(ids) ? ids : [ids]
    const data = await request('/song/detail', { ids: list.join(',') })
    return pickArray(data, [['songs'], ['data', 'songs']])
  },

  async matchSongUrl(id, source = config.matchSource) {
    const params = { id }
    if (source) params.source = source

    const data = await request('/song/url/match', params)
    const rawData = data?.data

    const url =
      typeof rawData === 'string'
        ? rawData
        : rawData?.url ||
          rawData?.[0]?.url ||
          data?.url ||
          data?.result?.url ||
          data?.result?.[0]?.url ||
          null

    if (!url) {
      throw new Error(`match url not found: ${JSON.stringify(data).slice(0, 500)}`)
    }

    return { url, raw: data }
  },

  async songUrl(id, level = 'exhigh') {
    const data = await request('/song/url/v1', { id, level })
    return data.data?.[0] || data?.data?.[id] || null
  },

  async lyric(id, options = {}) {
    return request('/lyric', { id }, options)
  },

  async album(id) {
    return request('/album', { id })
  },

  async artist(id) {
    return request('/artists', { id })
  },

  async artistSongs(id, limit = 100, offset = 0) {
    const data = await request('/artist/songs', { id, limit, offset, order: 'hot' })
    return pickArray(data, [['songs'], ['data', 'songs']])
  },

  async artistTopSongs(id) {
    const data = await request('/artist/top/song', { id })
    return pickArray(data, [['songs'], ['data', 'songs']])
  },

  // 公开发现接口。
  async hotArtists(limit = 100, offset = 0) {
    const data = await request('/top/artists', { limit, offset })
    return pickArray(data, [
      ['artists'],
      ['data', 'artists'],
      ['list']
    ])
  },

  async newAlbums(limit = 100, offset = 0) {
      const data = await request('/top/album', {
        type: process.env.ALBUM_RANK_TYPE || 'hot',
        limit,
        offset
     })

    return pickArray(data, [
       ['albums'],
       ['data', 'albums'],
       ['result', 'albums']
    ])
  },

  async newSongs(limit = 100, type = 0) {
    // 新歌速递：type=0 全部，7 华语，96 欧美，8 日本，16 韩国。
    const data = await request('/top/song', { type })
    return pickArray(data, [
      ['data'],
      ['songs'],
      ['data', 'songs']
    ]).slice(0, limit)
  },

  async topPlaylists(limit = 100, cat = '全部') {
    const data = await request('/top/playlist', { limit, cat })
    return pickArray(data, [
      ['playlists'],
      ['data', 'playlists']
    ])
  },

  async toplists() {
    const data = await request('/toplist')
    return pickArray(data, [
      ['list'],
      ['data', 'list']
    ])
  },

  async topPlaylistDetail(id) {
    return request('/playlist/detail', { id })
  },

  async playlistDetail(id) {
    return request('/playlist/detail', { id })
  },

  async playlistTracks(id, limit = 1000, offset = 0) {
    const data = await request('/playlist/track/all', { id, limit, offset })
    return pickArray(data, [
      ['songs'],
      ['playlist', 'tracks'],
      ['data', 'songs']
    ])
  },

  async similarSongs(id, limit = 50) {
    const data = await request('/simi/song', { id, limit })
    return pickArray(data, [
      ['songs'],
      ['data', 'songs']
    ])
  },

  async similarArtists(id, limit = 50) {
    const data = await request('/simi/artist', { id, limit })
    return pickArray(data, [
      ['artists'],
      ['data', 'artists']
    ])
  },

  async artistAlbums(id, limit = 100, offset = 0) {
    const data = await request('/artist/album', { id, limit, offset })
    return pickArray(data, [
      ['hotAlbums'],
      ['albums'],
      ['data', 'hotAlbums'],
      ['data', 'albums']
    ])
  }
}
