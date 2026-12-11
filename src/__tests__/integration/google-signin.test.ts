import { describe, it, expect, beforeAll, afterEach, vi } from 'vitest'
import type { Endpoint, Payload } from 'payload'
import { buildTestPayload } from './buildTestPayload'
import { createOAuthGoogleRedirectEndpoint } from '../../endpoints/oauth-google'
import { resolveSlugs } from '../../utils/slugs'

const PW = 'test-pw-12345'

/**
 * "Continue with Google", as a browser walks it: a GET on the plugin's own URL,
 * then Google redirecting back to it. Google is a local stand-in.
 */
describe('Google sign-in', () => {
  let payload: Payload

  beforeAll(async () => { payload = await buildTestPayload() }, 60_000)
  afterEach(() => { vi.unstubAllGlobals(); vi.unstubAllEnvs() })

  function stubGoogle(email: string, verified = true) {
    vi.stubEnv('GOOGLE_OAUTH_CLIENT_ID', 'client-id')
    vi.stubEnv('GOOGLE_OAUTH_CLIENT_SECRET', 'client-secret')
    vi.stubEnv('NEXT_PUBLIC_SERVER_URL', 'https://support.example.com')
    vi.stubGlobal('fetch', async (input: unknown) =>
      Response.json(String(input).includes('/token')
        ? { access_token: 'access' }
        : { id: `google-${email}`, email, name: 'Gina Google', verified_email: verified }))
  }

  const endpoint = (method: Endpoint['method']) => {
    const found = payload.config.endpoints.find((e) => e.path === '/support/oauth/google' && e.method === method)
    if (!found) throw new Error(`no ${method.toUpperCase()} /support/oauth/google: 404`)
    return found.handler as (r: unknown) => Promise<Response>
  }
  const get = (query: string, cookie = '') =>
    endpoint('get')({ payload, url: `https://support.example.com/api/support/oauth/google?${query}`, headers: new Headers({ cookie }) })

  const cookieNamed = (res: Response, name: string) =>
    res.headers.getSetCookie().map((c) => c.split(';')[0]!).find((c) => c.startsWith(`${name}=`) && c.length > name.length + 1)

  async function signedInUser(res: Response) {
    const token = cookieNamed(res, 'payload-token')
    expect(token).toBeDefined()
    return (await payload.auth({ headers: new Headers({ cookie: token! }) })).user
  }

  async function walk() {
    const start = await get('action=login')
    const state = new URL(start.headers.get('location')!).searchParams.get('state')
    return get(`code=abc&state=${state}`, cookieNamed(start, 'support-oauth-state'))
  }

  const createAccount = (email: string, data: object = {}) =>
    payload.create({
      collection: 'support-clients',
      data: { email, password: PW, firstName: 'S', lastName: 'C', company: 'Co', ...data } as never,
      overrideAccess: true,
    })

  const accounts = async (email: string) =>
    (await payload.count({ collection: 'support-clients', where: { email: { equals: email } }, overrideAccess: true })).totalDocs

  it('redirects to Google, then back to the portal with a session /me accepts', async () => {
    stubGoogle('gina@example.com')
    await createAccount('gina@example.com')

    const start = await get('action=login')
    expect(start.status).toBe(302)
    expect(new URL(start.headers.get('location')!).host).toBe('accounts.google.com')

    const back = await walk()
    expect(back.status).toBe(302)
    expect(back.headers.get('location')).toBe('https://support.example.com/support/dashboard')
    expect(await signedInUser(back)).toMatchObject({ email: 'gina@example.com', collection: 'support-clients' })
  })

  it('signs a session /me accepts through the POST contract too', async () => {
    stubGoogle('post@example.com')
    await createAccount('post@example.com')
    const post = (body: object, cookie = '') => endpoint('post')({ payload, headers: new Headers({ cookie }), json: async () => body })

    const start = await post({ action: 'login' })
    const { state } = (await start.json()) as { state: string }
    const back = await post({ code: 'abc', state }, cookieNamed(start, 'support-oauth-state'))

    expect(await signedInUser(back)).toMatchObject({ email: 'post@example.com' })
  })

  it('gives no session for a forged state, an unverified address or a cancelled consent', async () => {
    stubGoogle('mallory@example.com', false)
    const start = await get('action=login')
    const issued = cookieNamed(start, 'support-oauth-state')

    const answers = [
      await get('code=abc&state=forged', issued),
      await walk(),
      await get('error=access_denied', issued),
    ]

    expect(answers.map((r) => r.headers.get('location')!.split('/support/login?error=')[1]))
      .toEqual(['google_failed', 'google_forbidden', 'google_cancelled'])
    expect(answers.map((r) => cookieNamed(r, 'payload-token'))).toEqual([undefined, undefined, undefined])
    // A bare outside link must leave a sign-in in progress alone.
    expect((await get('', issued)).headers.getSetCookie()).toEqual([])
  })

  it('gives no session to an account protected by 2FA', async () => {
    stubGoogle('secure@example.com')
    await createAccount('secure@example.com', { twoFactorEnabled: true })

    const back = await walk()

    expect(back.headers.get('location')).toBe('https://support.example.com/support/login?error=google_2fa')
    expect(cookieNamed(back, 'payload-token')).toBeUndefined()
  })

  it.each(['whatsapp', 'messenger'])('refuses a %s contact address, account or not', async (provider) => {
    const email = `33600000000@${provider}.channel`
    stubGoogle(email)
    await createAccount(email)

    const back = await walk()

    expect(back.headers.get('location')).toBe('https://support.example.com/support/login?error=google_forbidden')
    expect(cookieNamed(back, 'payload-token')).toBeUndefined()
  })

  it.each([
    ['no list', 'nolist', undefined, 0],
    ['an empty list', 'empty', [], 0],
    ['a list without its domain', 'other', ['other.test'], 0],
    ['its domain listed', 'listed', ['Listed.test'], 1],
  ])('creates an account for an unknown address only with its domain listed: %s', async (_label, local, allowedEmailDomains, created) => {
    const email = `${local}@listed.test`
    stubGoogle(email)
    const handler = createOAuthGoogleRedirectEndpoint(resolveSlugs({ users: 'users' }), { allowedEmailDomains })
      .handler as (r: unknown) => Promise<Response>
    const call = (query: string, cookie = '') =>
      handler({ payload, url: `https://support.example.com/api/support/oauth/google?${query}`, headers: new Headers({ cookie }) })

    const start = await call('action=login')
    const state = new URL(start.headers.get('location')!).searchParams.get('state')
    const back = await call(`code=abc&state=${state}`, cookieNamed(start, 'support-oauth-state'))

    expect(await accounts(email)).toBe(created)
    expect(back.headers.get('location')).toBe(
      `https://support.example.com/support/${created ? 'dashboard' : 'login?error=google_forbidden'}`,
    )
    expect(Boolean(cookieNamed(back, 'payload-token'))).toBe(Boolean(created))
  })
})
