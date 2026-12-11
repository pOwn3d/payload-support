import type { Payload } from 'payload'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createProcessScheduledEndpoint } from '../../endpoints/process-scheduled'
import { createSettingsPostEndpoint } from '../../endpoints/settings'
import { createSlaCheckEndpoint } from '../../endpoints/sla-check'
import { calculateBusinessHoursDeadline } from '../../hooks/checkSLA'
import { resolveSlugs } from '../../utils/slugs'
import { buildTestPayload } from './buildTestPayload'

const slugs = resolveSlugs()
const MINUTE = 60_000

describe('SLA targets, tracking and first response', () => {
  let payload: Payload
  let admin: any
  let client: any

  const saveSla = async (sla: Record<string, unknown>) => {
    const response = await createSettingsPostEndpoint(slugs).handler({
      payload,
      user: { ...admin, collection: 'users' },
      json: async () => ({ sla }),
    } as any)
    expect(response.status).toBe(200)
  }

  const openTicket = async (data: Record<string, unknown> = {}) => {
    const created: any = await payload.create({
      collection: 'tickets',
      data: { subject: 'sla', client: client.id, status: 'open', priority: 'normal', ...data } as any,
      overrideAccess: true,
    })
    return read(created.id)
  }
  const read = (id: number | string): Promise<any> =>
    payload.findByID({ collection: 'tickets', id, depth: 0, overrideAccess: true })
  const delay = (ticket: any, field: string) =>
    (new Date(ticket[field]).getTime() - new Date(ticket.createdAt).getTime()) / MINUTE

  beforeAll(async () => {
    payload = await buildTestPayload()
    admin = await payload.create({ collection: 'users', data: { email: 'sla-admin@example.com', password: 'test-pw-12345' } })
    client = await payload.create({
      collection: 'support-clients',
      data: { email: 'sla-settings@example.com', password: 'test-pw-12345', firstName: 'S', lastName: 'L', company: 'C' },
      overrideAccess: true,
    })
  }, 60_000)

  afterAll(() => { vi.unstubAllEnvs() })

  it('applies the delays of the Settings screen when no policy matches', async () => {
    await saveSla({ firstResponseMinutes: 45, resolutionMinutes: 300, businessHoursOnly: false })
    const ticket = await openTicket()
    expect(delay(ticket, 'slaFirstResponseDue')).toBe(45)
    expect(delay(ticket, 'slaResolutionDue')).toBe(300)
  })

  it('counts business hours in the zone chosen on the Settings screen', async () => {
    await saveSla({ firstResponseMinutes: 600, resolutionMinutes: 1200, businessHoursOnly: true, timeZone: 'Pacific/Auckland' })
    const ticket = await openTicket()
    const expected = (minutes: number) =>
      calculateBusinessHoursDeadline(new Date(ticket.createdAt), minutes, 'Pacific/Auckland').toISOString()
    expect(ticket.slaFirstResponseDue).toBe(expected(600))
    expect(ticket.slaResolutionDue).toBe(expected(1200))
  })

  it('sets no deadline for a delay left at zero', async () => {
    await saveSla({ firstResponseMinutes: 0, resolutionMinutes: 60, businessHoursOnly: false })
    const ticket = await openTicket()
    expect(ticket.slaFirstResponseDue).toBeFalsy()
    expect(delay(ticket, 'slaResolutionDue')).toBe(60)
  })

  it('keeps a deadline given when the ticket is created', async () => {
    await saveSla({ firstResponseMinutes: 45, resolutionMinutes: 300, businessHoursOnly: false })
    const given = '2026-01-05T10:00:00.000Z'
    const ticket = await openTicket({ slaResolutionDue: given })
    expect(ticket.slaResolutionDue).toBe(given)
    expect(delay(ticket, 'slaFirstResponseDue')).toBe(45)
  })

  it('does not rewrite the deadlines of an existing ticket from the settings', async () => {
    await saveSla({ firstResponseMinutes: 45, resolutionMinutes: 300, businessHoursOnly: false })
    const ticket = await openTicket()
    await saveSla({ firstResponseMinutes: 5, resolutionMinutes: 10, businessHoursOnly: false })
    await payload.update({ collection: 'tickets', id: ticket.id, data: { priority: 'high' } as any, overrideAccess: true })
    expect((await read(ticket.id)).slaResolutionDue).toBe(ticket.slaResolutionDue)
  })

  it('lets a matching policy win over the settings', async () => {
    await saveSla({ firstResponseMinutes: 45, resolutionMinutes: 300, businessHoursOnly: false })
    await payload.create({
      collection: 'sla-policies',
      data: { name: 'urgent', priority: 'urgent', isDefault: true, firstResponseTime: 15, resolutionTime: 90, businessHoursOnly: false } as any,
      overrideAccess: true,
    })
    const ticket = await openTicket({ priority: 'urgent' })
    expect(delay(ticket, 'slaFirstResponseDue')).toBe(15)
    expect(delay(ticket, 'slaResolutionDue')).toBe(90)
  })

  it('keeps watching an escalated ticket', async () => {
    const ticket = await openTicket()
    const past = new Date(Date.now() - MINUTE).toISOString()
    await payload.db.updateOne({
      collection: 'tickets', id: ticket.id,
      data: { status: 'escalated', slaFirstResponseDue: past, slaResolutionDue: past },
    })
    const response = await createSlaCheckEndpoint(slugs).handler({ payload, user: { ...admin, collection: 'users' } } as any)
    const body: any = await response.json()
    expect(body.breached.map((t: any) => t.id)).toContain(ticket.id)
  })

  it('counts a scheduled reply as the first response only once it is sent', async () => {
    await saveSla({ firstResponseMinutes: 45, resolutionMinutes: 300, businessHoursOnly: false })
    const ticket = await openTicket()
    const message: any = await payload.create({
      collection: 'ticket-messages',
      data: {
        ticket: ticket.id, body: 'later', authorType: 'admin', skipNotification: true,
        scheduledAt: new Date(Date.now() + 60 * MINUTE).toISOString(), scheduledSent: false,
      } as any,
      overrideAccess: true,
    })
    const waiting = await read(ticket.id)
    expect(waiting.firstResponseAt).toBeFalsy()
    expect(waiting.slaFirstResponseBreached ?? null).toBeNull()

    await payload.db.updateOne({
      collection: 'ticket-messages', id: message.id,
      data: { scheduledAt: new Date(Date.now() - MINUTE).toISOString() },
    })
    vi.stubEnv('CRON_SECRET', 'cron-test-value')
    vi.spyOn(payload, 'sendEmail').mockResolvedValue(undefined as never)
    const response = await createProcessScheduledEndpoint(slugs).handler({
      payload,
      headers: new Headers({ 'x-cron-secret': 'cron-test-value' }),
    } as any)
    expect(response.status).toBe(200)

    const answered = await read(ticket.id)
    expect(answered.firstResponseAt).toBeTruthy()
    expect(answered.slaFirstResponseBreached).toBe(false)
  })
})
