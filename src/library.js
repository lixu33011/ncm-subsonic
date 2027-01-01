import fs from 'node:fs'
import path from 'node:path'
import { config } from './config.js'
import { logger } from './logger.js'
import { ncm } from './ncm.js'
import {
  encodeId,
  decodeId,
  songToSubsonic,
  albumToSubsonic,
  artistToSubsonic,
  playlistToSubsonic,
  toplistToSubsonic
} from './mapping.js'

const cache = {
  updatedAt: 0,
  artists: new Map(),
  albums: new Map(),
  songs: new Map(),
  playlists: new Map(),
  toplists: new Map(),
  hotArtists: [],
  newAlbums: [],
  newSongs: [],
  topPlaylists: []
}

const artistNameIdCache = new Map()
const albumNameIdCache = new Map()
let refreshPromise = null

function normalizeName(value) {
  return String(value || '')
    .normalize('NFKC')
    .trim()
    .toLowerCase()
    .replace(/[\s\p{P}\p{S}]+/gu, '')
}

function createAliasStore(file, type, label) {
  const map = new Map()
  let saveTimer = null

  function load() {
    try {
      const text = fs.readFileSync(file, 'utf8')
      const data = JSON.parse(text)
      if (!data || typeof data !== 'object' || Array.isArray(data)) return
      for (const [rawId, canonicalId] of Object.entries(data)) {
        const key = String(rawId || '').trim()
        const value = String(canonicalId || '').trim()
        if (key && value) map.set(key, value)
      }
      logger.info(`Loaded ${map.size} ${label} ID aliases from ${file}`)
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        logger.warn(`Failed to load ${label} aliases: ${err.message}`)
      }
    }
  }

  function save() {
    clearTimeout(saveTimer)
    saveTimer = setTimeout(async () => {
      try {
        await fs.promises.mkdir(path.dirname(file), { recursive: true })
        await fs.promises.writeFile(
          file,
          `${JSON.stringify(Object.fromEntries(map), null, 2)}\n`,
          'utf8'
        )
      } catch (err) {
        logger.warn(`Failed to save ${label} aliases: ${err.message}`)
      }
    }, 500)
  }

  function remember(rawId, canonicalId) {
    const value = String(canonicalId || '').trim()
    if (!value) return
    const keys = [String(rawId || '').trim(), decodeId(rawId, type)]
    let changed = false
    for (const key of keys) {
      if (!key || isNumericId(key)) continue
      if (map.get(key) !== value) {
        map.set(key, value)
        changed = true
      }
    }
    if (changed) {
      save()
      logger.info(`Remembered ${label} alias ${keys.filter(Boolean).join(', ')} -> ${value}`)
    }
  }

  function get(rawId) {
    const decoded = decodeId(rawId, type)
    return map.get(String(rawId || '').trim()) || map.get(decoded) || ''
  }

  return { map, load, remember, get }
}

const albumAliases = createAliasStore(config.albumAliasFile, 'album', 'album')
const songAliases = createAliasStore(config.songAliasFile, 'song', 'song')
const artistAliases = createAliasStore(config.artistAliasFile, 'artist', 'artist')
albumAliases.load()
songAliases.load()
artistAliases.load()

function rememberAlbumAlias(rawId, ncmId) {
  albumAliases.remember(rawId, ncmId)
}

function collectExternalIds(entity = {}, fields = []) {
  const ids = []
  const push = (value) => {
    const id = String(value ?? '').trim()
    if (id && !isNumericId(id)) ids.push(id)
  }

  push(entity.id)
  for (const key of fields) push(entity[key])

  if (entity.externalIds && typeof entity.externalIds === 'object') {
    for (const value of Object.values(entity.externalIds)) push(value)
  }

  return [...new Set(ids)]
}

function firstNumericId(entity = {}, fields = []) {
  for (const key of [...fields, 'ncmId', 'neteaseId', 'musicId', 'id']) {
    const value = entity?.[key]
    if (value !== undefined && value !== null && isNumericId(value)) return String(value)
  }
  return ''
}

function collectExternalAlbumIds(album = {}) {
  return collectExternalIds(album, [
    'kgId', 'kugouId', 'kuGouId', 'kugouAlbumId',
    'sourceId', 'externalId', 'platformId', 'thirdPartyId',
    'albumSourceId', 'providerAlbumId'
  ])
}

function rememberAlbumExternalIds(album, ncmId) {
  if (!ncmId || !isNumericId(ncmId)) return
  for (const externalId of collectExternalAlbumIds(album)) {
    rememberAlbumAlias(externalId, ncmId)
  }
}

function collectExternalSongIds(song = {}) {
  return collectExternalIds(song, [
    'kwId', 'kugouId', 'kuGouId', 'kuwoId', 'kuwoSongId',
    'sourceId', 'externalId', 'platformId', 'thirdPartyId',
    'songSourceId', 'providerSongId', 'mid', 'hash'
  ])
}

function collectExternalArtistIds(artist = {}) {
  return collectExternalIds(artist, [
    'kgId', 'kugouId', 'kuGouId', 'sourceId', 'externalId',
    'platformId', 'thirdPartyId', 'artistSourceId', 'providerArtistId'
  ])
}

function isNumericId(value) {
  return /^\d+$/.test(String(value || '').trim())
}

function toCount(value, fallback = 50) {
  if (value === undefined || value === null || value === '') return fallback
  const number = Number(value)
  return Number.isFinite(number) ? number : fallback
}

function notFoundError(message) {
  const error = new Error(message)
  error.code = 70
  return error
}

async function searchType(keywords, type, limit, offset) {
  const params = { keywords, limit, offset, type }
  try {
    const data = await ncm.request('/search', params)
    if (data?.code === 200) return data
    throw new Error(data?.msg || data?.message || `search code ${data?.code}`)
  } catch (err) {
    logger.warn(`/search type=${type} failed, try /cloudsearch: ${err.message}`)
    return ncm.request('/cloudsearch', params)
  }
}

function pickSearchArray(data, keys) {
  for (const key of keys) {
    const value = data?.result?.[key] ?? data?.[key]
    if (Array.isArray(value)) return value
  }
  return []
}

function addSong(song) {
  if (!song?.id) return null
  const canonicalId = firstNumericId(song, ['ncmId', 'neteaseId', 'musicId', 'songId']) || String(song.id)
  const normalizedSong = { ...song, id: canonicalId }
  const mapped = songToSubsonic(normalizedSong)
  cache.songs.set(mapped.id, mapped)

  if (isNumericId(canonicalId)) {
    for (const externalId of collectExternalSongIds(song)) {
      songAliases.remember(externalId, canonicalId)
    }
  }

  const albumId = decodeId(mapped.albumId, 'album')
  if (albumId) {
    const existingAlbum = cache.albums.get(mapped.albumId)
    cache.albums.set(mapped.albumId, {
      ...(existingAlbum || {}),
      id: mapped.albumId,
      isDir: true,
      name: mapped.album || existingAlbum?.name || 'Unknown Album',
      artist: mapped.artist || existingAlbum?.artist || '',
      artistId: mapped.artistId || existingAlbum?.artistId || '',
      coverArt: mapped.coverArt || existingAlbum?.coverArt || '',
      coverUrl: mapped.coverUrl || existingAlbum?.coverUrl || '',
      songCount: (existingAlbum?.songCount || 0) + 1,
      duration: (existingAlbum?.duration || 0) + mapped.duration,
      year: mapped.year || existingAlbum?.year,
      created: existingAlbum?.created || new Date(0).toISOString(),
      starred: existingAlbum?.starred ?? false
    })
  }

  if (mapped.artistId) {
    const existingArtist = cache.artists.get(mapped.artistId)
    cache.artists.set(mapped.artistId, {
      id: mapped.artistId,
      name: mapped.artist || 'Unknown Artist',
      coverArt: existingArtist?.coverArt || '',
      coverUrl: existingArtist?.coverUrl || '',
      albumCount: existingArtist?.albumCount || 0,
      starred: false
    })
  }

  return mapped
}

function addAlbum(album) {
  if (!album?.id) return null
  const canonicalId = firstNumericId(album, ['ncmId', 'neteaseId', 'musicId', 'albumId']) || String(album.id)
  const normalizedAlbum = { ...album, id: canonicalId }
  const mapped = albumToSubsonic(normalizedAlbum)
  cache.albums.set(mapped.id, mapped)

  const ncmId = decodeId(mapped.id, 'album')
  rememberAlbumExternalIds(normalizedAlbum, ncmId)

  if (mapped.artistId && !cache.artists.has(mapped.artistId)) {
    cache.artists.set(mapped.artistId, {
      id: mapped.artistId,
      name: mapped.artist,
      coverArt: '',
      coverUrl: '',
      albumCount: mapped.songCount ? 1 : 0,
      starred: false
    })
  }

  return mapped
}

function addArtist(artist) {
  if (!artist?.id) return null
  const canonicalId = firstNumericId(artist, ['ncmId', 'neteaseId', 'musicId', 'artistId']) || String(artist.id)
  const normalizedArtist = { ...artist, id: canonicalId }
  const mapped = artistToSubsonic(normalizedArtist)
  cache.artists.set(mapped.id, mapped)

  if (isNumericId(canonicalId)) {
    for (const externalId of collectExternalArtistIds(artist)) {
      artistAliases.remember(externalId, canonicalId)
    }
  }
  return mapped
}

function addPlaylist(playlist) {
  if (!playlist?.id) return null
  const mapped = playlistToSubsonic(playlist)
  cache.playlists.set(mapped.id, mapped)
  return mapped
}

function addToplist(toplist) {
  if (!toplist?.id) return null
  const mapped = toplistToSubsonic(toplist)
  cache.toplists.set(mapped.id, mapped)
  return mapped
}

async function loadHotArtists() {
  const artists = await ncm.hotArtists(config.pageSize, 0)
  cache.hotArtists = artists.map(addArtist).filter(Boolean)
}

async function loadNewAlbums() {
  const albums = await ncm.newAlbums(config.pageSize)
  cache.newAlbums = albums.map(addAlbum).filter(Boolean)
}

async function loadNewSongs() {
  const songs = await ncm.newSongs(config.pageSize, 0)
  cache.newSongs = songs.map(addSong).filter(Boolean)
}

async function loadTopPlaylists() {
  const playlists = await ncm.topPlaylists(config.pageSize)
  cache.topPlaylists = playlists.map(addPlaylist).filter(Boolean)
}

async function loadToplists() {
  const lists = await ncm.toplists()
  cache.toplists.clear()
  for (const item of lists) addToplist(item)
}

async function runLibraryRefresh() {
  const startedAt = Date.now()
  logger.info(`Library refresh started: public=${config.publicLibrary} artists=${config.syncHotArtists} albums=${config.syncNewAlbums} songs=${config.syncNewSongs} playlists=${config.syncTopPlaylists} toplists=${config.syncToplists}`)

  if (!config.publicLibrary) {
    logger.info(`Library refresh skipped because publicLibrary=false, duration=${Date.now() - startedAt}ms`)
    return cache
  }

  const tasks = []
  const runTask = (name, cacheKey, fn) => {
    const taskStarted = Date.now()
    return fn()
      .then(() => logger.info(`${name} loaded: ${cache[cacheKey].length}, duration=${Date.now() - taskStarted}ms`))
      .catch(err => logger.error(`${name} load failed after ${Date.now() - taskStarted}ms: ${err.message}`))
  }

  if (config.syncHotArtists) tasks.push(runTask('hot artists', 'hotArtists', loadHotArtists))
  if (config.syncNewAlbums) tasks.push(runTask('new albums', 'newAlbums', loadNewAlbums))
  if (config.syncNewSongs) tasks.push(runTask('new songs', 'newSongs', loadNewSongs))
  if (config.syncTopPlaylists) tasks.push(runTask('top playlists', 'topPlaylists', loadTopPlaylists))
  if (config.syncToplists) tasks.push(runTask('toplists', 'toplists', loadToplists))

  await Promise.all(tasks)
  logger.info(`Library refresh finished: artists=${cache.hotArtists.length} albums=${cache.newAlbums.length} songs=${cache.newSongs.length} playlists=${cache.topPlaylists.length} toplists=${cache.toplists.size}, duration=${Date.now() - startedAt}ms`)
  return cache
}

export async function refreshLibrary(force = false) {
  const now = Date.now()
  if (!force && cache.updatedAt > 0 && now - cache.updatedAt < config.libraryTtlMs) return cache

  if (refreshPromise) {
    // 普通 Subsonic 请求不等待后台/首次公开库刷新；详情、搜索和播放仍实时请求上游。
    if (force) return refreshPromise
    return cache
  }

  cache.updatedAt = now
  refreshPromise = runLibraryRefresh()
    .catch(err => {
      logger.error(`Library refresh failed: ${err.stack || err.message}`)
      return cache
    })
    .finally(() => {
      refreshPromise = null
    })

  if (!force) {
    refreshPromise.catch(() => {})
    return cache
  }

  return refreshPromise
}

export function getCache() {
  return cache
}

export async function searchSongs(query, limit = 50, offset = 0) {
  const count = toCount(limit, 50)
  if (count <= 0) return []

  if (!String(query || '').trim()) {
    return paginateCache(cache.newSongs, offset, count)
  }
  const songs = await ncm.search(query, count, offset)
  return songs.map(addSong).filter(Boolean)
}

export async function searchAlbums(query, limit = 50, offset = 0) {
  const count = toCount(limit, 50)
  if (count <= 0) return []

  if (!String(query || '').trim()) {
    return paginateCache(cache.newAlbums, offset, count)
  }
  const data = await searchType(query, 10, count, offset)
  const albums = pickSearchArray(data, ['albums'])
  return albums.map(addAlbum).filter(Boolean)
}

export async function searchArtists(query, limit = 50, offset = 0) {
  const count = toCount(limit, 50)
  if (count <= 0) return []

  if (!String(query || '').trim()) {
    return paginateCache(cache.hotArtists, offset, count)
  }
  const data = await searchType(query, 100, count, offset)
  const artists = pickSearchArray(data, ['artists'])
  return artists.map(addArtist).filter(Boolean)
}

export async function searchPlaylists(query, limit = 50, offset = 0) {
  const count = toCount(limit, 50)
  if (count <= 0) return []

  if (!String(query || '').trim()) {
    return paginateCache(cache.topPlaylists, offset, count)
  }
  const data = await searchType(query, 1000, count, offset)
  const playlists = pickSearchArray(data, ['playlists'])
  return playlists.map(addPlaylist).filter(Boolean)
}

function paginateCache(items, offset = 0, limit = 50) {
  const start = Math.max(0, Number(offset || 0))
  const size = toCount(limit, 50)
  if (size <= 0) return []
  return items.slice(start, start + Math.min(500, size))
}

async function resolveArtistId(rawId) {
  const ncmId = decodeId(rawId, 'artist')
  if (isNumericId(ncmId)) return ncmId

  const aliasId = artistAliases.get(rawId)
  if (aliasId && isNumericId(aliasId)) {
    logger.info(`Resolved artist alias [${rawId}] -> ${aliasId}`)
    return aliasId
  }

  const cached = cache.artists.get(rawId) || cache.artists.get(encodeId('artist', ncmId))
  const cachedNumericId = cached ? decodeId(cached.id, 'artist') : ''
  if (cached && isNumericId(cachedNumericId)) {
    logger.info(`Resolved artist from exact cache [${rawId}] -> ${cachedNumericId}`)
    return cachedNumericId
  }

  const key = normalizeName(ncmId)
  if (key && artistNameIdCache.has(key)) return artistNameIdCache.get(key)

  // 只有外部 ID 本身是歌手名时才允许搜索；hash/平台 ID 不能模糊匹配成另一个歌手。
  if (key && !/^[a-f0-9]{16,}$/i.test(ncmId) && !/^(kw|kg|al|alb|ar|artist)_/i.test(ncmId)) {
    logger.info(`Resolve artist by exact name [${rawId}] keyword=${ncmId}`)
    const data = await searchType(ncmId, 100, 10, 0)
    const artists = pickSearchArray(data, ['artists'])
    const exact = artists.find(item => normalizeName(item.name) === key)

    if (exact?.id) {
      const resolvedId = String(exact.id)
      addArtist(exact)
      artistNameIdCache.set(key, resolvedId)
      logger.info(`Resolved artist [${rawId}] -> ${resolvedId} name=${exact.name}`)
      return resolvedId
    }
  }

  const error = notFoundError(`Artist not found for external id: ${ncmId}`)
  error.externalId = true
  throw error
}

async function resolveAlbumByName(rawId, keyword) {
  const name = String(keyword || '').trim()
  if (!name || /^https?:\/\//i.test(name)) return ''

  const key = normalizeName(name)
  if (albumNameIdCache.has(key)) return albumNameIdCache.get(key)

  logger.info(`Resolve album by exact name [${rawId}] keyword=${name}`)
  const data = await searchType(name, 10, 10, 0)
  const albums = pickSearchArray(data, ['albums'])
  const exact = albums.find(item => normalizeName(item.name) === key)

  if (exact?.id) {
    const resolvedId = String(exact.id)
    addAlbum(exact)
    albumNameIdCache.set(key, resolvedId)
    rememberAlbumAlias(rawId, resolvedId)
    logger.info(`Resolved album [${rawId}] -> ${resolvedId} name=${exact.name}`)
    return resolvedId
  }

  logger.warn(`No exact album match for name [${rawId}] keyword=${name}`)
  return ''
}

async function resolveAlbumId(rawId, hints = {}) {
  const ncmId = decodeId(rawId, 'album')
  if (isNumericId(ncmId)) return ncmId

  const aliasId = albumAliases.get(rawId)
  if (aliasId && isNumericId(aliasId)) {
    logger.info(`Resolved album alias [${rawId}] -> ${aliasId}`)
    return aliasId
  }

  const cached = cache.albums.get(rawId) || cache.albums.get(encodeId('album', ncmId))
  const cachedNumericId = cached ? decodeId(cached.id, 'album') : ''
  if (cached && isNumericId(cachedNumericId)) {
    logger.info(`Resolved album from exact cache [${rawId}] -> ${cachedNumericId}`)
    return cachedNumericId
  }

  // 只允许精确名称匹配；不能把外部 ID、未知字符串或模糊搜索第一条映射成另一张专辑。
  const cachedName = cached?.name ? String(cached.name) : ''
  const resolvedByName = await resolveAlbumByName(rawId, cachedName || hints.name || hints.albumName)
  if (resolvedByName) return resolvedByName

  const error = notFoundError(`Album not found for non-numeric id: ${ncmId}`)
  error.nonNcmId = true
  throw error
}

function cachedSongsForAlbum(albumId) {
  const numericId = decodeId(albumId, 'album')
  const encodedId = encodeId('album', numericId)
  return [...cache.songs.values()].filter(song => (
    song.albumId === encodedId || decodeId(song.albumId, 'album') === numericId
  ))
}

async function resolveSongByName(rawId, title, artist = '') {
  const titleKey = normalizeName(title)
  if (!titleKey) return ''

  const songs = await ncm.search(String(title), 10, 0)
  const artistKey = normalizeName(artist)
  const exact = songs.find(song => {
    if (normalizeName(song.name || song.title) !== titleKey) return false
    if (!artistKey) return true
    const artists = song.ar || song.artists || []
    return artists.some(item => normalizeName(item.name) === artistKey)
  })

  if (exact?.id && isNumericId(exact.id)) {
    addSong(exact)
    songAliases.remember(rawId, exact.id)
    logger.info(`Resolved song by exact title [${rawId}] -> ${exact.id} ${exact.name}`)
    return String(exact.id)
  }
  return ''
}

export async function resolveSongReference(rawId, hints = {}) {
  const decoded = decodeId(rawId, 'song')
  if (isNumericId(decoded)) return { ncmId: decoded, numeric: true }

  const aliasId = songAliases.get(rawId)
  if (aliasId && isNumericId(aliasId)) {
    logger.info(`Resolved song alias [${rawId}] -> ${aliasId}`)
    return { ncmId: aliasId, numeric: true }
  }

  const cached = cache.songs.get(rawId) || cache.songs.get(encodeId('song', decoded))
  if (cached) {
    const cachedNumericId = decodeId(cached.id, 'song')
    if (isNumericId(cachedNumericId)) {
      return { ncmId: cachedNumericId, numeric: true, cached }
    }
    return { ncmId: decoded, numeric: false, cached }
  }

  const title = hints.title || hints.name || hints.songName
  const resolvedId = await resolveSongByName(rawId, title, hints.artist || hints.artistName)
  if (resolvedId) return { ncmId: resolvedId, numeric: true }

  const error = notFoundError(`Song not found for external id: ${decoded}`)
  error.externalId = true
  throw error
}

export async function getSong(id, hints = {}) {
  const ref = await resolveSongReference(id, hints)
  if (!ref.numeric) return ref.cached || null

  try {
    const songs = await ncm.songDetail(ref.ncmId)
    const song = songs[0]
    if (song) return addSong(song)
  } catch (err) {
    logger.warn(`Song detail failed [${ref.ncmId}], fallback to cache: ${err.message}`)
  }

  return ref.cached || null
}

export async function getAlbum(id, hints = {}) {
  const rawId = String(id || '')
  let ncmId
  try {
    ncmId = await resolveAlbumId(rawId, hints)
  } catch (err) {
    const cached = cache.albums.get(rawId) || cache.albums.get(encodeId('album', decodeId(rawId, 'album')))
    if (cached) {
      logger.warn(`Album resolve failed, fallback to exact cache [${rawId}] reason=${err.message}`)
      return { ...cached, song: cachedSongsForAlbum(cached.id) }
    }
    // 没有精确缓存或别名时，明确返回 404，不能用“上一张专辑”的列表掩盖。
    if (err?.code === 70) throw err
    throw err
  }

  let data
  try {
    data = await ncm.album(ncmId)
  } catch (err) {
    const cached = cache.albums.get(encodeId('album', ncmId)) || cache.albums.get(rawId)
    if (cached) {
      logger.warn(`Album API failed, fallback to cache [${ncmId}] reason=${err.message}`)
      return { ...cached, song: cachedSongsForAlbum(cached.id) }
    }
    throw err
  }

  if (!data?.album) {
    const cached = cache.albums.get(encodeId('album', ncmId))
    if (cached) return { ...cached, song: cachedSongsForAlbum(cached.id) }
    return null
  }

  const album = addAlbum(data.album)
  const songs = (data.songs || []).map(rawSong => {
    const merged = {
      ...rawSong,
      al: rawSong.al || data.album,
      album: rawSong.album || data.album?.name,
      albumId: rawSong.albumId || data.album?.id,
      ar: rawSong.ar || rawSong.artists || data.album?.artists,
      artists: rawSong.artists || rawSong.ar || data.album?.artists
    }
    return addSong(merged)
  }).filter(Boolean)

  if (!songs.length) {
    const cachedSongs = cachedSongsForAlbum(album.id)
    if (cachedSongs.length) {
      logger.warn(`Album detail returned no songs, using ${cachedSongs.length} cached songs [${ncmId}]`)
      return { ...album, song: cachedSongs }
    }
  }

  return { ...album, song: songs }
}

export async function getArtist(id) {
  const resolvedId = await resolveArtistId(id)
  let data
  try {
    data = await ncm.artist(resolvedId)
  } catch (err) {
    logger.warn(`/artists failed, fallback to /artist/detail [${resolvedId}] reason=${err.message}`)
    try {
      const detail = await ncm.request('/artist/detail', { id: resolvedId })
      data = {
        artist: detail?.data?.artist || detail?.artist,
        hotAlbums: detail?.data?.hotAlbums || detail?.hotAlbums || [],
        hotSongs: detail?.data?.hotSongs || detail?.hotSongs || []
      }
    } catch (detailErr) {
      const cachedArtist = cache.artists.get(encodeId('artist', resolvedId))
      if (cachedArtist) {
        const encodedArtistId = encodeId('artist', resolvedId)
        const albums = [...cache.albums.values()].filter(album => album.artistId === encodedArtistId)
        const songs = [...cache.songs.values()].filter(song => song.artistId === encodedArtistId)
        logger.warn(`Artist upstream failed, fallback to exact cache [${resolvedId}] albums=${albums.length} songs=${songs.length}`)
        return { ...cachedArtist, album: albums, song: songs }
      }
      throw detailErr
    }
  }

  if (!data?.artist) {
    const cachedArtist = cache.artists.get(encodeId('artist', resolvedId))
    if (cachedArtist) {
      const encodedArtistId = encodeId('artist', resolvedId)
      const albums = [...cache.albums.values()].filter(album => album.artistId === encodedArtistId)
      const songs = [...cache.songs.values()].filter(song => song.artistId === encodedArtistId)
      return { ...cachedArtist, album: albums, song: songs }
    }
    return null
  }

  const artist = addArtist(data.artist)

  // MA 的歌手页只读取 getArtist 返回的 album/song；不能只依赖 /artists 内的 hot 列表。
  const [albumsResult, topSongsResult] = await Promise.allSettled([
    ncm.artistAlbums(resolvedId, 100, 0),
    ncm.artistTopSongs(resolvedId)
  ])

  if (albumsResult.status === 'rejected') {
    logger.warn(`Artist albums supplementary request failed [${resolvedId}]: ${albumsResult.reason?.message || albumsResult.reason}`)
  }
  if (topSongsResult.status === 'rejected') {
    logger.warn(`Artist top songs supplementary request failed [${resolvedId}]: ${topSongsResult.reason?.message || topSongsResult.reason}`)
  }

  const albumMap = new Map()
  for (const raw of [
    ...(data.hotAlbums || []),
    ...(albumsResult.status === 'fulfilled' ? albumsResult.value : [])
  ]) {
    const mapped = addAlbum(raw)
    if (mapped) albumMap.set(mapped.id, mapped)
  }

  const songMap = new Map()
  for (const raw of [
    ...(data.hotSongs || []),
    ...(topSongsResult.status === 'fulfilled' ? topSongsResult.value : [])
  ]) {
    const mapped = addSong(raw)
    if (mapped) songMap.set(mapped.id, mapped)
  }

  return {
    ...artist,
    album: [...albumMap.values()],
    song: [...songMap.values()]
  }
}

export async function getArtistInfo(id) {
  const resolvedId = await resolveArtistId(id)
  let artist = null
  let biography = ''

  try {
    const data = await ncm.artist(resolvedId)
    artist = data?.artist || null
    biography = String(artist?.briefDesc || artist?.description || data?.briefDesc || '').trim()
  } catch (err) {
    logger.warn(`getArtistInfo upstream failed [${resolvedId}]: ${err.message}`)
  }

  if (!artist) {
    artist = cache.artists.get(encodeId('artist', resolvedId))
  }
  if (!artist) {
    throw notFoundError(`Artist not found: ${resolvedId}`)
  }

  return {
    id: encodeId('artist', resolvedId),
    name: artist.name || '',
    biography,
    musicBrainzId: artist.musicBrainzId || '',
    lastFmUrl: '',
    smallImageUrl: artist.cover || artist.picUrl || '',
    mediumImageUrl: artist.cover || artist.picUrl || '',
    largeImageUrl: artist.cover || artist.picUrl || '',
    similarArtist: []
  }
}

export async function getAlbumInfo(id, hints = {}) {
  const rawId = String(id || '')
  const resolvedId = await resolveAlbumId(rawId, hints)
  let album = null
  let notes = ''

  try {
    const data = await ncm.album(resolvedId)
    album = data?.album || null
    notes = String(album?.description || album?.briefDesc || '').trim()
  } catch (err) {
    logger.warn(`getAlbumInfo upstream failed [${resolvedId}]: ${err.message}`)
  }

  if (!album) {
    album = cache.albums.get(encodeId('album', resolvedId)) || cache.albums.get(rawId)
  }
  if (!album) {
    throw notFoundError(`Album not found: ${resolvedId}`)
  }

  return {
    id: encodeId('album', resolvedId),
    name: album.name || '',
    notes,
    smallImageUrl: album.cover || album.picUrl || '',
    mediumImageUrl: album.cover || album.picUrl || '',
    largeImageUrl: album.cover || album.picUrl || '',
    coverArt: album.cover || album.picUrl || ''
  }
}

function extractPlaylistTrackIds(playlist = {}) {
  const raw = playlist.trackIds || playlist.trackIdsV2 || playlist.trackIdList || []
  return raw
    .map((item) => {
      if (item === null || item === undefined) return ''
      if (typeof item === 'object') return item.id ?? item.songId ?? item.trackId ?? ''
      return item
    })
    .map((value) => String(value).trim())
    .filter(Boolean)
}

async function fetchPlaylistTracks(playlist, ncmId) {
  const directTracks = Array.isArray(playlist.tracks) ? playlist.tracks : []
  let tracks = directTracks
  let source = 'detail.tracks'

  if (!tracks.length) {
    try {
      tracks = await ncm.playlistTracks(ncmId, Math.max(config.pageSize || 1000, 1000), 0)
      source = 'playlist/track/all'
    } catch (err) {
      logger.warn(`playlist track/all failed [${ncmId}]: ${err.message}`)
      tracks = []
    }
  }

  let songs = tracks.map(addSong).filter(Boolean)
  if (songs.length) {
    logger.info(`playlist tracks [${ncmId}] source=${source} raw=${tracks.length} mapped=${songs.length}`)
    return songs
  }

  // 部分公开歌单详情只给 trackIds，不给完整 tracks；track/all 也可能被接口限制。
  // 此时按 ID 分批补全歌曲详情，并保持歌单顺序。
  const ids = extractPlaylistTrackIds(playlist)
  if (!ids.length) {
    logger.warn(`playlist tracks empty [${ncmId}] detailTracks=${directTracks.length} trackIds=${ids.length}`)
    return []
  }

  const byId = new Map()
  const chunkSize = 100
  for (let i = 0; i < ids.length; i += chunkSize) {
    const chunk = ids.slice(i, i + chunkSize)
    try {
      const details = await ncm.songDetail(chunk)
      for (const song of details || []) {
        const mapped = addSong(song)
        if (mapped?.id) byId.set(String(song.id ?? song.ncmId ?? mapped.id), mapped)
      }
    } catch (err) {
      logger.warn(`playlist song/detail failed [${ncmId}] offset=${i}: ${err.message}`)
    }
  }

  songs = ids
    .map((rawId) => {
      const numericId = String(rawId).replace(/^song_/, '')
      return byId.get(rawId) || byId.get(numericId)
    })
    .filter(Boolean)

  logger.info(`playlist tracks [${ncmId}] source=song/detail ids=${ids.length} mapped=${songs.length}`)
  return songs
}

export async function getPlaylist(id) {
  const ncmId = decodeId(id, 'playlist')
  const data = await ncm.playlistDetail(ncmId)
  const playlist = data?.playlist
  if (!playlist) return null

  const mapped = addPlaylist(playlist)
  const songs = await fetchPlaylistTracks(playlist, ncmId)

  // py-opensonic / Music Assistant 读取的是 playlist.entry；
  // 同时保留 song 兼容旧客户端。
  return { ...mapped, entry: songs, song: songs }
}

export async function getToplist(id) {
  const ncmId = decodeId(id, 'toplist')
  const data = await ncm.playlistDetail(ncmId)
  const playlist = data?.playlist
  if (!playlist) return null

  const mapped = addToplist(playlist)
  const tracks = playlist.tracks || []
  const songs = tracks.map(addSong).filter(Boolean)
  return { ...mapped, entry: songs, song: songs }
}

export async function getSimilarSongs(id, count = 50) {
  const ncmId = decodeId(id, 'song')
  const songs = await ncm.similarSongs(ncmId, count)
  return songs.map(addSong).filter(Boolean)
}

export async function getSimilarArtists(id, count = 50) {
  const ncmId = await resolveArtistId(id)
  const artists = await ncm.similarArtists(ncmId, count)
  return artists.map(addArtist).filter(Boolean)
}

export async function getArtistAlbums(id, limit = 100, offset = 0) {
  const ncmId = await resolveArtistId(id)
  const albums = await ncm.artistAlbums(ncmId, limit, offset)
  return albums.map(addAlbum).filter(Boolean)
}

export async function getArtistTopSongs(id) {
  const ncmId = await resolveArtistId(id)
  const songs = await ncm.artistTopSongs(ncmId)
  return songs.map(addSong).filter(Boolean)
}

// 写操作在公开模式下不提供网易账号能力。
export async function rejectWrite() {
  const error = new Error('Public no-account mode does not support write operations')
  error.code = 70
  throw error
}
