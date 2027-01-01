export const ID_PREFIX = {
  song: ['song_'],
  album: ['album_', 'alb_', 'al_'],
  artist: ['artist_', 'ar_'],
  playlist: ['playlist_', 'pl_'],
  toplist: ['toplist_', 'top_']
}

export function encodeId(type, id) {
  const prefix = Array.isArray(ID_PREFIX[type]) ? ID_PREFIX[type][0] : ID_PREFIX[type]
  return `${prefix}${id}`
}

const NUMERIC_SOURCE_PREFIXES = [
  'neteasecloudmusic',
  'netease',
  'ncm',
  'wy',
  '163'
]

export function decodeId(raw, type) {
  if (raw === undefined || raw === null) return null
  let value = String(raw)
  const prefixes = Array.isArray(ID_PREFIX[type]) ? ID_PREFIX[type] : [ID_PREFIX[type]]

  let changed = true
  while (changed) {
    changed = false
    for (const prefix of prefixes) {
      if (prefix && value.startsWith(prefix)) {
        value = value.slice(prefix.length)
        changed = true
      }
    }
  }

  // 兼容 MA 旧缓存中的来源前缀：alb_wy_24337 / song_wy_123 / artist_wy_456。
  // 只有来源前缀后是纯数字时才视为网易云数字 ID；kg/kw 等外部平台 ID 仍走别名映射。
  for (const sourcePrefix of NUMERIC_SOURCE_PREFIXES) {
    const prefix = `${sourcePrefix}_`
    if (value.startsWith(prefix)) {
      const rest = value.slice(prefix.length)
      if (/^\d+$/.test(rest)) return rest
    }
  }

  return value
}

export function artistNames(artists = []) {
  return artists.map(a => a?.name).filter(Boolean).join('、')
}

export function firstArtist(artists = []) {
  return artists.find(a => a?.id) || null
}

function toInt(value, fallback = 0) {
  if (value === undefined || value === null || value === '') return fallback
  if (typeof value === 'number') {
    return Number.isFinite(value) ? Math.trunc(value) : fallback
  }
  if (typeof value === 'boolean') return value ? 1 : 0

  const text = String(value).trim()
  if (!text) return fallback

  // 兼容 "01"、"1.0"、"1/1" 等字符串格式。
  const normalized = text.split('/')[0].trim()
  const num = Number(normalized)
  return Number.isFinite(num) ? Math.trunc(num) : fallback
}

function toYear(value) {
  const year = toInt(value, 0)
  return year > 0 ? year : undefined
}

function normalizeDuration(value) {
  const n = toInt(value, 0)
  if (!n) return 0
  // NCM 标准字段 dt 是毫秒；部分搜索部署的 duration 是秒。
  return n > 100000 ? Math.round(n / 1000) : n
}

function normalizeTime(value) {
  if (!value) return undefined
  if (typeof value === 'number') {
    const ms = value > 1000000000000 ? value : value * 1000
    return new Date(ms).toISOString()
  }
  const date = new Date(value)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

function coverUrlFromAlbum(album = {}) {
  if (album.picUrl || album.img1v1Url || album.coverUrl || album.cover) {
    return album.picUrl || album.img1v1Url || album.coverUrl || album.cover
  }

  // 搜索结果通常只给 picId，没有完整 picUrl。
  if (album.picId) {
    return `https://p3.music.126.net/${album.picId}/${album.picId}.jpg?param=300y300`
  }

  return ''
}

function coverUrlFromEntity(entity = {}) {
  return entity.picUrl ||
    entity.img1v1Url ||
    entity.coverUrl ||
    entity.coverImgUrl ||
    entity.cover ||
    (entity.picId ? `https://p3.music.126.net/${entity.picId}/${entity.picId}.jpg?param=300y300` : '')
}

function normalizeArtistRef(artist = {}) {
  const rawId = artist.id ?? artist.artistId ?? ''
  const name = String(artist.name || artist.artistName || '').trim()

  if (!rawId && !name) return null

  return {
    id: rawId ? encodeId('artist', rawId) : '',
    name: name || 'Unknown Artist'
  }
}

function normalizeArtistList(artists = []) {
  if (!Array.isArray(artists)) return []
  return artists.map(normalizeArtistRef).filter(Boolean)
}

export function songToSubsonic(song = {}, extra = {}) {
  const album = song.al || song.album || {}
  const artists = song.ar || song.artists || []
  const albumArtistsRaw = song.albumArtists || album.artists || album.ar || artists
  const firstArtist = artists.find(a => a?.id) || artists[0] || null
  const albumId = album.id || song.albumId
  const artistId = firstArtist?.id || song.artistId
  const coverId = albumId ? encodeId('album', albumId) : ''
  const directCover = coverUrlFromAlbum(album)
  const normalizedArtists = normalizeArtistList(artists)
  const normalizedAlbumArtists = normalizeArtistList(albumArtistsRaw)

  return {
    id: encodeId('song', song.id),
    isDir: false,
    title: song.name || song.title || 'Unknown',
    artist: artistNames(artists),
    album: album.name || song.albumName || '',
    albumId: albumId ? encodeId('album', albumId) : '',
    artistId: artistId ? encodeId('artist', artistId) : '',
    coverArt: coverId,
    coverUrl: directCover,
    duration: normalizeDuration(song.dt ?? song.duration ?? song.durationMs),
    track: toInt(song.no ?? song.track, 0),
    discNumber: toInt(song.disc ?? song.discNumber, 1),
    year: toYear(album.publishTime || song.year),
    genre: song.genre || '',
    suffix: song.type || song.suffix || 'mp3',
    contentType: song.type ? `audio/${song.type}` : 'audio/mpeg',
    size: toInt(song.size, 0),
    starred: Boolean(song.starred),
    created: normalizeTime(song.createTime),
    artists: normalizedArtists,
    albumArtists: normalizedAlbumArtists.length ? normalizedAlbumArtists : normalizedArtists
  }
}

export function albumToSubsonic(album = {}, extra = {}) {
  const artists = album.artists || album.ar || []
  const firstArtist = artists.find(a => a?.id) || artists[0] || null
  const coverUrl = coverUrlFromAlbum(album)
  const normalizedArtists = normalizeArtistList(artists)

  return {
    id: encodeId('album', album.id),
    isDir: true,
    name: album.name || 'Unknown Album',
    artist: artistNames(artists),
    artistId: firstArtist?.id ? encodeId('artist', firstArtist.id) : '',
    coverArt: encodeId('album', album.id),
    coverUrl,
    songCount: toInt(album.size ?? album.songCount ?? album.trackCount, 0),
    duration: normalizeDuration(album.duration),
    year: toYear(album.publishTime || album.year),
    genre: album.genre || '',
    starred: Boolean(album.starred),
    // py-opensonic 的 AlbumID3 将 created 声明为必填字符串；缺失会导致整个专辑列表解析失败。
    created: normalizeTime(album.publishTime || album.createTime) || new Date(0).toISOString(),
    artists: normalizedArtists
  }
}

export function artistToSubsonic(artist = {}, extra = {}) {
  const coverUrl = coverUrlFromEntity(artist)
  return {
    id: encodeId('artist', artist.id),
    name: artist.name || 'Unknown Artist',
    coverArt: artist.id ? encodeId('artist', artist.id) : '',
    coverUrl,
    albumCount: toInt(artist.albumSize ?? artist.albumCount, 0),
    starred: Boolean(artist.starred)
  }
}

export function playlistToSubsonic(playlist = {}, extra = {}) {
  const coverUrl = coverUrlFromEntity(playlist)
  return {
    id: encodeId('playlist', playlist.id),
    name: playlist.name || 'Unknown Playlist',
    comment: playlist.description || '',
    owner: playlist.creator?.nickname || '',
    public: playlist.privacy === 0 || playlist.privacy === undefined,
    songCount: toInt(playlist.trackCount ?? playlist.songCount, 0),
    duration: normalizeDuration(playlist.duration),
    coverArt: playlist.coverImgId ? encodeId('album', playlist.coverImgId) : '',
    coverUrl,
    created: normalizeTime(playlist.createTime),
    changed: normalizeTime(playlist.updateTime),
    starred: Boolean(playlist.starred)
  }
}

export function toplistToSubsonic(toplist = {}) {
  return {
    id: encodeId('toplist', toplist.id),
    name: toplist.name || 'Unknown Toplist',
    comment: toplist.description || '',
    coverArt: toplist.id ? encodeId('toplist', toplist.id) : '',
    coverUrl: coverUrlFromEntity(toplist),
    songCount: toInt(toplist.trackCount ?? toplist.songCount, 0),
    duration: normalizeDuration(toplist.updateFrequency || toplist.duration),
    created: normalizeTime(toplist.createTime),
    changed: normalizeTime(toplist.updateTime),
    starred: Boolean(toplist.starred)
  }
}
