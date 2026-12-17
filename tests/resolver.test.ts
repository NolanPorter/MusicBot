import { describe, expect, it } from 'vitest'
import { mapLimit, summarizeTracks, TrackResolver, type TrackResolverDeps } from '../src/music/resolver.js'
import { SpotifyApiError, type SpotifyTrackMeta } from '../src/music/sources/spotify.js'
import type { YtVideoInfo } from '../src/music/sources/youtube.js'
import { ToolError, UserError, type Requester } from '../src/types.js'

const requester: Requester = { id: 'user-1', tag: 'tester#0001' }

function ytInfo(n: number, overrides: Partial<YtVideoInfo> = {}): YtVideoInfo {
  const id = `vid${String(n).padStart(8, '0')}`
  return {
    id,
    title: `Video ${n}`,
    durationSec: 120 + n,
    thumbnail: `https://i.ytimg.com/vi/${id}/hq.jpg`,
    uploader: 'Uploader',
    webpageUrl: `https://www.youtube.com/watch?v=${id}`,
    isLive: false,
    ...overrides,
  }
}

function spotifyMeta(id: string, overrides: Partial<SpotifyTrackMeta> = {}): SpotifyTrackMeta {
  return {
    id,
    title: `Song ${id}`,
    artists: ['Artist'],
    durationMs: 200_000,
    thumbnail: 'https://i.scdn.co/image/cover',
    url: `https://open.spotify.com/track/${id}`,
    ...overrides,
  }
}

interface FakeDeps {
  deps: TrackResolverDeps
  calls: {
    search: Array<{ query: string; limit: number }>
    video: string[]
    playlist: Array<{ url: string; limit: number }>
    track: string[]
    album: Array<{ id: string; limit: number }>
    playlistFetch: Array<{ id: string; limit: number }>
    oembed: string[]
  }
}

function setup(overrides: Partial<{
  search: (query: string, limit: number) => Promise<YtVideoInfo[]>
  getVideo: (url: string) => Promise<YtVideoInfo>
  getPlaylist: (url: string, limit: number) => Promise<{ title: string; entries: YtVideoInfo[] }>
  configured: boolean
  hasRefreshToken: boolean
  fetchTrack: (id: string) => Promise<SpotifyTrackMeta>
  fetchAlbum: (id: string, limit: number) => Promise<{
    name: string
    image: string | null
    url: string
    total: number
    tracks: SpotifyTrackMeta[]
  }>
  fetchPlaylist: (id: string, limit: number) => Promise<{
    name: string
    image: string | null
    url: string
    total: number
    tracks: SpotifyTrackMeta[]
  }>
  oembed: (url: string) => Promise<{ title: string; thumbnailUrl: string | null; url: string }>
  maxItems: number
  concurrency: number
}> = {}): FakeDeps {
  const calls: FakeDeps['calls'] = {
    search: [],
    video: [],
    playlist: [],
    track: [],
    album: [],
    playlistFetch: [],
    oembed: [],
  }
  const trackMeta = (id: string) => spotifyMeta(id)
  const deps: TrackResolverDeps = {
    ytdlp: {
      async search(query, limit) {
        const count = limit ?? 1
        calls.search.push({ query, limit: count })
        if (overrides.search) return overrides.search(query, count)
        return Array.from({ length: Math.min(count, 3) }, (_, index) =>
          ytInfo(calls.search.length * 10 + index, { title: `Match for ${query}` }),
        )
      },
      async getVideo(url) {
        calls.video.push(url)
        if (overrides.getVideo) return overrides.getVideo(url)
        return ytInfo(1)
      },
      async getPlaylist(url, limit) {
        const count = limit ?? 50
        calls.playlist.push({ url, limit: count })
        if (overrides.getPlaylist) return overrides.getPlaylist(url, count)
        return { title: 'Test Playlist', entries: [ytInfo(1), ytInfo(2)] }
      },
    },
    spotify: {
      configured: overrides.configured ?? true,
      hasRefreshToken: overrides.hasRefreshToken ?? false,
      async fetchTrack(id) {
        calls.track.push(id)
        if (overrides.fetchTrack) return overrides.fetchTrack(id)
        return trackMeta(id)
      },
      async fetchAlbum(id, limit) {
        calls.album.push({ id, limit })
        if (overrides.fetchAlbum) return overrides.fetchAlbum(id, limit)
        return {
          name: 'Test Album',
          image: 'https://img/album.jpg',
          url: `https://open.spotify.com/album/${id}`,
          total: 2,
          tracks: [trackMeta('a1'), trackMeta('a2')],
        }
      },
      async fetchPlaylist(id, limit) {
        calls.playlistFetch.push({ id, limit })
        if (overrides.fetchPlaylist) return overrides.fetchPlaylist(id, limit)
        return {
          name: 'Test Playlist',
          image: null,
          url: `https://open.spotify.com/playlist/${id}`,
          total: 1,
          tracks: [trackMeta('p1')],
        }
      },
    },
    oembed:
      overrides.oembed ??
      (async (url) => {
        calls.oembed.push(url)
        return { title: 'OEmbed Song', thumbnailUrl: 'https://img/oembed.jpg', url }
      }),
  }
  if (overrides.maxItems !== undefined) deps.maxItems = overrides.maxItems
  if (overrides.concurrency !== undefined) deps.concurrency = overrides.concurrency
  return { deps, calls }
}

function resolvedTracks(result: { tracks: Array<{ id: string; requestedById: string; requestedByTag: string }> }) {
  for (const track of result.tracks) {
    expect(typeof track.id).toBe('string')
    expect(track.id.length).toBeGreaterThan(10)
    expect(track.requestedById).toBe('user-1')
    expect(track.requestedByTag).toBe('tester#0001')
  }
}

describe('mapLimit', () => {
  it('preserves order while bounding concurrency', async () => {
    let active = 0
    let peak = 0
    const seen: number[] = []
    const result = await mapLimit([1, 2, 3, 4, 5, 6], 2, async (item) => {
      active += 1
      peak = Math.max(peak, active)
      seen.push(item)
      await new Promise((resolve) => setTimeout(resolve, item % 2 === 0 ? 5 : 1))
      active -= 1
      return item * 10
    })
    expect(result).toEqual([10, 20, 30, 40, 50, 60])
    expect(peak).toBeLessThanOrEqual(2)
    expect(seen.sort((a, b) => a - b)).toEqual([1, 2, 3, 4, 5, 6])
  })

  it('returns an empty array for empty input without calling the mapper', async () => {
    const mapper = async (item: number) => {
      throw new Error(`unexpected ${item}`)
    }
    expect(await mapLimit([], 3, mapper)).toEqual([])
  })

  it('handles a limit larger than the item count and non-positive limits', async () => {
    expect(await mapLimit([1, 2], 10, async (item) => item + 1)).toEqual([2, 3])
    expect(await mapLimit([1, 2], 0, async (item) => item + 1)).toEqual([2, 3])
  })
})

describe('TrackResolver.resolve for search and YouTube links', () => {
  it('resolves search text to the top YouTube result', async () => {
    const { deps, calls } = setup()
    const resolver = new TrackResolver(deps)
    const result = await resolver.resolve('  never gonna give you up  ', requester)
    expect(calls.search).toEqual([{ query: 'never gonna give you up', limit: 1 }])
    expect(result.kind).toBe('search')
    expect(result.tracks).toHaveLength(1)
    expect(result.tracks[0]).toMatchObject({
      title: 'Match for never gonna give you up',
      artist: 'Uploader',
      durationSec: 130,
      thumbnail: 'https://i.ytimg.com/vi/vid00000010/hq.jpg',
      url: 'https://www.youtube.com/watch?v=vid00000010',
      displayUrl: 'https://www.youtube.com/watch?v=vid00000010',
      source: 'search',
    })
    resolvedTracks(result)
  })

  it('rejects blank input and search with no results', async () => {
    const empty = setup()
    await expect(new TrackResolver(empty.deps).resolve('   ', requester)).rejects.toThrow(UserError)
    const none = setup({ search: async () => [] })
    await expect(new TrackResolver(none.deps).resolve('no results', requester)).rejects.toThrow(
      /No YouTube results for “no results”/,
    )
  })

  it('resolves a YouTube video link through getVideo', async () => {
    const { deps, calls } = setup()
    const resolver = new TrackResolver(deps)
    const result = await resolver.resolve('https://youtu.be/dQw4w9WgXcQ', requester)
    expect(calls.video).toEqual(['https://www.youtube.com/watch?v=dQw4w9WgXcQ'])
    expect(result.kind).toBe('video')
    expect(result.tracks).toHaveLength(1)
    expect(result.tracks[0]).toMatchObject({ source: 'youtube', artist: 'Uploader' })
  })

  it('rejects unsupported links', async () => {
    const { deps } = setup()
    await expect(
      new TrackResolver(deps).resolve('https://example.com/song', requester),
    ).rejects.toThrow(/Unsupported link/)
  })
})

describe('TrackResolver.resolve for YouTube playlists', () => {
  it('asks for limit + 1 entries, slices to the limit, and reports truncation', async () => {
    const { deps, calls } = setup({
      getPlaylist: async () => ({
        title: 'Road Trip',
        entries: [ytInfo(1), ytInfo(2), ytInfo(3)],
      }),
      maxItems: 2,
    })
    const resolver = new TrackResolver(deps)
    const result = await resolver.resolve('https://www.youtube.com/playlist?list=PL1234567890abcdef', requester)
    expect(calls.playlist).toEqual([{ url: 'https://www.youtube.com/playlist?list=PL1234567890abcdef', limit: 3 }])
    expect(result).toMatchObject({
      kind: 'playlist',
      collectionTitle: 'Road Trip',
      collectionUrl: 'https://www.youtube.com/playlist?list=PL1234567890abcdef',
      note: 'Only the first 2 tracks were added (playlist limit reached).',
    })
    expect(result.totalFound).toBeUndefined()
    expect(result.tracks.map((track) => track.title)).toEqual(['Video 1', 'Video 2'])
    expect(result.tracks[0]).toMatchObject({ source: 'youtube', requestedById: 'user-1' })
  })

  it('does not flag truncation when the playlist fits within the limit', async () => {
    const { deps, calls } = setup({
      getPlaylist: async () => ({ title: 'Short List', entries: [ytInfo(1), ytInfo(2)] }),
    })
    const result = await new TrackResolver(deps).resolve(
      'https://www.youtube.com/playlist?list=PL1234567890abcdef',
      requester,
      { limit: 2 },
    )
    expect(calls.playlist).toEqual([{ url: 'https://www.youtube.com/playlist?list=PL1234567890abcdef', limit: 3 }])
    expect(result.note).toBeUndefined()
    expect(result.totalFound).toBe(2)
    expect(result.tracks).toHaveLength(2)
  })

  it('plays the video when a watch link carries a mix/playlist parameter', async () => {
    const { deps, calls } = setup()
    const result = await new TrackResolver(deps).resolve(
      'https://music.youtube.com/watch?v=dQw4w9WgXcQ&list=RDAMVMdQw4w9WgXcQ',
      requester,
    )
    expect(calls.playlist).toEqual([])
    expect(calls.video).toEqual(['https://www.youtube.com/watch?v=dQw4w9WgXcQ'])
    expect(result.kind).toBe('video')
    expect(result.tracks).toHaveLength(1)
  })

  it('rejects empty playlists with an explanation', async () => {
    const { deps } = setup({ getPlaylist: async () => ({ title: 'Empty', entries: [] }) })
    await expect(
      new TrackResolver(deps).resolve('https://www.youtube.com/playlist?list=PL1234567890abcdef', requester),
    ).rejects.toThrow(/no playable videos/i)
  })

  it('clamps invalid limits and concurrency inputs safely', async () => {
    const { deps, calls } = setup({ maxItems: 0 })
    const resolver = new TrackResolver(deps)
    const result = await resolver.resolve('https://www.youtube.com/playlist?list=PL1234567890abcdef', requester, {
      limit: Number.NaN,
    })
    // Fallback maxItems of 0 clamps to 1.
    expect(calls.playlist[0]!.limit).toBe(2)
    expect(result.tracks).toHaveLength(1)
    expect(result.note).toContain('Only the first 1 tracks')

    const big = setup()
    const capped = new TrackResolver(big.deps)
    await capped.resolve('https://www.youtube.com/playlist?list=PL1234567890abcdef', requester, { limit: 5000 })
    expect(big.calls.playlist[0]!.limit).toBe(201)
  })
})

describe('TrackResolver.resolve for unsupported Spotify resource types', () => {
  it('rejects episodes, shows, and artists', async () => {
    const { deps, calls } = setup()
    const resolver = new TrackResolver(deps)
    await expect(resolver.resolve('https://open.spotify.com/episode/4cOdK2wGLETKBW3PvgPWqT', requester)).rejects.toThrow(
      /podcasts and episodes aren’t supported/,
    )
    await expect(resolver.resolve('https://open.spotify.com/show/4cOdK2wGLETKBW3PvgPWqT', requester)).rejects.toThrow(
      UserError,
    )
    await expect(resolver.resolve('https://open.spotify.com/artist/4cOdK2wGLETKBW3PvgPWqT', requester)).rejects.toThrow(
      /artist links aren’t supported/,
    )
    expect(calls.search).toEqual([])
    expect(calls.track).toEqual([])
  })
})

describe('TrackResolver Spotify tracks without credentials (oEmbed fallback)', () => {
  const url = 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT'

  it('uses oEmbed metadata and matches a YouTube search by title only', async () => {
    const { deps, calls } = setup({ configured: false })
    const result = await new TrackResolver(deps).resolve(url, requester)
    expect(calls.oembed).toEqual([url])
    expect(calls.track).toEqual([])
    expect(calls.search).toEqual([{ query: 'OEmbed Song', limit: 1 }])
    expect(result.kind).toBe('spotify_track')
    expect(result.tracks).toHaveLength(1)
    expect(result.tracks[0]).toMatchObject({
      title: 'OEmbed Song',
      artist: 'Uploader',
      durationSec: 130,
      thumbnail: 'https://img/oembed.jpg',
      url: 'https://www.youtube.com/watch?v=vid00000010',
      displayUrl: url,
      source: 'spotify',
    })
    expect(result.note).toMatch(/title only/i)
    expect(result.note).toMatch(/SPOTIFY_CLIENT_ID/)
    resolvedTracks(result)
  })

  it('explains when no match is found', async () => {
    const none = setup({ configured: false, search: async () => [] })
    await expect(new TrackResolver(none.deps).resolve(url, requester)).rejects.toThrow(
      /Couldn’t find a YouTube match for “OEmbed Song”/,
    )
  })

  it('still rejects albums and playlists without credentials', async () => {
    const { deps, calls } = setup({ configured: false })
    const resolver = new TrackResolver(deps)
    await expect(
      resolver.resolve('https://open.spotify.com/album/1DFixLWuPkv3KT3TnV35m3', requester),
    ).rejects.toThrow(/Spotify albums and playlists need API credentials/)
    await expect(
      resolver.resolve('https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M', requester),
    ).rejects.toThrow(/SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET/)
    expect(calls.album).toEqual([])
    expect(calls.playlistFetch).toEqual([])
  })
})

describe('TrackResolver Spotify tracks with credentials', () => {
  const url = 'https://open.spotify.com/track/4cOdK2wGLETKBW3PvgPWqT'

  it('fetches official metadata and searches with artist and title', async () => {
    const { deps, calls } = setup()
    const result = await new TrackResolver(deps).resolve(url, requester)
    expect(calls.oembed).toEqual([])
    expect(calls.track).toEqual(['4cOdK2wGLETKBW3PvgPWqT'])
    expect(calls.search).toEqual([{ query: 'Artist - Song 4cOdK2wGLETKBW3PvgPWqT', limit: 1 }])
    expect(result.kind).toBe('spotify_track')
    expect(result.note).toBeUndefined()
    expect(result.tracks[0]).toMatchObject({
      title: 'Song 4cOdK2wGLETKBW3PvgPWqT',
      artist: 'Artist',
      durationSec: 200,
      thumbnail: 'https://i.scdn.co/image/cover',
      source: 'spotify',
      displayUrl: url,
    })
  })

  it('falls back to the YouTube match metadata for duration/thumbnail/artist when Spotify lacks them', async () => {
    const { deps, calls } = setup({
      fetchTrack: async (id) => spotifyMeta(id, { artists: [], durationMs: null, thumbnail: null }),
    })
    const result = await new TrackResolver(deps).resolve(url, requester)
    expect(calls.search[0]!.query).toBe('Song 4cOdK2wGLETKBW3PvgPWqT')
    expect(result.tracks[0]).toMatchObject({
      artist: 'Uploader',
      durationSec: 130,
      thumbnail: 'https://i.ytimg.com/vi/vid00000010/hq.jpg',
    })
  })

  it('uses YouTube uploader or generic label when Spotify has no artists and match has no uploader', async () => {
    const { deps } = setup({
      fetchTrack: async (id) => spotifyMeta(id, { artists: [], durationMs: 0 }),
      search: async () => [ytInfo(1, { uploader: '' })],
    })
    const result = await new TrackResolver(deps).resolve(url, requester)
    expect(result.tracks[0]!.artist).toBe('YouTube')
    expect(result.tracks[0]!.durationSec).toBe(121)
  })

  it('includes artist when explaining a missing match', async () => {
    const { deps } = setup({ search: async () => [] })
    await expect(new TrackResolver(deps).resolve(url, requester)).rejects.toThrow(
      /Couldn’t find a YouTube match for “Song 4cOdK2wGLETKBW3PvgPWqT” by Artist/,
    )
  })

  it('maps Spotify API failures for tracks', async () => {
    const { deps } = setup({
      fetchTrack: async () => {
        throw new SpotifyApiError('Spotify could not find that item (HTTP 404).', 404)
      },
    })
    await expect(new TrackResolver(deps).resolve(url, requester)).rejects.toThrow(
      /Spotify couldn’t find that track \(404\)/,
    )
  })

  it('passes through a fatal ToolError from YouTube search', async () => {
    const { deps } = setup({
      search: async () => {
        throw new ToolError('yt-dlp was not found')
      },
    })
    await expect(new TrackResolver(deps).resolve(url, requester)).rejects.toThrow(ToolError)
  })

  it('maps a non-Spotify unexpected error unchanged', async () => {
    const { deps } = setup({
      fetchTrack: async () => {
        throw new RangeError('weird')
      },
    })
    await expect(new TrackResolver(deps).resolve(url, requester)).rejects.toThrow('weird')
  })

  it('rethrows abort errors while matching instead of reporting no match', async () => {
    const controller = new AbortController()
    const { deps } = setup({
      search: async () => {
        controller.abort()
        throw new Error('aborted')
      },
    })
    await expect(
      new TrackResolver(deps).resolve(url, requester, { signal: controller.signal }),
    ).rejects.toThrow('aborted')
  })
})

describe('TrackResolver Spotify albums and playlists', () => {
  const albumUrl = 'https://open.spotify.com/album/1DFixLWuPkv3KT3TnV35m3'
  const playlistUrl = 'https://open.spotify.com/playlist/37i9dQZF1DXcBWIGoYBM5M'

  it('resolves an album across multiple searches and keeps order', async () => {
    const { deps, calls } = setup({
      fetchAlbum: async (id) => ({
        name: 'Great Album',
        image: 'https://img/album.jpg',
        url: `https://open.spotify.com/album/${id}`,
        total: 3,
        tracks: [
          spotifyMeta('a1', { title: 'First', artists: ['One'] }),
          spotifyMeta('a2', { title: 'Second', artists: ['Two'] }),
          spotifyMeta('a3', { title: 'Third', artists: ['Three'] }),
        ],
      }),
      concurrency: 2,
    })
    const result = await new TrackResolver(deps).resolve(albumUrl, requester)
    expect(calls.album).toEqual([{ id: '1DFixLWuPkv3KT3TnV35m3', limit: 50 }])
    expect(calls.search.map((call) => call.query)).toEqual([
      'One - First',
      'Two - Second',
      'Three - Third',
    ])
    expect(result).toMatchObject({
      kind: 'spotify_album',
      collectionTitle: 'Great Album',
      collectionUrl: 'https://open.spotify.com/album/1DFixLWuPkv3KT3TnV35m3',
      totalFound: 3,
    })
    expect(result.tracks.map((track) => track.title)).toEqual(['First', 'Second', 'Third'])
    expect(result.tracks[0]).toMatchObject({ artist: 'One', source: 'spotify', displayUrl: 'https://open.spotify.com/track/a1' })
    expect(result.note).toBeUndefined()
  })

  it('resolves playlists with the refresh-token client and explains truncation and skipped tracks', async () => {
    const { deps, calls } = setup({
      hasRefreshToken: true,
      fetchPlaylist: async (id) => ({
        name: 'Big Playlist',
        image: null,
        url: `https://open.spotify.com/playlist/${id}`,
        total: 5,
        tracks: [
          spotifyMeta('p1', { title: 'Keep 1' }),
          spotifyMeta('p2', { title: 'Drop me' }),
          spotifyMeta('p3', { title: 'Keep 2' }),
        ],
      }),
      search: async (query) =>
        query.includes('Drop me') ? [] : [ytInfo(query.length, { title: query })] as YtVideoInfo[],
    })
    const result = await new TrackResolver(deps).resolve(playlistUrl, requester, { limit: 3 })
    expect(calls.playlistFetch).toEqual([{ id: '37i9dQZF1DXcBWIGoYBM5M', limit: 3 }])
    expect(result.kind).toBe('spotify_playlist')
    expect(result.totalFound).toBe(5)
    expect(calls.search).toHaveLength(3)
    expect(result.tracks.map((track) => track.title)).toEqual(['Keep 1', 'Keep 2'])
    expect(result.note).toBe(
      'Only the first 3 tracks were added. 1 track had no YouTube match and was skipped.',
    )
  })

  it('counts tracks without a YouTube match and reports them in the note', async () => {
    const { deps } = setup({
      fetchPlaylist: async () => ({
        name: 'Mixed',
        image: null,
        url: 'https://open.spotify.com/playlist/x',
        total: 3,
        tracks: [spotifyMeta('p1', { title: 'Found' }), spotifyMeta('p2', { title: 'Missing' })],
      }),
      search: async (query) => (query.includes('Missing') ? [] : [ytInfo(1)]),
    })
    const result = await new TrackResolver(deps).resolve(playlistUrl, requester)
    expect(result.tracks).toHaveLength(1)
    expect(result.note).toBe('1 track had no YouTube match and was skipped.')
  })

  it('pluralizes multiple skipped tracks', async () => {
    const { deps } = setup({
      fetchAlbum: async () => ({
        name: 'Missing Album',
        image: null,
        url: albumUrl,
        total: 3,
        tracks: [
          spotifyMeta('a1', { title: 'Found' }),
          spotifyMeta('a2', { title: 'Missing A' }),
          spotifyMeta('a3', { title: 'Missing B' }),
        ],
      }),
      search: async (query) => (query.includes('Missing') ? [] : [ytInfo(1)]),
    })
    const result = await new TrackResolver(deps).resolve(albumUrl, requester)
    expect(result.note).toBe('2 tracks had no YouTube match and were skipped.')
  })

  it('throws when no collection tracks could be matched', async () => {
    const { deps } = setup({
      fetchAlbum: async () => ({
        name: 'Nothing Found',
        image: null,
        url: albumUrl,
        total: 2,
        tracks: [spotifyMeta('a1'), spotifyMeta('a2')],
      }),
      search: async () => [],
    })
    const resolver = new TrackResolver(deps)
    await expect(resolver.resolve(albumUrl, requester)).rejects.toThrow(
      /Couldn’t find YouTube matches for any tracks in “Nothing Found”/,
    )
  })

  it('surfaces the fatal error when every match failed with a non-UserError', async () => {
    const { deps } = setup({
      fetchAlbum: async () => ({
        name: 'Broken',
        image: null,
        url: albumUrl,
        total: 1,
        tracks: [spotifyMeta('a1')],
      }),
      search: async () => {
        throw new ToolError('yt-dlp missing')
      },
    })
    const error = await new TrackResolver(deps).resolve(albumUrl, requester).catch((caught: unknown) => caught)
    expect(error).toBeInstanceOf(ToolError)
    expect((error as Error).message).toBe('yt-dlp missing')
  })

  it('treats per-track UserErrors as skipped and includes them in the failure count when others succeed', async () => {
    const { deps } = setup({
      fetchAlbum: async () => ({
        name: 'Partly Broken',
        image: null,
        url: albumUrl,
        total: 2,
        tracks: [spotifyMeta('a1', { title: 'Good' }), spotifyMeta('a2', { title: 'Unavailable' })],
      }),
      search: async (query) => {
        if (query.includes('Unavailable')) throw new UserError('Video unavailable')
        return [ytInfo(1)]
      },
    })
    const result = await new TrackResolver(deps).resolve(albumUrl, requester)
    expect(result.tracks).toHaveLength(1)
    expect(result.note).toBe('1 track had no YouTube match and was skipped.')
  })

  it('reports a ToolError alongside matched tracks as skipped rather than failing', async () => {
    const { deps } = setup({
      maxItems: 2,
      concurrency: 1,
      fetchAlbum: async () => ({
        name: 'Tool Error',
        image: null,
        url: albumUrl,
        total: 2,
        tracks: [spotifyMeta('a1', { title: 'Works' }), spotifyMeta('a2', { title: 'ToolFail' })],
      }),
      search: async (query) => {
        if (query.includes('ToolFail')) throw new ToolError('yt-dlp missing')
        return [ytInfo(1)]
      },
    })
    // Matched tracks are kept even when another track's search hit a fatal tool problem.
    const result = await new TrackResolver(deps).resolve(albumUrl, requester)
    expect(result.tracks).toHaveLength(1)
    expect(result.note).toBe('1 track had no YouTube match and was skipped.')
  })

  it('rejects empty albums and empty playlists with tailored guidance', async () => {
    const emptyAlbum = setup({
      fetchAlbum: async (id) => ({
        name: 'Empty',
        image: null,
        url: `https://open.spotify.com/album/${id}`,
        total: 0,
        tracks: [],
      }),
    })
    await expect(new TrackResolver(emptyAlbum.deps).resolve(albumUrl, requester)).rejects.toThrow(
      'That Spotify album has no playable tracks.',
    )

    const emptyPlaylistNoToken = setup({
      hasRefreshToken: false,
      fetchPlaylist: async (id) => ({
        name: 'Empty',
        image: null,
        url: `https://open.spotify.com/playlist/${id}`,
        total: 0,
        tracks: [],
      }),
    })
    await expect(new TrackResolver(emptyPlaylistNoToken.deps).resolve(playlistUrl, requester)).rejects.toThrow(
      /npm run spotify:auth/,
    )

    const emptyPlaylistWithToken = setup({
      hasRefreshToken: true,
      fetchPlaylist: async (id) => ({
        name: 'Empty',
        image: null,
        url: `https://open.spotify.com/playlist/${id}`,
        total: 0,
        tracks: [],
      }),
    })
    await expect(new TrackResolver(emptyPlaylistWithToken.deps).resolve(playlistUrl, requester)).rejects.toThrow(
      /no playable tracks that this account can access/,
    )
  })

  it('maps API errors to helpful single-line UserErrors', async () => {
    const cases: Array<{
      kind: 'album' | 'playlist'
      hasRefreshToken?: boolean
      status: number
      message: string
      expect: RegExp
    }> = [
      {
        kind: 'playlist',
        hasRefreshToken: true,
        status: 403,
        message: 'Spotify denied access (HTTP 403).',
        expect: /personal tier|Personal tier/i,
      },
      {
        kind: 'playlist',
        hasRefreshToken: false,
        status: 403,
        message: 'Spotify denied access (HTTP 403).',
        expect: /run "npm run spotify:auth"/,
      },
      {
        kind: 'album',
        status: 403,
        message: 'Spotify denied access (HTTP 403).',
        expect: /app owner needs Spotify Premium/,
      },
      {
        kind: 'playlist',
        status: 404,
        message: 'Spotify could not find that item (HTTP 404).',
        expect: /editorial playlists can’t be read/,
      },
      {
        kind: 'album',
        status: 404,
        message: 'Spotify could not find that item (HTTP 404).',
        expect: /Spotify couldn’t find that album \(404\)/,
      },
      {
        kind: 'album',
        status: 429,
        message: 'Spotify is rate limiting requests. Try again in 30 seconds.',
        expect: /rate limiting requests/,
      },
    ]
    for (const testCase of cases) {
      const failure = new SpotifyApiError(testCase.message, testCase.status)
      const { deps } = setup({
        hasRefreshToken: testCase.hasRefreshToken ?? false,
        fetchAlbum: async () => {
          throw failure
        },
        fetchPlaylist: async () => {
          throw failure
        },
      })
      const url = testCase.kind === 'album' ? albumUrl : playlistUrl
      const error = await new TrackResolver(deps).resolve(url, requester).catch((caught: unknown) => caught)
      expect(error).toBeInstanceOf(UserError)
      expect((error as Error).message).toMatch(testCase.expect)
    }
  })

  it('rejects a Spotify collection response with no usable metadata through the API error mapping', async () => {
    const { deps } = setup({
      fetchAlbum: async () => {
        throw new SpotifyApiError('Spotify request failed (HTTP 500).', 500)
      },
    })
    await expect(new TrackResolver(deps).resolve(albumUrl, requester)).rejects.toThrow(
      'Spotify request failed (HTTP 500).',
    )
  })

  it('preserves collection data for truncated albums', async () => {
    const { deps } = setup({
      fetchAlbum: async (id: string) => ({
        name: 'Long',
        image: null,
        url: `https://open.spotify.com/album/${id}`,
        total: 10,
        tracks: [spotifyMeta('a1'), spotifyMeta('a2'), spotifyMeta('a3')],
      }),
    })
    const result = await new TrackResolver(deps).resolve(albumUrl, requester, { limit: 2 })
    expect(result.tracks).toHaveLength(2)
    expect(result.totalFound).toBe(10)
    expect(result.note).toBe('Only the first 2 tracks were added.')
  })
})

describe('summarizeTracks', () => {
  it('lists up to five tracks as markdown links and counts the rest', () => {
    const tracks = Array.from({ length: 7 }, (_, index) => ({
      ...spotifyMeta(`t${index + 1}`, { title: `Song ${index + 1}` }),
      artists: ['A'],
    }))
    const summary = summarizeTracks(
      tracks.map((track, index) => ({
        id: `id-${index}`,
        title: track.title,
        artist: 'A',
        durationSec: 100,
        thumbnail: null,
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
        displayUrl: track.url,
        source: 'spotify' as const,
        requestedById: 'user-1',
        requestedByTag: 'tester#0001',
      })),
    )
    const lines = summary.split('\n')
    expect(lines).toHaveLength(6)
    expect(lines[0]).toBe('[Song 1](https://open.spotify.com/track/t1)')
    expect(lines[5]).toBe('…and 2 more')
  })
})
