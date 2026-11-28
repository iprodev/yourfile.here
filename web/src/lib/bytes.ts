export type Bytes = Uint8Array<ArrayBuffer>

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`
  const units = ['KB', 'MB', 'GB', 'TB']
  let value = n / 1024
  let i = 0
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024
    i++
  }
  return `${value < 10 ? value.toFixed(1) : Math.round(value)} ${units[i]}`
}

/** "2.1 MB/s", for a transfer's speed. */
export function formatRate(bytesPerSecond: number): string {
  return `${formatBytes(Math.max(0, Math.round(bytesPerSecond)))}/s`
}

/** How a transfer's data travels, in words. */
export function describeRoute(route: 'local' | 'internet' | 'relay'): string {
  return route === 'local' ? 'on your network' : route === 'internet' ? 'over the internet' : 'through the relay'
}

/** ", 2.1 MB/s, on your network", or less when either isn't known yet. */
/**
 * Bytes per second over the last few seconds, from a transfer's running
 * total; undefined until there is half a second to go on.
 */
export function speedometer(): (bytes: number) => number | undefined {
  const samples: { t: number; bytes: number }[] = []
  return (bytes) => {
    const t = performance.now()
    samples.push({ t, bytes })
    while (samples.length > 2 && t - samples[0].t > 3000) samples.shift()
    const first = samples[0]
    return t - first.t > 500 ? ((bytes - first.bytes) * 1000) / (t - first.t) : undefined
  }
}

/** "3 min left", at this speed; null while there's no telling. */
export function timeLeft(bytesLeft: number, rate?: number): string | null {
  if (!rate || rate <= 0 || bytesLeft <= 0) return null
  const seconds = Math.ceil(bytesLeft / rate)
  if (seconds < 60) return `${seconds} s left`
  const minutes = Math.ceil(seconds / 60)
  if (minutes < 60) return `${minutes} min left`
  const hours = Math.floor(minutes / 60)
  if (hours >= 100) return null
  return minutes % 60 ? `${hours} h ${minutes % 60} min left` : `${hours} h left`
}

/** ", 2.1 MB/s, 3 min left, over your network": whichever of them is known. */
export function speedAndRoute(rate?: number, route?: 'local' | 'internet' | 'relay', bytesLeft?: number): string {
  const left = bytesLeft !== undefined ? timeLeft(bytesLeft, rate) : null
  return `${rate !== undefined ? `, ${formatRate(rate)}` : ''}${left ? `, ${left}` : ''}${route ? `, ${describeRoute(route)}` : ''}`
}

export function toBase64Url(bytes: Uint8Array): string {
  let bin = ''
  for (const b of bytes) bin += String.fromCharCode(b)
  return btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

export function fromBase64Url(text: string): Bytes {
  const b64 = text.replace(/-/g, '+').replace(/_/g, '/')
  const bin = atob(b64 + '='.repeat((4 - (b64.length % 4)) % 4))
  const out = new Uint8Array(bin.length)
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i)
  return out
}

/**
 * Keeps a name the person or another device chose (which can be Persian or
 * Arabic) from reordering the English sentence around it: the Unicode
 * first-strong isolate characters set it apart, as <bdi> does in markup.
 */
export function isolate(text: string): string {
  return `\u2068${text}\u2069`
}

/** Persian (۰-۹) and Arabic-Indic (٠-٩) digits as 0-9: what a keyboard types depends on its language. */
export function asciiDigits(text: string): string {
  return text.replace(/[\u06f0-\u06f9\u0660-\u0669]/g, (d) => String((d.charCodeAt(0) & 0xf) % 10))
}
