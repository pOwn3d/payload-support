import { describe, it, expect } from 'vitest'
import { buildTestPayload } from './buildTestPayload'
import { twoFactorProofCookie } from '../../utils/twoFactorChallenge'

const PW = 'test-pw-12345'

/**
 * Validates the server-side 2FA enforcement (P0-2): the beforeLogin hook must
 * block login when 2FA is enabled without a fresh verification marker, allow it
 * with one, and consume the marker (single-use) so it can't be replayed.
 */
describe('2FA enforcement (P0-2)', () => {
  it('blocks login without a fresh marker, allows with one, then consumes it', async () => {
    const payload = await buildTestPayload()

    const c = await payload.create({
      collection: 'support-clients',
      data: { email: '2fa@example.com', password: PW, firstName: 'T', lastName: 'F', company: 'C', twoFactorEnabled: true },
      overrideAccess: true,
    })

    // No marker → blocked even with the correct password.
    await expect(
      payload.login({ collection: 'support-clients', data: { email: '2fa@example.com', password: PW } }),
    ).rejects.toThrow(/2FA_REQUIRED/)

    // Fresh marker + the proof cookie issued with it → login succeeds.
    const verifiedAt = new Date()
    await payload.update({ collection: 'support-clients', id: c.id, data: { twoFactorVerifiedAt: verifiedAt.toISOString() }, overrideAccess: true })
    const req = { headers: new Headers({ cookie: twoFactorProofCookie(c.id, verifiedAt).split(';')[0] as string }) }
    const ok = await payload.login({ collection: 'support-clients', data: { email: '2fa@example.com', password: PW }, req })
    expect(ok.token).toBeTruthy()

    // Marker is single-use → the same proof no longer opens a session.
    await expect(
      payload.login({ collection: 'support-clients', data: { email: '2fa@example.com', password: PW }, req }),
    ).rejects.toThrow(/2FA_REQUIRED/)
  }, 60_000)

  it('refuses a verification older than five minutes', async () => {
    const payload = await buildTestPayload()
    const verifiedAt = new Date(Date.now() - 6 * 60 * 1000)
    const c = await payload.create({
      collection: 'support-clients',
      data: { email: 'late@example.com', password: PW, firstName: 'L', lastName: 'T', company: 'C', twoFactorEnabled: true, twoFactorVerifiedAt: verifiedAt.toISOString() },
      overrideAccess: true,
    })
    const req = { headers: new Headers({ cookie: twoFactorProofCookie(c.id, verifiedAt).split(';')[0] as string }) }
    await expect(
      payload.login({ collection: 'support-clients', data: { email: 'late@example.com', password: PW }, req }),
    ).rejects.toThrow(/2FA_REQUIRED/)
  }, 60_000)

  it('lets a non-2FA client log in normally', async () => {
    const payload = await buildTestPayload()
    await payload.create({ collection: 'support-clients', data: { email: 'no2fa@example.com', password: PW, firstName: 'N', lastName: 'O', company: 'C' }, overrideAccess: true })
    const ok = await payload.login({ collection: 'support-clients', data: { email: 'no2fa@example.com', password: PW } })
    expect(ok.token).toBeTruthy()
  }, 60_000)
})
