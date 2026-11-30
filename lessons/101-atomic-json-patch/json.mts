import { Fault } from './contract.mts'

export function decodeJson(bytes: Buffer): unknown {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    const result: unknown = JSON.parse(text)
    // After syntax validation, tokenize strings and container delimiters only.
    const scopes: (Set<string> | null)[] = []
    for (const match of text.matchAll(/("(?:[^"\\]|\\.)*")([ \t\r\n]*:)?|[{}\[\]]/gu)) {
      const [token, quoted, colon] = match
      if (token === '{') scopes.push(new Set())
      else if (token === '[') scopes.push(null)
      else if (token === '}' || token === ']') scopes.pop()
      else if (quoted !== undefined && colon !== undefined) {
        const key: unknown = JSON.parse(quoted)
        const seen = scopes.at(-1)
        if (typeof key !== 'string' || !seen || seen.has(key)) throw new Error('duplicate member')
        seen.add(key)
      }
    }
    return result
  } catch {
    throw new Fault(400, 'invalid_json')
  }
}
