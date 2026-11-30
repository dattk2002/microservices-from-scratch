import type { Json } from './patch.mts'

export const wireLimit = 8192
export const versionLimit = 1_000_000
export const jsonMedia = 'application/json;charset=utf-8'
export const patchMedia = 'application/json-patch+json'

export class Fault extends Error {
  readonly status: number
  constructor(status: number, code: string) {
    super(code)
    this.status = status
  }
}

export function invalid(): never { throw new Fault(400, 'invalid_payload') }
export function tooLarge(): never { throw new Fault(413, 'too_large') }
export function conflict(): never { throw new Fault(409, 'patch_conflict') }

export function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null
    && (Object.getPrototypeOf(value) === Object.prototype || Object.getPrototypeOf(value) === null)
}

export function exact(value: unknown, keys: readonly string[]): value is Record<string, unknown> {
  return record(value) && Reflect.ownKeys(value).length === keys.length
    && keys.every(key => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      return descriptor?.enumerable === true && Object.hasOwn(descriptor, 'value')
    })
}

export function ownData(object: object, key: string, requireEnumerable = false): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(object, key)
  if (!descriptor || !Object.hasOwn(descriptor, 'value')
    || (requireEnumerable && !descriptor.enumerable)) invalid()
  return descriptor.value
}

function documentTree(value: unknown, checkOriginal: boolean): Json {
  let nodes = 0
  function visit(node: unknown, depth: number): Json {
    if (++nodes > 128 || depth > 8) tooLarge()
    if (typeof node === 'string') {
      if (Buffer.byteLength(node) > 256) tooLarge()
      return node
    }
    if (typeof node === 'number') {
      if (!Number.isFinite(node) || Math.abs(node) > Number.MAX_SAFE_INTEGER) invalid()
      return node
    }
    if (node === null || typeof node === 'boolean') return node
    if (Array.isArray(node)) {
      if (checkOriginal && (Object.getPrototypeOf(node) !== Array.prototype
        || Reflect.ownKeys(node).length !== node.length + 1)) invalid()
      const result: Json[] = []
      for (let i = 0; i < node.length; i++) {
        result.push(visit(ownData(node, String(i), checkOriginal), depth + 1))
      }
      return result
    }
    if (record(node)) {
      const keys = Object.keys(node)
      if (checkOriginal && Reflect.ownKeys(node).length !== keys.length) invalid()
      return Object.fromEntries(keys.map(key => {
        if (Buffer.byteLength(key) > 256) tooLarge()
        return [key, visit(ownData(node, key), depth + 1)]
      }))
    }
    invalid()
  }
  const tree = visit(value, 0)
  if (Buffer.byteLength(JSON.stringify(tree)) > 4096) tooLarge()
  return tree
}

export function normalizeDocument(value: unknown): Json {
  return documentTree(value, false)
}

export function validateDocument(value: unknown): asserts value is Json {
  documentTree(value, true)
}

export function version(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 && value <= versionLimit
}

export function etag(value: number): string { return `"v${value}"` }

export function parseMatch(value: string | undefined): number {
  if (value === undefined) throw new Fault(428, 'precondition_required')
  const match = /^"v(0|[1-9][0-9]*)"(?![\s\S])/.exec(value)
  if (!match || !version(Number(match[1]))) throw new Fault(412, 'precondition_failed')
  return Number(match[1])
}

export function trimOws(value: string): string {
  return value.replace(/^[ \t]+|[ \t]+(?![\s\S])/g, '')
}

export function hasMedia(value: string | undefined, media: string, requireCharset = false): boolean {
  if (!value) return false
  const parts = value.toLowerCase().split(';').map(trimOws)
  return parts[0] === media && ((parts.length === 1 && !requireCharset)
    || (parts.length === 2 && /^charset[ \t]*=[ \t]*(?:utf-8|"utf-8")(?![\s\S])/.test(parts[1] ?? '')))
}
