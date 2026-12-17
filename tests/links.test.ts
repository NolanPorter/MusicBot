import { describe, expect, it } from 'vitest'
import {
  classifyInput,
  describeUnsupported,
  parseSpotifyUrl,
  parseYouTubeUrl,
} from '../src/music/links.js'

const VIDEO_ID = 'dQw4w9WgXcQ'
const SPOTIFY_TRACK = '4cOdK2wGLETKBW3PvgPWqT'
const SPOTIFY_PLAYLIST = '37i9dQZF1DXcBWIGoYBM5M'
const SPOTIFY_ALBUM = '1DFixLWuPkv3KT3TnV35m3'

describe('parseYouTubeUrl', () => {
  it('parses standard watch links into canonical URLs', () => {
    expect(parseYouTubeUrl(`https://www.youtube.com/watch?v=${VIDEO_ID}`)).toEqual({
      kind: 'youtube_video',
      url: `https://www.youtube.com/watch?v=${VIDEO_ID}`,
      videoId: VIDEO_ID,
    })
    expect(parseYouTubeUrl(`https://youtube.com/watch?v=${VIDEO_ID}&t=42s`)).toMatchObject({ videoId: VIDEO_ID })
    expect(parseYouTubeUrl(`https://m.youtube.com/watch?v=${VIDEO_ID}`)).toMatchObject({ videoId: VIDEO_ID })
    expect(parseYouTubeUrl(`https://music.youtube.com/watch?v=${VIDEO_ID}`)).toMatchObject({ videoId: VIDEO_ID })
    expect(parseYouTubeUrl(`https://www.youtube-nocookie.com/watch?v=${VIDEO_ID}`)).toMatchObject({
      videoId: VIDEO_ID,
    })
    expect(parseYouTubeUrl(`http://youtube.com/watch?v=${VIDEO_ID}`)).toMatchObject({ videoId: VIDEO_ID })
  })

  it('parses short, shorts, live, embed, and /v/ links', () => {
    expect(parseYouTubeUrl(`https://youtu.be/${VIDEO_ID}`)).toEqual({
      kind: 'youtube_video',
      url: `https://www.youtube.com/watch?v=${VIDEO_ID}`,
      videoId: VIDEO_ID,
    })
    expect(parseYouTubeUrl(`https://www.youtu.be/${VIDEO_ID}?si=abc`)).toMatchObject({ videoId: VIDEO_ID })
    for (const path of [`shorts/${VIDEO_ID}`, `live/${VIDEO_ID}`, `embed/${VIDEO_ID}`, `v/${VIDEO_ID}`]) {
      expect(parseYouTubeUrl(`https://www.youtube.com/${path}?feature=share`)).toMatchObject({
        kind: 'youtube_video',
        videoId: VIDEO_ID,
      })
    }
  })

  it('accepts scheme-less links', () => {
    expect(parseYouTubeUrl(`youtube.com/watch?v=${VIDEO_ID}`)).toMatchObject({ videoId: VIDEO_ID })
    expect(parseYouTubeUrl(`www.youtube.com/watch?v=${VIDEO_ID}`)).toMatchObject({ videoId: VIDEO_ID })
    expect(parseYouTubeUrl(`youtu.be/${VIDEO_ID}`)).toMatchObject({ videoId: VIDEO_ID })
    expect(parseYouTubeUrl(`music.youtube.com/watch?v=${VIDEO_ID}`)).toMatchObject({ videoId: VIDEO_ID })
  })

  it('plays the video when a watch link also carries a playlist parameter', () => {
    expect(
      parseYouTubeUrl(`https://www.youtube.com/watch?v=${VIDEO_ID}&list=PL1234567890abcdef&index=3`),
    ).toEqual({
      kind: 'youtube_video',
      url: `https://www.youtube.com/watch?v=${VIDEO_ID}`,
      videoId: VIDEO_ID,
    })
    expect(parseYouTubeUrl(`https://music.youtube.com/watch?v=${VIDEO_ID}&list=OLAK5uy_abcdefghij`)).toEqual({
      kind: 'youtube_video',
      url: `https://www.youtube.com/watch?v=${VIDEO_ID}`,
      videoId: VIDEO_ID,
    })
    expect(parseYouTubeUrl(`https://www.youtube.com/watch?v=${VIDEO_ID}&list=RDAMVM${VIDEO_ID}`)).toMatchObject({
      kind: 'youtube_video',
      videoId: VIDEO_ID,
    })
  })

  it('still parses explicit playlist links', () => {
    expect(parseYouTubeUrl(`https://www.youtube.com/playlist?list=PL1234567890abcdef`)).toEqual({
      kind: 'youtube_playlist',
      url: 'https://www.youtube.com/playlist?list=PL1234567890abcdef',
      playlistId: 'PL1234567890abcdef',
    })
    expect(parseYouTubeUrl(`https://music.youtube.com/playlist?list=OLAK5uy_abcdefghij`)).toMatchObject({
      kind: 'youtube_playlist',
      playlistId: 'OLAK5uy_abcdefghij',
    })
    // A watch URL without a usable video id still falls back to its playlist id.
    expect(parseYouTubeUrl('https://www.youtube.com/watch?list=PL1234567890abcdef')).toMatchObject({
      kind: 'youtube_playlist',
      playlistId: 'PL1234567890abcdef',
    })
  })

  it('rejects non-video YouTube pages and malformed ids', () => {
    expect(parseYouTubeUrl('https://www.youtube.com/@somechannel')).toBeNull()
    expect(parseYouTubeUrl('https://www.youtube.com/watch?v=too-short')).toBeNull()
    expect(parseYouTubeUrl('https://www.youtube.com/watch?v=abcdefghijkl')).toBeNull()
    expect(parseYouTubeUrl('https://youtu.be/')).toBeNull()
    expect(parseYouTubeUrl('https://www.youtube.com/playlist?list=short')).toBeNull()
    expect(parseYouTubeUrl('https://example.com/watch?v=dQw4w9WgXcQ')).toBeNull()
    expect(parseYouTubeUrl('just some words')).toBeNull()
  })
})

describe('parseSpotifyUrl', () => {
  it('parses open.spotify.com links for every supported resource type', () => {
    expect(parseSpotifyUrl(`https://open.spotify.com/track/${SPOTIFY_TRACK}?si=abc`)).toEqual({
      kind: 'spotify',
      url: `https://open.spotify.com/track/${SPOTIFY_TRACK}`,
      resourceType: 'track',
      id: SPOTIFY_TRACK,
    })
    expect(parseSpotifyUrl(`https://open.spotify.com/album/${SPOTIFY_ALBUM}`)).toMatchObject({
      resourceType: 'album',
      id: SPOTIFY_ALBUM,
    })
    expect(parseSpotifyUrl(`https://open.spotify.com/playlist/${SPOTIFY_PLAYLIST}`)).toMatchObject({
      resourceType: 'playlist',
      id: SPOTIFY_PLAYLIST,
    })
    for (const type of ['artist', 'episode', 'show']) {
      expect(parseSpotifyUrl(`https://open.spotify.com/${type}/${SPOTIFY_TRACK}`)).toMatchObject({
        resourceType: type,
        id: SPOTIFY_TRACK,
      })
    }
  })

  it('handles locale prefixes, embed URLs, play.spotify.com, and scheme-less input', () => {
    expect(parseSpotifyUrl(`https://open.spotify.com/intl-de/track/${SPOTIFY_TRACK}`)).toMatchObject({
      resourceType: 'track',
      id: SPOTIFY_TRACK,
    })
    expect(parseSpotifyUrl(`https://open.spotify.com/embed/track/${SPOTIFY_TRACK}`)).toMatchObject({
      resourceType: 'track',
      id: SPOTIFY_TRACK,
    })
    expect(parseSpotifyUrl(`https://open.spotify.com/intl-pt/embed/album/${SPOTIFY_ALBUM}?utm_source=x`)).toMatchObject({
      resourceType: 'album',
      id: SPOTIFY_ALBUM,
    })
    expect(parseSpotifyUrl(`https://play.spotify.com/track/${SPOTIFY_TRACK}`)).toMatchObject({ resourceType: 'track' })
    expect(parseSpotifyUrl(`open.spotify.com/track/${SPOTIFY_TRACK}`)).toMatchObject({
      url: `https://open.spotify.com/track/${SPOTIFY_TRACK}`,
    })
  })

  it('parses spotify: URIs', () => {
    expect(parseSpotifyUrl(`spotify:track:${SPOTIFY_TRACK}`)).toEqual({
      kind: 'spotify',
      url: `https://open.spotify.com/track/${SPOTIFY_TRACK}`,
      resourceType: 'track',
      id: SPOTIFY_TRACK,
    })
    expect(parseSpotifyUrl(`SPOTIFY:PLAYLIST:${SPOTIFY_PLAYLIST}`)).toMatchObject({
      resourceType: 'playlist',
      id: SPOTIFY_PLAYLIST,
    })
  })

  it('rejects malformed links and unrelated hosts', () => {
    expect(parseSpotifyUrl('https://open.spotify.com/track/short')).toBeNull()
    expect(parseSpotifyUrl(`https://open.spotify.com/user/someone`)).toBeNull()
    expect(parseSpotifyUrl(`https://open.spotify.com/track/${SPOTIFY_TRACK}/extra`)).toMatchObject({
      resourceType: 'track',
    })
    expect(parseSpotifyUrl(`https://example.com/track/${SPOTIFY_TRACK}`)).toBeNull()
    expect(parseSpotifyUrl('https://open.spotify.com/')).toBeNull()
    expect(parseSpotifyUrl(`spotify:track:${SPOTIFY_TRACK}x`)).toBeNull()
  })
})

describe('classifyInput', () => {
  it('routes Spotify and YouTube links to their parsers', () => {
    expect(classifyInput(`https://open.spotify.com/track/${SPOTIFY_TRACK}`)).toMatchObject({
      kind: 'spotify',
      resourceType: 'track',
    })
    expect(classifyInput(`https://www.youtube.com/watch?v=${VIDEO_ID}`)).toMatchObject({ kind: 'youtube_video' })
    expect(classifyInput(`https://www.youtube.com/playlist?list=PL1234567890abcdef`)).toMatchObject({
      kind: 'youtube_playlist',
    })
  })

  it('classifies other links as unsupported', () => {
    expect(classifyInput('https://example.com/song')).toEqual({ kind: 'unsupported', url: 'https://example.com/song' })
    expect(classifyInput('soundcloud.com/artist/track')).toEqual({
      kind: 'unsupported',
      url: 'soundcloud.com/artist/track',
    })
    expect(classifyInput('ftp://example.com/file.mp3')).toEqual({
      kind: 'unsupported',
      url: 'ftp://example.com/file.mp3',
    })
  })

  it('treats free text as a search query', () => {
    expect(classifyInput('never gonna give you up')).toEqual({ kind: 'search', query: 'never gonna give you up' })
    expect(classifyInput('  daft punk - instant crush  ')).toEqual({
      kind: 'search',
      query: 'daft punk - instant crush',
    })
    expect(classifyInput('AC/DC Thunderstruck')).toMatchObject({ kind: 'search' })
    expect(classifyInput('')).toEqual({ kind: 'search', query: '' })
    expect(classifyInput('   ')).toEqual({ kind: 'search', query: '' })
    expect(classifyInput('Mr. Brightside')).toEqual({ kind: 'search', query: 'Mr. Brightside' })
  })
})

describe('describeUnsupported', () => {
  it('explains unsupported links and throws for other kinds', () => {
    expect(describeUnsupported({ kind: 'unsupported', url: 'https://example.com' })).toMatch(/Unsupported link/)
    expect(() => describeUnsupported({ kind: 'search', query: 'hello' })).toThrow('Unsupported input.')
  })
})
