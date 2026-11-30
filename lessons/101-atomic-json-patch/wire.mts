import { wireLimit } from './contract.mts'

// Count the start line, every field byte (including OWS), and the final CRLF.
const separator = Buffer.from('\r\n\r\n')

export class WireHead {
  #size = 0
  #matched = 0
  #started = false

  get valid(): boolean { return this.#matched === separator.length }
  get oversized(): boolean { return this.#size > wireLimit }

  push(bytes: Buffer): Buffer {
    if (this.valid) return bytes
    if (this.oversized) return bytes.subarray(bytes.length)
    for (let i = 0; i < bytes.length; i++) {
      if (++this.#size > wireLimit) break
      const byte = bytes[i]
      if (!this.#started && (byte === 13 || byte === 10)) continue
      this.#started = true
      this.#matched = byte === separator[this.#matched] ? this.#matched + 1 : byte === 13 ? 1 : 0
      if (this.valid) return bytes.subarray(i + 1)
    }
    return bytes.subarray(bytes.length)
  }
}

type ChunkState = 'size' | 'extension' | 'size-lf' | 'data' | 'data-cr' | 'data-lf' | 'last-cr' | 'last-lf' | 'done' | 'invalid'

// Node validates HTTP syntax and decodes the body. This observer locates its
// wire boundary so surplus bytes cannot disappear inside Node's parser.
export class PeerBody {
  #state: ChunkState = 'size'
  #remaining = 0
  #size = 0
  #hasDigit = false
  #total = 0
  readonly #fixed: boolean

  constructor(length?: number) {
    if (length !== undefined) {
      this.#remaining = length
      this.#state = length === 0 ? 'done' : 'data'
    }
    this.#fixed = length !== undefined
  }

  get complete(): boolean { return this.#state === 'done' }

  push(bytes: Buffer): void {
    let index = 0
    while (index < bytes.length && this.#state !== 'invalid') {
      if (this.#state === 'data') {
        const count = Math.min(this.#remaining, bytes.length - index)
        index += count
        this.#remaining -= count
        if (this.#remaining === 0) this.#state = this.#fixed ? 'done' : 'data-cr'
        continue
      }

      const byte = bytes[index++]
      switch (this.#state) {
        case 'size': {
          const digit = byte === undefined ? -1 : hexDigit(byte)
          if (digit >= 0) {
            this.#hasDigit = true
            this.#size = this.#size * 16 + digit
            if (this.#size > wireLimit - this.#total) this.#state = 'invalid'
          } else if (this.#hasDigit && byte === 13) this.#state = 'size-lf'
          else if (this.#hasDigit && (byte === 59 || byte === 32 || byte === 9)) this.#state = 'extension'
          else this.#state = 'invalid'
          break
        }
        case 'extension':
          if (byte === 13) this.#state = 'size-lf'
          break
        case 'size-lf':
          this.#remaining = this.#size
          this.#total += this.#size
          this.#state = byte !== 10 ? 'invalid' : this.#size === 0 ? 'last-cr' : 'data'
          break
        case 'data-cr': this.#state = byte === 13 ? 'data-lf' : 'invalid'; break
        case 'data-lf':
          this.#size = 0
          this.#hasDigit = false
          this.#state = byte === 10 ? 'size' : 'invalid'
          break
        case 'last-cr': this.#state = byte === 13 ? 'last-lf' : 'invalid'; break
        case 'last-lf': this.#state = byte === 10 ? 'done' : 'invalid'; break
        case 'done': this.#state = 'invalid'; break
      }
    }
  }
}

function hexDigit(byte: number): number {
  if (byte >= 48 && byte <= 57) return byte - 48
  const lower = byte | 32
  return lower >= 97 && lower <= 102 ? lower - 87 : -1
}
