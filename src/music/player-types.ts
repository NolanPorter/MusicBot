import type { AudioPlayerStatus } from '@discordjs/voice'
import type { PlaybackResource } from './sources/streamer.js'

/** Subset of @discordjs/voice's player state used by playback sessions. */
export interface PlayerStateLike {
  status: AudioPlayerStatus
  resource?: PlaybackResource | null
  playbackDuration?: number
}

/**
 * Minimal AudioPlayer contract used by GuildSession. The real @discordjs/voice AudioPlayer
 * satisfies it, and tests can supply a lightweight fake.
 */
export interface AudioPlayerLike {
  readonly state: PlayerStateLike
  play(resource: PlaybackResource): void
  stop(force?: boolean): boolean
  pause(interpolateSilence?: boolean): boolean
  unpause(): boolean
  on(event: 'stateChange', listener: (oldState: PlayerStateLike, newState: PlayerStateLike) => void): unknown
  on(event: 'error', listener: (error: Error) => void): unknown
}
