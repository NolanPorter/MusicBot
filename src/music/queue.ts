import type { LoopMode, Track } from '../types.js'

export type AdvanceReason = 'ended' | 'skipped' | 'error'

export interface MusicQueueOptions {
  /** Maximum number of upcoming tracks (the currently playing track is not counted). */
  maxSize: number
  /** Injectable RNG for deterministic shuffles (must return [0, 1)). */
  random?: () => number
}

export interface AddResult {
  added: Track[]
  dropped: Track[]
}

/**
 * Pure queue bookkeeping: current track, upcoming tracks, loop mode, and shuffle/remove operations.
 * Playback and voice connections live in GuildSession.
 */
export class MusicQueue {
  readonly maxSize: number
  private readonly random: () => number
  private upcoming: Track[] = []
  current: Track | null = null
  loop: LoopMode = 'off'

  constructor(options: MusicQueueOptions) {
    if (!Number.isInteger(options.maxSize) || options.maxSize < 1) {
      throw new RangeError('maxSize must be a positive integer')
    }
    this.maxSize = options.maxSize
    this.random = options.random ?? Math.random
  }

  /** Number of upcoming tracks. */
  get size(): number {
    return this.upcoming.length
  }

  /** True when nothing is playing and nothing is queued. */
  get isEmpty(): boolean {
    return this.current === null && this.upcoming.length === 0
  }

  get upcomingTracks(): readonly Track[] {
    return this.upcoming
  }

  get remainingCapacity(): number {
    return Math.max(0, this.maxSize - this.upcoming.length)
  }

  /** Appends as many tracks as fit, returning added and overflow tracks. */
  add(tracks: readonly Track[]): AddResult {
    const capacity = this.remainingCapacity
    const added = tracks.slice(0, capacity)
    const dropped = tracks.slice(capacity)
    this.upcoming.push(...added)
    return { added, dropped }
  }

  /**
   * Moves to the next track.
   * - `ended`: natural end of the track; obeys `track` and `queue` loop modes.
   * - `skipped`: user skip; bypasses track-loop, still cycles the current track under queue-loop.
   * - `error`: failed playback; the broken track is dropped and never requeued.
   */
  advance(reason: AdvanceReason): Track | null {
    const previous = this.current
    if (previous) {
      if (this.loop === 'track' && reason === 'ended') {
        return previous
      }
      if (this.loop === 'queue' && reason !== 'error') {
        this.upcoming.push(previous)
      }
    }
    this.current = this.upcoming.shift() ?? null
    return this.current
  }

  /** Removes the upcoming track at a 1-based position. Returns null when out of range. */
  remove(position: number): Track | null {
    if (!Number.isInteger(position) || position < 1 || position > this.upcoming.length) return null
    const [removed] = this.upcoming.splice(position - 1, 1)
    return removed ?? null
  }

  /** Shuffles the upcoming tracks in place using Fisher–Yates. */
  shuffle(): void {
    for (let i = this.upcoming.length - 1; i > 0; i -= 1) {
      const j = Math.min(i, Math.floor(this.random() * (i + 1)))
      const a = this.upcoming[i]!
      const b = this.upcoming[j]!
      this.upcoming[i] = b
      this.upcoming[j] = a
    }
  }

  /** Removes and returns all upcoming tracks (current track is untouched). */
  clearUpcoming(): Track[] {
    return this.upcoming.splice(0, this.upcoming.length)
  }

  /** Clears the current track, upcoming tracks, and loop mode. */
  reset(): void {
    this.current = null
    this.upcoming = []
    this.loop = 'off'
  }
}
