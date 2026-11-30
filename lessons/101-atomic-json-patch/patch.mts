import { conflict, exact, invalid, normalizeDocument, ownData, record, validateDocument } from './contract.mts'

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json }

export function parsePointer(pointer: string): readonly string[] {
  if (typeof pointer !== 'string' || Buffer.byteLength(pointer) > 256) invalid()
  if (pointer === '') return []
  if (!pointer.startsWith('/')) invalid()
  const segments = pointer.slice(1).split('/')
  if (segments.length > 8) invalid()
  return segments.map(segment => {
    if (/~(?![01])/.test(segment)) invalid()
    return segment.replaceAll('~1', '/').replaceAll('~0', '~')
  })
}

type Operation =
  | { op: 'add' | 'replace' | 'test', path: readonly string[], value: Json }
  | { op: 'move' | 'copy', path: readonly string[], from: readonly string[] }
  | { op: 'remove', path: readonly string[] }

export function parseOperations(input: unknown): Operation[] {
  if (!Array.isArray(input) || input.length > 16) invalid()
  const operations: Operation[] = []
  for (let i = 0; i < input.length; i++) {
    const item = ownData(input, String(i))
    if (!record(item)) invalid()
    const op = ownData(item, 'op')
    const pointer = ownData(item, 'path')
    if (typeof pointer !== 'string') invalid()
    const path = parsePointer(pointer)
    switch (op) {
      case 'add':
      case 'replace':
      case 'test': {
        if (!exact(item, ['op', 'path', 'value'])) invalid()
        const normalized = normalizeDocument(item)
        if (normalized === null || typeof normalized !== 'object' || Array.isArray(normalized)) invalid()
        const value = normalized.value
        if (value === undefined) invalid()
        operations.push({ op, path, value })
        break
      }
      case 'move':
      case 'copy': {
        if (!exact(item, ['op', 'path', 'from'])) invalid()
        const from = ownData(item, 'from')
        if (typeof from !== 'string') invalid()
        operations.push({ op, path, from: parsePointer(from) })
        validateDocument(item)
        break
      }
      case 'remove':
        if (!exact(item, ['op', 'path'])) invalid()
        validateDocument(item)
        operations.push({ op, path })
        break
      default: invalid()
    }
  }
  return operations
}

function index(token: string, length: number, insertion: boolean): number {
  if (insertion && token === '-') return length
  if (!/^(0|[1-9][0-9]*)$/.test(token)) conflict()
  const position = Number(token)
  if (position >= length + Number(insertion)) conflict()
  return position
}

function read(root: Json, path: readonly string[]): Json {
  let current = root
  for (const token of path) {
    const next = Array.isArray(current) ? current[index(token, current.length, false)]
      : current !== null && typeof current === 'object' && Object.hasOwn(current, token)
        ? current[token] : undefined
    if (next === undefined) conflict()
    current = next
  }
  return current
}

function write(root: Json, path: readonly string[], mode: 'add' | 'replace' | 'remove', value: Json): Json {
  const key = path.at(-1)
  if (key === undefined) {
    if (mode === 'remove') conflict()
    return value
  }
  const parent = read(root, path.slice(0, -1))
  if (Array.isArray(parent)) {
    const position = index(key, parent.length, mode === 'add')
    if (mode === 'remove') parent.splice(position, 1)
    else if (mode === 'add') parent.splice(position, 0, value)
    else parent[position] = value
  } else {
    if (parent === null || typeof parent !== 'object') conflict()
    if (mode !== 'add' && !Object.hasOwn(parent, key)) conflict()
    if (mode === 'remove') delete parent[key]
    else Object.defineProperty(parent, key, { value, enumerable: true, writable: true, configurable: true })
  }
  return root
}

function equal(a: Json, b: Json): boolean {
  if (a === b) return true
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') return false
  if (Array.isArray(a)) {
    return Array.isArray(b) && a.length === b.length && a.every((value, i) => {
      const other = b[i]
      return other !== undefined && equal(value, other)
    })
  }
  if (Array.isArray(b)) return false
  const entries = Object.entries(a)
  return entries.length === Object.keys(b).length && entries.every(([key, value]) => {
    const other = Object.hasOwn(b, key) ? b[key] : undefined
    return other !== undefined && equal(value, other)
  })
}

function cloneTree(value: Json): Json {
  if (Array.isArray(value)) return value.map(cloneTree)
  if (value === null || typeof value !== 'object') return value
  return Object.fromEntries(Object.entries(value).map(([key, child]) => [key, cloneTree(child)]))
}

export function applyPatch(document: Json, operations: unknown): Json {
  let result = normalizeDocument(document)
  for (const operation of parseOperations(operations)) {
    const { op, path } = operation
    switch (op) {
      case 'add':
      case 'replace':
        result = write(result, path, op, operation.value)
        break
      case 'remove':
        result = write(result, path, op, null)
        break
      case 'copy':
        result = write(result, path, 'add', cloneTree(read(result, operation.from)))
        break
      case 'move': {
        const { from } = operation
        const value = read(result, from)
        if (from.length <= path.length && from.every((segment, i) => segment === path[i])) {
          if (from.length < path.length) conflict()
          break
        }
        result = write(result, from, 'remove', null)
        result = write(result, path, 'add', value)
        break
      }
      case 'test':
        if (!equal(read(result, path), operation.value)) conflict()
        break
    }
    validateDocument(result)
  }
  return result
}
