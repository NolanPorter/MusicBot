import {
  VoiceConnectionStatus,
  entersState,
  joinVoiceChannel,
  type AudioPlayer,
  type DiscordGatewayAdapterCreator,
  type VoiceConnection,
} from '@discordjs/voice'
import { UserError } from '../types.js'
import type { AudioPlayerLike } from './player-types.js'

export interface VoiceConnectRequest {
  guildId: string
  channelId: string
  adapterCreator: unknown
  player: AudioPlayerLike
  /** Invoked when the voice connection dies and cannot recover by itself. */
  onLost: () => void
}

export interface VoiceConnectionLike {
  destroy(): void
}

export interface VoiceConnector {
  connect(request: VoiceConnectRequest): Promise<VoiceConnectionLike>
}

/**
 * Production voice connector built on @discordjs/voice's joinVoiceChannel. Waits for Ready,
 * subscribes the guild's AudioPlayer, handles automatic reconnects, and reports unrecoverable
 * disconnects via `onLost`.
 */
export const connectVoice: VoiceConnector = {
  async connect(request: VoiceConnectRequest): Promise<VoiceConnectionLike> {
    let connection: VoiceConnection
    try {
      connection = joinVoiceChannel({
        guildId: request.guildId,
        channelId: request.channelId,
        adapterCreator: request.adapterCreator as DiscordGatewayAdapterCreator,
        selfDeaf: true,
      })
    } catch {
      throw new UserError('Could not join that voice channel. Check that I have Connect and Speak permissions there.')
    }

    // Voice connections can emit 'error'; keep a listener attached so the process never crashes.
    ;(connection as unknown as NodeJS.EventEmitter).on('error', () => {})

    try {
      await entersState(connection, VoiceConnectionStatus.Ready, 20_000)
    } catch {
      connection.destroy()
      throw new UserError(
        'Could not join that voice channel (timed out). Make sure I have Connect and Speak permissions there.',
      )
    }

    connection.subscribe(request.player as unknown as AudioPlayer)

    let finished = false
    const reportLost = (): void => {
      if (finished) return
      finished = true
      try {
        connection.destroy()
      } catch {
        // Already destroyed.
      }
      request.onLost()
    }

    connection.on(VoiceConnectionStatus.Disconnected, () => {
      // @discordjs/voice may recover on its own (channel move, region change). Give it 5 seconds.
      void (async () => {
        try {
          await Promise.race([
            entersState(connection, VoiceConnectionStatus.Signalling, 5_000),
            entersState(connection, VoiceConnectionStatus.Connecting, 5_000),
          ])
        } catch {
          reportLost()
        }
      })()
    })
    connection.on(VoiceConnectionStatus.Destroyed, () => {
      reportLost()
    })

    return {
      destroy: () => {
        finished = true
        try {
          connection.destroy()
        } catch {
          // Already destroyed.
        }
      },
    }
  },
}
