// One JSON request to the Token Rank API (the same server the herdr mod uses).
export const API_ORIGIN = 'https://herdr-rank-api.kohanacloud.com'

export class ApiError extends Error {
  constructor(readonly status: number, readonly code: string, message: string) {
    super(message)
  }
}

export async function request<T>(
  method: string,
  path: string,
  options: { token?: string; body?: unknown } = {}
): Promise<T> {
  const headers: Record<string, string> = { accept: 'application/json' }
  if (options.token) headers.authorization = 'Bearer ' + options.token
  if (options.body !== undefined) headers['content-type'] = 'application/json'
  const response = await fetch(API_ORIGIN + path, {
    method,
    headers,
    body: options.body === undefined ? undefined : JSON.stringify(options.body)
  })
  const data = (await response.json().catch(() => ({}))) as { error?: string; message?: string }
  if (!response.ok) {
    throw new ApiError(response.status, data.error ?? 'http_error', data.message ?? 'HTTP ' + response.status)
  }
  return data as T
}

