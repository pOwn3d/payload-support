import type { Payload } from 'payload'
import { describe, it, expect, beforeAll, vi } from 'vitest'
import { buildTestPayload } from './buildTestPayload'
import { PW, clientData, rest, tokenFor } from './accountScenario'
import { createSupportClientsCollection } from '../../collections/SupportClients'
import { DEFAULT_SLUGS } from '../../utils/slugs'

let payload: Payload
let agent: string
const mails: string[] = []

beforeAll(async () => {
  payload = await buildTestPayload()
  vi.spyOn(payload, 'sendEmail').mockImplementation(async (message) => {
    mails.push(String((message as { html?: string }).html))
  })
  await payload.create({ collection: 'users', data: { email: 'agent@example.com', password: PW }, overrideAccess: true })
  agent = await tokenFor(payload, 'users', 'agent@example.com')
}, 90_000)

const marker = async (id: number | string) =>
  ((await payload.findByID({ collection: 'support-clients', id, overrideAccess: true, showHiddenFields: true })) as { twoFactorVerifiedAt?: string | null })
    .twoFactorVerifiedAt

/** Password step, code by mail, code check: returns the cookie the browser now holds. */
async function passSecondStep(email: string): Promise<string> {
  const first = await rest(payload, 'POST', '/support/login', { body: { email, password: PW } })
  expect(first.body.requires2FA).toBe(true)
  const sent = await rest(payload, 'POST', '/support/2fa', { body: { action: 'send', email, challenge: first.body.challenge } })
  expect(sent.status).toBe(200)
  const code = /\b(\d{6})\s*<\/span>/.exec(mails.at(-1) ?? '')?.[1]
  expect(code).toBeTruthy()
  const verified = await rest(payload, 'POST', '/support/2fa', { body: { action: 'verify', email, code, challenge: sent.body.challenge } })
  expect(verified.body.verified).toBe(true)
  return verified.cookies.map((cookie) => cookie.split(';')[0]).join('; ')
}

const createTwoStepClient = (email: string) =>
  payload.create({ collection: 'support-clients', data: { ...clientData(email), twoFactorEnabled: true }, overrideAccess: true })

describe('portal account creation', () => {
  it('the first-register route is closed, even with no portal account yet', async () => {
    const result = await rest(payload, 'POST', '/support-clients/first-register', { body: clientData('first@example.com') })
    expect(result.status).toBe(403)
    expect(result.cookies).toEqual([])
    expect((await payload.count({ collection: 'support-clients', overrideAccess: true })).totalDocs).toBe(0)
  })

  it('declares its own unlock rule instead of relying on the host default', () => {
    const unlock = createSupportClientsCollection(DEFAULT_SLUGS).access?.unlock
    expect(unlock?.({ req: { user: { collection: 'support-clients' } } } as never)).toBe(false)
    expect(unlock?.({ req: { user: null } } as never)).toBe(false)
    expect(unlock?.({ req: { user: { collection: 'users' } } } as never)).toBe(true)
  })
})

describe('portal account email', () => {
  it('is changed by staff only', async () => {
    const doc = await payload.create({ collection: 'support-clients', data: clientData('stable@example.com'), overrideAccess: true })
    const token = await tokenFor(payload, 'support-clients', 'stable@example.com')
    const stored = async () => (await payload.findByID({ collection: 'support-clients', id: doc.id, overrideAccess: true })) as { email?: string; phone?: string }

    await rest(payload, 'PATCH', `/support-clients/${doc.id}`, { token, body: { email: 'other@example.com', phone: '0102030405' } })
    expect(await stored()).toMatchObject({ email: 'stable@example.com', phone: '0102030405' })

    await rest(payload, 'PATCH', `/support-clients?where[id][equals]=${doc.id}`, { token, body: { email: 'other@example.com' } })
    expect((await stored()).email).toBe('stable@example.com')

    const byStaff = await rest(payload, 'PATCH', `/support-clients/${doc.id}`, { token: agent, body: { email: 'Renamed@Example.com' } })
    expect(byStaff.status).toBe(200)
    expect((await stored()).email).toBe('renamed@example.com')
  }, 60_000)
})

describe('two-step sign-in', () => {
  it('completes only for the browser that entered the code, and only once', async () => {
    const email = 'two-step@example.com'
    const doc = await createTwoStepClient(email)
    const cookie = await passSecondStep(email)
    const body = { email, password: PW }

    // Another attempt with the right password neither signs in nor uses up the verification.
    const elsewhere = await rest(payload, 'POST', '/support/login', { body })
    expect(elsewhere.body.requires2FA).toBe(true)
    expect(elsewhere.cookies).toEqual([])
    expect((await rest(payload, 'POST', '/support-clients/login', { body })).status).toBe(401)
    expect((await rest(payload, 'POST', '/support-clients/login', { body, cookie: 'support-2fa=' + '0'.repeat(64) })).status).toBe(401)
    expect(await marker(doc.id)).toBeTruthy()

    expect((await rest(payload, 'POST', '/support-clients/login', { body, cookie })).status).toBe(200)
    expect((await rest(payload, 'POST', '/support-clients/login', { body, cookie })).status).toBe(401)
  }, 60_000)

  it('works through the portal login endpoint too', async () => {
    const email = 'two-step-portal@example.com'
    await createTwoStepClient(email)
    const cookie = await passSecondStep(email)
    const result = await rest(payload, 'POST', '/support/login', { body: { email, password: PW }, cookie })
    expect(result.body.requires2FA).toBeUndefined()
    expect(result.cookies.some((value) => value.startsWith('payload-token='))).toBe(true)
  }, 60_000)

  it('keeps account deletion available once the code is entered', async () => {
    const email = 'two-step-leaving@example.com'
    const doc = await createTwoStepClient(email)
    const signedIn = await rest(payload, 'POST', '/support-clients/login', { body: { email, password: PW }, cookie: await passSecondStep(email) })
    const token = signedIn.body.token as string
    const cookie = await passSecondStep(email)

    const result = await rest(payload, 'POST', '/support/delete-account', { token, cookie, body: { confirmPassword: PW } })
    expect(result.status).toBe(200)
    expect((await payload.count({ collection: 'support-clients', where: { id: { equals: doc.id } }, overrideAccess: true })).totalDocs).toBe(0)
  }, 60_000)

  it('drops an earlier verification once a newer code is entered', async () => {
    const email = 'two-step-again@example.com'
    await createTwoStepClient(email)
    const earlier = await passSecondStep(email)
    const latest = await passSecondStep(email)
    const body = { email, password: PW }
    expect((await rest(payload, 'POST', '/support-clients/login', { body, cookie: earlier })).status).toBe(401)
    expect((await rest(payload, 'POST', '/support-clients/login', { body, cookie: latest })).status).toBe(200)
  }, 60_000)

  it('cannot be completed with the verification of another account', async () => {
    await createTwoStepClient('first-owner@example.com')
    const other = await createTwoStepClient('second-owner@example.com')
    const cookie = await passSecondStep('first-owner@example.com')
    // Same instant stamped on the second account: the proof still belongs to the first one.
    const first = await payload.find({ collection: 'support-clients', where: { email: { equals: 'first-owner@example.com' } }, overrideAccess: true, showHiddenFields: true })
    await payload.update({ collection: 'support-clients', id: other.id, data: { twoFactorVerifiedAt: (first.docs[0] as { twoFactorVerifiedAt?: string }).twoFactorVerifiedAt }, overrideAccess: true })
    const result = await rest(payload, 'POST', '/support-clients/login', { body: { email: 'second-owner@example.com', password: PW }, cookie })
    expect(result.status).toBe(401)
  }, 60_000)
})
