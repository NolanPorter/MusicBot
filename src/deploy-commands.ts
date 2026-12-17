import { REST, Routes } from 'discord.js'
import { commandsJson } from './commands/definitions.js'
import { ConfigError, loadConfig, loadDotEnv } from './config.js'

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    const raw = (error as Error & { rawError?: { message?: string; code?: number } }).rawError
    if (raw) {
      return `${raw.code ?? ''} ${raw.message ?? ''} (${error.message})`.trim()
    }
    return error.message
  }
  return String(error)
}

async function main(): Promise<void> {
  loadDotEnv()
  const config = loadConfig(process.env)
  const body = commandsJson()
  const rest = new REST({ version: '10' }).setToken(config.discordToken)

  const usingGuild = Boolean(config.discordGuildId)
  const route = config.discordGuildId
    ? Routes.applicationGuildCommands(config.discordClientId, config.discordGuildId)
    : Routes.applicationCommands(config.discordClientId)

  console.log(
    usingGuild
      ? `Registering ${body.length} slash commands in guild ${config.discordGuildId}…`
      : `Registering ${body.length} global slash commands for application ${config.discordClientId}…`,
  )

  const result = (await rest.put(route, { body })) as unknown[]
  const names = body.map((command) => `/${command.name}`).join(' ')
  console.log(`Registered ${Array.isArray(result) ? result.length : body.length} commands: ${names}`)
  if (usingGuild) {
    console.log('Guild commands are available immediately.')
  } else {
    console.log(
      'Global commands can take up to an hour to appear in Discord. For instant updates while testing, set DISCORD_GUILD_ID in .env and run this again.',
    )
  }
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(`\n${error.message}\n\nCopy .env.example to .env and fill in the values, then try again.\n`)
  } else {
    console.error('Could not register slash commands:', errorMessage(error))
    console.error('Check DISCORD_TOKEN, DISCORD_CLIENT_ID, and (if set) DISCORD_GUILD_ID in .env.')
  }
  process.exitCode = 1
})
