import { ed25519 } from '@noble/curves/ed25519'
import { describe, expect, it, vi } from 'vitest'

const seen = vi.hoisted(() => ({ plaintexts: [] as Uint8Array[] }))

// Records every plaintext buffer the box sees: the one sealMessage
// encrypts and the one openMessage gets back.
vi.mock('@noble/ciphers/salsa', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@noble/ciphers/salsa')>()
  return {
    ...actual,
    xsalsa20poly1305: (key: Uint8Array, nonce: Uint8Array) => {
      const box = actual.xsalsa20poly1305(key, nonce)
      return {
        encrypt(plaintext: Uint8Array) {
          seen.plaintexts.push(plaintext)
          return box.encrypt(plaintext)
        },
        decrypt(ciphertext: Uint8Array) {
          const plaintext = box.decrypt(ciphertext)
          seen.plaintexts.push(plaintext)
          return plaintext
        },
      }
    },
  }
})

const { openMessage, sealMessage } = await import('@/core/message-envelope')

function party() {
  const seed = ed25519.utils.randomSecretKey()
  return { seed, publicKey: ed25519.getPublicKey(seed) }
}

const isZero = (bytes: Uint8Array) => bytes.every((b) => b === 0)

describe('message envelope plaintext', () => {
  it('zeroes the padded plaintext after sealing and after opening', () => {
    const writer = party()
    const reader = party()
    const content = { body: 'secret', replyTo: null }

    const envelope = sealMessage({
      ownSeed: writer.seed,
      ownPublicKey: writer.publicKey,
      counterpartyPublicKey: reader.publicKey,
      content,
    })
    const opened = openMessage({
      ownSeed: reader.seed,
      ownPublicKey: reader.publicKey,
      counterpartyPublicKey: writer.publicKey,
      envelope,
      outgoing: false,
    })

    expect(opened).toEqual({ ok: true, ...content })
    expect(seen.plaintexts).toHaveLength(2)
    expect(seen.plaintexts.every(isZero)).toBe(true)
  })
})
