import {
  ApplicationIntegrationType,
  ChannelType,
  InteractionContextType,
  MessageFlags,
  type ChatInputCommandInteraction,
  type EmbedBuilder,
} from 'discord.js'
import { describe, expect, it, vi } from 'vitest'
import { commandsJson } from '../src/commands/definitions.js'
import { handleCommand, type CommandContext } from '../src/commands/handlers.js'
import { silentLogger } from '../src/logger.js'
import { MusicQueue } from '../src/music/queue.js'
import type { MusicManager, PlayOutcome } from '../src/music/manager.js'
import type { NowPlayingSnapshot } from '../src/music/session.js'
import type { ResolvedTracks } from '../src/music/resolver.js'
import { UserError, type Track } from '../src/types.js'
import { makeTrack, resolved } from './helpers.js'

interface ReplyPayload {
  embeds?: EmbedBuilder[]
  allowedMentions?: unknown
  flags?: number
  content?: string
}

interface InteractionOverrides {
  commandName?: string
  guildId?: string | null
  channelId?: string
  strings?: Record<string, string | null>
  integers?: Record<string, number | null>
  cachedGuild?: boolean
  inVoice?: boolean
  voiceChannelType?: ChannelType
  me?: boolean
  canSpeak?: boolean
}

function createInteraction(overrides: InteractionOverrides = {}) {
  const calls = {
    deferReply: [] as unknown[],
    editReply: [] as ReplyPayload[],
    reply: [] as ReplyPayload[],
  }
  const voiceChannel = overrides.inVoice === false
    ? null
    : {
        id: 'voice-123',
        type: overrides.voiceChannelType ?? ChannelType.GuildVoice,
        permissionsFor: vi.fn(() => ({
          has: vi.fn(() => overrides.canSpeak ?? true),
        })),
      }
  const cachedGuild = overrides.cachedGuild ?? true
  const interaction = {
    commandName: overrides.commandName ?? 'help',
    guildId: overrides.guildId === undefined ? 'guild-123' : overrides.guildId,
    channelId: overrides.channelId ?? 'text-123',
    user: { id: 'user-42', tag: 'member#0042' },
    inCachedGuild: () => cachedGuild,
    member: { voice: { channel: voiceChannel } },
    guild: cachedGuild
      ? {
          members: { me: overrides.me === false ? null : { id: 'bot-1' } },
          voiceAdapterCreator: { adapter: 'fake' },
        }
      : null,
    options: {
      getString: (name: string) => overrides.strings?.[name] ?? null,
      getInteger: (name: string) => overrides.integers?.[name] ?? null,
    },
    deferReply: vi.fn(async (payload?: unknown) => {
      calls.deferReply.push(payload)
    }),
    editReply: vi.fn(async (payload: ReplyPayload) => {
      calls.editReply.push(payload)
    }),
    reply: vi.fn(async (payload: ReplyPayload) => {
      calls.reply.push(payload)
    }),
  } as unknown as ChatInputCommandInteraction
  return { interaction, calls, voiceChannel }
}

interface MockSession {
  getNowPlaying?: () => NowPlayingSnapshot
  queue?: MusicQueue
}

function createMockManager() {
  const manager = {
    maxQueueSize: 100,
    play: vi.fn(),
    skip: vi.fn(),
    stop: vi.fn(),
    pause: vi.fn(),
    resume: vi.fn(),
    getSession: vi.fn<() => MockSession | null>(() => null),
    nowPlaying: vi.fn(),
    remove: vi.fn(),
    shuffle: vi.fn(),
    setLoop: vi.fn(),
    setVolume: vi.fn(),
    getVolume: vi.fn(),
  }
  return manager
}

function context(manager: ReturnType<typeof createMockManager>): CommandContext {
  return { manager: manager as unknown as MusicManager, logger: silentLogger }
}

function snapshot(track: Track = makeTrack(1), loop: 'off' | 'track' | 'queue' = 'off'): NowPlayingSnapshot {
  return { track, info: { queueLength: 2, loop, paused: false, positionMs: 12_000 } }
}

function outcome(overrides: Partial<PlayOutcome> & { tracks?: Track[]; collectionTitle?: string; collectionUrl?: string; note?: string } = {}): PlayOutcome {
  const tracks = overrides.tracks ?? [makeTrack(1)]
  const resolvedData: ResolvedTracks = resolved(tracks, {
    kind: 'search',
    collectionTitle: overrides.collectionTitle,
    collectionUrl: overrides.collectionUrl,
    note: overrides.note,
  })
  return {
    resolved: resolvedData,
    added: tracks,
    dropped: [],
    startedPlaying: true,
    position: 0,
    upcomingCount: 0,
    ...overrides,
    // Keep resolved in sync unless a test explicitly supplied one.
    ...(overrides.resolved ? { resolved: overrides.resolved } : {}),
  }
}

function embedJson(payload: ReplyPayload): Array<Record<string, unknown>> {
  return (payload.embeds ?? []).map((embed) => embed.toJSON() as Record<string, unknown>)
}

describe('commandsJson', () => {
  it('registers the full command set as guild-only commands', () => {
    const commands = commandsJson()
    expect(commands.map((command) => command.name)).toEqual([
      'play',
      'skip',
      'stop',
      'pause',
      'resume',
      'queue',
      'nowplaying',
      'remove',
      'shuffle',
      'loop',
      'volume',
      'help',
    ])
    for (const command of commands) {
      expect(command.integration_types).toEqual([ApplicationIntegrationType.GuildInstall])
      expect(command.contexts).toEqual([InteractionContextType.Guild])
      expect(command.description.length).toBeGreaterThan(0)
      expect(command.description.length).toBeLessThanOrEqual(100)
    }
  })

  it('defines the expected options and constraints', () => {
    const byName = new Map(commandsJson().map((command) => [command.name, command]))
    const playInput = byName.get('play')!.options![0]!
    expect(playInput).toMatchObject({ name: 'input', type: 3, required: true, max_length: 500 })

    const queuePage = byName.get('queue')!.options![0]!
    expect(queuePage).toMatchObject({ name: 'page', type: 4, required: false, min_value: 1 })

    const removePosition = byName.get('remove')!.options![0]!
    expect(removePosition).toMatchObject({ name: 'position', type: 4, required: true, min_value: 1 })

    const loopMode = byName.get('loop')!.options![0]!
    expect(loopMode).toMatchObject({ name: 'mode', type: 3, required: true })
    expect((loopMode as { choices: Array<{ value: string }> }).choices.map((choice) => choice.value)).toEqual([
      'off',
      'track',
      'queue',
    ])

    const volumePercent = byName.get('volume')!.options![0]!
    expect(volumePercent).toMatchObject({
      name: 'percent',
      type: 4,
      required: false,
      min_value: 0,
      max_value: 100,
    })
    for (const simple of ['skip', 'stop', 'pause', 'resume', 'nowplaying', 'shuffle', 'help']) {
      expect(byName.get(simple)!.options).toEqual([])
    }
  })
})

describe('/help', () => {
  it('replies ephemerally with the help embed', async () => {
    const { interaction, calls } = createInteraction({ commandName: 'help' })
    const manager = createMockManager()
    await handleCommand(interaction, context(manager))
    expect(calls.reply).toHaveLength(1)
    const payload = calls.reply[0]!
    expect(payload.flags).toBe(MessageFlags.Ephemeral)
    expect(payload.allowedMentions).toEqual({ parse: [] })
    const embeds = embedJson(payload)
    expect(embeds).toHaveLength(1)
    expect(embeds[0]!.title).toBe('Commands')
  })
})

describe('/play handler', () => {
  it('defers, validates the voice channel, and reports a started track', async () => {
    const { interaction, calls, voiceChannel } = createInteraction({
      commandName: 'play',
      strings: { input: 'never gonna give you up' },
    })
    const manager = createMockManager()
    const track = makeTrack(1, { title: 'Track 1' })
    manager.play.mockResolvedValueOnce(outcome({ tracks: [track], startedPlaying: true, position: 0 }))
    manager.getSession.mockReturnValueOnce({ getNowPlaying: () => snapshot(track) })

    await handleCommand(interaction, context(manager))

    expect(manager.play).toHaveBeenCalledWith({
      guildId: 'guild-123',
      voiceChannelId: 'voice-123',
      notifyChannelId: 'text-123',
      adapterCreator: { adapter: 'fake' },
      requester: { id: 'user-42', tag: 'member#0042' },
      input: 'never gonna give you up',
    })
    expect(voiceChannel!.permissionsFor).toHaveBeenCalledWith({ id: 'bot-1' })
    expect(calls.deferReply).toHaveLength(1)
    expect(calls.editReply).toHaveLength(1)
    const payload = calls.editReply[0]!
    expect(payload.allowedMentions).toEqual({ parse: [] })
    const embeds = embedJson(payload)
    expect(embeds).toHaveLength(1)
    expect(embeds[0]!.author).toEqual({ name: 'Now playing' })
    expect(embeds[0]!.title).toBe('Track 1')
  })

  it('reports a queued track when something is already playing', async () => {
    const { interaction, calls } = createInteraction({
      commandName: 'play',
      strings: { input: 'another song' },
    })
    const manager = createMockManager()
    const track = makeTrack(2, { title: 'Second Song' })
    manager.play.mockResolvedValueOnce(
      outcome({ tracks: [track], startedPlaying: false, position: 3, upcomingCount: 3 }),
    )
    await handleCommand(interaction, context(manager))

    const embeds = embedJson(calls.editReply[0]!)
    expect(embeds).toHaveLength(1)
    expect(embeds[0]!.author).toEqual({ name: 'Added to queue' })
    expect(embeds[0]!.title).toBe('Second Song')
    expect(embeds[0]!.description).toContain('Position **#3**')
  })

  it('summarizes multi-track additions with collection details, notes, overflow, and dropped tracks', async () => {
    const { interaction, calls } = createInteraction({
      commandName: 'play',
      strings: { input: 'https://www.youtube.com/playlist?list=PL1234567890abcdef' },
    })
    const manager = createMockManager()
    const tracks = Array.from({ length: 13 }, (_, index) => makeTrack(index + 1, { title: `Song ${index + 1}` }))
    manager.play.mockResolvedValueOnce(
      outcome({
        tracks,
        dropped: [makeTrack(14, { title: 'Extra 1' }), makeTrack(15, { title: 'Extra 2' })],
        startedPlaying: false,
        position: 1,
        upcomingCount: 13,
        collectionTitle: 'My Playlist',
        collectionUrl: 'https://www.youtube.com/playlist?list=PL1234567890abcdef',
        note: 'Only the first 13 tracks were added.',
      }),
    )
    await handleCommand(interaction, context(manager))

    const embeds = embedJson(calls.editReply[0]!)
    expect(embeds).toHaveLength(2)
    expect(embeds[0]!.author).toEqual({ name: 'Added to queue' })
    expect(embeds[0]!.title).toBe('Song 1')

    const summary = embeds[1]!
    expect(summary.author).toEqual({ name: 'Added tracks' })
    expect(summary.title).toBe('My Playlist')
    expect(summary.url).toBe('https://www.youtube.com/playlist?list=PL1234567890abcdef')
    const description = summary.description as string
    expect(description).toContain('Added **12** more tracks from **My Playlist**:')
    expect(description).toContain('2. [Song 2]')
    expect(description).toContain('11. [Song 11]')
    expect(description).toContain('…and 2 more')
    expect(description).not.toContain('12. [Song 12]')
    expect(description).toContain('Only the first 13 tracks were added.')
    expect(description).toContain('The queue limit (100) was reached, so 2 tracks were not added.')
  })

  it('uses generic summary headings for non-collection multi-adds and singular dropped wording', async () => {
    const { interaction, calls } = createInteraction({ commandName: 'play', strings: { input: 'x' } })
    const manager = createMockManager()
    const tracks = [makeTrack(1, { title: 'First' }), makeTrack(2, { title: 'Second' })]
    manager.play.mockResolvedValueOnce(
      outcome({
        tracks,
        dropped: [makeTrack(3)],
        startedPlaying: true,
        position: 0,
        upcomingCount: 2,
        resolved: resolved(tracks, { kind: 'spotify_album', note: 'A note.' }),
      }),
    )
    manager.getSession.mockReturnValueOnce({ getNowPlaying: () => snapshot(tracks[0]!) })
    await handleCommand(interaction, context(manager))

    const embeds = embedJson(calls.editReply[0]!)
    expect(embeds).toHaveLength(2)
    const summary = embeds[1]!
    expect(summary.author).toEqual({ name: 'Added tracks' })
    expect(summary.title).toBe('Queue updated')
    expect(summary.description).toContain('Also added **1** track:')
    expect(summary.description).toContain('1. [Second]')
    expect(summary.description).toContain('A note.')
    expect(summary.description).toContain('so 1 track was not added.')
  })

  it('uses the Warning notice when playback could not start at all', async () => {
    const { interaction, calls } = createInteraction({ commandName: 'play', strings: { input: 'x' } })
    const manager = createMockManager()
    manager.play.mockResolvedValueOnce(
      outcome({ tracks: [makeTrack(1)], startedPlaying: false, position: 0, upcomingCount: 0 }),
    )
    await handleCommand(interaction, context(manager))

    const embeds = embedJson(calls.editReply[0]!)
    expect(embeds).toHaveLength(1)
    expect(embeds[0]!.description).toContain('Nothing could be started')
    expect(embeds[0]!.color).toBe(0xf59e0b)
  })

  it('adds a standalone Note embed when only a single track is queued with a resolver note', async () => {
    const { interaction, calls } = createInteraction({ commandName: 'play', strings: { input: 'x' } })
    const manager = createMockManager()
    const track = makeTrack(1)
    manager.play.mockResolvedValueOnce(
      outcome({
        tracks: [track],
        startedPlaying: false,
        position: 1,
        upcomingCount: 1,
        resolved: resolved([track], { kind: 'spotify_track', note: 'Matched by title only.' }),
      }),
    )
    await handleCommand(interaction, context(manager))
    const embeds = embedJson(calls.editReply[0]!)
    expect(embeds).toHaveLength(2)
    expect(embeds[1]!.title).toBe('Note')
    expect(embeds[1]!.description).toBe('Matched by title only.')
  })

  it('validates guild context, voice state, and permissions before deferring', async () => {
    const cases: Array<{ overrides: InteractionOverrides; expected: RegExp }> = [
      { overrides: { guildId: null }, expected: /only works in a server/ },
      { overrides: { cachedGuild: false }, expected: /only works in a server/ },
      { overrides: { inVoice: false }, expected: /Join a voice channel first/ },
      {
        overrides: { voiceChannelType: ChannelType.GuildStageVoice },
        expected: /Join a regular voice channel first — stage channels aren’t supported/,
      },
      { overrides: { me: false }, expected: /not fully connected to this server yet/ },
      { overrides: { canSpeak: false }, expected: /I need the Connect and Speak permissions in <#voice-123>/ },
    ]
    for (const testCase of cases) {
      const { interaction, calls } = createInteraction({
        commandName: 'play',
        strings: { input: 'song' },
        ...testCase.overrides,
      })
      const manager = createMockManager()
      await expect(handleCommand(interaction, context(manager))).rejects.toThrow(UserError)
      await expect(handleCommand(interaction, context(manager))).rejects.toThrow(testCase.expected)
      expect(calls.deferReply).toHaveLength(0)
      expect(manager.play).not.toHaveBeenCalled()
    }
  })

  it('propagates manager errors after deferring so the bot can edit the reply', async () => {
    const { interaction, calls } = createInteraction({ commandName: 'play', strings: { input: 'song' } })
    const manager = createMockManager()
    manager.play.mockRejectedValueOnce(new UserError('Nothing playable was found.'))
    await expect(handleCommand(interaction, context(manager))).rejects.toThrow('Nothing playable was found.')
    expect(calls.deferReply).toHaveLength(1)
    expect(calls.editReply).toHaveLength(0)
  })
})

describe('simple command handlers', () => {
  it('/skip reports the skipped and next tracks', async () => {
    const { interaction, calls } = createInteraction({ commandName: 'skip' })
    const manager = createMockManager()
    manager.skip.mockReturnValueOnce({ skipped: makeTrack(1, { title: 'Old' }), next: makeTrack(2, { title: 'New' }) })
    await handleCommand(interaction, context(manager))
    expect(manager.skip).toHaveBeenCalledWith('guild-123')
    const embeds = embedJson(calls.reply[0]!)
    expect(embeds[0]!.author).toEqual({ name: 'Skipped' })
    expect(embeds[0]!.title).toBe('Old')
    expect(embeds[0]!.description).toContain('Now playing: [New]')

    manager.skip.mockReturnValueOnce({ skipped: makeTrack(3), next: null })
    await handleCommand(interaction, context(manager))
    expect(embedJson(calls.reply[1]!)[0]!.description).toBe(
      'There was nothing else queued, so playback stopped.',
    )
    expect(calls.reply[0]!.allowedMentions).toEqual({ parse: [] })
  })

  it('/stop reports success and rejects when nothing is active', async () => {
    const { interaction, calls } = createInteraction({ commandName: 'stop' })
    const manager = createMockManager()
    manager.stop.mockReturnValueOnce(false)
    await expect(handleCommand(interaction, context(manager))).rejects.toThrow('Nothing is playing right now.')

    manager.stop.mockReturnValueOnce(true)
    await handleCommand(interaction, context(manager))
    const embed = embedJson(calls.reply[0]!)[0]!
    expect(embed.author).toEqual({ name: 'Stopped' })
    expect(embed.description).toBe('The queue was cleared and I left the voice channel.')
  })

  it('/pause and /resume reply with the now-playing embed', async () => {
    const pause = createInteraction({ commandName: 'pause' })
    const resume = createInteraction({ commandName: 'resume' })
    const manager = createMockManager()
    const snap = snapshot(makeTrack(1, { title: 'Pausable' }))
    manager.pause.mockReturnValueOnce({ ...snap, info: { ...snap.info, paused: true } })
    manager.resume.mockReturnValueOnce({ ...snap, info: { ...snap.info, paused: false } })

    await handleCommand(pause.interaction, context(manager))
    await handleCommand(resume.interaction, context(manager))

    expect(embedJson(pause.calls.reply[0]!)[0]!.author).toEqual({ name: 'Paused' })
    expect(embedJson(resume.calls.reply[0]!)[0]!.author).toEqual({ name: 'Now playing' })
  })

  it('/queue shows the empty queue without a session and a live session queue with a page', async () => {
    const empty = createInteraction({ commandName: 'queue' })
    const manager = createMockManager()
    await handleCommand(empty.interaction, context(manager))
    expect(manager.getSession).toHaveBeenCalledWith('guild-123')
    expect(embedJson(empty.calls.reply[0]!)[0]!.description).toContain('The upcoming queue is empty')

    const filled = createInteraction({ commandName: 'queue', integers: { page: 2 } })
    const queue = new MusicQueue({ maxSize: 20 })
    queue.add(Array.from({ length: 12 }, (_, index) => makeTrack(index + 1, { title: `Track ${index + 1}` })))
    queue.advance('ended')
    manager.getSession.mockReturnValueOnce({ queue })
    await handleCommand(filled.interaction, context(manager))
    const embed = embedJson(filled.calls.reply[0]!)[0]!
    expect(embed.footer).toMatchObject({ text: 'Page 2/2 · Requested by tester#0001' })
    expect(embed.description).toContain('11. [Track 12]')
    expect(embed.description).not.toContain('12. [Track 13]')
  })

  it('/nowplaying replies with the snapshot or rejects when nothing plays', async () => {
    const { interaction, calls } = createInteraction({ commandName: 'nowplaying' })
    const manager = createMockManager()
    manager.nowPlaying.mockReturnValueOnce(null)
    await expect(handleCommand(interaction, context(manager))).rejects.toThrow('Nothing is playing right now.')

    manager.nowPlaying.mockReturnValueOnce(snapshot(makeTrack(1, { title: 'Now' }), 'queue'))
    await handleCommand(interaction, context(manager))
    const embed = embedJson(calls.reply[0]!)[0]!
    expect(embed.title).toBe('Now')
    expect(calls.reply[0]!.allowedMentions).toEqual({ parse: [] })
  })

  it('/remove passes the position and confirms the removal', async () => {
    const { interaction, calls } = createInteraction({ commandName: 'remove', integers: { position: 2 } })
    const manager = createMockManager()
    manager.remove.mockReturnValueOnce(makeTrack(5, { title: 'Removed Song' }))
    await handleCommand(interaction, context(manager))
    expect(manager.remove).toHaveBeenCalledWith('guild-123', 2)
    const embed = embedJson(calls.reply[0]!)[0]!
    expect(embed.title).toBe('Removed Song')
    expect(embed.description).toBe('Removed queue position **#2**.')
  })

  it('/shuffle reports the shuffled count', async () => {
    const { interaction, calls } = createInteraction({ commandName: 'shuffle' })
    const manager = createMockManager()
    manager.shuffle.mockReturnValueOnce(4)
    await handleCommand(interaction, context(manager))
    expect(manager.shuffle).toHaveBeenCalledWith('guild-123')
    expect(embedJson(calls.reply[0]!)[0]!.description).toBe(
      'Shuffled **4** upcoming tracks. The current track keeps playing.',
    )
  })

  it('/loop applies each mode, explains it, and rejects invalid values', async () => {
    for (const [mode, title] of [
      ['off', 'Loop mode: Off'],
      ['track', 'Loop mode: Current track'],
      ['queue', 'Loop mode: Whole queue'],
    ] as const) {
      const { interaction, calls } = createInteraction({ commandName: 'loop', strings: { mode } })
      const manager = createMockManager()
      manager.setLoop.mockReturnValueOnce(mode)
      await handleCommand(interaction, context(manager))
      expect(manager.setLoop).toHaveBeenCalledWith('guild-123', mode)
      expect(embedJson(calls.reply[0]!)[0]!.title).toBe(title)
    }

    const invalid = createInteraction({ commandName: 'loop', strings: { mode: 'forever' } })
    const manager = createMockManager()
    await expect(handleCommand(invalid.interaction, context(manager))).rejects.toThrow(
      'Loop mode must be off, track, or queue.',
    )
    expect(manager.setLoop).not.toHaveBeenCalled()
  })

  it('/volume shows the current level when percent is omitted', async () => {
    const { interaction, calls } = createInteraction({ commandName: 'volume' })
    const manager = createMockManager()
    manager.getVolume.mockReturnValueOnce(65)
    await handleCommand(interaction, context(manager))
    expect(manager.getVolume).toHaveBeenCalledWith('guild-123')
    expect(manager.setVolume).not.toHaveBeenCalled()
    const embed = embedJson(calls.reply[0]!)[0]!
    expect(embed.title).toBe('Volume: 65%')
    expect(embed.description).toBe('Use `/volume percent:<0-100>` to change it.')
  })

  it('/volume sets the level and handles mute wording', async () => {
    const set = createInteraction({ commandName: 'volume', integers: { percent: 40 } })
    const mute = createInteraction({ commandName: 'volume', integers: { percent: 0 } })
    const manager = createMockManager()
    manager.setVolume.mockReturnValueOnce(40).mockReturnValueOnce(0)
    await handleCommand(set.interaction, context(manager))
    await handleCommand(mute.interaction, context(manager))
    expect(manager.setVolume).toHaveBeenNthCalledWith(1, 'guild-123', 40)
    expect(manager.setVolume).toHaveBeenNthCalledWith(2, 'guild-123', 0)
    expect(embedJson(set.calls.reply[0]!)[0]!.title).toBe('Volume set to 40%')
    expect(embedJson(set.calls.reply[0]!)[0]!.description).toContain('applies right away')
    expect(embedJson(mute.calls.reply[0]!)[0]!.title).toBe('Volume set to 0%')
    expect(embedJson(mute.calls.reply[0]!)[0]!.description).toBe(
      'The music is muted. Use `/volume` to raise it again.',
    )
  })

  it('requires a guild for commands other than /play and /help', async () => {
    const { interaction } = createInteraction({ commandName: 'skip', guildId: null })
    const manager = createMockManager()
    await expect(handleCommand(interaction, context(manager))).rejects.toThrow('This command only works in a server.')
    expect(manager.skip).not.toHaveBeenCalled()
  })

  it('rejects unknown commands', async () => {
    const { interaction } = createInteraction({ commandName: 'unknown' })
    const manager = createMockManager()
    await expect(handleCommand(interaction, context(manager))).rejects.toThrow('Unknown command. Try /help.')
  })
})
