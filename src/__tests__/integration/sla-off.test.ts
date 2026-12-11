import type { Payload } from 'payload'
import { beforeAll, describe, expect, it, vi } from 'vitest'
import { buildTestPayload } from './buildTestPayload'

/** `features: { sla: false }` drops the policy collection: nothing may still point at it. */
describe('plugin with SLA turned off', () => {
  let payload: Payload

  beforeAll(async () => {
    payload = await buildTestPayload({ features: { sla: false } }, { transactional: true })
  }, 60_000)

  it('starts, without the policies nor the field that referenced them', () => {
    expect(Object.keys(payload.collections)).not.toContain('sla-policies')
    const fields = payload.collections.tickets.config.flattenedFields.map((field) => field.name)
    expect(fields).not.toContain('slaPolicy')
  })

  it('opens, answers and resolves a ticket without looking for a policy', async () => {
    const client: any = await payload.create({
      collection: 'support-clients',
      data: { email: 'nosla@example.com', password: 'test-pw-12345', firstName: 'N', lastName: 'S', company: 'C' },
      overrideAccess: true,
    })
    const find = vi.spyOn(payload, 'find')
    const ticket: any = await payload.create({
      collection: 'tickets',
      data: { subject: 'no sla', client: client.id, status: 'open', priority: 'normal' } as any,
      overrideAccess: true,
    })
    await payload.create({
      collection: 'ticket-messages',
      data: { ticket: ticket.id, body: 'answer', authorType: 'admin', skipNotification: true } as any,
      overrideAccess: true,
    })
    await payload.update({ collection: 'tickets', id: ticket.id, data: { status: 'resolved' } as any, overrideAccess: true })

    const stored: any = await payload.findByID({ collection: 'tickets', id: ticket.id, depth: 0, overrideAccess: true })
    expect(stored.status).toBe('resolved')
    // The delays of the Settings screen do not apply either.
    expect(stored.slaFirstResponseDue).toBeFalsy()
    expect(stored.slaResolutionDue).toBeFalsy()
    expect(find.mock.calls.map(([args]) => String(args.collection))).not.toContain('sla-policies')
    find.mockRestore()
  }, 60_000)
})
