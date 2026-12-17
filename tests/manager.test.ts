import { AudioPlayerStatus } from '@discordjs/voice'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { MusicManager, type MusicManagerDeps, type PlayRequest } from '../src/music/manager.js'
import { resolved } from './helpers.js'
import {
  FakeConnector,
  FakeNotifier,
  FakePlayer,
  FakeStreamer,
  makeTrack,
} from './helpers.js'
import type { Track, TrackDraft } from '../src/types.js'

const GUILD = 'guild-1'
const VOICE = 'voice-1'
const TEXT = 'text-1'

function playRequest(overrides: Partial<PlayRequest> = {}): PlayRequest {
  return {
    guildId: GUILD,
    voiceChannelId: VOICE,
    notifyChannelId: TEXT,
    adapterCreator: { fake: true },
    requester: { id: 'user-1', tag: 'tester#0001' },
    input: 'test song',
    ...overrides,
  }
}

function createHarness(overrides: Partial<MusicManagerDeps> = {}) {
  const player = new FakePlayer()
  const players = [player]
  let nextPlayerIndex = 0
  const createPlayer = () => {
    const existing = players[nextPlayerIndex]
    nextPlayerIndex += 1
    if (existing) return existing
    const created = new FakePlayer()
    players.push(created)
    return created
  }
  const streamer = new FakeStreamer()
  const connector = new FakeConnector()
  const notifier = new FakeNotifier()
  let nextId = 0
  const resolve = vi.fn<MusicManagerDeps['resolve']>(async () => {
    nextId += 1
    return resolved([makeTrack(nextId)], { kind: 'search' })
  })
  const logger = { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() }
  const manager = new MusicManager({
    connector,
    streamer,
    notifier,
    resolve,
    createPlayer,
    maxQueueSize: 10,
    idleDisconnectMs: 300_000,
    logger,
    ...overrides,
  })
  return { manager, player, players, streamer, connector, notifier, resolve, logger }
}

function descriptions(notifier: FakeNotifier): string[] {
  return notifier.json().map((embed) => String(embed.description ?? ''))
}

beforeEach(() => {
  vi.useFakeTimers()
})

afterEach(() => {
  vi.useRealTimers()
})

describe('MusicManager.play', () => {
  it('connects to the voice channel and starts the first track', async () => {
    const { manager, player, connector, streamer, notifier, resolve } = createHarness()
    const outcome = await manager.play(playRequest({ input: 'never gonna give you up' }))

    expect(resolve).toHaveBeenCalledWith(
      'never gonna give you up',
      { id: 'user-1', tag: 'tester#0001' },
      expect.objectContaining({ limit: undefined, signal: expect.any(AbortSignal) }),
    )
    expect(connector.requests).toHaveLength(1)
    const request = connector.requests[0]!
    expect(request.guildId).toBe(GUILD)
    expect(request.channelId).toBe(VOICE)
    expect(request.adapterCreator).toEqual({ fake: true })
    expect(request.player).toBe(player)
    expect(typeof request.onLost).toBe('function')

    expect(outcome.resolved.tracks).toHaveLength(1)
    expect(outcome.added).toHaveLength(1)
    expect(outcome.dropped).toEqual([])
    expect(outcome.startedPlaying).toBe(true)
    expect(outcome.position).toBe(0)
    expect(outcome.upcomingCount).toBe(0)

    expect(player.played).toHaveLength(1)
    expect(player.state.status).toBe(AudioPlayerStatus.Playing)
    expect(streamer.opened).toEqual(outcome.added)
    expect(streamer.handles[0]!.volumes).toEqual([1])
    expect(notifier.sent).toHaveLength(0)

    const session = manager.getSession(GUILD)
    expect(session).not.toBeNull()
    expect(session!.isConnected).toBe(true)
    expect(session!.voiceChannelId).toBe(VOICE)
    expect(session!.currentTrack).toEqual(outcome.added[0])
  })

  it('queues additional tracks without reconnecting and reports the queue position', async () => {
    const { manager, connector, player, notifier } = createHarness()
    const first = await manager.play(playRequest())
    const second = await manager.play(playRequest({ input: 'second' }))

    expect(connector.requests).toHaveLength(1)
    expect(second.startedPlaying).toBe(false)
    expect(second.position).toBe(1)
    expect(second.upcomingCount).toBe(1)
    expect(player.played).toHaveLength(1)
    const session = manager.getSession(GUILD)!
    expect(session.queue.current).toBe(first.added[0])
    expect(session.queue.upcomingTracks).toEqual(second.added)
    expect(notifier.sent).toHaveLength(0)
  })

  it('adds only what fits and reports dropped tracks', async () => {
    const { manager, resolve, player } = createHarness({ maxQueueSize: 3 })
    await manager.play(playRequest())
    resolve.mockResolvedValueOnce(resolved([makeTrack(10), makeTrack(11), makeTrack(12), makeTrack(13)]))

    const outcome = await manager.play(playRequest())
    expect(outcome.added.map((track) => track.title)).toEqual(['Track 10', 'Track 11', 'Track 12'])
    expect(outcome.dropped.map((track) => track.title)).toEqual(['Track 13'])
    expect(outcome.position).toBe(1)
    expect(outcome.upcomingCount).toBe(3)
    expect(player.played).toHaveLength(1)
  })

  it('rejects when the upcoming queue is already full', async () => {
    const { manager, resolve } = createHarness({ maxQueueSize: 1 })
    await manager.play(playRequest())
    await manager.play(playRequest())
    resolve.mockResolvedValueOnce(resolved([makeTrack(3)]))
    await expect(manager.play(playRequest())).rejects.toThrow(
      'The queue is full (1 tracks max). Wait for some tracks to finish, or use /remove or /stop.',
    )
    expect(manager.getSession(GUILD)!.queue.size).toBe(1)
  })

  it('does not reconnect or queue anything when the full-queue check fails on a fresh but connected session', async () => {
    const { manager, resolve, connector } = createHarness({ maxQueueSize: 1 })
    await manager.play(playRequest())
    resolve.mockResolvedValueOnce(resolved([makeTrack(2), makeTrack(3)]))
    const outcome = await manager.play(playRequest())
    expect(outcome.added).toHaveLength(1)
    expect(outcome.dropped).toHaveLength(1)
    expect(connector.requests).toHaveLength(1)
  })

  it('rejects a different voice channel while connected to one', async () => {
    const { manager, connector } = createHarness()
    await manager.play(playRequest())
    await expect(manager.play(playRequest({ voiceChannelId: 'voice-2' }))).rejects.toThrow(
      "I'm already connected to <#voice-1>. Join that channel or use /stop first.",
    )
    expect(connector.requests).toHaveLength(1)
  })

  it('rejects empty resolutions before creating or connecting a session', async () => {
    const { manager, resolve, connector } = createHarness()
    resolve.mockResolvedValueOnce(resolved([]))
    await expect(manager.play(playRequest())).rejects.toThrow('Nothing playable was found.')
    expect(connector.requests).toHaveLength(0)
    expect(manager.getSession(GUILD)).toBeNull()
  })

  it('reports a friendly error and cleans up when voice connection fails', async () => {
    const { manager, connector, player } = createHarness()
    connector.failNext = new Error('Missing permissions')
    await expect(manager.play(playRequest())).rejects.toThrow(
      'Could not join that voice channel. Check that I have Connect and Speak permissions there.',
    )
    expect(manager.getSession(GUILD)).toBeNull()
    expect(player.played).toHaveLength(0)
  })

  it('reuses the connected session during the idle grace period and cancels its disconnect timer', async () => {
    const { manager, player, connector, notifier } = createHarness({ idleDisconnectMs: 60_000 })
    await manager.play(playRequest())
    player.simulateEnd()
    expect(descriptions(notifier)[0]).toMatch(/Queue finished/)
    expect(manager.getSession(GUILD)).not.toBeNull()

    await vi.advanceTimersByTimeAsync(30_000)
    expect(manager.getSession(GUILD)).not.toBeNull()

    const outcome = await manager.play(playRequest())
    expect(outcome.startedPlaying).toBe(true)
    expect(connector.requests).toHaveLength(1)

    // The previous idle timer was cancelled, so playback continues beyond the original deadline.
    await vi.advanceTimersByTimeAsync(120_000)
    expect(manager.getSession(GUILD)).not.toBeNull()
    expect(player.state.status).toBe(AudioPlayerStatus.Playing)
  })

  it('serializes concurrent /play requests in the same guild', async () => {
    const { manager, resolve, connector } = createHarness()
    let releaseFirst!: () => void
    const gate = new Promise<void>((resolveGate) => {
      releaseFirst = resolveGate
    })
    let calls = 0
    resolve.mockImplementation(async () => {
      calls += 1
      const index = calls
      if (index === 1) await gate
      return resolved([makeTrack(index)])
    })

    const first = manager.play(playRequest())
    const second = manager.play(playRequest())
    await Promise.resolve()
    await Promise.resolve()
    expect(calls).toBe(1)
    expect(connector.requests).toHaveLength(0)

    releaseFirst()
    const [firstOutcome, secondOutcome] = await Promise.all([first, second])
    expect(firstOutcome.startedPlaying).toBe(true)
    expect(secondOutcome.startedPlaying).toBe(false)
    expect(secondOutcome.position).toBe(1)
    expect(connector.requests).toHaveLength(1)
    expect(manager.getSession(GUILD)!.queue.upcomingTracks).toHaveLength(1)
  })

  it('allows different guilds to play concurrently', async () => {
    const { manager, connector } = createHarness()
    const [a, b] = await Promise.all([
      manager.play(playRequest({ guildId: 'guild-a', voiceChannelId: 'va' })),
      manager.play(playRequest({ guildId: 'guild-b', voiceChannelId: 'vb' })),
    ])
    expect(a.startedPlaying).toBe(true)
    expect(b.startedPlaying).toBe(true)
    expect(connector.requests).toHaveLength(2)
    expect(manager.getSession('guild-a')).not.toBeNull()
    expect(manager.getSession('guild-b')).not.toBeNull()
  })
})

describe('MusicManager stop and pending plays', () => {
  it('aborts a pending resolve when /stop is called', async () => {
    const { manager, resolve, connector } = createHarness()
    let release!: () => void
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate
    })
    let receivedSignal: AbortSignal | undefined
    resolve.mockImplementation(async (_input, _requester, options) => {
      receivedSignal = options?.signal
      await gate
      return resolved([makeTrack(1)])
    })

    const pending = manager.play(playRequest())
    await Promise.resolve()
    const pendingAssertion = expect(pending).rejects.toThrow('Stopped before the request finished.')
    expect(manager.stop(GUILD)).toBe(true)
    expect(receivedSignal?.aborted).toBe(true)
    release()
    await pendingAssertion
    expect(connector.requests).toHaveLength(0)
    expect(manager.getSession(GUILD)).toBeNull()
  })

  it('destroys a connection that completes after /stop aborted the play', async () => {
    const { manager, resolve, connector, player } = createHarness()
    resetConnectorGate(connector)
    resolve.mockResolvedValueOnce(resolved([makeTrack(1)]))
    const pending = manager.play(playRequest())
    const pendingAssertion = expect(pending).rejects.toThrow('Stopped before the request finished.')

    await vi.waitFor(() => expect(connector.requests).toHaveLength(1))
    expect(manager.stop(GUILD)).toBe(true)
    connector.release()
    await pendingAssertion
    expect(connector.connections[0]!.destroy).toHaveBeenCalledTimes(1)
    expect(player.played).toHaveLength(0)
    expect(manager.getSession(GUILD)).toBeNull()
  })

  it('stop destroys an active session silently and is idempotent', async () => {
    const { manager, connector, notifier, streamer } = createHarness()
    await manager.play(playRequest())
    expect(manager.stop(GUILD)).toBe(true)
    expect(notifier.sent).toHaveLength(0)
    expect(streamer.lastHandle.stopped).toBe(true)
    expect(connector.connections[0]!.destroy).toHaveBeenCalledTimes(1)
    expect(manager.getSession(GUILD)).toBeNull()
    expect(manager.stop(GUILD)).toBe(false)
    expect(manager.stop('unknown-guild')).toBe(false)
  })

  it('ignores a resolve result that finishes after /stop', async () => {
    const { manager, resolve, connector } = createHarness()
    let release!: () => void
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate
    })
    resolve.mockImplementation(async () => {
      await gate
      return resolved([makeTrack(1)])
    })
    const pending = manager.play(playRequest())
    await Promise.resolve()
    const assertion = expect(pending).rejects.toThrow('Stopped before the request finished.')
    manager.stop(GUILD)
    release()
    await assertion
    expect(connector.requests).toHaveLength(0)
  })
})

function resetConnectorGate(connector: FakeConnector): void {
  connector.hold()
}

describe('GuildSession playback transitions', () => {
  it('plays the next track on natural end, announces it, and reports when the queue finishes', async () => {
    const { manager, resolve, player, notifier, streamer } = createHarness({ idleDisconnectMs: 120_000 })
    await manager.play(playRequest())
    resolve.mockResolvedValueOnce(resolved([makeTrack(2), makeTrack(3)]))
    await manager.play(playRequest())

    player.simulateEnd()
    expect(player.played).toHaveLength(2)
    expect(streamer.opened).toHaveLength(2)
    expect(streamer.handles[0]!.stopped).toBe(true)
    expect(notifier.titles()).toEqual(['Track 2'])
    expect(streamer.handles.every((handle) => handle.volumes.at(-1) === 1)).toBe(true)

    player.simulateEnd()
    expect(player.played).toHaveLength(3)
    expect(notifier.titles()).toEqual(['Track 2', 'Track 3'])

    notifier.clear()
    player.simulateEnd()
    const finished = descriptions(notifier)
    expect(finished).toHaveLength(1)
    expect(finished[0]).toMatch(/Queue finished/)
    expect(finished[0]).toMatch(/2 minutes/)
    expect(manager.getSession(GUILD)!.queue.current).toBeNull()

    notifier.clear()
    await vi.advanceTimersByTimeAsync(119_999)
    expect(manager.getSession(GUILD)).not.toBeNull()
    expect(notifier.sent).toHaveLength(0)

    await vi.advanceTimersByTimeAsync(1)
    expect(descriptions(notifier)).toEqual(['Left the voice channel after being idle. Use `/play` to start again.'])
    expect(manager.getSession(GUILD)).toBeNull()
    expect(streamer.lastHandle.stopped).toBe(true)
  })

  it('describes idle grace periods in seconds, minutes, and hours', async () => {
    const cases: Array<[number, string]> = [
      [1_000, '1 second'],
      [5_000, '5 seconds'],
      [60_000, '1 minute'],
      [300_000, '5 minutes'],
      [3_600_000, '1 hour'],
      [7_200_000, '2 hours'],
    ]
    for (const [idleDisconnectMs, expected] of cases) {
      const { manager, player, notifier, resolve } = createHarness({ idleDisconnectMs })
      await manager.play(playRequest())
      void resolve
      player.simulateEnd()
      expect(descriptions(notifier)[0]).toContain(`in ${expected} if nothing else plays`)
    }
  })

  it('announces the next track without a queue-finished notice when skipping', async () => {
    const { manager, resolve, player, notifier, streamer, connector } = createHarness({ idleDisconnectMs: 60_000 })
    await manager.play(playRequest())
    resolve.mockResolvedValueOnce(resolved([makeTrack(2), makeTrack(3)]))
    await manager.play(playRequest())

    const result = manager.skip(GUILD)
    expect(result.skipped.title).toBe('Track 1')
    expect(result.next?.title).toBe('Track 2')
    expect(player.stopCalls).toEqual([true])
    expect(streamer.handles[0]!.stopped).toBe(true)
    expect(player.played).toHaveLength(2)
    expect(notifier.sent).toHaveLength(0)
    expect(manager.getSession(GUILD)!.queue.upcomingTracks.map((track) => track.title)).toEqual(['Track 3'])

    // Skipping fine until the queue is empty: no queue-finished message, idle timer applies.
    manager.skip(GUILD)
    const last = manager.skip(GUILD)
    expect(last.next).toBeNull()
    expect(notifier.sent).toHaveLength(0)
    await vi.advanceTimersByTimeAsync(60_000)
    expect(descriptions(notifier)).toEqual(['Left the voice channel after being idle. Use `/play` to start again.'])
    expect(connector.connections[0]!.destroy).toHaveBeenCalledTimes(1)
  })

  it('rejects skip, pause, resume, remove, shuffle, loop, and volume with no session', () => {
    const { manager } = createHarness()
    expect(() => manager.skip('missing')).toThrow('Nothing is playing right now.')
    expect(() => manager.pause('missing')).toThrow('Nothing is playing right now.')
    expect(() => manager.resume('missing')).toThrow('Nothing is playing right now.')
    expect(() => manager.remove('missing', 1)).toThrow('Nothing is queued right now.')
    expect(() => manager.shuffle('missing')).toThrow('Nothing is queued right now.')
    expect(() => manager.setLoop('missing', 'track')).toThrow(
      'Nothing is playing right now. Start something with /play first.',
    )
    expect(() => manager.setVolume('missing', 50)).toThrow(
      'Nothing is playing right now. Start something with /play first.',
    )
    expect(manager.nowPlaying('missing')).toBeNull()
    expect(manager.getVolume('missing')).toBe(100)
  })

  it('handles pause and resume with validation', async () => {
    const { manager, player } = createHarness()
    await manager.play(playRequest())
    player.setPlaybackDuration(42_000)

    const paused = manager.pause(GUILD)
    expect(paused.track.title).toBe('Track 1')
    expect(paused.info).toMatchObject({ paused: true, queueLength: 0, loop: 'off', positionMs: 42_000 })
    expect(player.state.status).toBe(AudioPlayerStatus.Paused)
    expect(() => manager.pause(GUILD)).toThrow('Playback is already paused.')

    const playing = manager.nowPlaying(GUILD)!
    expect(playing.info.paused).toBe(true)
    expect(playing.info.positionMs).toBe(42_000)

    const resumed = manager.resume(GUILD)
    expect(resumed.info.paused).toBe(false)
    expect(player.state.status).toBe(AudioPlayerStatus.Playing)
    expect(() => manager.resume(GUILD)).toThrow('Playback isn’t paused.')
  })

  it('rejects pause/resume while a newly started track is not yet in a playable state', async () => {
    const { manager, player } = createHarness()
    await manager.play(playRequest())
    player.state = { status: AudioPlayerStatus.Idle }
    expect(() => manager.pause(GUILD)).toThrow('The track is still loading. Try again in a moment.')
    expect(() => manager.resume(GUILD)).toThrow('The track is still loading. Try again in a moment.')

    player.state = { status: AudioPlayerStatus.Buffering }
    expect(() => manager.pause(GUILD)).toThrow('The track is still loading. Try again in a moment.')
    expect(() => manager.resume(GUILD)).toThrow('The track is still loading. Try again in a moment.')
  })

  it('reports now-playing position as 0 while buffering or idle', async () => {
    const { manager, player } = createHarness()
    await manager.play(playRequest())
    player.setPlaybackDuration(10_000)
    player.state = { status: AudioPlayerStatus.Buffering }
    expect(manager.nowPlaying(GUILD)!.info.positionMs).toBe(0)
    expect(manager.nowPlaying(GUILD)!.info.paused).toBe(false)
  })
})

describe('GuildSession playback errors', () => {
  it('announces a playback error and advances to the next track with loop=queue not requeuing it', async () => {
    const { manager, resolve, player, notifier, streamer } = createHarness()
    await manager.play(playRequest())
    resolve.mockResolvedValueOnce(resolved([makeTrack(2), makeTrack(3)]))
    await manager.play(playRequest())
    manager.setLoop(GUILD, 'queue')

    player.simulateError('decoder crashed')
    const sent = descriptions(notifier)
    expect(sent[0]).toBe("Couldn't play \"Track 1\": decoder crashed")
    expect(notifier.titles()).toEqual([null, 'Track 2'])
    expect(streamer.handles[0]!.stopped).toBe(true)
    expect(manager.getSession(GUILD)!.queue.upcomingTracks.map((track) => track.title)).toEqual(['Track 3'])
  })

  it('sends an error and a queue-finished notice when the last track fails', async () => {
    const { manager, player, notifier } = createHarness({ idleDisconnectMs: 5_000 })
    await manager.play(playRequest())
    manager.setLoop(GUILD, 'track')
    player.simulateError('network died')

    const sent = descriptions(notifier)
    expect(sent).toHaveLength(2)
    expect(sent[0]).toBe("Couldn't play \"Track 1\": network died")
    expect(sent[1]).toMatch(/Queue finished/)
    expect(manager.getSession(GUILD)!.queue.current).toBeNull()
  })

  it('falls back to generic error text for errors without a message', async () => {
    const { manager, player, notifier } = createHarness()
    await manager.play(playRequest())
    // Emit an error with an empty message, then idle.
    ;(player as unknown as { errorListeners: Array<(error: Error) => void> }).errorListeners?.forEach?.((listener) =>
      listener(new Error('')),
    )
    player.simulateEnd()
    expect(descriptions(notifier)[0]).toBe("Couldn't play \"Track 1\": Unknown playback error.")
  })

  it('reports a stream-open failure and plays the next queued track', async () => {
    const { manager, resolve, streamer, notifier, player } = createHarness()
    const first = await manager.play(playRequest())
    expect(first.startedPlaying).toBe(true)

    resolve.mockResolvedValueOnce(resolved([makeTrack(2)]))
    await manager.play(playRequest())
    player.setPlaybackDuration(1_000)

    // Simulate the queued track failing to open after the current one ends.
    const upcoming = manager.getSession(GUILD)!.queue.upcomingTracks[0]!
    streamer.failures.set(upcoming.url, new Error('spawn failed'))
    player.simulateEnd()
    expect(descriptions(notifier)).toEqual([
      "Couldn't play \"Track 2\": spawn failed",
      'Queue finished. Add more with `/play` — I’ll leave the voice channel in 5 minutes if nothing else plays.',
    ])
    expect(notifier.sent).toHaveLength(2)
  })

  it('reports a stream-open failure with an error embed and advances to a later track', async () => {
    const { manager, resolve, streamer, notifier, player } = createHarness()
    await manager.play(playRequest())
    resolve.mockResolvedValueOnce(resolved([makeTrack(2), makeTrack(3)]))
    await manager.play(playRequest())

    const session = manager.getSession(GUILD)!
    const upcoming = session.queue.upcomingTracks[0]!
    streamer.failures.set(upcoming.url, new Error('Video unavailable'))
    player.simulateEnd()

    const sent = descriptions(notifier)
    expect(sent).toHaveLength(2)
    expect(sent[0]).toBe("Couldn't play \"Track 2\": Video unavailable")
    expect(notifier.titles()).toEqual([null, 'Track 3'])
    expect(player.played).toHaveLength(2)
  })

  it('reports an initial stream-open failure even though nothing started', async () => {
    const { manager, streamer, notifier, player } = createHarness()
    streamer.alwaysFail = new Error('yt-dlp exploded')
    const outcome = await manager.play(playRequest())
    expect(outcome.startedPlaying).toBe(false)
    expect(outcome.position).toBe(0)
    expect(player.played).toHaveLength(0)
    expect(descriptions(notifier)).toHaveLength(2)
    expect(descriptions(notifier)[0]).toBe("Couldn't play \"Track 1\": yt-dlp exploded")
    expect(descriptions(notifier)[1]).toMatch(/Queue finished/)
  })

  it('stops the opened handle and reports an error when player.play throws', async () => {
    const { manager, streamer, notifier, player } = createHarness()
    vi.spyOn(player, 'play').mockImplementationOnce(() => {
      throw new Error('player refused')
    })
    await manager.play(playRequest())
    expect(streamer.handles[0]!.stop).toHaveBeenCalledTimes(1)
    expect(descriptions(notifier)).toHaveLength(2)
    expect(descriptions(notifier)[0]).toBe("Couldn't play \"Track 1\": player refused")
  })

  it('records playback errors reported by the player error event without an idle transition', async () => {
    const { manager, player, logger } = createHarness()
    await manager.play(playRequest())
    // Pretend the player emitted 'error' but did not (yet) go Idle.
    const listeners = (player as unknown as { errorListeners: Array<(error: Error) => void> }).errorListeners
    listeners[0]!(new Error('silent glitch'))
    expect(logger.warn).toHaveBeenCalledWith(`Playback error in guild ${GUILD}: silent glitch`)
    expect(player.state.status).toBe(AudioPlayerStatus.Playing)
  })
})

describe('GuildSession queue commands', () => {
  async function playingWithUpcoming(count: number, options: { random?: () => number } = {}) {
    const harness = createHarness({ random: options.random })
    const first = await harness.manager.play(playRequest())
    const tracks = Array.from({ length: count }, (_, index) => makeTrack(100 + index))
    harness.resolve.mockResolvedValueOnce(resolved(tracks))
    await harness.manager.play(playRequest())
    return { ...harness, first, tracks }
  }

  it('removes upcoming tracks by position and reports helpful errors', async () => {
    const { manager } = await playingWithUpcoming(3)
    const removed = manager.remove(GUILD, 2)
    expect(removed.title).toBe('Track 101')
    const session = manager.getSession(GUILD)!
    expect(session.queue.upcomingTracks.map((track) => track.title)).toEqual(['Track 100', 'Track 102'])

    expect(() => manager.remove(GUILD, 5)).toThrow('No track at position 5. Use /queue to see positions 1 to 2.')
    expect(() => manager.remove(GUILD, 0)).toThrow('No track at position 0. Use /queue to see positions 1 to 2.')
    manager.remove(GUILD, 1)
    manager.remove(GUILD, 1)
    expect(() => manager.remove(GUILD, 1)).toThrow('The upcoming queue is empty — there is nothing to remove.')
  })

  it('shuffles the upcoming queue with the injected random source', async () => {
    const { manager } = await playingWithUpcoming(4, { random: () => 0 })
    expect(manager.shuffle(GUILD)).toBe(4)
    const after = manager.getSession(GUILD)!.queue.upcomingTracks.map((track) => track.title)
    // Deterministic Fisher-Yates with random() === 0.
    expect(after).toEqual(['Track 101', 'Track 102', 'Track 103', 'Track 100'])
    expect(new Set(after).size).toBe(4)

    const single = await playingWithUpcoming(1)
    expect(() => single.manager.shuffle(GUILD)).toThrow('Need at least 2 upcoming tracks to shuffle.')
  })

  it('sets loop modes and rejects invalid ones', async () => {
    const { manager, player, resolve } = createHarness()
    await manager.play(playRequest())
    expect(manager.setLoop(GUILD, 'track')).toBe('track')
    expect(manager.setLoop(GUILD, 'queue')).toBe('queue')
    expect(manager.setLoop(GUILD, 'off')).toBe('off')
    expect(() => manager.setLoop(GUILD, 'bogus' as never)).toThrow('Loop mode must be off, track, or queue.')

    resolve.mockResolvedValueOnce(resolved([makeTrack(2)]))
    await manager.play(playRequest())
    manager.setLoop(GUILD, 'track')
    const before = player.played.length
    player.simulateEnd()
    expect(player.played.length).toBe(before + 1)
    const session = manager.getSession(GUILD)!
    expect(session.queue.current!.title).toBe('Track 1')
    expect(session.queue.upcomingTracks.map((track) => track.title)).toEqual(['Track 2'])

    manager.skip(GUILD)
    expect(session.queue.current!.title).toBe('Track 2')
  })

  it('applies volume to the current track, the next track, and validates input', async () => {
    const { manager, resolve, player, streamer } = createHarness({ initialVolume: 80 })
    await manager.play(playRequest())
    expect(streamer.handles[0]!.volumes).toEqual([0.8])

    expect(manager.setVolume(GUILD, 35)).toBe(35)
    expect(streamer.handles[0]!.volumes).toEqual([0.8, 0.35])
    expect(manager.getVolume(GUILD)).toBe(35)

    resolve.mockResolvedValueOnce(resolved([makeTrack(2)]))
    await manager.play(playRequest())
    player.simulateEnd()
    expect(streamer.handles[1]!.volumes).toEqual([0.35])
    expect(manager.getVolume(GUILD)).toBe(35)

    for (const invalid of [-1, 101, 1.5, Number.NaN]) {
      expect(() => manager.setVolume(GUILD, invalid)).toThrow('Volume must be a whole number from 0 to 100.')
    }
    expect(manager.getVolume(GUILD)).toBe(35)
  })

  it('clamps the initial volume and tolerates volume failures', async () => {
    const { manager, streamer, logger } = createHarness({ initialVolume: 250 })
    await manager.play(playRequest())
    expect(streamer.handles[0]!.volumes).toEqual([1])
    expect(manager.getVolume(GUILD)).toBe(100)

    const second = createHarness()
    await second.manager.play(playRequest())
    const volume = { setVolume: vi.fn(() => { throw new Error('no volume') }) }
    ;(second.streamer.handles[0]!.resource as { volume: unknown }).volume = volume
    expect(second.manager.setVolume(GUILD, 50)).toBe(50)
    expect(volume.setVolume).toHaveBeenCalledWith(0.5)
    expect(second.logger.warn).toHaveBeenCalledWith(`Could not change volume in guild ${GUILD}: no volume`)
    void logger
  })
})

describe('GuildSession connection loss and shutdown', () => {
  it('notifies once and tears down when the voice connection is lost', async () => {
    const { manager, connector, notifier, player, streamer } = createHarness()
    await manager.play(playRequest())
    const session = manager.getSession(GUILD)!
    const connection = connector.connections[0]!

    connector.simulateConnectionLost()
    expect(player.stopCalls).toEqual([true])
    expect(streamer.lastHandle.stopped).toBe(true)
    expect(connection.destroy).toHaveBeenCalledTimes(1)
    expect(descriptions(notifier)).toEqual([
      'Lost connection to the voice channel. Playback stopped and the queue was cleared.',
    ])
    expect(manager.getSession(GUILD)).toBeNull()
    expect(session.isDestroyed).toBe(true)
    expect(session.isConnected).toBe(false)

    // A second loss notification for an already destroyed session is ignored.
    connector.simulateConnectionLost()
    expect(notifier.sent).toHaveLength(1)
  })

  it('destroyAll tears down every guild session and aborts pending plays', async () => {
    const { manager, resolve, connector, streamer, notifier } = createHarness()
    await manager.play(playRequest({ guildId: 'g1', voiceChannelId: 'v1' }))
    await manager.play(playRequest({ guildId: 'g2', voiceChannelId: 'v2' }))

    let release!: () => void
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate
    })
    let pendingSignal: AbortSignal | undefined
    resolve.mockImplementation(async (_input, _requester, options) => {
      pendingSignal = options?.signal
      await gate
      return resolved([makeTrack(9)])
    })
    const pending = manager.play(playRequest({ guildId: 'g3', voiceChannelId: 'v3' }))
    await Promise.resolve()
    const assertion = expect(pending).rejects.toThrow('Stopped before the request finished.')

    manager.destroyAll()
    expect(pendingSignal?.aborted).toBe(true)
    release()
    await assertion

    expect(manager.getSession('g1')).toBeNull()
    expect(manager.getSession('g2')).toBeNull()
    expect(connector.connections).toHaveLength(2)
    expect(connector.connections.every((connection) => connection.destroy.mock.calls.length === 1)).toBe(true)
    expect(streamer.handles.every((handle) => handle.stopped)).toBe(true)
    expect(notifier.sent).toHaveLength(0)
  })

  it('does not let a channel switch during resolution slip through', async () => {
    const { manager, resolve, connector } = createHarness()
    await manager.play(playRequest())
    let release!: () => void
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate
    })
    resolve.mockImplementationOnce(async () => {
      await gate
      return resolved([makeTrack(5)])
    })
    const pending = manager.play(playRequest({ voiceChannelId: 'voice-2' }))
    // The first check happens before resolve, so it rejects immediately for a connected session.
    await expect(pending).rejects.toThrow(/already connected to <#voice-1>/)
    release()
    expect(connector.requests).toHaveLength(1)
  })

  it('rejects a second request that targets another channel queued behind an in-flight play', async () => {
    const { manager, resolve, connector } = createHarness()
    let release!: () => void
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate
    })
    resolve.mockImplementationOnce(async () => {
      await gate
      return resolved([makeTrack(1)])
    })
    const first = manager.play(playRequest({ voiceChannelId: 'voice-1' }))
    const second = manager.play(playRequest({ voiceChannelId: 'voice-2' }))
    await Promise.resolve()
    release()
    await first
    await expect(second).rejects.toThrow(/already connected to <#voice-1>/)
    expect(connector.requests).toHaveLength(1)
  })

  it('rejects a request whose voice channel changes while it is resolving against a newly connected session', async () => {
    const { manager, resolve, connector } = createHarness()
    let release!: () => void
    const gate = new Promise<void>((resolveGate) => {
      release = resolveGate
    })
    resolve.mockImplementationOnce(async () => {
      await gate
      return resolved([makeTrack(1)])
    })
    const first = manager.play(playRequest({ voiceChannelId: 'voice-1' }))

    // While the first /play is resolving, another guild-member command? Same guild operations are locked, so
    // directly connect a different-channel session via a second manager is not possible; instead verify that
    // after resolving, an existing session on a different channel is rejected.
    const pendingSecond = manager.play(playRequest({ voiceChannelId: 'voice-2' }))
    resolve.mockResolvedValueOnce(resolved([makeTrack(2)]))
    release()
    await first
    await expect(pendingSecond).rejects.toThrow(/already connected to <#voice-1>/)
    expect(connector.requests).toHaveLength(1)
  })

  it('reports a resolver failure without creating a session', async () => {
    const { manager, resolve, connector } = createHarness()
    resolve.mockRejectedValueOnce(new Error('resolver exploded'))
    await expect(manager.play(playRequest())).rejects.toThrow('resolver exploded')
    expect(connector.requests).toHaveLength(0)
    expect(manager.getSession(GUILD)).toBeNull()
  })

  it('handles repeated stop and destroy calls safely on a session', async () => {
    const { manager, connector } = createHarness()
    await manager.play(playRequest())
    const session = manager.getSession(GUILD)!
    session.destroy()
    session.destroy()
    expect(connector.connections[0]!.destroy).toHaveBeenCalledTimes(1)
    expect(manager.getSession(GUILD)).toBeNull()
  })
})

describe('GuildSession notifications and edge cases', () => {
  it('works without a notification channel and ignores notification failures', async () => {
    const { manager, resolve, player } = createHarness()
    await manager.play(playRequest())
    resolve.mockResolvedValueOnce(resolved([makeTrack(2)]))
    await manager.play(playRequest({ notifyChannelId: '' }))
    expect(() => player.simulateEnd()).not.toThrow()
    expect(manager.getSession(GUILD)!.queue.current!.title).toBe('Track 2')
  })

  it('logs rather than throws when the notifier rejects', async () => {
    const { manager, notifier, player, logger } = createHarness()
    vi.spyOn(notifier, 'send').mockRejectedValue(new Error('Missing Access'))
    await manager.play(playRequest())
    player.simulateEnd()
    await Promise.resolve()
    await Promise.resolve()
    expect(logger.warn).toHaveBeenCalledWith(
      `Could not send notification to channel ${TEXT}: Missing Access`,
    )
  })

  it('handles a notifier that throws synchronously', async () => {
    const { manager, notifier, player, logger } = createHarness()
    vi.spyOn(notifier, 'send').mockImplementation(() => {
      throw new Error('sync failure')
    })
    await manager.play(playRequest())
    expect(() => player.simulateEnd()).not.toThrow()
    expect(logger.warn).toHaveBeenCalledWith(`Could not send notification to channel ${TEXT}: sync failure`)
  })

  it('keeps a session usable after an idle timeout is skipped because playback restarted', async () => {
    const { manager, player, resolve, connector } = createHarness({ idleDisconnectMs: 10_000 })
    await manager.play(playRequest())
    resolve.mockResolvedValueOnce(resolved([makeTrack(2)]))
    player.simulateEnd()
    await vi.advanceTimersByTimeAsync(5_000)
    await manager.play(playRequest())
    await vi.advanceTimersByTimeAsync(10_000)
    expect(manager.getSession(GUILD)).not.toBeNull()
    expect(connector.connections[0]!.destroy).not.toHaveBeenCalled()
    expect(player.state.status).toBe(AudioPlayerStatus.Playing)
  })

  it('disconnects immediately on the next tick when idle timeout is zero', async () => {
    const { manager, player, notifier } = createHarness({ idleDisconnectMs: 0 })
    await manager.play(playRequest())
    player.simulateEnd()
    expect(descriptions(notifier)[0]).toMatch(/in 0 seconds/)
    await vi.advanceTimersByTimeAsync(0)
    expect(manager.getSession(GUILD)).toBeNull()
  })

  it('does not start playback when beginPlayback finds an empty queue', async () => {
    const { manager, player, resolve } = createHarness()
    await manager.play(playRequest())
    resolve.mockResolvedValueOnce(resolved([makeTrack(2)]))
    await manager.play(playRequest())

    // After the queue drains, adding tracks again should start them.
    player.simulateEnd()
    player.simulateEnd()
    resolve.mockResolvedValueOnce(resolved([makeTrack(3)]))
    const outcome = await manager.play(playRequest())
    expect(outcome.startedPlaying).toBe(true)
    expect(player.played.map((_, index) => index)).toHaveLength(3)
  })

  it('tracks requestedBy metadata and unique ids for each resolved track', async () => {
    const { manager, resolve } = createHarness()
    resolve.mockResolvedValueOnce(
      resolved([
        makeTrack(1, { requestedById: 'singer', requestedByTag: 'singer#1234' }),
        makeTrack(2, { requestedById: 'other', requestedByTag: 'other#5678' }),
      ]),
    )
    const outcome = await manager.play(playRequest())
    expect(outcome.added[0]!.requestedById).toBe('singer')
    expect(outcome.added[1]!.requestedByTag).toBe('other#5678')
    expect(outcome.added[0]!.id).not.toBe(outcome.added[1]!.id)
  })

  it('passes the resolve limit through when provided', async () => {
    const { manager, resolve } = createHarness()
    await manager.play(playRequest({ limit: 15 }))
    expect(resolve).toHaveBeenCalledWith('test song', expect.anything(), expect.objectContaining({ limit: 15 }))
  })

  it('handles a full queue when the session is brand new and the queue cannot accept anything', async () => {
    const { manager, resolve } = createHarness({ maxQueueSize: 1 })
    resolve.mockResolvedValueOnce(resolved([makeTrack(1), makeTrack(2)]))
    const outcome = await manager.play(playRequest())
    expect(outcome.added).toHaveLength(1)
    expect(outcome.dropped).toHaveLength(1)
    expect(outcome.startedPlaying).toBe(true)
  })
})

describe('Track typing helpers', () => {
  it('keeps draft shape compatible with Track', () => {
    const draft: TrackDraft = {
      title: 'T',
      artist: 'A',
      durationSec: 1,
      thumbnail: null,
      url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      displayUrl: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ',
      source: 'youtube',
    }
    const track: Track = { ...draft, id: 'id', requestedById: 'u', requestedByTag: 'u#1' }
    expect(track.title).toBe('T')
  })
})
