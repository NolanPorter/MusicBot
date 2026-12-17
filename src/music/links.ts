import { UserError } from '../types.js'

export type YouTubeParsed =
  | { kind: 'youtube_video'; url: string; videoId: string }
  | { kind: 'youtube_playlist'; url: string; playlistId: string }

export type SpotifyResourceType = 'track' | 'album' | 'playlist' | 'artist' | 'episode' | 'show'

export type ParsedInput =
  | YouTubeParsed
  | { kind: 'spotify'; url: string; resourceType: SpotifyResourceType; id: string }
  | { kind: 'search'; query: string }
  | { kind: 'unsupported'; url: string }

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/
const PLAYLIST_ID = /^[A-Za-z0-9_-]{10,}$/
const SPOTIFY_ID = /^[A-Za-z0-9]{22}$/
const SPOTIFY_TYPES = new Set<SpotifyResourceType>(['track', 'album', 'playlist', 'artist', 'episode', 'show'])

const YOUTUBE_HOSTS = new Set([
  'youtube.com',
  'www.youtube.com',
  'm.youtube.com',
  'music.youtube.com',
  'youtube-nocookie.com',
  'www.youtube-nocookie.com',
  'youtu.be',
  'www.youtu.be',
])

function parseUrl(input: string): URL | null {
  const trimmed = input.trim()
  // Tolerate scheme-less links like "youtube.com/watch?v=..." or "open.spotify.com/track/...".
  const withScheme = /^(?:www\.|m\.|music\.)?(?:youtube\.com|youtu\.be)\//i.test(trimmed) ||
    /^(?:open|play)\.spotify\.com\//i.test(trimmed)
    ? `https://${trimmed}`
    : trimmed
  try {
    const url = new URL(withScheme)
    if (url.protocol !== 'http:' && url.protocol !== 'https:') return null
    return url
  } catch {
    return null
  }
}

function hostOf(url: URL): string {
  return url.hostname.toLowerCase()
}

/** Parses YouTube video/playlist links (youtube.com, music.youtube.com, youtu.be, /shorts, /live, /embed). */
export function parseYouTubeUrl(input: string): YouTubeParsed | null {
  const url = parseUrl(input)
  if (!url) return null
  const host = hostOf(url)
  if (!YOUTUBE_HOSTS.has(host)) return null
  const segments = url.pathname.split('/').filter(Boolean)
  const list = url.searchParams.get('list')
  const playlistId = list && PLAYLIST_ID.test(list) ? list : null
  const playlist = (): YouTubeParsed | null =>
    playlistId ? { kind: 'youtube_playlist', url: `https://www.youtube.com/playlist?list=${playlistId}`, playlistId } : null

  if (host === 'youtu.be' || host === 'www.youtu.be') {
    const id = segments[0]
    if (id && VIDEO_ID.test(id)) {
      return { kind: 'youtube_video', url: `https://www.youtube.com/watch?v=${id}`, videoId: id }
    }
    return null
  }

  // A watch link with a video id always plays that video. YouTube adds list=RD... (mixes/radio)
  // to many copied song links, and those playlist URLs are unviewable to yt-dlp.
  if (url.pathname === '/watch' || url.pathname === '/watch/') {
    const id = url.searchParams.get('v')
    if (id && VIDEO_ID.test(id)) {
      return { kind: 'youtube_video', url: `https://www.youtube.com/watch?v=${id}`, videoId: id }
    }
    return playlist()
  }

  // /shorts/ID, /live/ID, /embed/ID, /v/ID
  const prefix = segments[0]
  const id = segments[1]
  if ((prefix === 'shorts' || prefix === 'live' || prefix === 'embed' || prefix === 'v') && id && VIDEO_ID.test(id)) {
    return { kind: 'youtube_video', url: `https://www.youtube.com/watch?v=${id}`, videoId: id }
  }

  // Explicit playlist links (and any other YouTube link that only carries a playlist id).
  return playlist()
}

/** Parses open.spotify.com URLs, intl/embed variants, and spotify:type:id URIs. */
export function parseSpotifyUrl(input: string): Extract<ParsedInput, { kind: 'spotify' }> | null {
  const trimmed = input.trim()

  const uriMatch = /^spotify:(track|album|playlist|artist|episode|show):([A-Za-z0-9]{22})$/i.exec(trimmed)
  if (uriMatch) {
    const resourceType = uriMatch[1]!.toLowerCase() as SpotifyResourceType
    const id = uriMatch[2]!
    return { kind: 'spotify', url: `https://open.spotify.com/${resourceType}/${id}`, resourceType, id }
  }

  const url = parseUrl(trimmed)
  if (!url) return null
  const host = hostOf(url)
  if (host !== 'open.spotify.com' && host !== 'play.spotify.com') return null

  const segments = url.pathname.split('/').filter(Boolean)
  // Skip optional locale ("intl-de") and "embed" prefixes.
  let index = 0
  while (index < segments.length) {
    const segment = segments[index]!.toLowerCase()
    if (segment === 'embed' || segment.startsWith('intl-')) {
      index += 1
      continue
    }
    break
  }
  const type = segments[index]?.toLowerCase()
  const id = segments[index + 1]
  if (!type || !SPOTIFY_TYPES.has(type as SpotifyResourceType)) return null
  if (!id || !SPOTIFY_ID.test(id)) return null
  const resourceType = type as SpotifyResourceType
  return { kind: 'spotify', url: `https://open.spotify.com/${resourceType}/${id}`, resourceType, id }
}

/**
 * Classifies user input as a YouTube link, Spotify link, free-text search, or unsupported URL.
 * Never throws; empty input yields a search for an empty query, which the resolver rejects.
 */
export function classifyInput(input: string): ParsedInput {
  const trimmed = input.trim()
  const spotify = parseSpotifyUrl(trimmed)
  if (spotify) return spotify
  const youtube = parseYouTubeUrl(trimmed)
  if (youtube) return youtube

  const looksLikeUrl =
    /^[a-z][a-z0-9+.-]*:\/\//i.test(trimmed) ||
    (!/\s/.test(trimmed) && /^(?:www\.)?[a-z0-9-]+(?:\.[a-z0-9-]+)+(?:[/:?#]|$)/i.test(trimmed))
  if (looksLikeUrl) {
    return { kind: 'unsupported', url: trimmed }
  }
  return { kind: 'search', query: trimmed }
}

/** Throws a friendly UserError for empty input or unsupported links. */
export function describeUnsupported(parsed: ParsedInput): string {
  if (parsed.kind === 'unsupported') {
    return 'Unsupported link. Paste a YouTube video/playlist link, a Spotify track/album/playlist link, or type a search query.'
  }
  throw new UserError('Unsupported input.')
}
