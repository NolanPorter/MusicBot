import {
  ChannelType,
  MessageFlags,
  PermissionFlagsBits,
  type ChatInputCommandInteraction,
  type EmbedBuilder,
  type MessageMentionOptions,
  type VoiceChannel,
} from 'discord.js'
import type { Logger } from '../logger.js'
import {
  COLORS,
  helpEmbed,
  noticeEmbed,
  nowPlayingEmbed,
  queueEmbed,
  queuedTrackEmbed,
  summaryEmbed,
  trackLine,
} from '../music/embeds.js'
import type { MusicManager } from '../music/manager.js'
import { MusicQueue } from '../music/queue.js'
import { truncate, safeText } from '../utils/format.js'
import { UserError, type LoopMode } from '../types.js'

export interface CommandContext {
  manager: MusicManager
  logger: Logger
}

const NO_MENTIONS: MessageMentionOptions = { parse: [] }

function plain(text: string, max: number): string {
  return truncate(text.replace(/\s+/g, ' ').trim(), max)
}

function requireGuildId(interaction: ChatInputCommandInteraction): string {
  if (!interaction.guildId) throw new UserError('This command only works in a server.')
  return interaction.guildId
}

/** Validates that the caller is in a regular voice channel the bot is allowed to join. */
function requireVoiceChannel(interaction: ChatInputCommandInteraction): VoiceChannel {
  if (!interaction.guildId || !interaction.inCachedGuild()) {
    throw new UserError('This command only works in a server.')
  }
  const voiceChannel = interaction.member.voice.channel
  if (!voiceChannel) throw new UserError('Join a voice channel first, then use /play.')
  if (voiceChannel.type !== ChannelType.GuildVoice) {
    throw new UserError('Join a regular voice channel first — stage channels aren’t supported.')
  }
  const me = interaction.guild.members.me
  if (!me) throw new UserError('I’m not fully connected to this server yet. Try again in a moment.')
  const permissions = voiceChannel.permissionsFor(me)
  if (!permissions?.has([PermissionFlagsBits.Connect, PermissionFlagsBits.Speak])) {
    throw new UserError(`I need the Connect and Speak permissions in <#${voiceChannel.id}>.`)
  }
  return voiceChannel
}

async function handlePlay(interaction: ChatInputCommandInteraction, ctx: CommandContext): Promise<void> {
  const input = interaction.options.getString('input', true)
  const voiceChannel = requireVoiceChannel(interaction)
  const guildId = interaction.guildId!
  const notifyChannelId = interaction.channelId

  // Resolving playlists and joining voice can take a few seconds, so acknowledge first.
  await interaction.deferReply()
  const outcome = await ctx.manager.play({
    guildId,
    voiceChannelId: voiceChannel.id,
    notifyChannelId,
    adapterCreator: interaction.guild!.voiceAdapterCreator,
    requester: { id: interaction.user.id, tag: interaction.user.tag },
    input,
  })

  const first = outcome.added[0]!
  const session = ctx.manager.getSession(guildId)
  const embeds: EmbedBuilder[] = []

  if (outcome.startedPlaying) {
    const snapshot = session?.getNowPlaying()
    if (snapshot) embeds.push(nowPlayingEmbed(snapshot.track, snapshot.info))
  } else if (outcome.position >= 1) {
    embeds.push(queuedTrackEmbed(first, outcome.position))
  } else {
    embeds.push(
      noticeEmbed(
        'Nothing could be started — the track may have failed to play. Check the messages above or try `/play` again.',
        COLORS.warning,
      ),
    )
  }

  const summaryLines: string[] = []
  if (outcome.added.length > 1) {
    const extras = outcome.added.slice(1)
    const firstExtraPosition = outcome.startedPlaying ? 1 : outcome.position + 1
    const heading = outcome.resolved.collectionTitle
      ? `Added **${extras.length}** more track${extras.length === 1 ? '' : 's'} from **${safeText(outcome.resolved.collectionTitle, 80)}**:`
      : `Also added **${extras.length}** track${extras.length === 1 ? '' : 's'}:`
    summaryLines.push(heading)
    summaryLines.push(
      extras
        .slice(0, 10)
        .map((track, index) => `${firstExtraPosition + index}. ${trackLine(track)}`)
        .join('\n'),
    )
    if (extras.length > 10) {
      summaryLines.push(`…and ${extras.length - 10} more — use \`/queue\` to see the full list.`)
    }
  }
  if (outcome.resolved.note) summaryLines.push(outcome.resolved.note)
  if (outcome.dropped.length > 0) {
    const noun = outcome.dropped.length === 1 ? 'track was' : 'tracks were'
    summaryLines.push(`The queue limit (${ctx.manager.maxQueueSize}) was reached, so ${outcome.dropped.length} ${noun} not added.`)
  }
  if (summaryLines.length > 0) {
    const collectionTitle = outcome.resolved.collectionTitle
    embeds.push(
      summaryEmbed(COLORS.neutral, {
        author: outcome.added.length > 1 ? 'Added tracks' : 'Note',
        title: collectionTitle ? plain(collectionTitle, 200) : outcome.added.length > 1 ? 'Queue updated' : 'Note',
        titleUrl: outcome.resolved.collectionUrl ?? undefined,
        description: summaryLines.join('\n'),
      }),
    )
  }

  await interaction.editReply({ embeds, allowedMentions: NO_MENTIONS })
}

async function handleSkip(interaction: ChatInputCommandInteraction, ctx: CommandContext): Promise<void> {
  const guildId = requireGuildId(interaction)
  const { skipped, next } = ctx.manager.skip(guildId)
  await interaction.reply({
    embeds: [
      summaryEmbed(COLORS.primary, {
        author: 'Skipped',
        title: plain(skipped.title, 256),
        titleUrl: skipped.displayUrl,
        description: next ? `Now playing: ${trackLine(next)}` : 'There was nothing else queued, so playback stopped.',
      }),
    ],
    allowedMentions: NO_MENTIONS,
  })
}

async function handleStop(interaction: ChatInputCommandInteraction, ctx: CommandContext): Promise<void> {
  const guildId = requireGuildId(interaction)
  if (!ctx.manager.stop(guildId)) throw new UserError('Nothing is playing right now.')
  await interaction.reply({
    embeds: [
      summaryEmbed(COLORS.success, {
        author: 'Stopped',
        title: 'Playback stopped',
        description: 'The queue was cleared and I left the voice channel.',
      }),
    ],
    allowedMentions: NO_MENTIONS,
  })
}

async function handlePause(interaction: ChatInputCommandInteraction, ctx: CommandContext): Promise<void> {
  const snapshot = ctx.manager.pause(requireGuildId(interaction))
  await interaction.reply({
    embeds: [nowPlayingEmbed(snapshot.track, snapshot.info)],
    allowedMentions: NO_MENTIONS,
  })
}

async function handleResume(interaction: ChatInputCommandInteraction, ctx: CommandContext): Promise<void> {
  const snapshot = ctx.manager.resume(requireGuildId(interaction))
  await interaction.reply({
    embeds: [nowPlayingEmbed(snapshot.track, snapshot.info)],
    allowedMentions: NO_MENTIONS,
  })
}

async function handleQueue(interaction: ChatInputCommandInteraction, ctx: CommandContext): Promise<void> {
  const guildId = requireGuildId(interaction)
  const page = interaction.options.getInteger('page') ?? 1
  const session = ctx.manager.getSession(guildId)
  const queue = session?.queue ?? new MusicQueue({ maxSize: ctx.manager.maxQueueSize })
  const { embed } = queueEmbed(queue, page)
  await interaction.reply({ embeds: [embed], allowedMentions: NO_MENTIONS })
}

async function handleNowPlaying(interaction: ChatInputCommandInteraction, ctx: CommandContext): Promise<void> {
  const snapshot = ctx.manager.nowPlaying(requireGuildId(interaction))
  if (!snapshot) throw new UserError('Nothing is playing right now.')
  await interaction.reply({
    embeds: [nowPlayingEmbed(snapshot.track, snapshot.info)],
    allowedMentions: NO_MENTIONS,
  })
}

async function handleRemove(interaction: ChatInputCommandInteraction, ctx: CommandContext): Promise<void> {
  const guildId = requireGuildId(interaction)
  const position = interaction.options.getInteger('position', true)
  const removed = ctx.manager.remove(guildId, position)
  await interaction.reply({
    embeds: [
      summaryEmbed(COLORS.success, {
        author: 'Removed from queue',
        title: plain(removed.title, 256),
        titleUrl: removed.displayUrl,
        description: `Removed queue position **#${position}**.`,
      }),
    ],
    allowedMentions: NO_MENTIONS,
  })
}

async function handleShuffle(interaction: ChatInputCommandInteraction, ctx: CommandContext): Promise<void> {
  const shuffled = ctx.manager.shuffle(requireGuildId(interaction))
  await interaction.reply({
    embeds: [
      summaryEmbed(COLORS.primary, {
        author: 'Shuffle',
        title: 'Upcoming queue shuffled',
        description: `Shuffled **${shuffled}** upcoming tracks. The current track keeps playing.`,
      }),
    ],
    allowedMentions: NO_MENTIONS,
  })
}

async function handleLoop(interaction: ChatInputCommandInteraction, ctx: CommandContext): Promise<void> {
  const rawMode = interaction.options.getString('mode', true)
  if (rawMode !== 'off' && rawMode !== 'track' && rawMode !== 'queue') {
    throw new UserError('Loop mode must be off, track, or queue.')
  }
  const mode: LoopMode = rawMode
  const applied = ctx.manager.setLoop(requireGuildId(interaction), mode)
  const explanations: Record<LoopMode, string> = {
    off: 'Looping is off. Tracks play once and the queue moves on.',
    track: 'The current track will repeat when it ends. /skip still moves to the next track.',
    queue: 'The whole queue repeats: each finished track goes to the back of the queue.',
  }
  await interaction.reply({
    embeds: [
      summaryEmbed(COLORS.primary, {
        author: 'Loop',
        title: `Loop mode: ${applied === 'off' ? 'Off' : applied === 'track' ? 'Current track' : 'Whole queue'}`,
        description: explanations[applied],
      }),
    ],
    allowedMentions: NO_MENTIONS,
  })
}

async function handleVolume(interaction: ChatInputCommandInteraction, ctx: CommandContext): Promise<void> {
  const guildId = requireGuildId(interaction)
  const percent = interaction.options.getInteger('percent')
  if (percent === null) {
    const current = ctx.manager.getVolume(guildId)
    await interaction.reply({
      embeds: [
        summaryEmbed(COLORS.primary, {
          author: 'Volume',
          title: `Volume: ${current}%`,
          description: 'Use `/volume percent:<0-100>` to change it.',
        }),
      ],
      allowedMentions: NO_MENTIONS,
    })
    return
  }
  const applied = ctx.manager.setVolume(guildId, percent)
  await interaction.reply({
    embeds: [
      summaryEmbed(COLORS.primary, {
        author: 'Volume',
        title: `Volume set to ${applied}%`,
        description: applied === 0 ? 'The music is muted. Use `/volume` to raise it again.' : 'The new volume applies right away and to later tracks.',
      }),
    ],
    allowedMentions: NO_MENTIONS,
  })
}

async function handleHelp(interaction: ChatInputCommandInteraction): Promise<void> {
  await interaction.reply({
    embeds: [helpEmbed()],
    allowedMentions: NO_MENTIONS,
    flags: MessageFlags.Ephemeral,
  })
}

/** Routes a chat-input command to its handler. User-facing failures are thrown as UserError. */
export async function handleCommand(interaction: ChatInputCommandInteraction, ctx: CommandContext): Promise<void> {
  switch (interaction.commandName) {
    case 'play':
      return handlePlay(interaction, ctx)
    case 'skip':
      return handleSkip(interaction, ctx)
    case 'stop':
      return handleStop(interaction, ctx)
    case 'pause':
      return handlePause(interaction, ctx)
    case 'resume':
      return handleResume(interaction, ctx)
    case 'queue':
      return handleQueue(interaction, ctx)
    case 'nowplaying':
      return handleNowPlaying(interaction, ctx)
    case 'remove':
      return handleRemove(interaction, ctx)
    case 'shuffle':
      return handleShuffle(interaction, ctx)
    case 'loop':
      return handleLoop(interaction, ctx)
    case 'volume':
      return handleVolume(interaction, ctx)
    case 'help':
      return handleHelp(interaction)
    default:
      throw new UserError('Unknown command. Try /help.')
  }
}
