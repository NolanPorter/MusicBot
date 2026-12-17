import { describe, expect, it } from 'vitest'
import {
  fetchSpotifyOEmbed,
  parseSpotifyTrack,
  SpotifyApiError,
  SpotifyClient,
  spotifyUrl,
  type FetchLike,
} from '../src/music/sources/spotify.js'
import { UserError } from '../src/types.js'

const TOKEN_URL = 'https://accounts.spotify.com/api/token'
const API = 'https://api.spotify.com/v1'
const TRACK_ID = '4cOdK2wGLETKBW3PvgPWqT'
const ALBUM_ID = '1DFixLWuPkv3KT3TnV35m3'
const PLAYLIST_ID = '37i9dQZF1DXcBWIGoYBM5M'
const COVER = 'https://i.scdn.co/image/cover'

interface RecordedRequest {
  url: string
  method: string
  headers: Record<string, string>
  body: string | undefined
}

function jsonResponse(body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response {
  return new Response(JSON.stringify(body), {
    status: init.status ?? 200,
    headers: { 'content-type': 'application/json', ...init.headers },
  })
}

function makeFetch(handler: (request: RecordedRequest) => Response | Promise<Response>): {
  fetchFn: FetchLike
  requests: RecordedRequest[]
} {
  const requests: RecordedRequest[] = []
  const fetchFn: FetchLike = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url
    const headers = Object.fromEntries(new Headers(init?.headers).entries())
    const body = typeof init?.body === 'string' ? init.body : undefined
    const request: RecordedRequest = { url, method: (init?.method ?? 'GET').toUpperCase(), headers, body }
    requests.push(request)
    return handler(request)
  }
  return { fetchFn, requests }
}

function rawTrack(id = TRACK_ID, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id,
    type: 'track',
    name: 'Never Gonna Give You Up',
    artists: [{ name: 'Rick Astley' }],
    album: { name: 'Whenever You Need Somebody', images: [{ url: COVER, height: 640, width: 640 }] },
    duration_ms: 213_573,
    external_urls: { spotify: `https://open.spotify.com/track/${id}` },
    is_local: false,
    ...extra,
  }
}

const tokenBody = { access_token: 'tok-1', token_type: 'Bearer', expires_in: 3600 }

describe('parseSpotifyTrack', () => {
  it('normalizes a full track object', () => {
    expect(parseSpotifyTrack(rawTrack())).toEqual({
      id: TRACK_ID,
      title: 'Never Gonna Give You Up',
      artists: ['Rick Astley'],
      durationMs: 213_573,
      thumbnail: COVER,
      url: `https://open.spotify.com/track/${TRACK_ID}`,
    })
  })

  it('rejects local files, other types, and malformed objects', () => {
    expect(parseSpotifyTrack(rawTrack(TRACK_ID, { is_local: true }))).toBeNull()
    expect(parseSpotifyTrack(rawTrack(TRACK_ID, { type: 'episode' }))).toBeNull()
    expect(parseSpotifyTrack({ id: TRACK_ID })).toBeNull()
    expect(parseSpotifyTrack({ name: 'No id' })).toBeNull()
    expect(parseSpotifyTrack(null)).toBeNull()
  })

  it('uses context artists and image when missing and falls back to constructed URLs', () => {
    const track = parseSpotifyTrack(
      { id: TRACK_ID, name: 'Track', artists: [], duration_ms: 'oops' },
      { artists: ['Album Artist'], image: 'https://img/album.jpg' },
    )
    expect(track).toEqual({
      id: TRACK_ID,
      title: 'Track',
      artists: ['Album Artist'],
      durationMs: null,
      thumbnail: 'https://img/album.jpg',
      url: `https://open.spotify.com/track/${TRACK_ID}`,
    })
  })

  it('prefers the track album image over the context image', () => {
    const track = parseSpotifyTrack(rawTrack(), { image: 'https://img/other.jpg' })
    expect(track?.thumbnail).toBe(COVER)
  })

  it('rounds duration_ms and ignores non-positive values', () => {
    expect(parseSpotifyTrack(rawTrack(TRACK_ID, { duration_ms: 1234.6 }))?.durationMs).toBe(1235)
    expect(parseSpotifyTrack(rawTrack(TRACK_ID, { duration_ms: 0 }))?.durationMs).toBeNull()
    expect(parseSpotifyTrack(rawTrack(TRACK_ID, { duration_ms: -10 }))?.durationMs).toBeNull()
  })
})

describe('spotifyUrl', () => {
  it('builds open.spotify.com links', () => {
    expect(spotifyUrl('track', TRACK_ID)).toBe(`https://open.spotify.com/track/${TRACK_ID}`)
  })
})

describe('SpotifyClient token handling', () => {
  it('uses Client Credentials and caches the access token', async () => {
    const { fetchFn, requests } = makeFetch((request) => {
      if (request.url === TOKEN_URL) return jsonResponse(tokenBody)
      return jsonResponse(rawTrack())
    })
    const client = new SpotifyClient(
      { clientId: ' app-id ', clientSecret: ' app-secret ', market: 'us' },
      fetchFn,
    )
    expect(client.configured).toBe(true)
    expect(client.hasRefreshToken).toBe(false)
    expect(client.market).toBe('US')

    const first = await client.fetchTrack(TRACK_ID)
    const second = await client.fetchTrack(TRACK_ID)
    expect(first.title).toBe('Never Gonna Give You Up')
    expect(second.artists).toEqual(['Rick Astley'])

    expect(requests.filter((request) => request.url === TOKEN_URL)).toHaveLength(1)
    const tokenRequest = requests[0]!
    expect(tokenRequest.method).toBe('POST')
    expect(tokenRequest.body).toBe('grant_type=client_credentials')
    expect(tokenRequest.headers.authorization).toBe(
      `Basic ${Buffer.from('app-id:app-secret').toString('base64')}`,
    )
    expect(tokenRequest.headers['content-type']).toBe('application/x-www-form-urlencoded')

    const apiRequests = requests.filter((request) => request.url !== TOKEN_URL)
    expect(apiRequests).toHaveLength(2)
    expect(apiRequests[0]!.url).toBe(`${API}/tracks/${TRACK_ID}?market=US`)
    expect(apiRequests[0]!.headers.authorization).toBe('Bearer tok-1')
  })

  it('shares one in-flight token request between concurrent calls', async () => {
    let releaseToken!: () => void
    const tokenGate = new Promise<void>((resolve) => {
      releaseToken = resolve
    })
    const { fetchFn, requests } = makeFetch(async (request) => {
      if (request.url === TOKEN_URL) {
        await tokenGate
        return jsonResponse(tokenBody)
      }
      return jsonResponse(rawTrack())
    })
    const client = new SpotifyClient({ clientId: 'id', clientSecret: 'secret' }, fetchFn)
    const pending = Promise.all([client.fetchTrack(TRACK_ID), client.fetchTrack(TRACK_ID)])
    await Promise.resolve()
    releaseToken()
    await pending
    expect(requests.filter((request) => request.url === TOKEN_URL)).toHaveLength(1)
    expect(requests.filter((request) => request.url.startsWith(API))).toHaveLength(2)
  })

  it('uses the refresh token flow and remembers a rotated refresh token', async () => {
    let tokenCalls = 0
    const { fetchFn, requests } = makeFetch((request) => {
      if (request.url === TOKEN_URL) {
        tokenCalls += 1
        if (tokenCalls === 1) {
          return jsonResponse({ access_token: 'user-tok-1', refresh_token: 'ref-2', expires_in: 3600 })
        }
        return jsonResponse({ access_token: 'user-tok-2', expires_in: 3600 })
      }
      // First catalog call is rejected to exercise the 401 refresh-and-retry path.
      if (tokenCalls === 1) return jsonResponse({ error: { message: 'The access token expired' } }, { status: 401 })
      return jsonResponse(rawTrack())
    })
    const client = new SpotifyClient(
      { clientId: 'id', clientSecret: 'secret', refreshToken: 'ref-1' },
      fetchFn,
    )
    expect(client.hasRefreshToken).toBe(true)

    const track = await client.fetchTrack(TRACK_ID)
    expect(track.id).toBe(TRACK_ID)

    const tokenRequests = requests.filter((request) => request.url === TOKEN_URL)
    expect(tokenRequests).toHaveLength(2)
    expect(tokenRequests[0]!.body).toBe('grant_type=refresh_token&refresh_token=ref-1')
    expect(tokenRequests[1]!.body).toBe('grant_type=refresh_token&refresh_token=ref-2')
    const catalogRequests = requests.filter((request) => request.url.startsWith(API))
    expect(catalogRequests).toHaveLength(2)
    expect(catalogRequests[0]!.headers.authorization).toBe('Bearer user-tok-1')
    expect(catalogRequests[1]!.headers.authorization).toBe('Bearer user-tok-2')
  })

  it('reports an invalid refresh token with recovery instructions', async () => {
    const { fetchFn } = makeFetch(() =>
      jsonResponse({ error: 'invalid_grant', error_description: 'Refresh token revoked' }, { status: 400 }),
    )
    const client = new SpotifyClient({ clientId: 'id', clientSecret: 'secret', refreshToken: 'bad' }, fetchFn)
    const error = await client.fetchTrack(TRACK_ID).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SpotifyApiError)
    expect((error as SpotifyApiError).status).toBe(400)
    expect((error as Error).message).toContain('SPOTIFY_REFRESH_TOKEN')
    expect((error as Error).message).toContain('spotify:auth')
  })

  it('reports bad app credentials clearly', async () => {
    const { fetchFn } = makeFetch(() =>
      jsonResponse({ error: 'invalid_client', error_description: 'Invalid client' }, { status: 400 }),
    )
    const client = new SpotifyClient({ clientId: 'bad', clientSecret: 'bad' }, fetchFn)
    const error = await client.fetchTrack(TRACK_ID).catch((caught: unknown) => caught)
    expect((error as Error).message).toContain('SPOTIFY_CLIENT_ID')
    expect((error as Error).message).toContain('SPOTIFY_CLIENT_SECRET')
  })

  it('fails fast when API credentials are not configured', async () => {
    const { fetchFn, requests } = makeFetch(() => jsonResponse({}))
    const client = new SpotifyClient({}, fetchFn)
    expect(client.configured).toBe(false)
    await expect(client.fetchTrack(TRACK_ID)).rejects.toThrow(/credentials are not configured/i)
    expect(requests).toHaveLength(0)
  })

  it('surfaces non-JSON token failures as SpotifyApiError', async () => {
    const { fetchFn } = makeFetch(() => new Response('<html>bad gateway</html>', { status: 502 }))
    const client = new SpotifyClient({ clientId: 'id', clientSecret: 'secret' }, fetchFn)
    const error = await client.fetchTrack(TRACK_ID).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SpotifyApiError)
    expect((error as SpotifyApiError).status).toBe(502)
    expect((error as Error).message).toMatch(/HTTP 502/)
  })

  it('maps network errors and timeouts during token requests', async () => {
    const networkFetch: FetchLike = async () => {
      throw new TypeError('fetch failed')
    }
    const networkClient = new SpotifyClient({ clientId: 'id', clientSecret: 'secret' }, networkFetch)
    await expect(networkClient.fetchTrack(TRACK_ID)).rejects.toThrow(/Could not reach Spotify/)

    const timeoutFetch: FetchLike = async () => {
      const error = new Error('timed out')
      error.name = 'TimeoutError'
      throw error
    }
    const timeoutClient = new SpotifyClient({ clientId: 'id', clientSecret: 'secret' }, timeoutFetch)
    await expect(timeoutClient.fetchTrack(TRACK_ID)).rejects.toThrow(/took too long/)
  })
})

describe('SpotifyClient catalog errors', () => {
  async function failCatalog(response: Response): Promise<SpotifyApiError> {
    const { fetchFn } = makeFetch((request) => (request.url === TOKEN_URL ? jsonResponse(tokenBody) : response))
    const client = new SpotifyClient({ clientId: 'id', clientSecret: 'secret' }, fetchFn)
    const error = await client.fetchTrack(TRACK_ID).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SpotifyApiError)
    return error as SpotifyApiError
  }

  it('explains rate limits with and without Retry-After', async () => {
    const withHeader = await failCatalog(jsonResponse({}, { status: 429, headers: { 'retry-after': '30' } }))
    expect(withHeader.status).toBe(429)
    expect(withHeader.message).toContain('in about 30 seconds')

    const withoutHeader = await failCatalog(jsonResponse({}, { status: 429 }))
    expect(withoutHeader.message).toContain('in a little while')
  })

  it('maps 403, 404, and other HTTP failures', async () => {
    const forbidden = await failCatalog(jsonResponse({ error: { message: 'Forbidden' } }, { status: 403 }))
    expect(forbidden.status).toBe(403)
    expect(forbidden.message).toMatch(/denied access/i)

    const missing = await failCatalog(jsonResponse({ error: { message: 'Not found' } }, { status: 404 }))
    expect(missing.status).toBe(404)
    expect(missing.message).toMatch(/could not find/i)

    const badRequest = await failCatalog(jsonResponse({ error: { message: 'Invalid market' } }, { status: 400 }))
    expect(badRequest.status).toBe(400)
    expect(badRequest.message).toContain('HTTP 400')
    expect(badRequest.message).toContain('Invalid market')

    const serverError = await failCatalog(jsonResponse({ message: 'Server exploded' }, { status: 500 }))
    expect(serverError.message).toContain('HTTP 500')
    expect(serverError.message).toContain('Server exploded')
  })

  it('gives up after the 401 retry budget is exhausted', async () => {
    const { fetchFn, requests } = makeFetch((request) => {
      if (request.url === TOKEN_URL) return jsonResponse(tokenBody)
      return jsonResponse({ error: { message: 'Still unauthorized' } }, { status: 401 })
    })
    const client = new SpotifyClient({ clientId: 'id', clientSecret: 'secret' }, fetchFn)
    const error = await client.fetchTrack(TRACK_ID).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(SpotifyApiError)
    expect((error as SpotifyApiError).status).toBe(401)
    expect(requests.filter((request) => request.url.startsWith(API))).toHaveLength(2)
    expect(requests.filter((request) => request.url === TOKEN_URL)).toHaveLength(2)
  })

  it('rejects unusable track payloads', async () => {
    const { fetchFn } = makeFetch((request) =>
      request.url === TOKEN_URL ? jsonResponse(tokenBody) : jsonResponse({ id: TRACK_ID, name: '' }),
    )
    const client = new SpotifyClient({ clientId: 'id', clientSecret: 'secret' }, fetchFn)
    await expect(client.fetchTrack(TRACK_ID)).rejects.toThrow(/unexpected track response/i)
  })

  it('maps network failures on catalog requests', async () => {
    const { fetchFn } = makeFetch((request) => {
      if (request.url === TOKEN_URL) return jsonResponse(tokenBody)
      throw new TypeError('fetch failed')
    })
    const client = new SpotifyClient({ clientId: 'id', clientSecret: 'secret' }, fetchFn)
    await expect(client.fetchTrack(TRACK_ID)).rejects.toThrow(/Could not reach Spotify/)
  })
})

describe('SpotifyClient.fetchAlbum', () => {
  const album = {
    name: 'Whenever You Need Somebody',
    images: [{ url: 'https://img/album.jpg' }],
    artists: [{ name: 'Rick Astley' }],
    tracks: { total: 3 },
  }

  it('fetches album metadata and tracks with album context', async () => {
    const { fetchFn, requests } = makeFetch((request) => {
      if (request.url === TOKEN_URL) return jsonResponse(tokenBody)
      if (request.url.includes('/tracks?')) {
        return jsonResponse({
          items: [
            rawTrack('aaaaaaaaaaaaaaaaaaaaaa', {
              name: 'Track One',
              artists: [],
              album: undefined,
              duration_ms: 200_000,
            }),
            rawTrack('bbbbbbbbbbbbbbbbbbbbbb', { is_local: true, name: 'Local File' }),
            rawTrack('cccccccccccccccccccccc', {
              name: 'Track Two',
              artists: [{ name: 'Guest' }],
              album: undefined,
            }),
          ],
          total: 3,
          next: null,
        })
      }
      return jsonResponse(album)
    })
    const client = new SpotifyClient({ clientId: 'id', clientSecret: 'secret', market: 'GB' }, fetchFn)
    const result = await client.fetchAlbum(ALBUM_ID, 10)

    expect(result.name).toBe('Whenever You Need Somebody')
    expect(result.image).toBe('https://img/album.jpg')
    expect(result.url).toBe(`https://open.spotify.com/album/${ALBUM_ID}`)
    expect(result.total).toBe(3)
    expect(result.tracks.map((track) => track.title)).toEqual(['Track One', 'Track Two'])
    expect(result.tracks[0]).toMatchObject({ artists: ['Rick Astley'], thumbnail: 'https://img/album.jpg', durationMs: 200_000 })
    expect(result.tracks[1]!.artists).toEqual(['Guest'])

    expect(requests[1]!.url).toBe(`${API}/albums/${ALBUM_ID}?market=GB`)
    expect(requests[2]!.url).toBe(`${API}/albums/${ALBUM_ID}/tracks?limit=10&offset=0&market=GB`)
  })

  it('paginates album tracks until the limit or total is reached', async () => {
    const pages = [
      { items: [rawTrack('aaaaaaaaaaaaaaaaaaaaaa'), rawTrack('bbbbbbbbbbbbbbbbbbbbbb')], total: 3, next: 'page2' },
      { items: [rawTrack('cccccccccccccccccccccc')], total: 3, next: null },
    ]
    let page = 0
    const { fetchFn, requests } = makeFetch((request) => {
      if (request.url === TOKEN_URL) return jsonResponse(tokenBody)
      if (request.url.includes('/tracks?')) {
        const body = pages[page] ?? { items: [], total: 3, next: null }
        page += 1
        return jsonResponse(body)
      }
      return jsonResponse(album)
    })
    const client = new SpotifyClient({ clientId: 'id', clientSecret: 'secret' }, fetchFn)
    const result = await client.fetchAlbum(ALBUM_ID, 10)
    expect(result.tracks).toHaveLength(3)
    const trackRequests = requests.filter((request) => request.url.includes('/tracks?'))
    expect(trackRequests.map((request) => new URL(request.url).searchParams.get('offset'))).toEqual(['0', '2'])
    expect(new URL(trackRequests[1]!.url).searchParams.get('limit')).toBe('8')
  })

  it('stops paging when a page comes back empty and slices oversized pages to the limit', async () => {
    const { fetchFn } = makeFetch((request) => {
      if (request.url === TOKEN_URL) return jsonResponse(tokenBody)
      if (request.url.includes('/tracks?')) {
        const offset = new URL(request.url).searchParams.get('offset')
        if (offset === '0') {
          return jsonResponse({
            items: Array.from({ length: 5 }, (_, index) =>
              rawTrack(String(index).padEnd(22, 'x'), { name: `Song ${index}` }),
            ),
            total: 99,
          })
        }
        return jsonResponse({ items: [], total: 99 })
      }
      return jsonResponse(album)
    })
    const client = new SpotifyClient({ clientId: 'id', clientSecret: 'secret' }, fetchFn)
    const limited = await client.fetchAlbum(ALBUM_ID, 3)
    expect(limited.tracks.map((track) => track.title)).toEqual(['Song 0', 'Song 1', 'Song 2'])
    expect(limited.total).toBe(99)

    const empty = await client.fetchAlbum(ALBUM_ID, 5)
    expect(empty.tracks).toHaveLength(5)
  })

  it('handles an album with no track listing metadata', async () => {
    const { fetchFn } = makeFetch((request) => {
      if (request.url === TOKEN_URL) return jsonResponse(tokenBody)
      if (request.url.includes('/tracks?')) return jsonResponse({ items: [], total: 0 })
      return jsonResponse({ name: 'Bare Album' })
    })
    const client = new SpotifyClient({ clientId: 'id', clientSecret: 'secret' }, fetchFn)
    const result = await client.fetchAlbum(ALBUM_ID, 10)
    expect(result).toEqual({
      name: 'Bare Album',
      image: null,
      url: `https://open.spotify.com/album/${ALBUM_ID}`,
      total: 0,
      tracks: [],
    })
  })
})

describe('SpotifyClient.fetchPlaylist', () => {
  it('uses /playlists/{id}/items and reads the new items[].item shape plus legacy track entries', async () => {
    const { fetchFn, requests } = makeFetch((request) => {
      if (request.url === TOKEN_URL) return jsonResponse(tokenBody)
      if (request.url.includes('/items?')) {
        return jsonResponse({
          items: [
            { item: rawTrack('aaaaaaaaaaaaaaaaaaaaaa', { name: 'New Shape' }) },
            { item: null },
            { item: rawTrack('local', { is_local: true }) },
            { track: rawTrack('cccccccccccccccccccccc', { name: 'Legacy Entry' }) },
          ],
          total: 4,
          next: null,
        })
      }
      return jsonResponse({
        name: 'Road Trip',
        images: [{ url: 'https://img/playlist.jpg' }],
        items: { total: 4 },
      })
    })
    const client = new SpotifyClient({ clientId: 'id', clientSecret: 'secret' }, fetchFn)
    const result = await client.fetchPlaylist(PLAYLIST_ID, 25)

    expect(result.name).toBe('Road Trip')
    expect(result.image).toBe('https://img/playlist.jpg')
    expect(result.url).toBe(`https://open.spotify.com/playlist/${PLAYLIST_ID}`)
    expect(result.total).toBe(4)
    expect(result.tracks.map((track) => track.title)).toEqual(['New Shape', 'Legacy Entry'])

    expect(requests[1]!.url).toBe(`${API}/playlists/${PLAYLIST_ID}`)
    expect(requests[2]!.url).toBe(`${API}/playlists/${PLAYLIST_ID}/items?limit=25&offset=0`)
    expect(requests.some((request) => request.url.includes('/playlists/') && request.url.includes('/tracks'))).toBe(false)
  })

  it('accepts legacy playlist metadata and nested tracks.items responses', async () => {
    const { fetchFn } = makeFetch((request) => {
      if (request.url === TOKEN_URL) return jsonResponse(tokenBody)
      if (request.url.includes('/items?')) {
        return jsonResponse({
          tracks: {
            items: [{ track: rawTrack('aaaaaaaaaaaaaaaaaaaaaa', { name: 'Old Shape' }) }],
            total: 1,
            next: null,
          },
          total: 1,
        })
      }
      return jsonResponse({ name: 'Legacy Playlist', tracks: { total: 1 } })
    })
    const client = new SpotifyClient({ clientId: 'id', clientSecret: 'secret' }, fetchFn)
    const result = await client.fetchPlaylist(PLAYLIST_ID, 10)
    expect(result.name).toBe('Legacy Playlist')
    expect(result.total).toBe(1)
    expect(result.tracks.map((track) => track.title)).toEqual(['Old Shape'])
  })

  it('returns an empty collection when Spotify exposes no items', async () => {
    const { fetchFn } = makeFetch((request) => {
      if (request.url === TOKEN_URL) return jsonResponse(tokenBody)
      if (request.url.includes('/items?')) return jsonResponse({ items: [], total: 0, next: null })
      return jsonResponse({ name: 'Empty Playlist', items: { total: 0 } })
    })
    const client = new SpotifyClient({ clientId: 'id', clientSecret: 'secret' }, fetchFn)
    const result = await client.fetchPlaylist(PLAYLIST_ID, 10)
    expect(result).toEqual({
      name: 'Empty Playlist',
      image: null,
      url: `https://open.spotify.com/playlist/${PLAYLIST_ID}`,
      total: 0,
      tracks: [],
    })
  })

  it('rejects unusable collection metadata', async () => {
    const { fetchFn } = makeFetch((request) =>
      request.url === TOKEN_URL ? jsonResponse(tokenBody) : jsonResponse(['not', 'an', 'object']),
    )
    const client = new SpotifyClient({ clientId: 'id', clientSecret: 'secret' }, fetchFn)
    await expect(client.fetchPlaylist(PLAYLIST_ID, 10)).rejects.toThrow(/unexpected response/i)
  })
})

describe('fetchSpotifyOEmbed', () => {
  it('fetches the public title and thumbnail for a track link', async () => {
    const link = `https://open.spotify.com/track/${TRACK_ID}`
    const { fetchFn, requests } = makeFetch(() =>
      jsonResponse({
        title: 'Never Gonna Give You Up',
        thumbnail_url: 'https://i.scdn.co/image/thumb',
        html: '<iframe></iframe>',
      }),
    )
    const result = await fetchSpotifyOEmbed(link, fetchFn)
    expect(result).toEqual({
      title: 'Never Gonna Give You Up',
      thumbnailUrl: 'https://i.scdn.co/image/thumb',
      url: link,
    })
    expect(requests[0]!.url).toBe(`https://open.spotify.com/oembed?url=${encodeURIComponent(link)}`)
    expect(requests[0]!.method).toBe('GET')
  })

  it('drops non-http thumbnails', async () => {
    const { fetchFn } = makeFetch(() => jsonResponse({ title: 'Song', thumbnail_url: 'javascript:alert(1)' }))
    const result = await fetchSpotifyOEmbed('https://open.spotify.com/track/x', fetchFn)
    expect(result.thumbnailUrl).toBeNull()
  })

  it('maps HTTP failures to a friendly UserError', async () => {
    const { fetchFn } = makeFetch(() => new Response('nope', { status: 404 }))
    const error = await fetchSpotifyOEmbed('https://open.spotify.com/track/x', fetchFn).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(UserError)
    expect((error as Error).message).toMatch(/couldn’t find that track/i)
  })

  it('maps network failures and bad payloads to UserError', async () => {
    const failingFetch: FetchLike = async () => {
      throw new TypeError('fetch failed')
    }
    await expect(fetchSpotifyOEmbed('https://open.spotify.com/track/x', failingFetch)).rejects.toThrow(
      /Could not reach Spotify/,
    )

    const badJson = makeFetch(() => new Response('not json', { status: 200 }))
    await expect(fetchSpotifyOEmbed('https://open.spotify.com/track/x', badJson.fetchFn)).rejects.toThrow(
      /unexpected response/i,
    )

    const missingTitle = makeFetch(() => jsonResponse({ thumbnail_url: 'https://i.scdn.co/x' }))
    await expect(fetchSpotifyOEmbed('https://open.spotify.com/track/x', missingTitle.fetchFn)).rejects.toThrow(
      /unexpected response/i,
    )
  })
})
