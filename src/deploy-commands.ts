import { REST, Routes } from 'discord.js'
import { commandsJson } from './commands/definitions.js'
import { ConfigError, loadConfig, loadDotEnv } from './config.js'

/** Minimal REST surface used for command registration, injectable for tests. */
export interface DeployRest {
  put(route: string, options: { body: unknown[] }): Promise<unknown>
}

export interface DeployOptions {
  rest: DeployRest
  clientId: string
  guildId: string | null
  body: unknown[]
}

export interface DeployOutcome {
  scope: 'guild' | 'global'
  count: number
  /** True when stale global commands were cleared to avoid duplicates alongside guild commands. */
  clearedGlobal: boolean
}

/**
 * Registers slash commands in exactly one scope. When guild commands are used, the global
 * command set is cleared: Discord displays both scopes together, so leaving global commands
 * in place makes every command appear twice in that server.
 */
export async function deployCommands(options: DeployOptions): Promise<DeployOutcome> {
  const { rest, clientId, guildId, body } = options
  const globalRoute = Routes.applicationCommands(clientId)

  if (guildId) {
    const result = (await rest.put(Routes.applicationGuildCommands(clientId, guildId), { body })) as unknown[]
    await rest.put(globalRoute, { body: [] })
    return {
      scope: 'guild',
      count: Array.isArray(result) ? result.length : body.length,
      clearedGlobal: true,
    }
  }

  const result = (await rest.put(globalRoute, { body })) as unknown[]
  return {
    scope: 'global',
    count: Array.isArray(result) ? result.length : body.length,
    clearedGlobal: false,
  }
}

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

  const outcome = await deployCommands({
    rest,
    clientId: config.discordClientId,
    guildId: config.discordGuildId,
    body,
  })

  const names = body.map((command) => `/${command.name}`).join(' ')
  const where = outcome.scope === 'guild' ? `guild ${config.discordGuildId}` : `application ${config.discordClientId}`
  console.log(`Registered ${outcome.count} slash commands in ${where}: ${names}`)
  if (outcome.scope === 'guild') {
    console.log('Guild commands are available immediately.')
    if (outcome.clearedGlobal) {
      console.log('Cleared the global command set so the same commands do not appear twice in Discord.')
    }
  } else {
    console.log(
      'Global commands can take up to an hour to appear in Discord. For instant updates while testing, set DISCORD_GUILD_ID in .env and run this again.',
    )
    console.log(
      'If commands appear twice, you previously registered guild commands: set DISCORD_GUILD_ID and run "npm run deploy" once to remove them.',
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
