import { createBot } from './bot.js'
import { ConfigError, loadConfig, loadDotEnv } from './config.js'
import { createLogger } from './logger.js'

function describe(error: unknown): string {
  if (error instanceof Error) return error.stack ?? error.message
  return String(error)
}

async function main(): Promise<void> {
  loadDotEnv()
  const config = loadConfig(process.env)
  const logger = createLogger(config.logLevel)
  const bot = createBot(config, logger)

  let shuttingDown = false
  const shutdown = (reason: string, exitCode = 0): void => {
    if (shuttingDown) {
      logger.warn(`Received ${reason} again — exiting immediately.`)
      process.exit(1)
    }
    shuttingDown = true
    logger.info(`Shutting down (${reason})…`)
    void bot
      .shutdown()
      .catch((error: unknown) => logger.error(`Shutdown failed: ${describe(error)}`))
      .finally(() => process.exit(exitCode))
  }

  process.on('SIGINT', () => shutdown('SIGINT'))
  process.on('SIGTERM', () => shutdown('SIGTERM'))
  process.on('unhandledRejection', (reason) => {
    logger.error(`Unhandled promise rejection: ${describe(reason)}`)
  })
  process.on('uncaughtException', (error) => {
    logger.error(`Uncaught exception: ${describe(error)}`)
    shutdown('uncaught exception', 1)
  })

  try {
    await bot.start()
  } catch (error) {
    logger.error(`Could not log in to Discord: ${error instanceof Error ? error.message : String(error)}`)
    logger.error('Check DISCORD_TOKEN in .env, and make sure the bot is invited to your server (see README).')
    await bot.shutdown().catch(() => undefined)
    process.exitCode = 1
  }
}

main().catch((error: unknown) => {
  if (error instanceof ConfigError) {
    console.error(`\n${error.message}\n\nCopy .env.example to .env, fill it in, and try again.\n`)
  } else {
    console.error(error)
  }
  process.exitCode = 1
})
