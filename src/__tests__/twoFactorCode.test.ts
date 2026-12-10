import crypto from 'crypto'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { createAuth2faEndpoint } from '../endpoints/auth-2fa'
import { resolveSlugs } from '../utils/slugs'
import { issueTwoFactorChallenge } from '../utils/twoFactorChallenge'

const EMAIL = 'client@example.com'

beforeEach(() => {
  process.env.PAYLOAD_SECRET = 'test-secret-2fa-code'
})

afterEach(() => {
  vi.restoreAllMocks()
})

describe('2FA code generation', () => {
  it('draws a six-digit code uniformly from the whole range', async () => {
    const randomInt = vi.spyOn(crypto, 'randomInt').mockImplementation((() => 424242) as never)
    const sendEmail = vi.fn(async (_message: { html: string }) => ({}))

    const response = await createAuth2faEndpoint(resolveSlugs()).handler({
      headers: new Headers(),
      json: async () => ({ action: 'send', email: EMAIL, challenge: issueTwoFactorChallenge(EMAIL) }),
      payload: {
        find: vi.fn(async () => ({ docs: [{ id: 1, email: EMAIL, firstName: 'C' }] })),
        update: vi.fn(async () => ({})),
        sendEmail,
      },
    } as never)

    expect(response.status).toBe(200)
    // Upper bound is exclusive: 100000..999999.
    expect(randomInt).toHaveBeenCalledWith(100000, 1000000)
    expect(sendEmail.mock.calls[0][0].html).toContain('424242')
  })
})
