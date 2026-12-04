// A device's name as it's shown (src/lib/nearby/identity.ts, cleanName): the
// characters are written as numbers, so nothing invisible is lost on the way.
import './setup'
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cleanName } from '../src/lib/nearby/identity'

const ch = (...codes: number[]) => String.fromCodePoint(...codes)

test('names lose what would make one look like another, and keep what Persian and emoji need', () => {
  // A right-to-left override, a zero-width space, a control character.
  assert.equal(cleanName(`Mom${ch(0x202e)}s phone${ch(0x200b)}${ch(0x07)}x`), 'Moms phonex')
  // Persian keeps its zero-width non-joiner; an emoji its joiner.
  const persian = `گوشی${ch(0x200c)}ها`
  assert.equal(cleanName(persian), persian)
  const family = ch(0x1f469, 0x200d, 0x1f467)
  assert.equal(cleanName(family), family)
  // Spaces as one, and at most 40 characters (an emoji is one).
  assert.equal(cleanName('  Desk \t\n  PC  '), 'Desk PC')
  assert.equal(cleanName('x'.repeat(60)), 'x'.repeat(40))
  assert.equal([...cleanName(ch(0x1f600).repeat(50))].length, 40)
  assert.equal(cleanName(ch(0xfeff)), '')
})
