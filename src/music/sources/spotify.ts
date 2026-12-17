import { UserError } from '../../types.js'

export type FetchLike = typeof fetch

export interface SpotifyConfig {
  clientId?: string
  clientSecret?: string
  refreshToken?: string
  /** ISO 3166-1 alpha-2 market code (optional, improves catalog availability). */
  market?: string
}

export interface SpotifyTrackMeta {
  id: string
  title: string
  artists: string[]
  durationMs: number | null
  thumbnail: string | null
  url: string
}

export interface SpotifyCollection {
  name: string
  tracks: SpotifyTrackMeta[]
  total: number
  image: string | null
  url: string
}

/** Error raised by Spotify API calls. `status` is the HTTP status, or null for network/response issues. */
export class SpotifyApiError extends Error {
  readonly status: number | null

  constructor(message: string, status: number | null = null) {
    super(message)
    this.name = 'SpotifyApiError'
    this.status = status
  }
}

const API_BASE = 'https://api.spotify.com/v1'
const TOKEN_URL = 'https://accounts.spotify.com/api/token'
const REQUEST_TIMEOUT_MS = 15_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function asString(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim() : null
}

export function spotifyUrl(type: string, id: string): string {
  return `https://open.spotify.com/${type}/${id}`
}

function pickImage(images: unknown): string | null {
  if (!Array.isArray(images)) return null
  for (const image of images) {
    if (isRecord(image)) {
      const url = asString(image.url)
      if (url && /^https?:\/\//i.test(url)) return url
    }
  }
  return null
}

function artistNames(artists: unknown): string[] {
  if (!Array.isArray(artists)) return []
  const names: string[] = []
  for (const artist of artists) {
    if (isRecord(artist)) {
      const name = asString(artist.name)
      if (name) names.push(name)
    }
  }
  return names
}

/** Converts a Spotify track object into normalized metadata. Returns null for local/unplayable entries. */
export function parseSpotifyTrack(
  value: unknown,
  context?: { artists?: string[]; image?: string | null; albumUrl?: string | null },
): SpotifyTrackMeta | null {
  if (!isRecord(value)) return null
  if (value.is_local === true) return null
  const type = asString(value.type)
  if (type && type !== 'track') return null
  const title = asString(value.name)
  const id = asString(value.id)
  if (!title || !id) return null

  let artists = artistNames(value.artists)
  if (artists.length === 0 && context?.artists?.length) artists = context.artists

  const album = isRecord(value.album) ? value.album : null
  const image = pickImage(album?.images) ?? context?.image ?? null
  const external = isRecord(value.external_urls) ? asString(value.external_urls.spotify) : null
  const durationMs = typeof value.duration_ms === 'number' && Number.isFinite(value.duration_ms) && value.duration_ms > 0
    ? Math.round(value.duration_ms)
    : null

  return {
    id,
    title,
    artists,
    durationMs,
    thumbnail: image,
    url: external ?? spotifyUrl('track', id),
  }
}

function parseCollectionMetadata(raw: unknown, kind: 'album' | 'playlist', id: string): {
  name: string
  image: string | null
  url: string
} {
  if (!isRecord(raw)) throw new SpotifyApiError('Spotify returned an unexpected response.')
  return {
    name: asString(raw.name) ?? (kind === 'album' ? 'Spotify album' : 'Spotify playlist'),
    image: pickImage(raw.images),
    url: spotifyUrl(kind, id),
  }
}

function appendQuery(path: string, params: Record<string, string | number | undefined>): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== '') query.set(key, String(value))
  }
  const qs = query.toString()
  return qs ? `${path}${path.includes('?') ? '&' : '?'}${qs}` : path
}

function networkError(error: unknown): SpotifyApiError {
  if (error instanceof SpotifyApiError) return error
  const name = (error as { name?: string } | null)?.name
  if (name === 'TimeoutError' || name === 'AbortError') {
    return new SpotifyApiError('Spotify took too long to respond. Try again in a moment.')
  }
  return new SpotifyApiError('Could not reach Spotify. Check the bot’s internet connection and try again.')
}

/**
 * Minimal Spotify Web API client using the Client Credentials flow (catalog metadata) and,
 * when a refresh token is supplied, the Authorization Code flow (playlists owned by / shared
 * with that user, per Spotify's current Personal-tier rules).
 */
export class SpotifyClient {
  private readonly clientId: string
  private readonly clientSecret: string
  private refreshToken: string
  readonly market: string | undefined
  private readonly fetchFn: FetchLike
  private cachedToken: { accessToken: string; expiresAt: number; viaUserAuth: boolean } | null = null
  private pendingToken: Promise<string> | null = null

  constructor(config: SpotifyConfig, fetchFn: FetchLike = fetch) {
    this.clientId = config.clientId?.trim() ?? ''
    this.clientSecret = config.clientSecret?.trim() ?? ''
    this.refreshToken = config.refreshToken?.trim() ?? ''
    this.market = config.market?.trim().toUpperCase() || undefined
    this.fetchFn = fetchFn
  }

  /** True when a Client ID and Client Secret are configured. */
  get configured(): boolean {
    return Boolean(this.clientId && this.clientSecret)
  }

  /** True when a user-authorized refresh token is configured alongside app credentials. */
  get hasRefreshToken(): boolean {
    return Boolean(this.configured && this.refreshToken)
  }

  private async requestToken(): Promise<{ accessToken: string; expiresIn: number; viaUserAuth: boolean }> {
    if (!this.configured) {
      throw new SpotifyApiError('Spotify credentials are not configured (SPOTIFY_CLIENT_ID / SPOTIFY_CLIENT_SECRET).')
    }
    const usingUser = Boolean(this.refreshToken)
    const body = new URLSearchParams()
    if (usingUser) {
      body.set('grant_type', 'refresh_token')
      body.set('refresh_token', this.refreshToken)
    } else {
      body.set('grant_type', 'client_credentials')
    }
    const basic = Buffer.from(`${this.clientId}:${this.clientSecret}`).toString('base64')

    let response: Response
    try {
      response = await this.fetchFn(TOKEN_URL, {
        method: 'POST',
        headers: {
          Authorization: `Basic ${basic}`,
          'Content-Type': 'application/x-www-form-urlencoded',
          Accept: 'application/json',
        },
        body: body.toString(),
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      throw networkError(error)
    }

    let data: unknown = null
    try {
      data = await response.json()
    } catch {
      // Handled below as an unexpected response.
    }

    if (!response.ok) {
      const errorCode = isRecord(data) ? asString(data.error) : null
      const description = isRecord(data) ? asString(data.error_description) : null
      if (errorCode === 'invalid_client' || response.status === 400 || response.status === 401) {
        if (errorCode === 'invalid_grant' || (usingUser && description && /refresh token/i.test(description))) {
          throw new SpotifyApiError(
            'Spotify rejected SPOTIFY_REFRESH_TOKEN (invalid_grant). Run "npm run spotify:auth" to generate a new one.',
            response.status,
          )
        }
        throw new SpotifyApiError(
          `Spotify rejected the app credentials (${errorCode ?? `HTTP ${response.status}`}). Check SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET.`,
          response.status,
        )
      }
      throw new SpotifyApiError(
        `Spotify authentication failed (HTTP ${response.status}${description ? `: ${description}` : ''}).`,
        response.status,
      )
    }

    const accessToken = isRecord(data) ? asString(data.access_token) : null
    if (!accessToken) throw new SpotifyApiError('Spotify returned an unexpected token response.', response.status)
    const expiresIn = isRecord(data) && typeof data.expires_in === 'number' && data.expires_in > 0 ? data.expires_in : 3600
    if (isRecord(data)) {
      const rotated = asString(data.refresh_token)
      if (rotated && usingUser) this.refreshToken = rotated
    }
    return { accessToken, expiresIn, viaUserAuth: usingUser }
  }

  private async getAccessToken(forceRefresh = false): Promise<string> {
    if (!forceRefresh && this.cachedToken && this.cachedToken.expiresAt - 60_000 > Date.now()) {
      return this.cachedToken.accessToken
    }
    if (!this.pendingToken) {
      this.pendingToken = this.requestToken()
        .then(({ accessToken, expiresIn, viaUserAuth }) => {
          this.cachedToken = { accessToken, expiresAt: Date.now() + expiresIn * 1000, viaUserAuth }
          return accessToken
        })
        .finally(() => {
          this.pendingToken = null
        })
    }
    return this.pendingToken
  }

  private async apiGet(path: string, retryOnUnauthorized = true): Promise<unknown> {
    let token: string
    try {
      token = await this.getAccessToken(!retryOnUnauthorized)
    } catch (error) {
      throw networkError(error)
    }
    let response: Response
    try {
      response = await this.fetchFn(`${API_BASE}${path}`, {
        headers: { Authorization: `Bearer ${token}`, Accept: 'application/json' },
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      })
    } catch (error) {
      throw networkError(error)
    }
    if (response.status === 401 && retryOnUnauthorized) {
      this.cachedToken = null
      return this.apiGet(path, false)
    }
    let data: unknown = null
    try {
      data = await response.json()
    } catch {
      // Handled below.
    }
    if (response.ok) return data

    if (response.status === 429) {
      const retryAfter = response.headers.get('retry-after')
      throw new SpotifyApiError(
        `Spotify rate limit reached. Try again${retryAfter ? ` in about ${retryAfter} seconds` : ' in a little while'}.`,
        429,
      )
    }
    const detail = isRecord(data)
      ? asString(data.message) ?? (isRecord(data.error) ? asString(data.error.message) : null)
      : null
    if (response.status === 403) {
      throw new SpotifyApiError('Spotify denied access to that item (HTTP 403).', 403)
    }
    if (response.status === 404) {
      throw new SpotifyApiError('Spotify could not find that item (HTTP 404).', 404)
    }
    throw new SpotifyApiError(
      `Spotify request failed (HTTP ${response.status}${detail ? `: ${detail}` : ''}).`,
      response.status,
    )
  }

  /** Fetches metadata for one track. Falls back to the public oEmbed endpoint only via fetchSpotifyOEmbed. */
  async fetchTrack(id: string): Promise<SpotifyTrackMeta> {
    const data = await this.apiGet(appendQuery(`/tracks/${encodeURIComponent(id)}`, { market: this.market }))
    const track = parseSpotifyTrack(data)
    if (!track) throw new SpotifyApiError('Spotify returned an unexpected track response.')
    return track
  }

  /** Fetches an album and up to `maxItems` of its tracks. */
  async fetchAlbum(id: string, maxItems: number): Promise<SpotifyCollection> {
    const limit = Math.max(1, Math.floor(maxItems))
    const albumRaw = await this.apiGet(appendQuery(`/albums/${encodeURIComponent(id)}`, { market: this.market }))
    const meta = parseCollectionMetadata(albumRaw, 'album', id)
    const contextArtists = isRecord(albumRaw) ? artistNames(albumRaw.artists) : []

    const totalRaw = isRecord(albumRaw) && isRecord(albumRaw.tracks) && typeof albumRaw.tracks.total === 'number'
      ? albumRaw.tracks.total
      : null
    let total = totalRaw ?? 0

    const tracks: SpotifyTrackMeta[] = []
    let offset = 0
    for (let page = 0; page < 25 && tracks.length < limit; page += 1) {
      const pageLimit = Math.min(50, limit - tracks.length)
      const data = await this.apiGet(
        appendQuery(`/albums/${encodeURIComponent(id)}/tracks`, { limit: pageLimit, offset, market: this.market }),
      )
      const items = isRecord(data) && Array.isArray(data.items) ? data.items : []
      if (isRecord(data) && typeof data.total === 'number') total = data.total
      if (items.length === 0) break
      for (const item of items) {
        const track = parseSpotifyTrack(item, { artists: contextArtists, image: meta.image })
        if (track) tracks.push(track)
      }
      offset += items.length
      if (total > 0 && offset >= total) break
    }
    return { name: meta.name, image: meta.image, url: meta.url, total: total || tracks.length, tracks: tracks.slice(0, limit) }
  }

  /**
   * Fetches a playlist and up to `maxItems` entries using the current `/playlists/{id}/items` endpoint
   * (with legacy `track` fields accepted). Requires a user-authorised token owned/collaborated by the user
   * under Spotify's Personal-tier rules; otherwise Spotify answers 403 or returns no items.
   */
  async fetchPlaylist(id: string, maxItems: number): Promise<SpotifyCollection> {
    const limit = Math.max(1, Math.floor(maxItems))
    const encoded = encodeURIComponent(id)
    const playlistRaw = await this.apiGet(appendQuery(`/playlists/${encoded}`, { market: this.market }))
    const meta = parseCollectionMetadata(playlistRaw, 'playlist', id)

    let total = 0
    if (isRecord(playlistRaw)) {
      if (isRecord(playlistRaw.items) && typeof playlistRaw.items.total === 'number') total = playlistRaw.items.total
      else if (isRecord(playlistRaw.tracks) && typeof playlistRaw.tracks.total === 'number') total = playlistRaw.tracks.total
    }

    const tracks: SpotifyTrackMeta[] = []
    let offset = 0
    for (let page = 0; page < 25 && tracks.length < limit; page += 1) {
      const pageLimit = Math.min(100, limit - tracks.length)
      const data = await this.apiGet(
        appendQuery(`/playlists/${encoded}/items`, { limit: pageLimit, offset, market: this.market }),
      )
      let items: unknown[] = []
      if (isRecord(data)) {
        if (Array.isArray(data.items)) items = data.items
        else if (isRecord(data.tracks) && Array.isArray(data.tracks.items)) items = data.tracks.items
        if (typeof data.total === 'number') total = data.total
      }
      if (items.length === 0) break
      for (const entry of items) {
        if (!isRecord(entry)) continue
        if (entry.is_local === true) continue
        const item = isRecord(entry.item) ? entry.item : isRecord(entry.track) ? entry.track : null
        const track = parseSpotifyTrack(item)
        if (track) tracks.push(track)
      }
      offset += items.length
      if (total > 0 && offset >= total) break
      if (isRecord(data) && data.next === null && offset >= total) break
    }
    return { name: meta.name, image: meta.image, url: meta.url, total: total || tracks.length, tracks: tracks.slice(0, limit) }
  }
}

export interface SpotifyOEmbed {
  title: string
  thumbnailUrl: string | null
  url: string
}

/**
 * Keyless metadata for a single Spotify track via the public oEmbed endpoint. Only the title and
 * artwork are exposed (no artist or duration), so the resolver searches YouTube with the title.
 */
export async function fetchSpotifyOEmbed(spotifyLink: string, fetchFn: FetchLike = fetch): Promise<SpotifyOEmbed> {
  let response: Response
  try {
    response = await fetchFn(`https://open.spotify.com/oembed?url=${encodeURIComponent(spotifyLink)}`, {
      headers: { Accept: 'application/json' },
      signal: AbortSignal.timeout(10_000),
    })
  } catch {
    throw new UserError('Could not reach Spotify. Check the bot’s internet connection and try again.')
  }
  if (!response.ok) {
    throw new UserError('Spotify couldn’t find that track. It may have been removed or region-locked.')
  }
  let data: unknown = null
  try {
    data = await response.json()
  } catch {
    throw new UserError('Spotify returned an unexpected response.')
  }
  const title = isRecord(data) ? asString(data.title) : null
  if (!title) throw new UserError('Spotify returned an unexpected response.')
  const thumb = isRecord(data) ? asString(data.thumbnail_url) : null
  return { title, thumbnailUrl: thumb && /^https?:\/\//i.test(thumb) ? thumb : null, url: spotifyLink }
}
