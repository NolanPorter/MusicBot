import { randomUUID } from 'node:crypto'
import { ToolError, UserError, type Requester, type Track, type TrackDraft } from '../types.js'
import { formatTotalDuration, markdownLink, safeText, truncate } from '../utils/format.js'
import { classifyInput, type ParsedInput } from './links.js'
import { fetchSpotifyOEmbed, SpotifyApiError, type SpotifyClient, type SpotifyCollection, type SpotifyOEmbed, type SpotifyTrackMeta } from './sources/spotify.js'
import type { YtDlp, YtVideoInfo } from './sources/youtube.js'

export type ResolveKind = 'search' | 'video' | 'playlist' | 'spotify_track' | 'spotify_album' | 'spotify_playlist'

export interface ResolvedTracks {
  tracks: Track[]
  kind: ResolveKind
  collectionTitle?: string
  collectionUrl?: string
  totalFound?: number
  note?: string
}

export interface ResolveOptions {
  /** Maximum number of tracks to return (defaults to the resolver's maxItems). */
  limit?: number
  signal?: AbortSignal
}

type SpotifyLike = Pick<SpotifyClient, 'configured' | 'hasRefreshToken' | 'fetchTrack' | 'fetchAlbum' | 'fetchPlaylist'>
type YtDlpLike = Pick<YtDlp, 'search' | 'getVideo' | 'getPlaylist'>

export interface TrackResolverDeps {
  ytdlp: YtDlpLike
  spotify: SpotifyLike
  /** Injectable for tests; defaults to the public Spotify oEmbed lookup. */
  oembed?: (url: string) => Promise<SpotifyOEmbed>
  maxItems?: number
  concurrency?: number
}

/** Runs an async mapper over items with bounded concurrency, preserving input order. */
export async function mapLimit<T, R>(items: readonly T[], limit: number, mapper: (item: T, index: number) => Promise<R>): Promise<R[]> {
  if (items.length === 0) return []
  const results: R[] = []
  let cursor = 0
  const workerCount = Math.max(1, Math.min(Math.floor(limit), items.length))
  const workers = Array.from({ length: workerCount }, async () => {
    for (;;) {
      const index = cursor
      cursor += 1
      if (index >= items.length) return
      results[index] = await mapper(items[index]!, index)
    }
  })
  await Promise.all(workers)
  return results
}

function clampLimit(value: number | undefined, fallback: number): number {
  const raw = value ?? fallback
  if (!Number.isFinite(raw)) return fallback
  return Math.max(1, Math.min(200, Math.floor(raw)))
}

/**
 * Turns any /play input (YouTube link/playlist/search text, Spotify track/album/playlist link)
 * into playable queue tracks. Spotify tracks are matched to YouTube audio because Spotify's
 * terms and API do not allow bots to stream its audio directly.
 */
export class TrackResolver {
  private readonly ytdlp: YtDlpLike
  private readonly spotify: SpotifyLike
  private readonly oembed: (url: string) => Promise<SpotifyOEmbed>
  private readonly maxItems: number
  private readonly concurrency: number

  constructor(deps: TrackResolverDeps) {
    this.ytdlp = deps.ytdlp
    this.spotify = deps.spotify
    this.oembed = deps.oembed ?? ((url) => fetchSpotifyOEmbed(url))
    this.maxItems = clampLimit(deps.maxItems, 50)
    this.concurrency = Math.max(1, Math.min(4, Math.floor(deps.concurrency ?? 3)))
  }

  async resolve(input: string, requester: Requester, options: ResolveOptions = {}): Promise<ResolvedTracks> {
    const limit = clampLimit(options.limit, this.maxItems)
    const signal = options.signal
    const parsed = classifyInput(input)
    const trimmed = input.trim()
    if (!trimmed) throw new UserError('Give me a YouTube or Spotify link, or type something to search for.')

    switch (parsed.kind) {
      case 'unsupported':
        throw new UserError(
          'Unsupported link. Paste a YouTube video/playlist link, a Spotify track/album/playlist link, or type a search query.',
        )

      case 'search': {
        const results = await this.ytdlp.search(parsed.query, 1, signal)
        const first = results[0]
        if (!first) throw new UserError(`No YouTube results for “${truncate(parsed.query, 80)}”.`)
        const track = this.toTrack(this.draftFromYt(first, 'search', first.webpageUrl), requester)
        return { tracks: [track], kind: 'search' }
      }

      case 'youtube_video': {
        const info = await this.ytdlp.getVideo(parsed.url, signal)
        const track = this.toTrack(this.draftFromYt(info, 'youtube', info.webpageUrl), requester)
        return { tracks: [track], kind: 'video' }
      }

      case 'youtube_playlist': {
        // Ask for one extra entry so we can tell whether the playlist was truncated by the limit.
        const info = await this.ytdlp.getPlaylist(parsed.url, limit + 1, signal)
        if (info.entries.length === 0) {
          throw new UserError('That YouTube playlist has no playable videos (it may be private, empty, or only contain live streams).')
        }
        const truncated = info.entries.length > limit
        const chosen = info.entries.slice(0, limit)
        const tracks = chosen.map((entry) => this.toTrack(this.draftFromYt(entry, 'youtube', entry.webpageUrl), requester))
        return {
          tracks,
          kind: 'playlist',
          collectionTitle: info.title,
          collectionUrl: parsed.url,
          totalFound: truncated ? undefined : tracks.length,
          note: truncated ? `Only the first ${limit} tracks were added (playlist limit reached).` : undefined,
        }
      }

      case 'spotify':
        return this.resolveSpotify(parsed, requester, limit, signal)
    }
  }

  private draftFromYt(info: YtVideoInfo, source: TrackDraft['source'], displayUrl: string): TrackDraft {
    return {
      title: info.title,
      artist: info.uploader || 'YouTube',
      durationSec: info.durationSec,
      thumbnail: info.thumbnail,
      url: info.webpageUrl,
      displayUrl,
      source,
    }
  }

  private toTrack(draft: TrackDraft, requester: Requester): Track {
    return { ...draft, id: randomUUID(), requestedById: requester.id, requestedByTag: requester.tag }
  }

  private async resolveSpotify(
    parsed: Extract<ParsedInput, { kind: 'spotify' }>,
    requester: Requester,
    limit: number,
    signal?: AbortSignal,
  ): Promise<ResolvedTracks> {
    const { resourceType, id, url } = parsed

    if (resourceType === 'episode' || resourceType === 'show') {
      throw new UserError('Spotify podcasts and episodes aren’t supported — only Spotify tracks, albums, and playlists are.')
    }
    if (resourceType === 'artist') {
      throw new UserError(
        'Spotify artist links aren’t supported because Spotify removed the artist top-tracks endpoint. Use a track, album, or playlist link instead.',
      )
    }

    if (resourceType === 'track') {
      if (!this.spotify.configured) {
        const oembed = await this.oembed(url)
        const meta: SpotifyTrackMeta = {
          id,
          title: oembed.title,
          artists: [],
          durationMs: null,
          thumbnail: oembed.thumbnailUrl,
          url,
        }
        const { tracks } = await this.matchSpotify([meta], requester, 1, signal)
        if (tracks.length === 0) {
          throw new UserError(`Couldn’t find a YouTube match for “${safeText(meta.title, 80)}”.`)
        }
        return {
          tracks,
          kind: 'spotify_track',
          note: 'Spotify credentials aren’t configured, so this track was matched using its public title only. Add SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET for richer metadata.',
        }
      }

      const meta = await this.callSpotify(() => this.spotify.fetchTrack(id), 'track')
      const { tracks } = await this.matchSpotify([meta], requester, 1, signal)
      if (tracks.length === 0) {
        const by = meta.artists.length ? ` by ${meta.artists.join(', ')}` : ''
        throw new UserError(`Couldn’t find a YouTube match for “${safeText(meta.title, 80)}”${by}.`)
      }
      return { tracks, kind: 'spotify_track' }
    }

    // Albums and playlists.
    if (!this.spotify.configured) {
      throw new UserError(
        'Spotify albums and playlists need API credentials. Add SPOTIFY_CLIENT_ID and SPOTIFY_CLIENT_SECRET to your .env (see README), or paste individual track links.',
      )
    }
    if (resourceType !== 'album' && resourceType !== 'playlist') {
      throw new UserError('That Spotify link type isn’t supported. Paste a track, album, or playlist link.')
    }

    let collection: SpotifyCollection
    try {
      collection =
        resourceType === 'album'
          ? await this.callSpotify(() => this.spotify.fetchAlbum(id, limit), 'album')
          : await this.callSpotify(() => this.spotify.fetchPlaylist(id, limit), 'playlist')
    } catch (error) {
      if (error instanceof UserError) throw error
      throw this.mapSpotifyError(error, resourceType)
    }

    if (collection.tracks.length === 0) {
      throw new UserError(this.emptyCollectionMessage(resourceType))
    }

    const { tracks, failed, errors } = await this.matchSpotify(collection.tracks.slice(0, limit), requester, limit, signal)
    if (tracks.length === 0) {
      const fatal = errors.find((error) => !(error instanceof UserError))
      if (fatal) throw fatal
      throw new UserError(
        `Couldn’t find YouTube matches for any tracks in “${safeText(collection.name, 80)}”. Try again or use a YouTube playlist.`,
      )
    }

    const notes: string[] = []
    const total = Math.max(collection.total, collection.tracks.length)
    if (total > limit) notes.push(`Only the first ${limit} tracks were added.`)
    if (failed > 0) notes.push(`${failed} track${failed === 1 ? '' : 's'} had no YouTube match and ${failed === 1 ? 'was' : 'were'} skipped.`)

    return {
      tracks,
      kind: resourceType === 'album' ? 'spotify_album' : 'spotify_playlist',
      collectionTitle: collection.name,
      collectionUrl: collection.url,
      totalFound: collection.total,
      note: notes.length ? notes.join(' ') : undefined,
    }
  }

  private emptyCollectionMessage(kind: 'album' | 'playlist'): string {
    if (kind === 'album') return 'That Spotify album has no playable tracks.'
    if (!this.spotify.hasRefreshToken) {
      return 'Spotify returned no tracks for that playlist. Under Spotify’s current API rules, playlist contents need user authorization: run "npm run spotify:auth" and set SPOTIFY_REFRESH_TOKEN (for a playlist you own or collaborate on), or paste the tracks individually.'
    }
    return 'That Spotify playlist has no playable tracks that this account can access (it may be empty, or contain only local files or podcast episodes).'
  }

  private async callSpotify<T>(fn: () => Promise<T>, kind: 'track' | 'album' | 'playlist'): Promise<T> {
    try {
      return await fn()
    } catch (error) {
      throw this.mapSpotifyError(error, kind)
    }
  }

  private mapSpotifyError(error: unknown, kind: 'track' | 'album' | 'playlist'): Error {
    if (!(error instanceof SpotifyApiError)) {
      return error instanceof Error ? error : new UserError('Spotify request failed.')
    }
    if (error.status === 403 && kind === 'playlist') {
      if (this.spotify.hasRefreshToken) {
        return new UserError(
          'Spotify refused access to that playlist (403). On Spotify’s Personal tier, playlist contents are only available for playlists the authorized user owns or collaborates on — run "npm run spotify:auth" while logged in as the playlist owner, or paste the tracks individually.',
        )
      }
      return new UserError(
        'Spotify refused access to that playlist (403). Playlist contents require user authorization for a playlist you own or collaborate on: run "npm run spotify:auth" and set SPOTIFY_REFRESH_TOKEN, or paste the tracks individually.',
      )
    }
    if (error.status === 403) {
      return new UserError(
        'Spotify denied access (403). Make sure your Spotify app is configured correctly (the app owner needs Spotify Premium on the Personal tier) and that the item is available in your market.',
      )
    }
    if (error.status === 404 && kind === 'playlist') {
      return new UserError(
        'Spotify couldn’t find that playlist (404). It may be private, region-locked, or a Spotify-owned editorial playlist (editorial playlists can’t be read through the API).',
      )
    }
    if (error.status === 404) {
      return new UserError(`Spotify couldn’t find that ${kind} (404). It may have been removed or isn’t available in your market.`)
    }
    return new UserError(error.message)
  }

  private async matchSpotify(
    metas: SpotifyTrackMeta[],
    requester: Requester,
    limit: number,
    signal?: AbortSignal,
  ): Promise<{ tracks: Track[]; failed: number; errors: unknown[] }> {
    const wanted = metas.slice(0, limit)
    let failed = 0
    const errors: unknown[] = []
    const results = await mapLimit(wanted, this.concurrency, async (meta) => {
      try {
        const query = meta.artists.length > 0 ? `${meta.artists.join(' ')} - ${meta.title}` : meta.title
        const results = await this.ytdlp.search(query, 1, signal)
        const match = results[0]
        if (!match) {
          failed += 1
          return null
        }
        const durationSec = meta.durationMs && meta.durationMs > 0
          ? Math.max(1, Math.round(meta.durationMs / 1000))
          : match.durationSec
        const draft: TrackDraft = {
          title: meta.title,
          artist: meta.artists.length > 0 ? meta.artists.join(', ') : (match.uploader || 'YouTube'),
          durationSec,
          thumbnail: meta.thumbnail ?? match.thumbnail,
          url: match.webpageUrl,
          displayUrl: meta.url,
          source: 'spotify',
        }
        return this.toTrack(draft, requester)
      } catch (error) {
        if (signal?.aborted) throw error
        if (error instanceof ToolError) {
          errors.push(error)
          failed += 1
          return null
        }
        errors.push(error)
        failed += 1
        return null
      }
    })
    const tracks = results.filter((track): track is Track => track !== null)
    // If every search failed because of a fatal (non UserError) problem like missing yt-dlp, surface it.
    if (tracks.length === 0 && errors.some((error) => !(error instanceof UserError))) {
      throw errors.find((error) => !(error instanceof UserError))
    }
    return { tracks, failed, errors }
  }
}

/** Small helper used by embeds/tests to summarize a track list. */
export function summarizeTracks(tracks: readonly Track[]): string {
  return tracks.slice(0, 5).map((track) => markdownLink(truncate(track.title, 60), track.displayUrl)).join('\n') + (tracks.length > 5 ? `\n…and ${tracks.length - 5} more` : '')
}

export { formatTotalDuration }
