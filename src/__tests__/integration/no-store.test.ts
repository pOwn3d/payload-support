import { describe, it, expect } from 'vitest'
import type { Endpoint } from 'payload'
import { buildTestPayload } from './buildTestPayload'
import { createChatGetEndpoint } from '../../endpoints/chat'
import { createAdminChatGetEndpoint } from '../../endpoints/admin-chat'
import { createAdminStatsEndpoint } from '../../endpoints/admin-stats'
import { createBillingEndpoint } from '../../endpoints/billing'
import { createSlaCheckEndpoint } from '../../endpoints/sla-check'
import { resolveSlugs } from '../../utils/slugs'

const slugs = resolveSlugs({ users: 'users' })

/** Live data: a cached copy hides new chat messages and shows stale figures. */
describe('live endpoints are never cached', () => {
  it('answers no-store on chat, statistics, billing and SLA check', async () => {
    const payload = await buildTestPayload({ features: { chat: true } })
    const admin = await payload.create({ collection: 'users', data: { email: 'cache-admin@example.com', password: 'test-pw-12345' }, overrideAccess: true })
    const client = await payload.create({
      collection: 'support-clients',
      data: { email: 'cache@example.com', password: 'test-pw-12345', firstName: 'C', lastName: 'A', company: 'Co' },
      overrideAccess: true,
    })
    const staff = { ...admin, collection: 'users' }

    const cases: Array<[string, Endpoint, object, string]> = [
      ['chat', createChatGetEndpoint(slugs), { ...client, collection: 'support-clients' }, '?session=s1'],
      ['admin chat, sessions', createAdminChatGetEndpoint(slugs), staff, ''],
      ['admin chat, one session', createAdminChatGetEndpoint(slugs), staff, '?session=s1'],
      ['statistics', createAdminStatsEndpoint(slugs), staff, ''],
      ['billing', createBillingEndpoint(slugs), staff, '?from=2026-11-01&to=2026-11-30'],
      ['SLA check', createSlaCheckEndpoint(slugs), staff, ''],
    ]

    const seen: Record<string, string> = {}
    for (const [name, endpoint, user, query] of cases) {
      const url = `http://localhost/api${endpoint.path}${query}`
      const res = await (endpoint.handler as (r: unknown) => Promise<Response>)({
        payload, user, url, headers: new Headers(), searchParams: new URL(url).searchParams,
      })
      seen[name] = `${res.status} ${res.headers.get('cache-control')}`
    }

    expect(seen).toEqual(Object.fromEntries(cases.map(([name]) => [name, '200 no-store'])))
  }, 60_000)
})
