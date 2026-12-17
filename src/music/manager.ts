import { createAudioPlayer } from '@discordjs/voice'
import type { EmbedBuilder } from 'discord.js'
import { silentLogger, type Logger } from '../logger.js'
import { UserError, type LoopMode, type Requester, type Track } from '../types.js'
import type { AudioPlayerLike } from './player-types.js'
import { MusicQueue } from './queue.js'
import type { ResolvedTracks, ResolveOptions } from './resolver.js'
import { GuildSession, type NowPlayingSnapshot, type SkipResult } from './session.js'
import type { TrackStreamer } from './sources/streamer.js'
import type { VoiceConnector } from './voice.js'

/** Sends an embed to a text channel. Implemented with discord.js in production, faked in tests. */
export interface SessionNotifier {
  send(channelId: string, embed: EmbedBuilder): Promise<void>
}

export type ResolveInputFn = (
  input: string,
  requester: Requester,
  options?: ResolveOptions,
) => Promise<ResolvedTracks>

export interface PlayRequest {
  guildId: string
  voiceChannelId: string
  /** Text channel that receives now-playing / queue-finished notifications. */
  notifyChannelId: string
  /** Guild voice adapter creator passed through to joinVoiceChannel. */
  adapterCreator: unknown
  requester: Requester
  input: string
  limit?: number
}

export interface PlayOutcome {
  resolved: ResolvedTracks
  /** Tracks that fit into the queue (may be fewer than resolved.tracks). */
  added: Track[]
  /** Tracks that did not fit because the upcoming queue was full. */
  dropped: Track[]
  /** True when playback started immediately (the session was idle). */
  startedPlaying: boolean
  /** 1-based position of the first added track in the upcoming queue, or 0 when it started playing. */
  position: number
  /** Number of tracks in the upcoming queue (excluding the current track) after adding. */
  upcomingCount: number
}

export interface MusicManagerDeps {
  connector: VoiceConnector
  streamer: TrackStreamer
  notifier: SessionNotifier
  resolve: ResolveInputFn
  /** Injectable AudioPlayer factory for tests. */
  createPlayer?: () => AudioPlayerLike
  maxQueueSize?: number
  idleDisconnectMs?: number
  initialVolume?: number
  random?: () => number
  logger?: Logger
}

function describeError(error: unknown): string {
  if (error instanceof Error && error.message) return error.message
  return String(error)
}

const defaultCreatePlayer = (): AudioPlayerLike => createAudioPlayer() as unknown as AudioPlayerLike

/**
 * Owns one GuildSession per guild and exposes the playback operations used by slash commands.
 * All Discord-specific I/O is injected, so the whole playback flow is unit-testable.
 */
export class MusicManager {
  readonly maxQueueSize: number
  readonly idleDisconnectMs: number
  private readonly initialVolume: number
  private readonly deps: MusicManagerDeps
  private readonly logger: Logger
  private readonly createPlayer: () => AudioPlayerLike
  private readonly sessions = new Map<string, GuildSession>()
  /** Per-guild serialization of /play so two concurrent requests cannot open two connections. */
  private readonly locks = new Map<string, Promise<void>>()
  /** Resolve-phase AbortControllers for pending /play calls, cancelled by /stop and shutdown. */
  private readonly pendingPlay = new Map<string, AbortController>()

  constructor(deps: MusicManagerDeps) {
    this.deps = deps
    this.logger = deps.logger ?? silentLogger
    this.maxQueueSize = deps.maxQueueSize ?? 100
    this.idleDisconnectMs = deps.idleDisconnectMs ?? 300_000
    this.initialVolume = deps.initialVolume ?? 100
    this.createPlayer = deps.createPlayer ?? defaultCreatePlayer
  }

  getSession(guildId: string): GuildSession | null {
    const session = this.sessions.get(guildId)
    return session && !session.isDestroyed ? session : null
  }

  /**
   * Resolves `/play` input, joins the requester's voice channel when needed, and queues (or starts)
   * the resulting tracks. Throws UserError for anything the user can fix.
   */
  async play(request: PlayRequest): Promise<PlayOutcome> {
    return this.withGuildLock(request.guildId, async () => {
      const controller = new AbortController()
      this.pendingPlay.set(request.guildId, controller)
      try {
        return await this.runPlay(request, controller.signal)
      } catch (error) {
        if (controller.signal.aborted) throw new UserError('Stopped before the request finished.')
        throw error
      } finally {
        if (this.pendingPlay.get(request.guildId) === controller) this.pendingPlay.delete(request.guildId)
      }
    })
  }

  private async runPlay(request: PlayRequest, signal: AbortSignal): Promise<PlayOutcome> {
    const busyError = (channelId: string): UserError =>
      new UserError(`I'm already connected to <#${channelId}>. Join that channel or use /stop first.`)

    const before = this.getSession(request.guildId)
    if (before?.isConnected && before.voiceChannelId && before.voiceChannelId !== request.voiceChannelId) {
      throw busyError(before.voiceChannelId)
    }
    if (before) before.setNotifyChannel(request.notifyChannelId)

    const resolved = await this.deps.resolve(request.input, request.requester, {
      limit: request.limit,
      signal,
    })
    if (signal.aborted) throw new UserError('Stopped before the request finished.')
    if (resolved.tracks.length === 0) throw new UserError('Nothing playable was found.')

    let session = this.getSession(request.guildId)
    // The session may have been stopped or changed channel while the resolver was running.
    if (session?.isConnected && session.voiceChannelId && session.voiceChannelId !== request.voiceChannelId) {
      throw busyError(session.voiceChannelId)
    }

    const fullError = `The queue is full (${this.maxQueueSize} tracks max). Wait for some tracks to finish, or use /remove or /stop.`
    if (!session) {
      const queue = new MusicQueue({ maxSize: this.maxQueueSize, random: this.deps.random })
      session = new GuildSession({
        guildId: request.guildId,
        queue,
        player: this.createPlayer(),
        streamer: this.deps.streamer,
        notify: (channelId, embed) => this.sendNotification(channelId, embed),
        onDestroyed: (destroyed) => {
          if (this.sessions.get(request.guildId) === destroyed) this.sessions.delete(request.guildId)
        },
        idleDisconnectMs: this.idleDisconnectMs,
        initialVolume: this.initialVolume,
        logger: this.logger,
      })
      this.sessions.set(request.guildId, session)
    }
    const target = session
    target.setNotifyChannel(request.notifyChannelId)

    if (target.queue.remainingCapacity <= 0) {
      // A brand-new session has no connection to clean up; an existing one stays as it is.
      if (!target.isConnected) target.destroy()
      throw new UserError(fullError)
    }

    if (!target.isConnected) {
      try {
        const connection = await this.deps.connector.connect({
          guildId: request.guildId,
          channelId: request.voiceChannelId,
          adapterCreator: request.adapterCreator,
          player: target.player,
          onLost: () => this.onConnectionLost(target),
        })
        if (signal.aborted || target.isDestroyed) {
          try {
            connection.destroy()
          } catch {
            // Connection was already closed.
          }
          throw new UserError('Stopped before the request finished.')
        }
        if (!target.attachConnection(connection, request.voiceChannelId)) {
          throw new UserError('Stopped before the request finished.')
        }
      } catch (error) {
        if (!target.isConnected) target.destroy()
        if (error instanceof UserError) throw error
        this.logger.error(`Voice connection failed in guild ${request.guildId}: ${describeError(error)}`)
        throw new UserError('Could not join that voice channel. Check that I have Connect and Speak permissions there.')
      }
    }

    const wasIdle = target.isIdle
    const { added, dropped } = target.queue.add(resolved.tracks)
    if (added.length === 0) {
      if (!target.isConnected) target.destroy()
      throw new UserError(fullError)
    }

    let position: number
    let startedPlaying = false
    if (wasIdle) {
      target.beginPlayback()
      startedPlaying = target.currentTrack !== null
      position = 0
    } else {
      position = target.queue.size - added.length + 1
    }

    return {
      resolved,
      added,
      dropped,
      startedPlaying,
      position,
      upcomingCount: target.queue.size,
    }
  }

  /** Stops the guild's session (if any) and clears its queue. Returns false when nothing was active. */
  stop(guildId: string): boolean {
    const pending = this.pendingPlay.get(guildId)
    if (pending) {
      pending.abort()
      this.pendingPlay.delete(guildId)
    }
    const session = this.getSession(guildId)
    if (!session) return Boolean(pending)
    session.destroy()
    return true
  }

  skip(guildId: string): SkipResult {
    return this.requirePlaying(guildId, 'Nothing is playing right now.').skip()
  }

  pause(guildId: string): NowPlayingSnapshot {
    return this.requirePlaying(guildId, 'Nothing is playing right now.').pause()
  }

  resume(guildId: string): NowPlayingSnapshot {
    return this.requirePlaying(guildId, 'Nothing is playing right now.').resume()
  }

  nowPlaying(guildId: string): NowPlayingSnapshot | null {
    return this.getSession(guildId)?.getNowPlaying() ?? null
  }

  remove(guildId: string, position: number): Track {
    const session = this.requirePlaying(guildId, 'Nothing is queued right now.')
    const removed = session.queue.remove(position)
    if (!removed) {
      if (session.queue.size === 0) throw new UserError('The upcoming queue is empty — there is nothing to remove.')
      throw new UserError(`No track at position ${position}. Use /queue to see positions 1 to ${session.queue.size}.`)
    }
    return removed
  }

  shuffle(guildId: string): number {
    const session = this.requirePlaying(guildId, 'Nothing is queued right now.')
    if (session.queue.size < 2) throw new UserError('Need at least 2 upcoming tracks to shuffle.')
    session.queue.shuffle()
    return session.queue.size
  }

  setLoop(guildId: string, mode: LoopMode): LoopMode {
    const session = this.requirePlaying(guildId, 'Nothing is playing right now. Start something with /play first.')
    return session.setLoop(mode)
  }

  setVolume(guildId: string, percent: number): number {
    const session = this.requirePlaying(guildId, 'Nothing is playing right now. Start something with /play first.')
    return session.setVolume(percent)
  }

  getVolume(guildId: string): number {
    return this.getSession(guildId)?.volume ?? this.initialVolume
  }

  /** Destroys every session silently (used on shutdown). */
  destroyAll(): void {
    for (const controller of this.pendingPlay.values()) controller.abort()
    this.pendingPlay.clear()
    for (const session of this.sessions.values()) session.destroy()
    this.sessions.clear()
  }

  private requirePlaying(guildId: string, message: string): GuildSession {
    const session = this.getSession(guildId)
    if (!session) throw new UserError(message)
    return session
  }

  private onConnectionLost(session: GuildSession): void {
    if (session.isDestroyed) return
    this.logger.warn(`Voice connection lost in guild ${session.guildId}; clearing the session.`)
    session.handleConnectionLost()
  }

  private sendNotification(channelId: string, embed: EmbedBuilder): void {
    const logFailure = (error: unknown): void => {
      this.logger.warn(`Could not send notification to channel ${channelId}: ${describeError(error)}`)
    }
    try {
      void Promise.resolve(this.deps.notifier.send(channelId, embed)).catch(logFailure)
    } catch (error) {
      logFailure(error)
    }
  }

  private withGuildLock<T>(guildId: string, task: () => Promise<T>): Promise<T> {
    const previous = this.locks.get(guildId) ?? Promise.resolve()
    const run = previous.then(task)
    const marker = run.then(
      () => undefined,
      () => undefined,
    )
    this.locks.set(guildId, marker)
    void marker.then(() => {
      if (this.locks.get(guildId) === marker) this.locks.delete(guildId)
    })
    return run
  }
}
