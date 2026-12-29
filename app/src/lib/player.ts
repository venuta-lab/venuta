import { Channel, invoke } from '@tauri-apps/api/core'
import { useEffect, useMemo, useState, useSyncExternalStore } from 'react'
import { catalogNow, ensureCatalog, trackAt } from './catalog'
import {
  inApp,
  type Availability,
  type CatalogTrack,
  type Gain,
  type OnlineEntry,
  type OnlineTrack,
  type Playable,
  type PlayableId,
  type PlaylistItem,
} from './engine'
import { notify } from './notify'
import { keepPlayable, planEnqueue } from './queueRules'
import { roomRoute } from './roomRoute'
import { isLocalOnly } from './localOnly'
import { listening } from './listening'
import { ownedIndex } from './owned'
import { withYourFiles } from './radioSession'
import { isAwake, onAwake } from './motion'
import { canSeekNow } from './streamWait'
import type { DeviceKind, OutputChoices } from './outputPicker'
import { oneAtATime } from './oneAtATime'
import { songMenus, type TrackMenu } from './ytmSongMenu'
import { learnLength } from './upNext'

/*
  The player, app-wide. Screens call play / toggle / next…; the engine (in the backend) owns
  the real state and streams it back here, so every screen shows the same thing.
*/

export type Repeat = 'off' | 'all' | 'one'

export type { Availability, PlayableId }

/** A song in the queue: what the bar and Now Playing need to show it.
 *
 *  Hybrid — a local row carries `path`; a remote row carries `online` (a stable id) and
 *  metadata only (no stream URL). The remaining fields are optional for remote rows. */
export interface QueueItem {
  path: string
  dir: string
  title: string
  artists: string[]
  album: string
  album_artist: string
  duration_ms: number
  format: string
  bit_depth: number
  sample_rate: number
  lyrics: boolean
  stars: number
  rg: Gain
  /** Set on remote rows; stable provider id, never a stream URL. */
  online?: PlayableId
  /** Cover art address for remote rows. */
  artwork_url?: string
  /** Remote rows: the online album it is from (`MPRE…`), when the catalog named one (the
   *  queue's Go to album). */
  album_id?: string
  /** Filled in by the backend at play time. */
  availability?: Availability
}

/** The sound tools (all off by default: bit-perfect). dB values. */
export interface Sound {
  eq: boolean
  bands: number[]
  preset: string
  preamp_db: number
  bass_db: number
  treble_db: number
  leveling: 'off' | 'track' | 'album'
  leveling_preamp_db: number
  limiter: boolean
  /** Seconds of blend between songs (0: off). Never within one album. */
  crossfade_s: number
}

export const SOUND_OFF: Sound = {
  eq: false,
  bands: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  preset: 'Flat',
  preamp_db: 0,
  bass_db: 0,
  treble_db: 0,
  leveling: 'off',
  leveling_preamp_db: 0,
  limiter: true,
  crossfade_s: 0,
}

/** Where the sound goes and what happens on the way (for the badge and the signal path). */
export interface Signal {
  device: string
  /** "exclusive": straight to the device, at the song's own format. "shared": via Windows' mixer. */
  mode: 'exclusive' | 'shared' | 'memory'
  source: { rate: number; channels: number; bits: number; lossless: boolean; codec: string }
  /** About the file: size, average bitrate, the decoder. */
  file: { size_bytes: number; bitrate_kbps: number; decoder: string }
  /** Decoded ahead, waiting to play. */
  buffer_ms: number
  /** Held by the device before you hear it. */
  latency_ms: number
  output: { rate: number; channels: number; container_bits: number; valid_bits: number; kind: 'int' | 'float' }
  /** Nothing changes the samples on the way. */
  bit_perfect: boolean
  /** What does change them, in words ("Volume at 60%"). */
  steps: string[]
  /** The endpoint it plays on (the key of its delay). */
  endpoint?: string | null
  /** What kind of output (null: not a sound device). */
  kind?: DeviceKind | null
  /** What was done about the choice: its stereo twin plays, the chosen device is away... */
  note?: string | null
  /** The extra delay set for this output, ms (null: not set). */
  delay_ms?: number | null
  /** A starting value to offer while it is not set (Bluetooth). */
  suggested_delay_ms?: number | null
  /** Following Windows' default output. */
  follows_default?: boolean
}

export interface PlayerState {
  queue: QueueItem[]
  index: number
  playing: boolean
  /** Current song waiting for its stream: still opening (remote body downloading), or partway. */
  buffering: boolean
  /** Buffering partway through the song (all that arrived played), not opening. */
  stalled?: boolean
  position_ms: number
  /** The playing song's length, as the file says (0 until known). */
  duration_ms: number
  shuffle: boolean
  repeat: Repeat
  /** 0–1. */
  volume: number
  signal: Signal | null
  /** Where the queue came from: a `From` as JSON (see `readFrom`), or plain words from before. */
  from: string
  /** The last problem, in words (a file that couldn't be opened…). */
  error: string
  sound: Sound
  stop_after_current: boolean
  /** Seconds until the sleep timer pauses. */
  sleep_in_s: number | null
  /** The folder the queue's songs are in. */
  root?: string
  /** Band levels of what's playing (0-255, bass to treble) while a spectrum display asks. */
  bands?: number[] | null
  /** With the queue, while shuffled: where each song of the order before shuffling is. */
  unshuffled?: number[] | null
}

const idle: PlayerState = {
  queue: [],
  index: -1,
  playing: false,
  buffering: false,
  stalled: false,
  position_ms: 0,
  duration_ms: 0,
  shuffle: false,
  repeat: 'off',
  volume: 1,
  signal: null,
  from: '',
  error: '',
  sound: SOUND_OFF,
  stop_after_current: false,
  sleep_in_s: null,
}

let state: PlayerState = idle
/** When the last report came (performance.now()), to tell the position between reports. */
let reportedAt = 0
/** Lengths of songs queued without one, as they said when opened (by `queueKey`). */
const opened = new Map<string, number>()
/** The length a queued song said when it was opened, for a row it was listed without one. */
export const openedLength = (q: QueueItem) => opened.get(queueKey(q))
const listeners = new Set<() => void>()
const tell = () => listeners.forEach((l) => l())

/** Everything in a report but where the song is (and the sound's levels and path, which move with it). */
const settled = (s: PlayerState) =>
  `${s.index}|${s.playing}|${s.buffering}|${s.stalled}|${s.duration_ms}|${s.shuffle}|${s.repeat}|${s.volume}|${s.from}|${s.error}|${s.stop_after_current}|${s.sleep_in_s}|${JSON.stringify(s.sound)}`

// A window that isn't on screen (lib/motion.ts) isn't drawn: while it is away, a report that only
// moves the position is kept (getPlayerState has it) but not told; a new song, play or pause, the
// queue or any setting is told at once. Coming back, it catches up in one go.
let held = false
const set = (s: PlayerState) => {
  const was = state
  state = s
  reportedAt = performance.now()
  const playing = s.queue[s.index]
  if (playing && !playing.duration_ms) learnLength(opened, queueKey(playing), s.duration_ms)
  if (!isAwake() && s.queue === was.queue && settled(s) === settled(was)) {
    held = true
    return
  }
  held = false
  tell()
}
onAwake(() => {
  if (held && isAwake()) {
    held = false
    tell()
  }
})

/** The player's state now, outside React. */
export const getPlayerState = () => state

/** Be told of every change the screens are told of (outside React). Returns the way to stop. */
export function onPlayer(l: () => void): () => void {
  listeners.add(l)
  return () => {
    listeners.delete(l)
  }
}

/** The song's position to the millisecond: the last report plus the time since (while playing). */
export const positionNow = () =>
  state.playing && !state.buffering
    ? state.position_ms + Math.min(250, performance.now() - reportedAt)
    : state.position_ms

let subscribed = false
/** Start listening to the engine (once). */
export function connectPlayer() {
  if (subscribed || !inApp()) return
  subscribed = true
  // The queue comes only when it changed; everything else every time.
  const channel = new Channel<Omit<PlayerState, 'queue'> & { queue: QueueItem[] | null }>()
  channel.onmessage = (m) => set({ ...m, queue: m.queue ?? state.queue, unshuffled: m.queue ? (m.unshuffled ?? null) : state.unshuffled })
  invoke('player_subscribe', { onState: channel }).catch(() => {
    subscribed = false
  })
}

export const toItem = (t: CatalogTrack): QueueItem => ({
  path: t.path,
  dir: t.dir,
  title: t.title,
  artists: t.artists,
  album: t.album,
  album_artist: t.album_artist,
  duration_ms: t.duration_ms,
  format: t.format,
  bit_depth: t.bit_depth,
  sample_rate: t.sample_rate,
  lyrics: t.lyrics,
  stars: t.stars,
  rg: t.rg,
})

/** A remote-catalog track to enqueue: stable id + display metadata, no stream URL. */
export interface RemoteTrack {
  provider: string
  track_id: string
  title: string
  artists?: string[]
  album?: string | null
  /** The online album's id, when the catalog named one. */
  album_id?: string | null
  duration_ms?: number | null
  artwork_url?: string | null
  /** Its own YouTube Music menu, where it was listed signed in: kept by the song (lib/ytmSongMenu.ts)
   *  so its queue row offers the same presses. Never part of the queue row itself. */
  menu?: TrackMenu | null
}

/** Cover for an online id: catalog picture, else YouTube hqdefault when the id is a video id. */
export function onlineCoverUrl(t: { track_id: string; artwork_url?: string | null }): string | undefined {
  const raw = (t.artwork_url ?? '').trim()
  if (raw) {
    let url = raw
    if (url.startsWith('//')) url = `https:${url}`
    else if (url.startsWith('http://')) url = `https://${url.slice(7)}`
    if (/^https:\/\//i.test(url) && !/googlevideo\.com|mime=audio|\.m3u8/i.test(url)) return url
  }
  // Stable YouTube-style id → always have a picture in search / Now Playing / SMTC.
  if (/^[\w-]{11}$/.test(t.track_id)) return `https://i.ytimg.com/vi/${t.track_id}/hqdefault.jpg`
  return undefined
}

/** Build a queue row for an online track. Leaves `path`/`dir` empty so the backend treats it
 *  as remote and resolves its stream at play time. Its YouTube Music menu, when it came with
 *  one, is kept by the song for the queue's own menu. */
export const toRemoteItem = (t: RemoteTrack): QueueItem => {
  if (t.menu) songMenus.remember(`online:${t.provider}:${t.track_id}`, t.menu)
  return remoteItemOf(t)
}

const remoteItemOf = (t: RemoteTrack): QueueItem => ({
  path: '',
  dir: '',
  title: t.title,
  artists: t.artists ?? [],
  album: t.album ?? '',
  album_artist: '',
  duration_ms: t.duration_ms ?? 0,
  format: '',
  bit_depth: 0,
  sample_rate: 0,
  lyrics: false,
  stars: 0,
  rg: { track_db: null, album_db: null, track_peak: null, album_peak: null },
  online: { kind: 'online', provider: t.provider, track_id: t.track_id },
  artwork_url: onlineCoverUrl(t),
  ...(t.album_id?.trim() ? { album_id: t.album_id.trim() } : {}),
  availability: 'online',
})

/** A queue row for a playlist's online song: its stable id only; the stream resolves at play time. */
export const onlineItem = (o: OnlineEntry): QueueItem =>
  toRemoteItem({
    provider: o.provider,
    track_id: o.track_id,
    title: o.title,
    artists: o.artists,
    album: o.album,
    duration_ms: o.duration_ms,
    artwork_url: o.artwork_url,
  })

/** Is this row an online song (no file of yours behind it)? */
export const isOnline = (q: QueueItem) => !q.path && q.online?.kind === 'online'

/** A song the room's host streams to you from their file (listening together). */
export const fromRoomHost = (q: QueueItem | null | undefined) => q?.online?.kind === 'online' && q.online.provider === 'venuta_room'

/** Where a queue row plays from, for its badge. */
export const availabilityOf = (q: QueueItem): Availability => (fromRoomHost(q) ? 'room' : (q.availability ?? (isOnline(q) ? 'online' : 'local')))

/** Cover picture for a queue row: online artwork URL when set, else nothing (local uses covers). */
export const remoteArtUrl = (q: QueueItem | null | undefined): string | undefined =>
  q && isOnline(q) ? q.artwork_url : undefined

/** What tells queue rows apart: the library path, or the online song's stable id. */
export const queueKey = (q: QueueItem) => (isOnline(q) && q.online?.kind === 'online' ? `online:${q.online.provider}:${q.online.track_id}` : q.path)

/** The lookup of your songs, made once for each reading of the library. */
let copies: { of: CatalogTrack[]; owns: ReturnType<typeof ownedIndex<CatalogTrack>> } | null = null

/** An online song of the catalog (not one a room's host streams), which your file can stand for. */
const canBeYours = (q: QueueItem) => isOnline(q) && !fromRoomHost(q)

/** These rows as they play. With Play my copy on, an online song that is in your library as the
 *  same song (lib/owned.ts) is your file, in the same place: in a playlist, an album, search,
 *  the queue, everywhere. Otherwise the rows as they are. */
export function withMyCopies(root: string, items: QueueItem[]): QueueItem[] {
  const mine = listening().play_my_copy ? catalogNow(root) : null
  if (!mine?.length) return items
  if (copies?.of !== mine) copies = { of: mine, owns: ownedIndex(mine) }
  const { owns } = copies
  return withYourFiles(items, canBeYours, (q) => {
    const yours = owns(q)
    return yours && { ...toItem(yours), availability: 'local_preferred' as const }
  })
}

/** Where an online song of a list plays from, for its badge: your file when it stands for it. */
export function usePlaysFrom(root: string, t: RemoteTrack): Availability {
  const mine = catalogNow(root)
  const on = listening().play_my_copy
  // oxlint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => availabilityOf(withMyCopies(root, [remoteItemOf(t)])[0]), [root, t, mine, on])
}

/** The library has to be read before these rows can play from your files (just after a start). */
export const needsLibrary = (root: string, items: QueueItem[]) => inApp() && !!root && listening().play_my_copy && !catalogNow(root) && items.some(canBeYours)

/** Which rows of a page's list are the song playing now, whether it plays online or from your
 *  file in its place. */
export function useRowsPlaying(root: string, items: QueueItem[]): boolean[] {
  const nowKey = usePlayerValue((s) => {
    const c = current(s)
    return c ? queueKey(c) : ''
  })
  const mine = catalogNow(root)
  const on = listening().play_my_copy
  // Read again when the library is, or when the switch changes.
  // oxlint-disable-next-line react-hooks/exhaustive-deps
  const played = useMemo(() => withMyCopies(root, items), [root, items, mine, on])
  return useMemo(() => items.map((q, i) => !!nowKey && (queueKey(q) === nowKey || queueKey(played[i]) === nowKey)), [items, played, nowKey])
}

/** A song ready to play (from `playlistQueue`) as a queue row: your file with all the library
 *  knows about it, or the online song. Null for a library song the catalog doesn't have yet. */
export function fromPlayable(p: Playable): QueueItem | null {
  if (p.id.kind === 'online')
    return toRemoteItem({ ...p.id, title: p.title, artists: p.artists, album: p.album, duration_ms: p.duration_ms, artwork_url: p.artwork_url })
  const t = trackAt(p.id.path)
  return t ? { ...toItem(t), availability: p.availability ?? 'local' } : null
}

/** The online song a row is, as a playlist keeps it (stable id and what to show). */
export function onlineEntryOf(q: QueueItem): OnlineEntry | null {
  if (!isOnline(q) || q.online?.kind !== 'online') return null
  return {
    provider: q.online.provider,
    track_id: q.online.track_id,
    title: q.title,
    artists: q.artists,
    album: q.album || undefined,
    duration_ms: q.duration_ms || undefined,
    artwork_url: q.artwork_url,
  }
}

/** An online catalog song as a playlist keeps it (cover picture may stay; never a stream URL). */
export const onlineEntryFrom = (t: OnlineTrack): OnlineEntry => ({
  provider: t.provider,
  track_id: t.track_id,
  title: t.title,
  artists: t.artists,
  album: t.album ?? undefined,
  duration_ms: t.duration_ms ?? undefined,
  isrc: t.isrc ?? undefined,
  artwork_url: onlineCoverUrl(t),
})

/** A queue row as a playlist line: the online song by its id, else the library file. */
/** A playlist's online song as a catalog track (what the online song menu works on). */
export const onlineTrackOf = (e: OnlineEntry): OnlineTrack => ({
  provider: e.provider,
  track_id: e.track_id,
  title: e.title,
  artists: e.artists ?? [],
  album: e.album ?? null,
  album_id: null,
  duration_ms: e.duration_ms ?? null,
  artwork_url: e.artwork_url ?? null,
  isrc: e.isrc ?? null,
})

export const songItemOf = (q: QueueItem): PlaylistItem => {
  const o = onlineEntryOf(q)
  return o ? { online: o } : { path: q.path }
}

const call = (cmd: string, args: Record<string, unknown> = {}) =>
  inApp() ? invoke(cmd, args).catch((e) => set({ ...state, error: String(e) })) : Promise.resolve()

/** The folder the queue's songs are in. */
let queueRoot = ''

/** Where a queue came from: "Playing from Hindi", and the way back to it. */
/** Ask the app to show a playlist, an album or an artist, from anywhere (App listens). */
export const openFrom = (f: From) => window.dispatchEvent(new CustomEvent<From>('venuta:open-from', { detail: f }))

export interface From {
  kind: 'playlist' | 'album' | 'artist' | 'songs' | 'search' | 'radio'
  /** The playlist's name, the album's folder, the artist's name, the words searched. */
  ref: string
  /** In words: "Hindi", "Taal", "Search: rahman". */
  label: string
  /** A radio's own list id (kind `radio`). */
  radio?: string | null
  /** The song a radio started from, to go back to it ("Back to …"). */
  seed?: string
  /** The list's own id in the online catalog (an album's `OLAK5uy_…`, a playlist's `PL…`):
   *  what Autoplay asks YouTube Music to go on with when it ends (lib/radio.ts). */
  list?: string | null
}
const fromText = (f: From | string) => (typeof f === 'string' ? f : JSON.stringify(f))
/** What the player's `from` says (older saves are plain words: a label only). */
export function readFrom(s: string): From | null {
  if (!s) return null
  if (s.startsWith('{'))
    try {
      const v = JSON.parse(s) as From
      if (v && typeof v.label === 'string' && typeof v.kind === 'string') return v
    } catch {
      /* plain words */
    }
  return { kind: 'songs', ref: '', label: s }
}
/** Is the queue from this playlist (or album…)? */
export const fromIs = (s: string, kind: From['kind'], ref: string) => {
  const f = readFrom(s)
  return !!f && f.kind === kind && f.ref === ref
}

/** What the queue was last set to, to follow its source's changes (see `follow`). */
let lastSet: { from: string; keys: string[] } | null = null

/** Play these songs from `index`, replacing the queue. Shuffle stays as it is (a song picked
 *  from a list while shuffling plays, then the rest shuffled). */
export const play = (root: string, tracks: CatalogTrack[], index = 0, from: From | string = '') =>
  playItems(root, tracks.map(toItem), index, from)

/*
  Playing something else replaces the queue. When the queue it replaces still had more than a
  few songs to come, the notice offers Undo: the queue comes back exactly (the same songs in the
  same order, on the same song at the same moment, playing or paused, shuffle and repeat as they
  were). The engine does the putting back (player_restore).
*/
type Kept = {
  root: string
  items: QueueItem[]
  index: number
  position_ms: number
  playing: boolean
  from: string
  shuffle: boolean
  repeat: Repeat
  order: number[] | null
}
/** Songs still to come (the playing one too) for a replaced queue to be worth getting back. */
const WORTH = 5

const keep = (): Kept | null =>
  state.index >= 0 && state.queue.length
    ? {
        root: queueRoot || state.root || '',
        items: state.queue,
        index: state.index,
        position_ms: Math.round(positionNow()),
        playing: state.playing,
        from: state.from,
        shuffle: state.shuffle,
        repeat: state.repeat,
        order: state.unshuffled ?? null,
      }
    : null

/** Put a kept queue back. */
export function restoreQueue(k: Kept) {
  queueRoot = k.root
  lastSet = null
  set({ ...state, queue: k.items, index: k.index, playing: k.playing, position_ms: k.position_ms, from: k.from, shuffle: k.shuffle, repeat: k.repeat, error: '' })
  return call('player_restore', {
    root: k.root,
    items: k.items,
    index: k.index,
    positionMs: k.position_ms,
    play: k.playing,
    from: k.from,
    shuffle: k.shuffle,
    repeat: k.repeat,
    order: k.order,
  })
}

/** After a play: offer the queue it replaced back, when that was another list worth having. */
function offerBack(before: Kept | null, items: QueueItem[], from: string) {
  if (!before || before.items.length - before.index < WORTH) return
  const now = items.map(queueKey)
  if (now.length === before.items.length && before.items.every((q, i) => queueKey(q) === now[i])) return
  const what = readFrom(from)?.label || (items.length === 1 ? items[0].title : `${items.length} songs`)
  notify(`Playing ${what}.`, { label: 'Undo', run: () => void restoreQueue(before) })
}

/** Said when Local only keeps an online song from playing. */
const LOCAL_ONLY_NOTE = "Local only is on, so online songs don't play. Switch it off in Settings, Online."

/** `play` for queue rows of any kind: library songs and online ones, mixed. */
export function playItems(root: string, items: QueueItem[], index = 0, from: From | string = '', before: Kept | null = keep()): Promise<unknown> {
  // In a room: the songs go to the room, and play there.
  const room = roomRoute()
  if (room) return room.play(items, index)
  if (needsLibrary(root, items)) return ensureCatalog(root).then(() => playNow(root, items, index, from, before))
  return playNow(root, items, index, from, before)
}

function playNow(root: string, items: QueueItem[], index: number, from: From | string, before: Kept | null): Promise<unknown> {
  // Your file in place of the same online song (before Local only looks: your file plays there).
  items = withMyCopies(root, items)
  // Local only: your songs play, online ones are left out of the queue.
  if (isLocalOnly()) {
    const mine = keepPlayable(items, index, (q) => !isOnline(q))
    if (!mine) {
      notify(LOCAL_ONLY_NOTE)
      return Promise.resolve()
    }
    items = mine.items
    index = mine.index
  }
  queueRoot = root
  const f = fromText(from)
  const row = items[index]
  // Same queue + same song again: rewind without a full reopen (uses in-memory resolve cache too).
  if (
    row &&
    state.queue.length === items.length &&
    state.index === index &&
    items.every((it, i) => queueKey(it) === queueKey(state.queue[i]!)) &&
    queueKey(row) === queueKey(state.queue[index]!)
  ) {
    set({ ...state, playing: true, position_ms: 0, from: f, error: '' })
    return call('player_jump', { index }).then(() => call('player_seek', { ms: 0 }))
  }
  lastSet = { from: f, keys: items.map(queueKey) }
  // Something new plays: Now Playing can open for it (Settings: "Open the player on play").
  window.dispatchEvent(new CustomEvent('venuta:played'))
  const opening = !!row && isOnline(row)
  // Show the queue at once. Online rows stay in Opening… until the engine has real samples.
  set({
    ...state,
    queue: items,
    index,
    playing: true,
    buffering: opening,
    stalled: false,
    position_ms: 0,
    duration_ms: row?.duration_ms || 0,
    from: f,
    error: '',
  })
  return call('player_play', { root, items, index, from: f }).then(() => offerBack(before, items, f))
}

/** The Play and Shuffle buttons: all of it in order (shuffle off), or shuffled from a random
 *  song (shuffle on, so the bar shows it and turning it off goes back to the order). */
export const playAll = (root: string, tracks: CatalogTrack[], from: From | string, how: 'order' | 'shuffle' = 'order') =>
  playAllItems(root, tracks.map(toItem), from, how)

/** `playAll` for queue rows of any kind. */
export async function playAllItems(root: string, items: QueueItem[], from: From | string, how: 'order' | 'shuffle' = 'order') {
  if (!roomRoute()) {
    if (needsLibrary(root, items)) await ensureCatalog(root)
    items = withMyCopies(root, items)
  }
  if (isLocalOnly()) items = items.filter((q) => !isOnline(q))
  if (!items.length) return void notify(LOCAL_ONLY_NOTE)
  // What to offer back is the queue as it was before shuffle was switched for this play.
  const before = keep()
  const shuffle = how === 'shuffle'
  if (state.shuffle !== shuffle) {
    set({ ...state, shuffle })
    await call('player_options', { shuffle, repeat: state.repeat })
  }
  return playItems(root, items, shuffle ? Math.floor(Math.random() * items.length) : 0, from, before)
}

/**
 * A source changed while it plays (a playlist edited): the song playing plays on, and what
 * comes after follows the new list. Only when the queue is still the one the source made
 * (nothing added or taken out by hand); otherwise the queue is yours and is left alone.
 */
export const follow = (root: string, tracks: CatalogTrack[], from: From) => followItems(root, tracks.map(toItem), from)

/** `follow` for queue rows of any kind (songs are told apart by `queueKey`). */
export function followItems(root: string, next: QueueItem[], from: From) {
  const f = fromText(from)
  if (!lastSet || lastSet.from !== f || !fromIs(state.from, from.kind, from.ref)) return
  const cur = state.index >= 0 ? state.queue[state.index] : undefined
  if (!cur) return
  // The queue holds your files for the songs you have: the new list is read the same way.
  next = withMyCopies(root, next)
  const queued = state.queue.map(queueKey).sort()
  const made = [...lastSet.keys].sort()
  if (queued.length !== made.length || queued.some((p, i) => p !== made[i])) return
  const keys = next.map(queueKey)
  if (keys.length === lastSet.keys.length && keys.every((p, i) => p === lastSet!.keys[i])) return
  const items = next.slice()
  const curKey = queueKey(cur)
  let index = keys.indexOf(curKey)
  if (index < 0) {
    // The playing song left the list: it plays on, where it was among the songs still there.
    const was = lastSet.keys.indexOf(curKey)
    const before = new Set(lastSet.keys.slice(0, Math.max(0, was)))
    index = keys.filter((p) => before.has(p)).length
    items.splice(index, 0, cur)
  }
  lastSet = { from: f, keys: items.map(queueKey) }
  return call('player_follow', { root, items, index })
}
// In a room (listening together), these ask the room (lib/roomRoute.ts).
export const toggle = () => roomRoute()?.toggle() ?? call('player_toggle')
export const next = () => roomRoute()?.next() ?? call('player_next')
export const previous = () => roomRoute()?.previous() ?? call('player_previous')
export const seek = (ms: number) => {
  const room = roomRoute()
  if (room) return room.seek(ms)
  // An online song still opening has nothing to seek in yet: every seek (bar, keys, lyrics,
  // mini player) waits until it plays. Partway, waiting for more of the stream, a seek goes.
  if (!canSeekNow(state)) return Promise.resolve()
  set({ ...state, position_ms: ms })
  return call('player_seek', { ms: Math.max(0, Math.round(ms)) })
}
export const setVolume = (v: number) => {
  const volume = Math.min(1, Math.max(0, v))
  set({ ...state, volume })
  return call('player_volume', { volume })
}
export const setShuffle = (shuffle: boolean) => call('player_options', { shuffle, repeat: state.repeat })
export const setRepeat = (repeat: Repeat) => call('player_options', { shuffle: state.shuffle, repeat })
/** After the current song (next) or at the end (not next). */
export const enqueue = (root: string, tracks: CatalogTrack[], nextUp: boolean) => enqueueItems(root, tracks.map(toItem), nextUp)
/** `enqueue` for queue rows of any kind. */
/** Add songs to the queue (next, or at the end), never one already coming up: Play next on a
 *  song coming up later moves it up instead (lib/queueRules.ts). */
export function enqueueItems(root: string, items: QueueItem[], nextUp: boolean): Promise<unknown> {
  const room = roomRoute()
  if (room) return room.enqueue(items, nextUp)
  if (needsLibrary(root, items)) return ensureCatalog(root).then(() => enqueueItems(root, items, nextUp))
  items = withMyCopies(root, items)
  if (isLocalOnly()) {
    items = items.filter((q) => !isOnline(q))
    if (!items.length) {
      notify(LOCAL_ONLY_NOTE)
      return Promise.resolve()
    }
  }
  const plan = planEnqueue(state.queue.map(queueKey), state.index, items.map(queueKey), nextUp)
  if (plan.move) return call('player_move', { from: plan.move.from, to: plan.move.to })
  const adding = new Set(plan.add)
  const fresh = items.filter((it) => {
    const k = queueKey(it)
    if (!adding.has(k)) return false
    adding.delete(k)
    return true
  })
  if (!fresh.length) {
    notify(items.length === 1 ? `“${items[0].title}” is coming up already.` : 'These songs are coming up already.')
    return Promise.resolve()
  }
  return call('player_enqueue', { root, items: fresh, next: nextUp })
}
/** Add the catalog's next songs at the end, as they came: a radio's next page, a song coming
 *  round again and all (unlike `enqueueItems`, which never adds a song coming up already). */
export function appendItems(root: string, items: QueueItem[]) {
  if (!items.length || roomRoute()) return Promise.resolve()
  if (isLocalOnly()) items = items.filter((q) => !isOnline(q))
  if (!items.length) return Promise.resolve()
  return call('player_enqueue', { root, items, next: false })
}

/** What is coming up (after the song playing) replaced with these: the songs played and the one
 *  playing stay, and it plays on (a radio re-tuned by a chip). */
export function replaceUpcoming(root: string, items: QueueItem[]) {
  if (roomRoute() || state.index < 0 || !state.queue.length) return Promise.resolve()
  if (isLocalOnly()) items = items.filter((q) => !isOnline(q))
  const all = [...state.queue.slice(0, state.index + 1), ...items]
  return call('player_follow', { root, items: all, index: state.index })
}

export const removeAt = (i: number) => call('player_remove', { index: i })
export const move = (from: number, to: number) => call('player_move', { from, to })
export const jumpTo = (i: number) => call('player_jump', { index: i })

// For checking playback from the inspector (development only).
if (import.meta.env.DEV) (window as unknown as { __venutaPlayer: () => PlayerState }).__venutaPlayer = () => state
/** UI previews outside the app (dev only: lyrics-preview.html): a player state to show. */
if (import.meta.env.DEV) (window as unknown as { __venutaSetPlayer: (s: Partial<PlayerState>) => void }).__venutaSetPlayer = (s) => set({ ...state, ...s })

export function usePlayer(): PlayerState {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => {
        listeners.delete(l)
      }
    },
    () => state,
  )
}

/** Just one value from the player: re-renders only when that value changes. */
export function usePlayerValue<T>(pick: (s: PlayerState) => T): T {
  return useSyncExternalStore(
    (l) => {
      listeners.add(l)
      return () => {
        listeners.delete(l)
      }
    },
    () => pick(state),
  )
}

/** The song playing (or paused) now. */
export const current = (s: PlayerState) => (s.index >= 0 ? s.queue[s.index] : undefined)

export { clock, onlineQuality, songLength } from './onlineSong'

export type { OutputChoices, OutputDevice } from './outputPicker'

export const outputChoices = () =>
  inApp()
    ? invoke<OutputChoices>('player_devices')
    : Promise.resolve<OutputChoices>({ devices: [], device: null, exclusive: true, playing: null })
/** Play through `device` (null: follow Windows' default), remembered with its `name` for when it is away. */
export const setOutput = (device: string | null, exclusive: boolean, name?: string) => call('player_output', { device, name: name ?? null, exclusive })
/** Set (or, null, clear) an output's extra delay, ms: lyrics and rooms follow it. */
export const setOutputDelay = (endpoint: string, ms: number | null) => call('player_set_output_delay', { endpoint, ms: ms === null ? null : Math.round(ms) })
/** Pause when headphones, a headset or Bluetooth go away (on unless turned off). */
export const pauseWhenHeadphonesGo = () => (inApp() ? invoke<boolean>('player_pause_when_headphones_go') : Promise.resolve(true))
export const setPauseWhenHeadphonesGo = (on: boolean) => call('player_set_pause_when_headphones_go', { on })

/** "FLAC 24/96" for the badge. */
export function sourceLabel(s: Signal['source']): string {
  const khz = s.rate % 1000 ? (s.rate / 1000).toFixed(1) : String(s.rate / 1000)
  return s.lossless ? `${s.codec} ${s.bits}/${khz}` : `${s.codec} ${khz} kHz`
}

let resumedFor = ''
/** Pick up where you left off in this folder (once per folder): the saved queue, paused. */
export function resumePlayer(root: string) {
  if (!inApp() || !root || resumedFor === root || state.queue.length) return
  resumedFor = root
  queueRoot = root
  invoke('player_resume', { root }).catch(() => {})
}

export interface Verification {
  bit_perfect: boolean
  bits: number
  rate: number
  frames: number
  file_md5: string
  output_md5: string
}

/** Check that the song playing now comes out bit-perfect (FLAC: against its own fingerprint). */
export function verifyCurrent(): Promise<Verification> {
  const song = current(state)
  if (!song) return Promise.reject(new Error('Play a song first.'))
  return invoke<Verification>('player_verify', { root: queueRoot, path: song.path })
}

const waves = new Map<string, number[]>()
/** An online song's shape is asked for once it has played this long, so the song comes first. */
const ONLINE_SHAPE_AFTER_MS = 3000
/** The playing song's shape for the seek bar (600 levels, 0–255), once it's been read: from your
 *  file, or for an online song from its smallest stream (kept by its id after the first time). */
export function useWaveform(song: QueueItem | null | undefined): number[] | null {
  const [, tick] = useState(0)
  // The engine says which folder the queue is in (after a restart nothing was played here yet).
  const root = usePlayerValue((s) => s.root || queueRoot)
  const path = song?.path || undefined
  const online = song && isOnline(song) && song.online?.kind === 'online' && song.online.provider === 'remote_catalog' ? song.online.track_id : undefined
  const key = path ?? (online ? `online:${online}` : undefined)
  useEffect(() => {
    if (!key || waves.has(key) || !inApp()) return
    if (path && !root) return
    let live = true
    const read = () =>
      (path ? invoke<number[]>('song_waveform', { root, path }) : invoke<number[]>('online_waveform', { trackId: online }))
        .then((w) => {
          waves.set(key, w)
          if (live) tick((n) => n + 1)
        })
        .catch(() => {})
    const t = window.setTimeout(read, path ? 0 : ONLINE_SHAPE_AFTER_MS)
    return () => {
      live = false
      window.clearTimeout(t)
    }
  }, [key, path, online, root])
  return key ? (waves.get(key) ?? null) : null
}

export const setSound = (sound: Sound) => {
  set({ ...state, sound })
  return call('player_sound', { sound })
}
/** Band levels for a spectrum display: asks the engine to measure while mounted. */
export function useSpectrum(): number[] | null {
  useEffect(() => {
    if (!inApp()) return
    void invoke('player_spectrum', { on: true }).catch(() => {})
    return () => {
      void invoke('player_spectrum', { on: false }).catch(() => {})
    }
  }, [])
  return usePlayerValue((s) => s.bands ?? null)
}

// A press again while the last one is still being carried out (the window takes a moment to make,
// longer while the app is busy) is the same press, not another. The engine makes it one at a time
// too, and never two (playback.rs, one_window.rs).
const once = oneAtATime<string>()
/** The mini player: open it (the main window steps aside) or close it and come back. */
export const miniPlayer = (open: boolean) => once(open ? 'open' : 'close', () => call('mini_player', { open }))
/** The mini player button, Ctrl+M, the palette: open it, or back to the main window when it is open,
 *  in one step of the engine's. */
export const toggleMiniPlayer = () => once('toggle', () => call('mini_player_toggle'))

export const setStopAfter = (on: boolean) => call('player_stop_after', { on })
/** Pause after `minutes` (null cancels). */
export const setSleep = (minutes: number | null) => call('player_sleep', { minutes })

