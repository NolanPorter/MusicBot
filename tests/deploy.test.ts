import { describe, expect, it } from 'vitest'
import { deployCommands, type DeployRest } from '../src/deploy-commands.js'

interface PutCall {
  route: string
  body: unknown[]
}

function fakeRest(): { rest: DeployRest; calls: PutCall[] } {
  const calls: PutCall[] = []
  return {
    calls,
    rest: {
      async put(route, options) {
        calls.push({ route, body: options.body })
        return options.body
      },
    },
  }
}

describe('deployCommands', () => {
  it('registers guild commands and clears global commands to prevent duplicates', async () => {
    const { rest, calls } = fakeRest()
    const body = [{ name: 'play' }, { name: 'skip' }]
    const outcome = await deployCommands({ rest, clientId: 'app-1', guildId: 'guild-1', body })

    expect(outcome).toEqual({ scope: 'guild', count: 2, clearedGlobal: true })
    expect(calls).toEqual([
      { route: '/applications/app-1/guilds/guild-1/commands', body },
      { route: '/applications/app-1/commands', body: [] },
    ])
  })

  it('registers global commands and leaves guild scope alone when no guild is configured', async () => {
    const { rest, calls } = fakeRest()
    const body = [{ name: 'play' }]
    const outcome = await deployCommands({ rest, clientId: 'app-1', guildId: null, body })

    expect(outcome).toEqual({ scope: 'global', count: 1, clearedGlobal: false })
    expect(calls).toEqual([{ route: '/applications/app-1/commands', body }])
  })

  it('falls back to the submitted body length when Discord returns an unexpected response', async () => {
    const rest: DeployRest = {
      async put() {
        return null
      },
    }
    const body = [{ name: 'play' }, { name: 'skip' }, { name: 'stop' }]
    const outcome = await deployCommands({ rest, clientId: 'app-1', guildId: null, body })
    expect(outcome.count).toBe(3)
  })
})
