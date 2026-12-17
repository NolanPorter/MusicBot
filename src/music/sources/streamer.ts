import { createAudioResource, StreamType } from '@discordjs/voice'
import { ToolError, UserError, type Track } from '../../types.js'
import { youtubeErrorFromStderr, type StreamProcessLike, type YtDlp } from './youtube.js'

/** The subset of @discordjs/voice's AudioResource needed by playback sessions. */
export interface PlaybackResource {
  volume?: { setVolume(value: number): void } | null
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

    let stderr = ''
    process.stderr?.on('data', (chunk: Buffer | string) => {
      stderr = (stderr + String(chunk)).slice(-4096)
    })

    let stopped = false
    let resource: PlaybackResource
    try {
      resource = createAudioResource(process.stdout, {
        inputType: StreamType.Arbitrary,
        inlineVolume: true,
        metadata: track,
      })
    } catch (error) {
      stopped = true
      try {
        process.kill()
      } catch {
        // Process may already be gone.
      }
      throw this.streamStartError(error)
    }

    const stdout = process.stdout
    const fail = (message: string): void => {
      if (stopped || stdout.destroyed || stdout.readableEnded) return
      stdout.destroy(new UserError(message))
    }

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
