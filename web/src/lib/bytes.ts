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
export function speedAndRoute(rate?: number, route?: 'local' | 'internet' | 'relay'): string {
  return `${rate !== undefined ? `, ${formatRate(rate)}` : ''}${route ? `, ${describeRoute(route)}` : ''}`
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
