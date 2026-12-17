export type LogLevel = 'debug' | 'info' | 'warn' | 'error'

export interface Logger {
  debug(message: string): void
  info(message: string): void
  warn(message: string): void
  error(message: string): void
}

const LEVEL_WEIGHT: Record<LogLevel, number> = { debug: 10, info: 20, warn: 30, error: 40 }

export function createLogger(level: LogLevel = 'info', sink?: (line: string) => void): Logger {
  const threshold = LEVEL_WEIGHT[level]
  const write = (lvl: LogLevel, message: string): void => {
    if (LEVEL_WEIGHT[lvl] < threshold) return
    const line = `[${new Date().toISOString()}] ${lvl.toUpperCase().padEnd(5)} ${message}`
    if (sink) sink(line)
    else if (lvl === 'error' || lvl === 'warn') console.error(line)
    else console.log(line)
  }
  return {
    debug: (message) => write('debug', message),
    info: (message) => write('info', message),
    warn: (message) => write('warn', message),
    error: (message) => write('error', message),
  }
}

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}
