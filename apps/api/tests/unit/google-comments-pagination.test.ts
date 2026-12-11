import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('../../src/services/gcloud', () => ({
  isGcloudInstalled: vi.fn(),
  getGcloudAccount: vi.fn(),
  getGcloudAccessToken: vi.fn().mockResolvedValue('test-token'),
}))
vi.mock('../../src/services/gemini', () => ({ getGeminiSettings: vi.fn().mockResolvedValue({}) }))

import { fetchDocComments } from '../../src/services/google'

afterEach(() => vi.unstubAllGlobals())

describe('Google comment pagination', () => {
  it('collects all pages and requests the continuation token', async () => {
    const fetchMock = vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ comments: [{ id: 'one', content: 'first' }], nextPageToken: 'next' })))
      .mockResolvedValueOnce(new Response(JSON.stringify({ comments: [{ id: 'two', content: 'second' }] })))
    vi.stubGlobal('fetch', fetchMock)
    const comments = await fetchDocComments('doc')
    expect(comments.map(comment => comment.id)).toEqual(['one', 'two'])
    const firstUrl = new URL(fetchMock.mock.calls[0][0])
    const secondUrl = new URL(fetchMock.mock.calls[1][0])
    expect(firstUrl.searchParams.get('fields')).toContain('nextPageToken')
    expect(secondUrl.searchParams.get('pageToken')).toBe('next')
  })

  it('fails rather than returning partial results when a later page fails', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ comments: [{ id: 'one' }], nextPageToken: 'next' })))
      .mockResolvedValueOnce(new Response('unavailable', { status: 500 })))
    await expect(fetchDocComments('doc')).rejects.toThrow('Failed to fetch comments')
  })

  it('restarts a rejected token once, discarding the earlier partial scan', async () => {
    vi.stubGlobal('fetch', vi.fn()
      .mockResolvedValueOnce(new Response(JSON.stringify({ comments: [{ id: 'stale' }], nextPageToken: 'rejected' })))
      .mockResolvedValueOnce(new Response('invalid page token', { status: 400 }))
      .mockResolvedValueOnce(new Response(JSON.stringify({ comments: [{ id: 'fresh' }] }))))
    expect((await fetchDocComments('doc')).map(row => row.id)).toEqual(['fresh'])
  })

  it('distinguishes an empty result from unavailable comments', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ comments: [] }))))
    expect(await fetchDocComments('doc')).toEqual([])
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('missing', { status: 404 })))
    await expect(fetchDocComments('doc')).rejects.toThrow('404')
  })

  it('retains the full embedded reply list and rejects repeated tokens', async () => {
    const replies = Array.from({ length: 45 }, (_, index) => ({ id: String(index), content: `reply ${index}` }))
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response(JSON.stringify({ comments: [{ id: 'parent', replies }] }))))
    expect((await fetchDocComments('doc'))[0].replies).toHaveLength(45)
    vi.stubGlobal('fetch', vi.fn().mockImplementation(() => Promise.resolve(new Response(JSON.stringify({ nextPageToken: 'same' })))))
    await expect(fetchDocComments('doc')).rejects.toThrow('repeated')
  })
})
