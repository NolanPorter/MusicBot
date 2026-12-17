import { AudioPlayerStatus } from '@discordjs/voice'
import type { EmbedBuilder } from 'discord.js'
import { vi } from 'vitest'
import type { SessionNotifier } from '../src/music/manager.js'
import type { AudioPlayerLike, PlayerStateLike } from '../src/music/player-types.js'
import type { ResolvedTracks } from '../src/music/resolver.js'
import type { PlaybackHandle, PlaybackResource, TrackStreamer } from '../src/music/sources/streamer.js'
import type { VoiceConnectRequest, VoiceConnectionLike, VoiceConnector } from '../src/music/voice.js'
import type { Track } from '../src/types.js'

type StateListener = (oldState: PlayerStateLike, newState: PlayerStateLike) => void
type ErrorListener = (error: Error) => void

/**
 * In-memory stand-in for @discordjs/voice's AudioPlayer. Mirrors the important behavior:
 * - play() moves to Playing synchronously
 * - stop() moves to Idle and emits stateChange synchronously
 * - resource errors emit 'error' first, then transition to Idle
 */
export class FakePlayer implements AudioPlayerLike {
  state: PlayerStateLike = { status: AudioPlayerStatus.Idle }
  readonly played: PlaybackResource[] = []
  readonly stopCalls: Array<boolean | undefined> = []
  pauseCalls = 0
  unpauseCalls = 0
  private readonly stateListeners: StateListener[] = []
  private readonly errorListeners: ErrorListener[] = []

  on(event: 'stateChange', listener: StateListener): unknown
  on(event: 'error', listener: ErrorListener): unknown
  on(event: 'stateChange' | 'error', listener: StateListener | ErrorListener): unknown {
    if (event === 'stateChange') this.stateListeners.push(listener as StateListener)
    else this.errorListeners.push(listener as ErrorListener)
    return this
  }

  private setState(next: PlayerStateLike): void {
    const previous = this.state
    this.state = next
    for (const listener of this.stateListeners) listener(previous, next)
  }

  play(resource: PlaybackResource): void {
    this.played.push(resource)
    this.setState({ status: AudioPlayerStatus.Playing, resource, playbackDuration: 0 })
  }

  stop(force?: boolean): boolean {
    this.stopCalls.push(force)
    if (this.state.status === AudioPlayerStatus.Idle) return false
    this.setState({ status: AudioPlayerStatus.Idle })
    return true
  }

  pause(_interpolateSilence?: boolean): boolean {
    this.pauseCalls += 1
    if (this.state.status !== AudioPlayerStatus.Playing) return false
    this.setState({ ...this.state, status: AudioPlayerStatus.Paused })
    return true
  }

  unpause(): boolean {
    this.unpauseCalls += 1
    if (this.state.status !== AudioPlayerStatus.Paused && this.state.status !== AudioPlayerStatus.AutoPaused) return false
    this.setState({ ...this.state, status: AudioPlayerStatus.Playing })
    return true
  }

  // ── Test simulation helpers ────────────────────────────────────────────────

  /** Simulates the resource finishing naturally. */
  simulateEnd(): void {
    if (this.state.status === AudioPlayerStatus.Idle) return
    this.setState({ status: AudioPlayerStatus.Idle })
  }

  /** Simulates a resource/stream error: 'error' event first, then Idle (like the real player). */
  simulateError(message = 'stream failed'): void {
    for (const listener of this.errorListeners) listener(new Error(message))
    if (this.state.status !== AudioPlayerStatus.Idle) this.setState({ status: AudioPlayerStatus.Idle })
  }

  setPlaybackDuration(ms: number): void {
    if (this.state.status === AudioPlayerStatus.Idle) return
    this.state = { ...this.state, playbackDuration: ms }
  }
}

export interface FakeHandle extends PlaybackHandle {
  resource: PlaybackResource & { volume: { setVolume(value: number): void; volume: number } }
  stop: ReturnType<typeof vi.fn<() => void>>
  volumes: number[]
  stopped: boolean
}

export class FakeStreamer implements TrackStreamer {
  readonly opened: Track[] = []
  readonly handles: FakeHandle[] = []
  /** URL → error thrown by open() once for that URL. */
  readonly failures = new Map<string, Error>()
  /** When set, every open() throws this error. */
  alwaysFail: Error | null = null

  open(track: Track): PlaybackHandle {
    this.opened.push(track)
    const failure = this.failures.get(track.url) ?? this.alwaysFail
    if (failure) {
      if (this.failures.has(track.url)) this.failures.delete(track.url)
      throw failure
    }
    const volumes: number[] = []
    const volume = {
      volume: 1,
      setVolume(value: number) {
        volumes.push(value)
        volume.volume = value
      },
    }
    const handle: FakeHandle = {
      resource: { volume },
      stop: vi.fn(() => {
        handle.stopped = true
      }),
      volumes,
      stopped: false,
    }
    this.handles.push(handle)
    return handle
  }

  get lastHandle(): FakeHandle {
    const handle = this.handles.at(-1)
    if (!handle) throw new Error('No handle was opened')
    return handle
  }
}

export interface FakeConnection {
  destroy: ReturnType<typeof vi.fn<() => void>>
}

export class FakeConnector implements VoiceConnector {
  readonly requests: VoiceConnectRequest[] = []
  readonly connections: FakeConnection[] = []
  failNext: Error | null = null
  /** When set, connect() waits for release() before resolving. */
  private gate: { promise: Promise<void>; release: () => void } | null = null

  hold(): void {
    let release!: () => void
    const promise = new Promise<void>((resolve) => {
      release = resolve
    })
    this.gate = { promise, release }
  }

  release(): void {
    this.gate?.release()
    this.gate = null
  }

  async connect(request: VoiceConnectRequest): Promise<VoiceConnectionLike> {
    this.requests.push(request)
    if (this.failNext) {
      const error = this.failNext
      this.failNext = null
      throw error
    }
    if (this.gate) await this.gate.promise
    const connection: FakeConnection = { destroy: vi.fn() }
    this.connections.push(connection)
    return connection
  }

  /** Simulates an unrecoverable voice disconnect reported for the most recent connection. */
  simulateConnectionLost(index = this.requests.length - 1): void {
    const request = this.requests[index]
    if (!request) throw new Error('No connect request recorded')
    request.onLost()
  }
}

export class FakeNotifier implements SessionNotifier {
  readonly sent: Array<{ channelId: string; embed: EmbedBuilder }> = []

  async send(channelId: string, embed: EmbedBuilder): Promise<void> {
    this.sent.push({ channelId, embed })
  }

  /** Serialized embeds for assertions. */
  json(): Array<Record<string, unknown>> {
    return this.sent.map((item) => item.embed.toJSON() as Record<string, unknown>)
  }

  titles(): Array<string | null> {
    return this.sent.map((item) => item.embed.toJSON().title ?? null)
  }

  clear(): void {
    this.sent.length = 0
  }
}

export function makeTrack(n: number, overrides: Partial<Track> = {}): Track {
  const videoId = `vid${String(n).padStart(8, '0')}`
  return {
    id: `track-${n}`,
    title: `Track ${n}`,
    artist: `Artist ${n}`,
    durationSec: 180,
    thumbnail: null,
    url: `https://www.youtube.com/watch?v=${videoId}`,
    displayUrl: `https://www.youtube.com/watch?v=${videoId}`,
    source: 'youtube',
    requestedById: 'user-1',
    requestedByTag: 'tester#0001',
    ...overrides,
  }
}

export function resolved(tracks: Track[], overrides: Partial<ResolvedTracks> = {}): ResolvedTracks {
  return { tracks, kind: 'search', ...overrides }
}

export const flushPromises = async (): Promise<void> => {
  await Promise.resolve()
  await Promise.resolve()
}
