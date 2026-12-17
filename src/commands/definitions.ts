import {
  ApplicationIntegrationType,
  InteractionContextType,
  SlashCommandBuilder,
  type RESTPostAPIChatInputApplicationCommandsJSONBody,
} from 'discord.js'

function guildCommand(name: string, description: string): SlashCommandBuilder {
  return new SlashCommandBuilder()
    .setName(name)
    .setDescription(description)
    .setIntegrationTypes(ApplicationIntegrationType.GuildInstall)
    .setContexts(InteractionContextType.Guild)
}

export const commandDefinitions = [
  guildCommand('play', 'Play a YouTube video or playlist, a Spotify track/album/playlist, or search YouTube')
    .addStringOption((option) =>
      option
        .setName('input')
        .setDescription('YouTube or Spotify link, or words to search for on YouTube')
        .setRequired(true)
        .setMaxLength(500),
    ),
  guildCommand('skip', 'Skip the current track'),
  guildCommand('stop', 'Stop playback, clear the queue, and leave the voice channel'),
  guildCommand('pause', 'Pause the current track'),
  guildCommand('resume', 'Resume the paused track'),
  guildCommand('queue', 'Show what is playing and what is coming up').addIntegerOption((option) =>
    option.setName('page').setDescription('Which page of the upcoming queue to show').setMinValue(1),
  ),
  guildCommand('nowplaying', 'Show details and progress for the current track'),
  guildCommand('remove', 'Remove an upcoming track from the queue').addIntegerOption((option) =>
    option
      .setName('position')
      .setDescription('Queue number of the track to remove (see /queue)')
      .setRequired(true)
      .setMinValue(1),
  ),
  guildCommand('shuffle', 'Shuffle the upcoming tracks'),
  guildCommand('loop', 'Repeat the current track, the whole queue, or nothing').addStringOption((option) =>
    option
      .setName('mode')
      .setDescription('What to repeat')
      .setRequired(true)
      .addChoices(
        { name: 'Off', value: 'off' },
        { name: 'Repeat current track', value: 'track' },
        { name: 'Repeat whole queue', value: 'queue' },
      ),
  ),
  guildCommand('volume', 'Show or change the playback volume (0–100)').addIntegerOption((option) =>
    option
      .setName('percent')
      .setDescription('New volume from 0 to 100 (omit to see the current volume)')
      .setMinValue(0)
      .setMaxValue(100),
  ),
  guildCommand('help', 'Show the commands and how Spotify links are handled'),
]

/** JSON payload registered with Discord by `npm run deploy`. */
export function commandsJson(): RESTPostAPIChatInputApplicationCommandsJSONBody[] {
  return commandDefinitions.map((command) => command.toJSON())
}
