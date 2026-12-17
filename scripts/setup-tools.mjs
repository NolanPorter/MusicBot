#!/usr/bin/env node
// Downloads a standalone yt-dlp binary into .tools/ for this platform.
// Usage: npm run setup:tools [-- --force]

import { execFileSync } from 'node:child_process'
import { chmodSync, existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const toolsDir = path.join(root, '.tools')
const force = process.argv.includes('--force')
const releaseBase = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download'

function assetForPlatform() {
  const { platform, arch } = process
  if (platform === 'win32') {
    return { fileName: 'yt-dlp.exe', asset: 'yt-dlp.exe' }
  }
  if (platform === 'darwin') {
    return { fileName: 'yt-dlp', asset: 'yt-dlp_macos' }
  }
  if (platform === 'linux') {
    if (arch === 'x64') return { fileName: 'yt-dlp', asset: 'yt-dlp_linux' }
    if (arch === 'arm64') return { fileName: 'yt-dlp', asset: 'yt-dlp_linux_aarch64' }
    if (arch === 'arm') return { fileName: 'yt-dlp', asset: 'yt-dlp_linux_armv7l' }
  }
  return null
}

async function download(url, destination) {
  console.log(`Downloading yt-dlp from ${url} ...`)
  let response
  try {
    response = await fetch(url, {
      redirect: 'follow',
      headers: { 'User-Agent': 'discord-music-bot-setup' },
      signal: AbortSignal.timeout(120_000),
    })
  } catch (error) {
    throw new Error(
      `Could not reach GitHub to download yt-dlp (${error instanceof Error ? error.message : String(error)}). Check your connection, or download it manually and set YTDLP_PATH.`,
    )
  }
  if (!response.ok) {
    throw new Error(`Download failed with HTTP ${response.status} ${response.statusText}.`)
  }
  const data = Buffer.from(await response.arrayBuffer())
  if (data.length < 1_000_000) {
    throw new Error(`The downloaded file is unexpectedly small (${data.length} bytes); refusing to install it.`)
  }
  const temp = `${destination}.download`
  writeFileSync(temp, data)
  try {
    rmSync(destination, { force: true })
    renameSync(temp, destination)
  } catch (error) {
    rmSync(temp, { force: true })
    throw error
  }
  if (process.platform !== 'win32') chmodSync(destination, 0o755)
}

async function main() {
  console.log('Discord Music Bot — tool setup\n')

  const target = assetForPlatform()
  if (!target) {
    console.error(
      `No prebuilt yt-dlp download is configured for ${process.platform}/${process.arch}.\n` +
        'Install yt-dlp manually, set YTDLP_PATH to its executable, and install FFmpeg with libopus on your PATH.',
    )
    process.exitCode = 1
    return
  }

  mkdirSync(toolsDir, { recursive: true })
  const destination = path.join(toolsDir, target.fileName)
  const url = `${releaseBase}/${target.asset}`

  if (existsSync(destination) && !force) {
    console.log(`yt-dlp already exists at ${destination}`)
    console.log('(Run "npm run setup:tools -- --force" to download a fresh copy.)')
  } else {
    await download(url, destination)
  }

  let version
  try {
    const output = execFileSync(destination, ['--version'], {
      encoding: 'utf8',
      timeout: 30_000,
      windowsHide: true,
    })
    version = output.trim().split(/\r?\n/)[0] || 'unknown version'
  } catch (error) {
    const stderr = error && typeof error === 'object' && 'stderr' in error ? String(error.stderr ?? '').trim() : ''
    console.error(`\nyt-dlp at ${destination} could not be run: ${error instanceof Error ? error.message : String(error)}`)
    if (stderr) console.error(stderr.split(/\r?\n/).slice(0, 3).join('\n'))
    console.error('Try "npm run setup:tools -- --force" to download it again. If your OS/architecture is unsupported, install yt-dlp manually and set YTDLP_PATH.')
    process.exitCode = 1
    return
  }
  console.log(`yt-dlp ${version} is ready at ${destination}\n`)

  console.log('Checking FFmpeg (bundled by ffmpeg-static during npm install)…')
  let ffmpegPath = null
  try {
    const mod = await import('ffmpeg-static')
    ffmpegPath = mod.default ?? null
  } catch {
    ffmpegPath = null
  }
  if (typeof ffmpegPath === 'string' && existsSync(ffmpegPath)) {
    const sizeMb = Math.round(statSync(ffmpegPath).size / (1024 * 1024))
    console.log(`FFmpeg found at ${ffmpegPath} (${sizeMb} MB).`)
  } else {
    console.warn(
      'FFmpeg from ffmpeg-static was not found. Run "npm install" so its install step downloads the binary ' +
        '(or make sure an FFmpeg with libopus is available on your PATH).\nRun "npm run doctor" to verify everything.',
    )
  }

  console.log('\nTool setup finished. Next: "npm run doctor".')
}

main().catch((error) => {
  console.error(`\nTool setup failed: ${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
})
