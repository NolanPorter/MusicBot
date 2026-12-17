export type LoopMode = 'off' | 'track' | 'queue'

export type TrackSource = 'youtube' | 'spotify' | 'search'

export interface TrackDraft {
  title: string
  artist: string
  durationSec: number | null
  thumbnail: string | null
  /** URL that yt-dlp streams the audio from (always a YouTube URL). */
  url: string
  /** Page shown to users (the original YouTube or Spotify link). */
  displayUrl: string
  source: TrackSource
}

export interface Track extends TrackDraft {
  /** Unique id for this queue entry. */
  id: string
  requestedById: string
  requestedByTag: string
}

export interface Requester {
  id: string
  tag: string
}

/** An error whose message is safe and useful to show directly to Discord users. */
export class UserError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'UserError'
  }
}

/** A local prerequisite (yt-dlp, ffmpeg, ...) is missing or misconfigured. */
export class ToolError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ToolError'
  }
}
