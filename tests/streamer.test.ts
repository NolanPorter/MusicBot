import { EventEmitter } from 'node:events'
import { PassThrough } from 'node:stream'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('@discordjs/voice', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@discordjs/voice')>()
  return {
    ...actual,
    createAudioResource: vi.fn((input: unknown, options: unknown) => ({ mocked: true, input, options })),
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
  it('destroys stdout with a friendly UserError when yt-dlp exits non-zero', async () => {
    const { child, streamer } = setup()
    streamer.open(makeTrack(1))
    const errorPromise = nextStreamError(child.stdout)

    child.stderr!.emit('data', 'WARNING: [youtube] something\nERROR: [youtube] abc: Private video. Sign in if you have been granted access\n')
    child.emit('close', 1, null)

    const error = await errorPromise
    expect(error).toBeInstanceOf(UserError)
    expect(error.message).toMatch(/private/i)
  })

  it('maps generic non-zero exits without stderr to the fallback YouTube error', async () => {
    const { child, streamer } = setup()
    streamer.open(makeTrack(1))
    const errorPromise = nextStreamError(child.stdout)
    child.emit('close', 2, null)
    const error = await errorPromise
    expect(error).toBeInstanceOf(UserError)
    expect(error.message).toBe('YouTube request failed.')
  })

  it('works when stderr is not piped', async () => {
    const { child, streamer } = setup()
    child.stderr = null
    streamer.open(makeTrack(1))
    const errorPromise = nextStreamError(child.stdout)
    child.emit('close', 1, null)
    await expect(errorPromise).resolves.toMatchObject({ message: 'YouTube request failed.' })
  })

  it('does not treat a clean exit or signal termination as an error', async () => {
    const { child, streamer } = setup()
    streamer.open(makeTrack(1))
    child.emit('close', 0, null)
    child.emit('close', null, 'SIGTERM')
    await tick()
    expect(child.stdout.destroyed).toBe(false)
  })

  it('ignores non-zero exits after the handle was stopped', async () => {
    const { child, streamer } = setup()
    const handle = streamer.open(makeTrack(1))
    handle.stop()
    child.emit('close', 1, null)
    await tick()
    expect(child.stdout.destroyed).toBe(false)
  })

  it('ignores exits after stdout already ended', async () => {
    const { child, streamer } = setup()
    streamer.open(makeTrack(1))
    const errors: Error[] = []
    child.stdout.on('error', (error) => errors.push(error))
    child.stdout.resume()
    const ended = new Promise<void>((resolve) => child.stdout.once('end', () => resolve()))
    child.stdout.end()
    await ended
    child.emit('close', 1, null)
    await tick()
    expect(errors).toEqual([])
  })

  it('reports a missing yt-dlp binary from a spawn error event', async () => {
    const { child, streamer } = setup()
    streamer.open(makeTrack(1))
    const errorPromise = nextStreamError(child.stdout)
    const spawnError = Object.assign(new Error('spawn /fake/yt-dlp ENOENT'), { code: 'ENOENT' })
    child.emit('error', spawnError)
    const error = await errorPromise
    expect(error).toBeInstanceOf(UserError)
    expect(error.message).toContain('/fake/yt-dlp')
    expect(error.message).toContain('npm run setup:tools')
  })

  it('reports other spawn errors generically', async () => {
    const { child, streamer } = setup()
    streamer.open(makeTrack(1))
    const errorPromise = nextStreamError(child.stdout)
    child.emit('error', new Error('EACCES'))
    await expect(errorPromise).resolves.toMatchObject({ message: 'yt-dlp could not be started.' })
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
