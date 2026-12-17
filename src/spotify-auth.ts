import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { createServer } from 'node:http'
import { loadDotEnv } from './config.js'

const TOKEN_URL = 'https://accounts.spotify.com/api/token'
const AUTHORIZE_URL = 'https://accounts.spotify.com/authorize'
// Playlist contents (per Spotify's current Web API) need a user-authorized token with these scopes.
const SCOPES = 'playlist-read-private playlist-read-collaborative'
const AUTH_TIMEOUT_MS = 5 * 60_000

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
}

function escapeHtml(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => {
    switch (ch) {
      case '&':
        return '&amp;'
      case '<':
        return '&lt;'
      case '>':
        return '&gt;'
      case '"':
        return '&quot;'
      default:
        return '&#39;'
    }
  })
}

function page(title: string, message: string): string {
  return `<!doctype html><html><head><meta charset="utf-8"><title>${escapeHtml(title)}</title><style>body{font-family:system-ui,sans-serif;max-width:36rem;margin:4rem auto;padding:0 1rem;line-height:1.5;color:#1f2937}h1{color:#16a34a}</style></head><body><h1>${escapeHtml(title)}</h1><p>${escapeHtml(message)}</p></body></html>`
}

function openBrowser(url: string): void {
  try {
    let child
    if (process.platform === 'win32') {
      child = spawn('rundll32', ['url.dll,FileProtocolHandler', url], { stdio: 'ignore', detached: true, windowsHide: true })
    } else if (process.platform === 'darwin') {
      child = spawn('open', [url], { stdio: 'ignore', detached: true })
    } else {
      child = spawn('xdg-open', [url], { stdio: 'ignore', detached: true })
    }
    child.on('error', () => {
      // Opening the browser is a convenience only; the URL is printed in the terminal.
    })
    child.unref()
  } catch {
    // Ignore: the user can open the printed URL manually.
  }
}

interface CallbackServer {
  port: number
  callbackPath: string
  redirectUri: string
}

function resolveCallbackServer(env: NodeJS.ProcessEnv): CallbackServer {
  const explicit = env.SPOTIFY_AUTH_REDIRECT_URI?.trim()
  if (explicit) {
    let url: URL
    try {
      url = new URL(explicit)
    } catch {
      throw new Error(`SPOTIFY_AUTH_REDIRECT_URI is not a valid URL: "${explicit}".`)
    }
    if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1') {
      throw new Error('SPOTIFY_AUTH_REDIRECT_URI must be a loopback URL such as http://127.0.0.1:8888/callback (Spotify no longer accepts "localhost" for new apps).')
    }
    return {
      port: Number(url.port || '80'),
      callbackPath: url.pathname || '/callback',
      redirectUri: explicit,
    }
  }
  const rawPort = env.SPOTIFY_AUTH_PORT?.trim() || '8888'
  if (!/^\d+$/.test(rawPort)) throw new Error(`SPOTIFY_AUTH_PORT must be a port number (got "${rawPort}").`)
  const port = Number(rawPort)
  if (port < 1 || port > 65_535) throw new Error(`SPOTIFY_AUTH_PORT must be between 1 and 65535 (got "${rawPort}").`)
  const callbackPath = '/callback'
  return { port, callbackPath, redirectUri: `http://127.0.0.1:${port}${callbackPath}` }
}

/** Starts the loopback callback server, prints/opens the consent URL, and resolves with the auth code. */
function waitForAuthorizationCode(
  authUrl: string,
  callback: CallbackServer,
  expectedState: string,
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    let settled = false
    let timer: ReturnType<typeof setTimeout> | null = null

    const server = createServer((req, res) => {
      const url = new URL(req.url ?? '/', `http://127.0.0.1:${callback.port}`)
      if (url.pathname !== callback.callbackPath) {
        res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' })
        res.end('Not found')
        return
      }
      const finish = (error: Error | null, code?: string): void => {
        if (settled) {
          res.writeHead(409, { 'Content-Type': 'text/plain; charset=utf-8' })
          res.end('Authorization already handled in another tab. You can close this one.')
          return
        }
        settled = true
        if (timer) clearTimeout(timer)
        if (error) {
          res.writeHead(400, { 'Content-Type': 'text/html; charset=utf-8' })
          res.end(page('Authorization failed', error.message))
          cleanup()
          reject(error)
          return
        }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' })
        res.end(page('Spotify authorized', 'You can close this tab and return to the terminal.'))
        cleanup()
        resolve(code as string)
      }

      const errorParam = url.searchParams.get('error')
      if (errorParam) {
        finish(
          new Error(
            errorParam === 'access_denied'
              ? 'Access was denied on the Spotify consent screen.'
              : `Spotify returned an authorization error: ${errorParam}`,
          ),
        )
        return
      }
      if (url.searchParams.get('state') !== expectedState) {
        finish(new Error('The authorization response had an unexpected state value. Please run "npm run spotify:auth" again.'))
        return
      }
      const code = url.searchParams.get('code')
      if (!code) {
        finish(new Error('Spotify did not return an authorization code.'))
        return
      }
      finish(null, code)
    })

    const cleanup = (): void => {
      server.close()
      const closable = server as typeof server & { closeAllConnections?: () => void }
      closable.closeAllConnections?.()
    }

    server.on('error', (error: NodeJS.ErrnoException) => {
      if (settled) return
      settled = true
      if (timer) clearTimeout(timer)
      if (error.code === 'EADDRINUSE') {
        reject(
          new Error(
            `Port ${callback.port} is already in use. Free it, or set SPOTIFY_AUTH_PORT to another port and add http://127.0.0.1:<port>/callback as a Redirect URI in the Spotify Developer Dashboard.`,
          ),
        )
      } else {
        reject(error)
      }
    })

    server.listen(callback.port, '127.0.0.1', () => {
      console.log('\n1. Make sure this exact Redirect URI is listed in your Spotify app (Settings → Redirect URIs):')
      console.log(`   ${callback.redirectUri}\n`)
      console.log('2. Open this URL in your browser and approve access (log in as the account that owns or collaborates on the playlist):')
      console.log(`\n   ${authUrl}\n`)
      if (!process.env.SPOTIFY_AUTH_NO_BROWSER) openBrowser(authUrl)
      console.log('Waiting for Spotify to redirect back… (Ctrl+C to cancel)\n')
      timer = setTimeout(() => {
        if (settled) return
        settled = true
        cleanup()
        reject(new Error('Timed out waiting for Spotify authorization after 5 minutes.'))
      }, AUTH_TIMEOUT_MS)
      ;(timer as { unref?: () => void }).unref?.()
    })
  })
}

async function main(): Promise<void> {
  loadDotEnv()
  const clientId = process.env.SPOTIFY_CLIENT_ID?.trim() ?? ''
  const clientSecret = process.env.SPOTIFY_CLIENT_SECRET?.trim() ?? ''
  const missing: string[] = []
  if (!clientId) missing.push('SPOTIFY_CLIENT_ID')
  if (!clientSecret) missing.push('SPOTIFY_CLIENT_SECRET')
  if (missing.length > 0) {
    throw new Error(
      `Set ${missing.join(' and ')} in .env first (copy them from your app in the Spotify Developer Dashboard, then run "npm run spotify:auth" again).`,
    )
  }

  const callback = resolveCallbackServer(process.env)
  const state = randomBytes(16).toString('hex')
  const params = new URLSearchParams({
    response_type: 'code',
    client_id: clientId,
    scope: SCOPES,
    redirect_uri: callback.redirectUri,
    state,
    show_dialog: 'true',
  })
  const authUrl = `${AUTHORIZE_URL}?${params.toString()}`

  const code = await waitForAuthorizationCode(authUrl, callback, state)
  console.log('Authorization received. Exchanging it for a refresh token…')

  const basic = Buffer.from(`${clientId}:${clientSecret}`).toString('base64')
  const body = new URLSearchParams({
    grant_type: 'authorization_code',
    code,
    redirect_uri: callback.redirectUri,
  })
  let response: Response
  try {
    response = await fetch(TOKEN_URL, {
      method: 'POST',
      headers: {
        Authorization: `Basic ${basic}`,
        'Content-Type': 'application/x-www-form-urlencoded',
        Accept: 'application/json',
      },
      body: body.toString(),
      signal: AbortSignal.timeout(15_000),
    })
  } catch (error) {
    throw new Error(`Could not reach Spotify to exchange the code: ${error instanceof Error ? error.message : String(error)}`)
  }
  let data: unknown = null
  try {
    data = await response.json()
  } catch {
    // Reported below as an invalid response.
  }
  if (!response.ok) {
    const description = isRecord(data)
      ? String(data.error_description ?? data.error ?? '').trim()
      : ''
    throw new Error(
      `Spotify rejected the token exchange (HTTP ${response.status}${description ? `: ${description}` : ''}). Check that the Redirect URI in the dashboard exactly matches ${callback.redirectUri} and that the Client Secret is correct.`,
    )
  }
  const refreshToken = isRecord(data) && typeof data.refresh_token === 'string' ? data.refresh_token.trim() : ''
  if (!refreshToken) {
    throw new Error(
      'Spotify did not return a refresh token. Remove this app from https://www.spotify.com/account/apps/ (Apps with access) and run "npm run spotify:auth" again.',
    )
  }

  console.log('\nSpotify authorization succeeded. Add this line to your .env file:\n')
  console.log(`SPOTIFY_REFRESH_TOKEN=${refreshToken}\n`)
  console.log('Then restart the bot (and run "npm run doctor" to verify).')
  console.log(
    'Note: under Spotify’s current API rules this token allows reading playlist items only for playlists the authorized account owns or collaborates on.',
  )
}

main().catch((error: unknown) => {
  console.error(`\nSpotify authorization failed: ${error instanceof Error ? error.message : String(error)}\n`)
  process.exitCode = 1
})
