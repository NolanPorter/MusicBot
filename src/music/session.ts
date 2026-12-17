import { AudioPlayerStatus } from '@discordjs/voice'
import type { EmbedBuilder } from 'discord.js'
import { silentLogger, type Logger } from '../logger.js'
import { UserError, type LoopMode, type Track } from '../types.js'
import { truncate } from '../utils/format.js'
import { COLORS, errorEmbed, noticeEmbed, nowPlayingEmbed, type NowPlayingInfo } from './embeds.js'
import type { AudioPlayerLike, PlayerStateLike } from './player-types.js'
import type { AdvanceReason, MusicQueue } from './queue.js'
import type { PlaybackHandle, TrackStreamer } from './sources/streamer.js'
import type { VoiceConnectionLike } from './voice.js'

export interface SessionDeps {
  guildId: string
  queue: MusicQueue
  player: AudioPlayerLike
  streamer: TrackStreamer
  /** Sends a notification embed to a text channel. Failures must never surface as unhandled rejections. */
  notify: (channelId: string, embed: EmbedBuilder) => void
  /** Called once when the session shuts down for any reason (stop, idle timeout, connection loss). */
  onDestroyed: (session: GuildSession) => void
  idleDisconnectMs: number
  initialVolume?: number
  logger?: Logger
}

export interface SkipResult {
  skipped: Track
  next: Track | null
}

export interface NowPlayingSnapshot {
  track: Track
  info: NowPlayingInfo
}

interface AdvanceOptions {
  /** Announce the next track with a "Now playing" embed. */
  announce: boolean
  /** Announce that the queue finished when there is no next track. */
  notifyFinished: boolean
}

function describeIdle(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000))
  if (seconds < 60) return `${seconds} second${seconds === 1 ? '' : 's'}`
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes} minute${minutes === 1 ? '' : 's'}`
  const hours = Math.round(minutes / 60)
  return `${hours} hour${hours === 1 ? '' : 's'}`
}

function errorDetail(error: unknown): string {
  if (error instanceof Error) {
    if (error.message.trim()) return error.message.trim()
    return 'Unknown playback error.'
  }
  const text = String(error ?? '').trim()
  return text || 'Unknown playback error.'
}

function plain(text: string, max: number): string {
  return truncate(text.replace(/\s+/g, ' ').trim(), max)
}

/**
 * One guild's playback session: a MusicQueue, an AudioPlayer, a voice connection, and the rules that
 * tie them together (natural track end, skip, playback error, loop modes, idle disconnect).
 *
 * Advancing always runs from the AudioPlayer's transition back to Idle:
 * - natural end  -> advance('ended')   - track and queue loops apply
 * - /skip        -> advance('skipped') - bypasses track loop, still cycles the queue under queue loop
 * - playback err -> advance('error')   - the broken track is dropped and never requeued
 */
export class GuildSession {
  readonly guildId: string
  readonly queue: MusicQueue
  readonly player: AudioPlayerLike

  private readonly streamer: TrackStreamer
  private readonly notifyFn: SessionDeps['notify']
  private readonly onDestroyedFn: SessionDeps['onDestroyed']
  private readonly idleDisconnectMs: number
  private readonly logger: Logger

  private connection: VoiceConnectionLike | null = null
  private _voiceChannelId: string | null = null
  private _notifyChannelId: string | null = null
  private handle: PlaybackHandle | null = null
  private _volume: number
  private _destroyed = false

  /** Set immediately before a programmatic stop caused by /skip. */
  private skipRequested = false
  /** Set by the player's 'error' event, consumed by the following Idle transition. */
  private currentFailed = false
  private lastPlaybackError = ''
  private idleTimer: ReturnType<typeof setTimeout> | null = null

  constructor(deps: SessionDeps) {
    this.guildId = deps.guildId
    this.queue = deps.queue
    this.player = deps.player
    this.streamer = deps.streamer
    this.notifyFn = deps.notify
    this.onDestroyedFn = deps.onDestroyed
    this.idleDisconnectMs = Math.max(0, deps.idleDisconnectMs)
    this.logger = deps.logger ?? silentLogger
    const initial = deps.initialVolume ?? 100
    this._volume = Math.min(100, Math.max(0, Math.round(initial)))

    this.player.on('stateChange', (oldState, newState) => this.onPlayerStateChange(oldState, newState))
    this.player.on('error', (error) => {
      this.currentFailed = true
      this.lastPlaybackError = errorDetail(error)
      this.logger.warn(`Playback error in guild ${this.guildId}: ${this.lastPlaybackError}`)
    })
  }

  get isDestroyed(): boolean {
    return this._destroyed
  }

  /** True once joinVoiceChannel succeeded and the session has not shut down. */
  get isConnected(): boolean {
    return this.connection !== null && !this._destroyed
  }

  get voiceChannelId(): string | null {
    return this._voiceChannelId
  }

  get notifyChannelId(): string | null {
    return this._notifyChannelId
  }

  get volume(): number {
    return this._volume
  }

  get currentTrack(): Track | null {
    return this.queue.current
  }

  /** True when nothing is playing and the player is Idle, so newly added tracks should start. */
  get isIdle(): boolean {
    return !this._destroyed && this.queue.current === null && this.player.state.status === AudioPlayerStatus.Idle
  }

  setNotifyChannel(channelId: string): void {
    this._notifyChannelId = channelId
  }

  /** Attaches a freshly opened voice connection. Returns false (and destroys it) if the session already ended. */
  attachConnection(connection: VoiceConnectionLike, voiceChannelId: string): boolean {
    if (this._destroyed) {
      try {
        connection.destroy()
      } catch {
        // Connection already gone.
      }
      return false
    }
    this.connection = connection
    this._voiceChannelId = voiceChannelId
    return true
  }

  /** Called by the session manager when the voice connection is unrecoverably lost. */
  handleConnectionLost(): void {
    if (this._destroyed) return
    this.send(noticeEmbed('Lost connection to the voice channel. Playback stopped and the queue was cleared.', COLORS.warning))
    this.teardown()
  }

  /**
   * Starts the first queued track when nothing is playing. Used after /play adds tracks to an idle
   * session (fresh or still connected during the idle grace period).
   */
  beginPlayback(): Track | null {
    if (this._destroyed || this.queue.current !== null) return this.queue.current
    this.cancelIdleTimer()
    const next = this.queue.advance('ended')
    if (!next) return null
    this.startCurrent(false)
    return this.queue.current
  }

  skip(): SkipResult {
    if (this._destroyed || !this.queue.current) throw new UserError('Nothing is playing right now.')
    const skipped = this.queue.current
    this.skipRequested = true
    this.disposeHandle()
    if (this.player.state.status === AudioPlayerStatus.Idle) {
      this.skipRequested = false
      this.advanceAfterStop('skipped', { announce: false, notifyFinished: false })
    } else {
      this.player.stop(true)
      // The real AudioPlayer emits the Idle transition synchronously. If a custom player did not,
      // fall back to advancing here so /skip can never leave the session stuck.
      if (this.skipRequested && !this._destroyed) {
        this.skipRequested = false
        this.advanceAfterStop('skipped', { announce: false, notifyFinished: false })
      }
    }
    return { skipped, next: this.queue.current }
  }

  pause(): NowPlayingSnapshot {
    this.requireNowPlaying()
    const status = this.player.state.status
    if (status === AudioPlayerStatus.Paused || status === AudioPlayerStatus.AutoPaused) {
      throw new UserError('Playback is already paused.')
    }
    if (status !== AudioPlayerStatus.Playing) {
      throw new UserError('The track is still loading. Try again in a moment.')
    }
    this.player.pause()
    return this.requireNowPlaying()
  }

  resume(): NowPlayingSnapshot {
    this.requireNowPlaying()
    const status = this.player.state.status
    if (status === AudioPlayerStatus.Paused || status === AudioPlayerStatus.AutoPaused) {
      this.player.unpause()
      return this.requireNowPlaying()
    }
    if (status === AudioPlayerStatus.Playing) throw new UserError('Playback isn’t paused.')
    throw new UserError('The track is still loading. Try again in a moment.')
  }

  getNowPlaying(): NowPlayingSnapshot | null {
    const track = this.queue.current
    if (!track || this._destroyed) return null
    const status = this.player.state.status
    const paused = status === AudioPlayerStatus.Paused || status === AudioPlayerStatus.AutoPaused
    const positionMs =
      status === AudioPlayerStatus.Playing || status === AudioPlayerStatus.Paused || status === AudioPlayerStatus.AutoPaused
        ? Math.max(0, this.player.state.playbackDuration ?? 0)
        : 0
    return {
      track,
      info: {
        queueLength: this.queue.size,
        loop: this.queue.loop,
        paused,
        positionMs,
      },
    }
  }

  setLoop(mode: LoopMode): LoopMode {
    if (mode !== 'off' && mode !== 'track' && mode !== 'queue') {
      throw new UserError('Loop mode must be off, track, or queue.')
    }
    this.queue.loop = mode
    return mode
  }

  setVolume(percent: number): number {
    if (!Number.isInteger(percent) || percent < 0 || percent > 100) {
      throw new UserError('Volume must be a whole number from 0 to 100.')
    }
    this._volume = percent
    this.applyVolume()
    return this._volume
  }

  /** Stops everything silently and leaves the voice channel. Idempotent. */
  destroy(): void {
    this.teardown()
  }

  private requireNowPlaying(): NowPlayingSnapshot {
    const snapshot = this.getNowPlaying()
    if (!snapshot) throw new UserError('Nothing is playing right now.')
    return snapshot
  }

  private onPlayerStateChange(oldState: PlayerStateLike, newState: PlayerStateLike): void {
    if (this._destroyed) return
    if (newState.status !== AudioPlayerStatus.Idle || oldState.status === AudioPlayerStatus.Idle) return

    const skipped = this.skipRequested
    const failed = !skipped && this.currentFailed
    const detail = this.lastPlaybackError
    this.skipRequested = false
    this.currentFailed = false
    this.lastPlaybackError = ''
    this.disposeHandle()

    if (skipped) {
      this.advanceAfterStop('skipped', { announce: false, notifyFinished: false })
      return
    }
    if (failed) {
      const failedTrack = this.queue.current
      this.send(
        errorEmbed(`Couldn't play "${plain(failedTrack?.title ?? 'the track', 80)}": ${detail || 'Playback failed.'}`),
      )
      this.advanceAfterStop('error', { announce: true, notifyFinished: true })
      return
    }
    this.advanceAfterStop('ended', { announce: true, notifyFinished: true })
  }

  private advanceAfterStop(reason: AdvanceReason, options: AdvanceOptions): void {
    const next = this.queue.advance(reason)
    if (!next) {
      if (options.notifyFinished) this.onQueueFinished()
      else this.scheduleIdleDisconnect()
      return
    }
    this.startCurrent(options.announce)
  }

  private startCurrent(announce: boolean): void {
    if (this._destroyed) return
    const track = this.queue.current
    if (!track) {
      this.onQueueFinished()
      return
    }
    this.cancelIdleTimer()
    this.currentFailed = false
    this.lastPlaybackError = ''

    let handle: PlaybackHandle
    try {
      handle = this.streamer.open(track)
    } catch (error) {
      this.handleStreamFailure(track, error)
      return
    }

    this.handle = handle
    this.applyVolume()
    try {
      this.player.play(handle.resource)
    } catch (error) {
      this.handle = null
      this.disposeHandle(handle)
      this.handleStreamFailure(track, error)
      return
    }

    if (announce && !this._destroyed) {
      const snapshot = this.getNowPlaying()
      if (snapshot) this.send(nowPlayingEmbed(snapshot.track, snapshot.info))
    }
  }

  /** Handles a failure to even open the stream (missing yt-dlp/ffmpeg, spawn error) and moves on. */
  private handleStreamFailure(track: Track, error: unknown): void {
    const detail = errorDetail(error)
    this.logger.warn(`Could not open stream for "${track.title}" in guild ${this.guildId}: ${detail}`)
    this.send(errorEmbed(`Couldn't play "${plain(track.title, 80)}": ${detail}`))
    this.advanceAfterStop('error', { announce: true, notifyFinished: true })
  }

  private onQueueFinished(): void {
    const wait = describeIdle(this.idleDisconnectMs)
    this.send(
      noticeEmbed(`Queue finished. Add more with \`/play\` — I’ll leave the voice channel in ${wait} if nothing else plays.`),
    )
    this.scheduleIdleDisconnect()
  }

  private scheduleIdleDisconnect(): void {
    this.cancelIdleTimer()
    if (this._destroyed) return
    this.idleTimer = setTimeout(() => {
      this.idleTimer = null
      this.handleIdleTimeout()
    }, this.idleDisconnectMs)
    // Don't keep the process alive just for an idle voice connection.
    ;(this.idleTimer as { unref?: () => void }).unref?.()
  }

  private handleIdleTimeout(): void {
    if (this._destroyed) return
    if (this.queue.current !== null || this.player.state.status !== AudioPlayerStatus.Idle) return
    this.send(noticeEmbed('Left the voice channel after being idle. Use `/play` to start again.'))
    this.teardown()
  }

  private cancelIdleTimer(): void {
    if (this.idleTimer !== null) {
      clearTimeout(this.idleTimer)
      this.idleTimer = null
    }
  }

  private applyVolume(): void {
    const volume = this.handle?.resource.volume
    if (!volume || typeof volume.setVolume !== 'function') return
    try {
      volume.setVolume(this._volume / 100)
    } catch (error) {
      this.logger.warn(`Could not change volume in guild ${this.guildId}: ${errorDetail(error)}`)
    }
  }

  private disposeHandle(handle: PlaybackHandle | null = this.handle): void {
    this.handle = null
    if (!handle) return
    try {
      handle.stop()
    } catch (error) {
      this.logger.warn(`Could not stop playback process in guild ${this.guildId}: ${errorDetail(error)}`)
    }
  }

  private send(embed: EmbedBuilder): void {
    const channelId = this._notifyChannelId
    if (!channelId) return
    try {
      this.notifyFn(channelId, embed)
    } catch (error) {
      this.logger.warn(`Could not send notification in guild ${this.guildId}: ${errorDetail(error)}`)
    }
  }

  private teardown(): void {
    if (this._destroyed) return
    this._destroyed = true
    this.cancelIdleTimer()
    this.queue.reset()
    this.skipRequested = false
    this.currentFailed = false
    this.lastPlaybackError = ''
    this.disposeHandle()
    try {
      this.player.stop(true)
    } catch {
      // Player was already stopped.
    }
    const connection = this.connection
    this.connection = null
    this._voiceChannelId = null
    if (connection) {
      try {
        connection.destroy()
      } catch {
        // Connection was already destroyed.
      }
    }
    this.onDestroyedFn(this)
  }
}
