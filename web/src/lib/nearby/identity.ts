import { t } from '../i18n'

export type DeviceKind = 'desktop' | 'mobile' | 'tablet'

/** What a device runs, shown to others as its type. The server passes on only these. */
export type Platform = 'iphone' | 'ipad' | 'android' | 'mac' | 'windows' | 'linux' | 'chromeos'

export const PLATFORMS: Platform[] = ['iphone', 'ipad', 'android', 'mac', 'windows', 'linux', 'chromeos']

export interface Pairing {
  /** What the server knows the pairing by (in pairKeys). */
  key: string
  name: string
  pairedAt: number
  /**
   * The secret only the two devices know (base64url), when they paired end
   * to end (lib/nearby/pairing.ts). A pairing made before that has none: the
   * server made up its key, so it isn't trusted to send without asking.
   */
  secret?: string
}

// 64 × 64 names, so that two devices on one network rarely share one (and
// when they do, their apps still tell them apart by the session tag).
const ADJECTIVES = [
  'Amber', 'Bold', 'Brave', 'Breezy', 'Bright', 'Calm', 'Cheery', 'Clever', 'Cozy', 'Coral',
  'Cosmic', 'Crimson', 'Curious', 'Dapper', 'Dreamy', 'Eager', 'Fancy', 'Fluffy', 'Fuzzy', 'Gentle',
  'Giddy', 'Golden', 'Happy', 'Hidden', 'Honest', 'Humble', 'Indigo', 'Jolly', 'Jumpy', 'Kind',
  'Lively', 'Lucky', 'Mellow', 'Merry', 'Mighty', 'Misty', 'Nimble', 'Noble', 'Olive', 'Peppy',
  'Plucky', 'Polite', 'Proud', 'Quick', 'Quiet', 'Rapid', 'Rosy', 'Royal', 'Rusty', 'Shiny',
  'Silver', 'Sleepy', 'Smart', 'Snowy', 'Sunny', 'Swift', 'Teal', 'Tidy', 'Tiny', 'Velvet',
  'Wise', 'Witty', 'Zany', 'Zesty',
]

const ANIMALS = [
  'Badger', 'Bear', 'Beaver', 'Bison', 'Camel', 'Crane', 'Deer', 'Dolphin', 'Eagle', 'Falcon',
  'Ferret', 'Finch', 'Fox', 'Gecko', 'Gibbon', 'Goose', 'Hare', 'Hawk', 'Hedgehog', 'Heron',
  'Hippo', 'Ibex', 'Jaguar', 'Kiwi', 'Koala', 'Lark', 'Lemur', 'Lion', 'Llama', 'Lynx',
  'Marten', 'Meerkat', 'Mole', 'Moose', 'Newt', 'Okapi', 'Orca', 'Otter', 'Owl', 'Panda',
  'Parrot', 'Pelican', 'Penguin', 'Puffin', 'Quail', 'Rabbit', 'Raven', 'Robin', 'Seal', 'Sloth',
  'Sparrow', 'Stork', 'Swan', 'Tapir', 'Tiger', 'Toucan', 'Turtle', 'Walrus', 'Whale', 'Wolf',
  'Wombat', 'Yak', 'Zebra', 'Salmon',
]

/**
 * A random tag for this page load, sent with the device's name (to the server
 * and over Connect offline) so that other apps can tell one device seen two
 * ways from two devices with the same name. Not kept: it's new every time the
 * app opens, so it can't follow anyone around.
 */
export const SESSION_TAG = Array.from(crypto.getRandomValues(new Uint8Array(8)), (b) =>
  b.toString(16).padStart(2, '0'),
).join('')

const NAME_KEY = 'yourfile.name'
const PAIRS_KEY = 'yourfile.pairings'

function pick<T>(list: T[]): T {
  return list[crypto.getRandomValues(new Uint32Array(1))[0] % list.length]
}

export function randomName(): string {
  return `${pick(ADJECTIVES)} ${pick(ANIMALS)}`
}

/** This device's display name, created once and remembered. */
export function loadName(): string {
  const saved = read(NAME_KEY)
  if (saved) return saved
  const name = randomName()
  write(NAME_KEY, name)
  return name
}

export function saveName(name: string): string {
  const clean = cleanName(name)
  if (clean) write(NAME_KEY, clean)
  return clean || loadName()
}

// Invisible, but kept: Persian words and emoji need them.
const ZWNJ = String.fromCharCode(0x200c)
const ZWJ = String.fromCharCode(0x200d)

/**
 * A device's name as it's shown: without control characters or invisible
 * ones (Unicode's format characters, but for the zero-width non-joiner and
 * joiner), so one can't look like another's; its spaces as one; at most 40
 * characters. The server does the same to the names it lists (lobby.go,
 * cleanName); this is for this device's own, and the ones that come
 * without it (an offline link).
 */
export function cleanName(name: string): string {
  const kept = name.replace(/[\p{Cc}\p{Cf}]/gu, (c) => (c === ZWNJ || c === ZWJ ? c : ''))
  return [...kept.replace(/\s+/g, ' ').trim()].slice(0, 40).join('').trim()
}

export function loadPairings(): Pairing[] {
  try {
    const list = JSON.parse(read(PAIRS_KEY) ?? '[]')
    return Array.isArray(list)
      ? list
          .filter((p) => typeof p?.key === 'string' && /^[0-9a-f]{64}$/.test(p.key) && typeof p.name === 'string')
          .map((p) => (typeof p.secret === 'string' ? p : { key: p.key, name: p.name, pairedAt: p.pairedAt }))
      : []
  } catch {
    return []
  }
}

export function savePairings(list: Pairing[]): void {
  write(PAIRS_KEY, JSON.stringify(list))
}

export function deviceKind(): DeviceKind {
  const ua = navigator.userAgent
  const touchMac = /Macintosh/.test(ua) && navigator.maxTouchPoints > 1
  if (/iPad|Tablet/i.test(ua) || touchMac || (/Android/i.test(ua) && !/Mobile/i.test(ua))) return 'tablet'
  if (/Mobi|iPhone|Android/i.test(ua)) return 'mobile'
  return 'desktop'
}

/** This device's platform, from what the browser says about itself; undefined if it's none of the known ones. */
export function devicePlatform(): Platform | undefined {
  const ua = navigator.userAgent
  if (/iPhone|iPod/.test(ua)) return 'iphone'
  if (/iPad/.test(ua) || (/Macintosh/.test(ua) && navigator.maxTouchPoints > 1)) return 'ipad'
  const hint = (navigator as { userAgentData?: { platform?: string } }).userAgentData?.platform ?? ''
  if (/Android/i.test(hint) || /Android/.test(ua)) return 'android'
  if (/Chrome ?OS/i.test(hint) || /CrOS/.test(ua)) return 'chromeos'
  if (/macOS/i.test(hint) || /Macintosh|Mac OS X/.test(ua)) return 'mac'
  if (/Windows/i.test(hint) || /Windows/.test(ua)) return 'windows'
  if (/Linux/i.test(hint) || /Linux|X11/.test(ua)) return 'linux'
  return undefined
}

/** A device's type in words, e.g. "iPhone" or "Android tablet". Older versions send no platform: then the kind. */
export function deviceType(kind: DeviceKind, platform?: Platform): string {
  switch (platform) {
    case 'iphone':
      return 'iPhone'
    case 'ipad':
      return 'iPad'
    case 'android':
      return kind === 'tablet' ? t('Android tablet') : kind === 'mobile' ? t('Android phone') : 'Android'
    case 'mac':
      return 'Mac'
    case 'windows':
      return t('Windows PC')
    case 'linux':
      return t('Linux computer')
    case 'chromeos':
      return 'Chromebook'
  }
  return kind === 'mobile' ? t('Phone') : kind === 'tablet' ? t('Tablet') : t('Computer')
}

const ACCEPT_PAIRED_KEY = 'yourfile.acceptPaired'

/** Whether what paired devices send is taken without asking (it is unless turned off). */
export function loadAcceptPaired(): boolean {
  return read(ACCEPT_PAIRED_KEY) !== 'off'
}

export function saveAcceptPaired(on: boolean): void {
  if (on) {
    try {
      localStorage.removeItem(ACCEPT_PAIRED_KEY)
    } catch {
      // Storage isn't there: on is what it starts as anyway.
    }
  } else write(ACCEPT_PAIRED_KEY, 'off')
}

// Storage can be missing or throw (private modes, blocked cookies).
function read(key: string): string | null {
  try {
    return localStorage.getItem(key)
  } catch {
    return null
  }
}

function write(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Not remembered this time; everything still works for this visit.
  }
}
