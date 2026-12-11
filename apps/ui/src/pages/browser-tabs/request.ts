import { API_BASE } from '../../lib/apiBase'

export class TabsRequestError extends Error {
  readonly transient: boolean
  constructor(message: string, transient: boolean) {
    super(message)
    this.transient = transient
  }
}

export async function request(
  path: string,
  body?: unknown,
  signal?: AbortSignal,
  method?: string,
) {
  const verb = method || (body === undefined ? 'GET' : 'POST')
  const response = await fetch(API_BASE + '/browser-tabs' + path, {
    method: verb,
    ...(['GET', 'HEAD'].includes(verb)
      ? {}
      : {
          headers: {
            ...(body === undefined
              ? {}
              : { 'Content-Type': 'application/json' }),
            'x-khef-capture': '1',
          },
        }),
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    signal,
  })
  if (!response.ok) {
    const transient = [502, 503, 504].includes(response.status)
    let message = transient
      ? `Tabs is temporarily unavailable (HTTP ${response.status}). Try again shortly.`
      : `Tabs request failed (HTTP ${response.status}).`
    try {
      const data = await response.json()
      if (typeof data?.error === 'string' && data.error) message = data.error
    } catch {
      // A proxy can return plain text or HTML instead of an API error object.
    }
    if (response.status === 404 && path === '/parking/delete-completed') {
      message = 'Restart the Khef API to enable Delete all, then try again.'
    }
    throw new TabsRequestError(message, transient)
  }
  try {
    return await response.json()
  } catch {
    throw new TabsRequestError(
      'Tabs returned an invalid response. Try again shortly.',
      false,
    )
  }
}
