import { createAudioResource, StreamType } from '@discordjs/voice'
import { ToolError, UserError, type Track } from '../../types.js'
import { stderrReportsError, youtubeErrorFromStderr, type StreamProcessLike, type YtDlp } from './youtube.js'

/** The subset of @discordjs/voice's AudioResource needed by playback sessions. */
export interface PlaybackResource {
  volume?: { setVolume(value: number): void } | null
  /**
   * Final playable output stream (the FFmpeg/Opus pipeline). Destroying it with an error is the
   * only reliable way to surface a yt-dlp failure to the AudioPlayer: FFmpeg swallows errors on
   * its stdin (yt-dlp's stdout) and simply exits, which otherwise looks like the track ending.
   */
  playStream?: { destroy(error?: Error): void; destroyed?: boolean } | null
}

export interface PlaybackHandle {
  resource: PlaybackResource
  /** Stops the underlying download/extraction process. Safe to call more than once. */
  stop(): void
}

/** Opens an audio stream for a track. Abstracted so playback sessions can be tested without ffmpeg. */
export interface TrackStreamer {
  open(track: Track): PlaybackHandle
}

/**
 * Streams audio through `yt-dlp -o - <url>` piped into FFmpeg (via @discordjs/voice / prism-media),
 * which transcodes to Opus for Discord. FFmpeg is resolved from the bundled `ffmpeg-static` package.
 */
export class YtDlpStreamer implements TrackStreamer {
  constructor(private readonly ytdlp: YtDlp) {}

  open(track: Track): PlaybackHandle {
    let process: StreamProcessLike
    try {
      process = this.ytdlp.spawnStream(track.url)
    } catch (error) {
      throw this.streamStartError(error)
    }

    let resource: PlaybackResource
    try {
      resource = createAudioResource(process.stdout, {
        inputType: StreamType.Arbitrary,
        inlineVolume: true,
        metadata: track,
      })
    } catch (error) {
      try {
        process.kill()
      } catch {
        // Process may already be gone.
      }
      throw this.streamStartError(error)
    }

    let stopped = false
    let failureSent = false
    let stderr = ''
    const stdout = process.stdout

    const fail = (message: string): void => {
      if (stopped || failureSent) return
      failureSent = true
      const error = new UserError(message)
      const output = resource.playStream
      // Prefer the resource's output stream so the AudioPlayer sees the error. Fall back to stdout
      // only when the resource exposes no playStream (e.g. simplified fakes in tests).
      if (output && typeof output.destroy === 'function' && !output.destroyed) {
        output.destroy(error)
      } else if (!stdout.destroyed && !stdout.readableEnded) {
        stdout.destroy(error)
      }
      try {
        process.kill()
      } catch {
        // Process already exited.
      }
    }

    process.stderr?.on('data', (chunk: Buffer | string) => {
      stderr = (stderr + String(chunk)).slice(-4096)
      // React as soon as yt-dlp prints its ERROR line, before FFmpeg reaches EOF on stdout and the
      // failure is mistaken for the end of the track.
      if (stderrReportsError(stderr)) fail(youtubeErrorFromStderr(stderr).message)
    })

    process.on('error', (error: NodeJS.ErrnoException) => {
      if (error.code === 'ENOENT') {
        fail(
          `yt-dlp was not found (${this.ytdlp.binaryPath}). Run "npm run setup:tools" to download it, or set YTDLP_PATH.`,
        )
      } else {
        fail('yt-dlp could not be started.')
      }
    })
    process.on('close', (code) => {
      if (stopped || code === null || code === 0) return
      fail(youtubeErrorFromStderr(stderr).message)
    })

    return {
      resource,
      stop: () => {
        if (stopped) return
        stopped = true
        try {
          process.kill()
        } catch {
          // Process may already have exited.
        }
      },
    }
  }

  private streamStartError(error: unknown): Error {
    if (error instanceof UserError || error instanceof ToolError) return error
    const code = (error as NodeJS.ErrnoException | null)?.code
    if (code === 'ENOENT') {
      return new ToolError(
        `yt-dlp was not found (${this.ytdlp.binaryPath}). Run "npm run setup:tools" to download it, or set YTDLP_PATH.`,
      )
    }
    const message = error instanceof Error ? error.message : String(error)
    if (/ffmpeg|avconv/i.test(message)) {
      return new ToolError(
        'FFmpeg was not found. Run "npm install" (which downloads ffmpeg-static) or put ffmpeg on your PATH.',
      )
    }
    return new UserError('Could not start audio playback.')
  }
}
