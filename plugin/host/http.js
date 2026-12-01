/**
 * Fetch-route helpers.
 *
 * The Harness connection layer owns authentication: only owner Peers reach a
 * registered route, so handlers never parse cookies or tokens. Paths must stay
 * under `/api` because the connection validates them with `endpointFromPath`.
 */

export const API_BASE = '/api/chiron'

export function json(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

export async function readJson(request) {
  if (request.headers.get('content-length') === '0') return undefined
  try {
    return await request.json()
  } catch {
    return undefined
  }
}

export function fail(message, status = 400) {
  return json({ error: message }, status)
}

/** Reject anything a caller could use to escape the store (tokens, paths, schemes). */
export function safeSegment(value, label) {
  const text = String(value ?? '').trim()
  if (!text) return { error: `${label} is required` }
  if (text.length > 200) return { error: `${label} is too long` }
  if (/[\\/\u0000-\u001f]/.test(text)) return { error: `${label} must not contain path separators` }
  if (text === '.' || text === '..') return { error: `${label} is not a valid name` }
  return { value: text }
}

export function clampInt(value, fallback, min, max) {
  const number = Number(value)
  if (!Number.isFinite(number)) return fallback
  return Math.min(max, Math.max(min, Math.trunc(number)))
}
