import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'

interface MockPlayStream {
  destroyed: boolean
  destroy: ReturnType<typeof vi.fn<(error?: Error) => void>>
}

vi.mock('@discordjs/voice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@discordjs/voice')>()
  return {
    ...actual,
    createAudioResource: vi.fn((input: unknown, options: unknown) => {
      const playStream: MockPlayStream = {
        destroyed: false,
        destroy: vi.fn((_error?: Error) => {
          playStream.destroyed = true
        }),
      }
      return { mocked: true, input, options, playStream }
    }),
  }
})

import { createAudioResource, StreamType } from '@discordjs/voice'
import { YtDlpStreamer } from '../src/music/sources/streamer.js'
import type { StreamProcessLike, YtDlp } from '../src/music/sources/youtube.js'
import { ToolError, UserError } from '../src/types.js'
import { makeTrack } from './helpers.js'

class FakeChild extends EventEmitter implements StreamProcessLike {
  stdout = new PassThrough()
  stderr: PassThrough | null = new PassThrough()
  killed = false
  kill = vi.fn((_signal?: NodeJS.Signals): boolean => {
    this.killed = true
    return true
  })
}

interface MockedResource {
  mocked: true
  input: unknown
  options: unknown
  playStream: MockPlayStream
}

function lastResource(): MockedResource {
  const result = vi.mocked(createAudioResource).mock.results.at(-1)
  if (!result || result.type !== 'return') throw new Error('createAudioResource was not called')
  return result.value as unknown as MockedResource
}

function lastDestroyedError(resource: MockedResource): Error | undefined {
  return resource.playStream.destroy.mock.calls.at(-1)?.[0]
}

function nextStreamError(stream: PassThrough): Promise<Error> {
  return new Promise((resolve) => stream.once('error', (error: Error) => resolve(error)))
}

const tick = (): Promise<void> => new Promise((resolve) => setImmediate(resolve))

function setup() {
  const child = new FakeChild()
  const spawnStream = vi.fn((_url: string): StreamProcessLike => child)
  const ytdlp = { binaryPath: '/fake/yt-dlp', spawnStream } as unknown as YtDlp
  const streamer = new YtDlpStreamer(ytdlp)
  return { child, spawnStream, streamer }
}

beforeEach(() => {
  vi.mocked(createAudioResource).mockClear()
})

describe('YtDlpStreamer.open', () => {
  it('spawns yt-dlp and wraps stdout in an inline-volume audio resource', () => {
    const { child, spawnStream, streamer } = setup()
    const track = makeTrack(1)
    const handle = streamer.open(track)

    expect(spawnStream).toHaveBeenCalledTimes(1)
    expect(spawnStream).toHaveBeenCalledWith(track.url)
    expect(createAudioResource).toHaveBeenCalledTimes(1)
    expect(createAudioResource).toHaveBeenCalledWith(child.stdout, {
      inputType: StreamType.Arbitrary,
      inlineVolume: true,
      metadata: track,
    })
    expect(handle.resource).toBe(vi.mocked(createAudioResource).mock.results[0]!.value)
  })

  it('stops the yt-dlp process when the handle is stopped, only once', () => {
    const { child, streamer } = setup()
    const handle = streamer.open(makeTrack(1))
    handle.stop()
    handle.stop()
    expect(child.kill).toHaveBeenCalledTimes(1)
    expect(child.killed).toBe(true)
  })

  it('tolerates a process that has already exited when stopped', () => {
    const { child, streamer } = setup()
    child.kill.mockImplementationOnce(() => {
      throw new Error('ESRCH')
    })
    const handle = streamer.open(makeTrack(1))
    expect(() => handle.stop()).not.toThrow()
  })
})

describe('YtDlpStreamer failure handling', () => {
  it('destroys the resource output with a friendly UserError when yt-dlp reports an error', () => {
    const { child, streamer } = setup()
    streamer.open(makeTrack(1))
    const resource = lastResource()

    child.stderr!.emit(
      'data',
      'WARNING: [youtube] something\nERROR: [youtube] abc: Private video. Sign in if you have been granted access\n',
    )

    expect(resource.playStream.destroy).toHaveBeenCalledTimes(1)
    const error = lastDestroyedError(resource)
    expect(error).toBeInstanceOf(UserError)
    expect(error?.message).toMatch(/private/i)
    expect(child.kill).toHaveBeenCalledTimes(1)
  })

  it('fails as soon as a complete ERROR line arrives, before the process exits', () => {
    const { child, streamer } = setup()
    streamer.open(makeTrack(1))
    const resource = lastResource()

    child.stderr!.emit('data', 'ERROR: [youtube] abc: Video unavailable\n')

    expect(resource.playStream.destroy).toHaveBeenCalledTimes(1)
    expect(lastDestroyedError(resource)?.message).toMatch(/unavailable/i)

    // The close event that follows must not report the failure a second time.
    child.emit('close', 1, null)
    expect(resource.playStream.destroy).toHaveBeenCalledTimes(1)
    expect(child.kill).toHaveBeenCalledTimes(1)
  })

  it('treats a partial ERROR line and clean-looking end-of-stdout as a failure once yt-dlp exits non-zero', () => {
    const { child, streamer } = setup()
    streamer.open(makeTrack(1))
    const resource = lastResource()

    child.stderr!.emit('data', 'ERROR: [youtube] abc: Video unavail')
    expect(resource.playStream.destroy).not.toHaveBeenCalled()

    child.emit('close', 1, null)
    expect(resource.playStream.destroy).toHaveBeenCalledTimes(1)
    expect(lastDestroyedError(resource)?.message).toBe('YouTube error: Video unavail')
  })

  it('maps generic non-zero exits without stderr to the fallback YouTube error', () => {
    const { child, streamer } = setup()
    streamer.open(makeTrack(1))
    const resource = lastResource()

    child.emit('close', 2, null)

    expect(resource.playStream.destroy).toHaveBeenCalledTimes(1)
    expect(lastDestroyedError(resource)?.message).toBe('YouTube request failed.')
  })

  it('works when stderr is not piped', () => {
    const { child, streamer } = setup()
    child.stderr = null
    streamer.open(makeTrack(1))
    const resource = lastResource()

    child.emit('close', 1, null)
    expect(lastDestroyedError(resource)?.message).toBe('YouTube request failed.')
  })

  it('does not treat a clean exit or signal termination as an error', async () => {
    const { child, streamer } = setup()
    streamer.open(makeTrack(1))
    const resource = lastResource()

    child.emit('close', 0, null)
    child.emit('close', null, 'SIGTERM')
    await tick()

    expect(resource.playStream.destroy).not.toHaveBeenCalled()
    expect(child.stdout.destroyed).toBe(false)
    expect(child.kill).not.toHaveBeenCalled()
  })

  it('ignores non-zero exits and stderr errors after the handle was stopped', async () => {
    const { child, streamer } = setup()
    const handle = streamer.open(makeTrack(1))
    const resource = lastResource()

    handle.stop()
    child.stderr!.emit('data', 'ERROR: [youtube] abc: Video unavailable\n')
    child.emit('close', 1, null)
    await tick()

    expect(resource.playStream.destroy).not.toHaveBeenCalled()
    expect(child.stdout.destroyed).toBe(false)
    expect(child.kill).toHaveBeenCalledTimes(1)
  })

  it('still reports a non-zero exit after stdout already ended', async () => {
    const { child, streamer } = setup()
    streamer.open(makeTrack(1))
    const resource = lastResource()

    child.stdout.resume()
    const ended = new Promise<void>((resolve) => child.stdout.once('end', () => resolve()))
    child.stdout.end()
    await ended
    child.emit('close', 1, null)

    expect(resource.playStream.destroy).toHaveBeenCalledTimes(1)
    expect(lastDestroyedError(resource)?.message).toBe('YouTube request failed.')
  })

  it('falls back to destroying stdout when the resource exposes no playStream', async () => {
    vi.mocked(createAudioResource).mockReturnValueOnce({ mocked: true, input: null, options: null } as never)
    const { child, streamer } = setup()
    streamer.open(makeTrack(1))
    const errorPromise = nextStreamError(child.stdout)

    child.emit('close', 1, null)
    const error = await errorPromise
    expect(error).toBeInstanceOf(UserError)
    expect(error.message).toBe('YouTube request failed.')
    expect(child.kill).toHaveBeenCalledTimes(1)
  })

  it('reports a missing yt-dlp binary from a spawn error event', () => {
    const { child, streamer } = setup()
    streamer.open(makeTrack(1))
    const resource = lastResource()

    const spawnError = Object.assign(new Error('spawn /fake/yt-dlp ENOENT'), { code: 'ENOENT' })
    child.emit('error', spawnError)

    expect(resource.playStream.destroy).toHaveBeenCalledTimes(1)
    const error = lastDestroyedError(resource)
    expect(error).toBeInstanceOf(UserError)
    expect(error?.message).toContain('/fake/yt-dlp')
    expect(error?.message).toContain('npm run setup:tools')
  })

  it('reports other spawn errors generically', () => {
    const { child, streamer } = setup()
    streamer.open(makeTrack(1))
    const resource = lastResource()

    child.emit('error', new Error('EACCES'))

    expect(resource.playStream.destroy).toHaveBeenCalledTimes(1)
    expect(lastDestroyedError(resource)?.message).toBe('yt-dlp could not be started.')
  })
})

describe('YtDlpStreamer.start failures', () => {
  it('turns a synchronous ENOENT spawn failure into a ToolError', () => {
    const { spawnStream, streamer } = setup()
    spawnStream.mockImplementationOnce(() => {
      throw Object.assign(new Error('spawn /fake/yt-dlp ENOENT'), { code: 'ENOENT' })
    })
    let thrown: unknown
    try {
      streamer.open(makeTrack(1))
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ToolError)
    expect((thrown as Error).message).toContain('npm run setup:tools')
  })

  it('turns other synchronous spawn failures into a generic UserError', () => {
    const { spawnStream, streamer } = setup()
    spawnStream.mockImplementationOnce(() => {
      throw new Error('EACCES')
    })
    let thrown: unknown
    try {
      streamer.open(makeTrack(1))
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(UserError)
    expect((thrown as Error).message).toBe('Could not start audio playback.')
  })

  it('kills the spawned process and reports a ToolError when the audio pipeline cannot be created', () => {
    const { child, streamer } = setup()
    vi.mocked(createAudioResource).mockImplementationOnce(() => {
      throw new Error('FFmpeg executable was not found')
    })
    let thrown: unknown
    try {
      streamer.open(makeTrack(1))
    } catch (error) {
      thrown = error
    }
    expect(thrown).toBeInstanceOf(ToolError)
    expect((thrown as Error).message).toMatch(/FFmpeg was not found/)
    expect(child.kill).toHaveBeenCalledTimes(1)
  })

  it('reports a generic UserError for other pipeline creation failures', () => {
    const { child, streamer } = setup()
    vi.mocked(createAudioResource).mockImplementationOnce(() => {
      throw new Error('unexpected')
    })
    expect(() => streamer.open(makeTrack(1))).toThrow(/Could not start audio playback/)
    expect(child.kill).toHaveBeenCalledTimes(1)
  })
})
