import {
  Client,
  Events,
  GatewayIntentBits,
  MessageFlags,
  type ChatInputCommandInteraction,
  type MessageMentionOptions,
} from 'discord.js'
import { handleCommand, type CommandContext } from './commands/handlers.js'
import type { AppConfig } from './config.js'
import { createLogger, type Logger } from './logger.js'
import { errorEmbed } from './music/embeds.js'
import { MusicManager, type SessionNotifier } from './music/manager.js'
import { TrackResolver } from './music/resolver.js'
import { SpotifyClient } from './music/sources/spotify.js'
import { YtDlpStreamer } from './music/sources/streamer.js'
import { YtDlp } from './music/sources/youtube.js'
import { connectVoice } from './music/voice.js'
import { ToolError, UserError } from './types.js'

const NO_MENTIONS: MessageMentionOptions = { parse: [] }

export interface BotHandle {
  client: Client
  manager: MusicManager
  logger: Logger
  /** Logs the client in. Resolves once the gateway is ready. */
  start(): Promise<void>
  /** Stops all playback, disconnects voice, and destroys the Discord client. */
  shutdown(): Promise<void>
}

/** Sends embeds to a text channel through discord.js with mentions disabled. */
export function createDiscordNotifier(client: Client): SessionNotifier {
  return {
    async send(channelId, embed) {
      const channel = await client.channels.fetch(channelId)
      if (!channel || !channel.isSendable()) {
        throw new Error(`Channel ${channelId} is not a text channel I can send messages to.`)
      }
      await channel.send({ embeds: [embed], allowedMentions: NO_MENTIONS })
    },
  }
}

/** Wires the real yt-dlp, Spotify, ffmpeg streamer, and voice connector behind a MusicManager. */
export function createMusicManager(config: AppConfig, notifier: SessionNotifier, logger: Logger): MusicManager {
  const ytdlp = new YtDlp({
    binaryPath: config.ytdlpPath ?? undefined,
    cookiesFile: config.ytdlpCookiesFile ?? undefined,
  })
  const spotify = new SpotifyClient(config.spotify)
  const resolver = new TrackResolver({
    ytdlp,
    spotify,
    maxItems: config.maxPlaylistItems,
  })
  const streamer = new YtDlpStreamer(ytdlp)
  return new MusicManager({
    connector: connectVoice,
    streamer,
    notifier,
    resolve: (input, requester, options) => resolver.resolve(input, requester, options),
    maxQueueSize: config.maxQueueSize,
    idleDisconnectMs: config.idleDisconnectMs,
    initialVolume: config.defaultVolume,
    logger,
  })
}

function describeError(error: unknown): string {
  if (error instanceof Error) return error.stack ?? error.message
  return String(error)
}

async function reportCommandError(
  interaction: ChatInputCommandInteraction,
  error: unknown,
  logger: Logger,
): Promise<void> {
  const expected = error instanceof UserError || error instanceof ToolError
  if (!expected) {
    logger.error(
      `Command /${interaction.commandName} failed unexpectedly in guild ${interaction.guildId ?? 'DM'}: ${describeError(error)}`,
    )
  } else if (error instanceof ToolError) {
    logger.error(error.message)
  }
  const message = expected
    ? error.message
    : 'Something went wrong while running that command. Check the bot console for details.'
  try {
    if (interaction.deferred) {
      if (!interaction.replied) {
        await interaction.editReply({ embeds: [errorEmbed(message)], allowedMentions: NO_MENTIONS })
      } else {
        await interaction.followUp({ embeds: [errorEmbed(message)], allowedMentions: NO_MENTIONS, flags: MessageFlags.Ephemeral })
      }
    } else if (interaction.replied) {
      await interaction.followUp({ embeds: [errorEmbed(message)], allowedMentions: NO_MENTIONS, flags: MessageFlags.Ephemeral })
    } else {
      await interaction.reply({ embeds: [errorEmbed(message)], allowedMentions: NO_MENTIONS, flags: MessageFlags.Ephemeral })
    }
  } catch (replyError) {
    logger.warn(`Could not report the command error to Discord: ${describeError(replyError)}`)
  }
}

/**
 * Creates the Discord client and music manager and registers gateway event handlers.
 * Call `start()` to log in, and `shutdown()` from signal handlers for a clean exit.
 */
export function createBot(config: AppConfig, logger: Logger = createLogger(config.logLevel)): BotHandle {
  const client = new Client({
    intents: [GatewayIntentBits.Guilds, GatewayIntentBits.GuildVoiceStates],
  })
  const manager = createMusicManager(config, createDiscordNotifier(client), logger)
  const context: CommandContext = { manager, logger }

  client.once(Events.ClientReady, (ready) => {
    logger.info(`Logged in as ${ready.user.tag} (${ready.user.id}) — serving ${ready.guilds.cache.size} guild(s).`)
    if (!config.spotify.clientId || !config.spotify.clientSecret) {
      logger.info('Spotify API credentials are not set: Spotify track links fall back to public title matching; albums and playlists need credentials (see README).')
    } else if (!config.spotify.refreshToken) {
      logger.info('Spotify API credentials found (Client Credentials). Playlist contents need SPOTIFY_REFRESH_TOKEN — run "npm run spotify:auth" (see README).')
    }
  })

  client.on(Events.InteractionCreate, (interaction) => {
    if (!interaction.isChatInputCommand()) return
    void handleCommand(interaction, context).catch((error: unknown) =>
      reportCommandError(interaction, error, logger),
    )
  })

  client.on(Events.Error, (error) => {
    logger.error(`Discord client error: ${describeError(error)}`)
  })
  client.on(Events.Warn, (message) => {
    logger.warn(`Discord client warning: ${message}`)
  })

  let started = false
  let stopped = false

  return {
    client,
    manager,
    logger,
    async start() {
      if (started) return
      started = true
      await client.login(config.discordToken)
    },
    async shutdown() {
      if (stopped) return
      stopped = true
      manager.destroyAll()
      try {
        await client.destroy()
      } catch (error) {
        logger.warn(`Error while destroying the Discord client: ${describeError(error)}`)
      }
    },
  }
}
