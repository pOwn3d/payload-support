import type { CollectionAfterChangeHook, Payload, PayloadRequest } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import { createAdminNotification } from '../utils/adminNotification'
import { emailWrapper, emailButton, emailParagraph } from '../utils/emailTemplate'
import { readSupportSettings } from '../utils/readSettings'
import { dbFindByID, dbFind, dbUpdate } from '../utils/db'
import { onceCommitted, serverReq } from '../utils/transaction'
import { wallClock } from '../utils/timeZone'
import { isNewlyPublished } from '../utils/publishedMessages'

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type AnyDoc = any

/**
 * Calculate a business-hours deadline from a start date.
 * Business hours: Mon-Fri, 9:00-18:00 in `timeZone`, whatever the zone of the server.
 * @param start - start date
 * @param minutes - number of business-hour minutes to add
 * @param timeZone - IANA zone name, Europe/Paris by default
 * @returns deadline date
 */
export function calculateBusinessHoursDeadline(start: Date, minutes: number, timeZone?: string): Date {
  const BUSINESS_START = 9
  const BUSINESS_END = 18

  let remaining = minutes
  const zone = wallClock(timeZone)
  const current = zone.toWall(start)

  // If start is outside business hours, move to next business period
  current.setUTCSeconds(0, 0)
  moveToBusinessHours(current, BUSINESS_START, BUSINESS_END)

  while (remaining > 0) {
    const day = current.getUTCDay() // 0=Sun, 6=Sat

    // Skip weekends
    if (day === 0) {
      current.setUTCDate(current.getUTCDate() + 1)
      current.setUTCHours(BUSINESS_START, 0, 0, 0)
      continue
    }
    if (day === 6) {
      current.setUTCDate(current.getUTCDate() + 2)
      current.setUTCHours(BUSINESS_START, 0, 0, 0)
      continue
    }

    // Calculate remaining minutes in the current business day
    const currentMinuteOfDay = current.getUTCHours() * 60 + current.getUTCMinutes()
    const endOfDayMinute = BUSINESS_END * 60
    const minutesLeftToday = Math.max(0, endOfDayMinute - currentMinuteOfDay)

    if (remaining <= minutesLeftToday) {
      // Deadline falls within today
      current.setUTCMinutes(current.getUTCMinutes() + remaining)
      remaining = 0
    } else {
      // Consume the rest of today and move to next business day
      remaining -= minutesLeftToday
      current.setUTCDate(current.getUTCDate() + 1)
      current.setUTCHours(BUSINESS_START, 0, 0, 0)
    }
  }

  return zone.fromWall(current)
}

/**
 * Move a date forward to the next business-hours period if currently outside.
 */
function moveToBusinessHours(date: Date, startHour: number, endHour: number): void {
  const day = date.getUTCDay()
  const hour = date.getUTCHours()

  // Weekend -> next Monday
  if (day === 0) {
    date.setUTCDate(date.getUTCDate() + 1)
    date.setUTCHours(startHour, 0, 0, 0)
    return
  }
  if (day === 6) {
    date.setUTCDate(date.getUTCDate() + 2)
    date.setUTCHours(startHour, 0, 0, 0)
    return
  }

  // Before business hours -> move to start
  if (hour < startHour) {
    date.setUTCHours(startHour, 0, 0, 0)
    return
  }

  // After business hours -> next business day
  if (hour >= endHour) {
    date.setUTCDate(date.getUTCDate() + 1)
    date.setUTCHours(startHour, 0, 0, 0)
    // Skip weekend if needed
    const newDay = date.getUTCDay()
    if (newDay === 6) {
      date.setUTCDate(date.getUTCDate() + 2)
    } else if (newDay === 0) {
      date.setUTCDate(date.getUTCDate() + 1)
    }
  }
}

/**
 * Calculate a simple calendar-time deadline.
 */
function calculateCalendarDeadline(start: Date, minutes: number): Date {
  return new Date(start.getTime() + minutes * 60 * 1000)
}

/**
 * Safely read a field from a doc that may be a Payload typed object.
 */
function field(doc: AnyDoc, key: string): unknown {
  return doc?.[key] ?? undefined
}

/**
 * Extract numeric ID from a value that can be a number, object with id, or null.
 */
function resolveId(value: unknown): number | string | null {
  if (value === null || value === undefined) return null
  if (typeof value === 'number' || typeof value === 'string') return value
  if (typeof value === 'object') return (value as AnyDoc).id as number | string | null
  return null
}

/**
 * Resolve the SLA policy for a ticket.
 * Priority: explicit slaPolicy > default policy matching priority > null
 */
async function resolveSlaPolicy(
  payload: Payload,
  ticket: AnyDoc,
  slugs: CollectionSlugs,
  req: PayloadRequest,
): Promise<AnyDoc | null> {
  // `features.sla: false` registers no policy collection: there is nothing to look up.
  if (!payload.collections[slugs.slaPolicies as never]) return null

  // If ticket has an explicit SLA policy assigned
  const policyRef = field(ticket, 'slaPolicy')
  if (policyRef) {
    const policyId = typeof policyRef === 'object' && policyRef !== null
      ? (policyRef as AnyDoc).id
      : policyRef
    if (policyId) {
      try {
        // If already populated with data, use it directly
        if (typeof policyRef === 'object' && (policyRef as AnyDoc).firstResponseTime) {
          return policyRef
        }
        return await dbFindByID(payload, slugs.slaPolicies, {
          id: policyId as number,
          depth: 0,
          overrideAccess: true,
          req: serverReq(req),
        })
      } catch {
        // Policy not found, fall through
      }
    }
  }

  const priority = field(ticket, 'priority') || 'normal'

  // Per-team policy (team + priority) takes precedence over the global default.
  const teamRef = field(ticket, 'team')
  const teamId = typeof teamRef === 'object' && teamRef !== null ? (teamRef as AnyDoc).id : teamRef
  if (teamId) {
    try {
      const teamPolicies = await dbFind(payload, slugs.slaPolicies, {
        where: { and: [{ team: { equals: teamId } }, { priority: { equals: priority } }] },
        limit: 1, depth: 0, overrideAccess: true, req: serverReq(req),
      })
      if (teamPolicies.docs.length > 0) return teamPolicies.docs[0]
    } catch { /* fall through to default */ }
  }

  // Look for a default policy matching this ticket's priority
  try {
    const defaults = await dbFind(payload, slugs.slaPolicies, {
      where: {
        and: [
          { isDefault: { equals: true } },
          { priority: { equals: priority } },
        ],
      },
      limit: 1,
      depth: 0,
      overrideAccess: true,
      req: serverReq(req),
    })
    if (defaults.docs.length > 0) {
      return defaults.docs[0]
    }
  } catch {
    // Collection might not exist yet during migration
  }

  return null
}

/**
 * Handle an SLA breach: create notification and send email if escalation is configured.
 */
async function handleSlaBreach(
  payload: Payload,
  ticket: AnyDoc,
  type: 'first_response' | 'resolution',
  slugs: CollectionSlugs,
  notificationSlug: string,
  req: PayloadRequest,
): Promise<void> {
  const ticketNumber = (ticket.ticketNumber as string) || 'TK-????'
  const subject = (ticket.subject as string) || 'Support'
  const typeLabel = type === 'first_response' ? 'premiere reponse' : 'resolution'

  // Create admin notification
  await onceCommitted(req, () => createAdminNotification(payload, {
    title: `SLA depasse : ${ticketNumber}`,
    message: `Le delai de ${typeLabel} a ete depasse pour le ticket ${ticketNumber} — ${subject}`,
    type: 'sla_alert',
    link: `/admin/collections/${slugs.tickets}/${ticket.id}`,
  }, notificationSlug))

  // Check if the SLA policy has escalation configured
  const policyRef = field(ticket, 'slaPolicy')
  if (!policyRef) return

  let policy: AnyDoc | null = null
  try {
    const policyId = typeof policyRef === 'object' && policyRef !== null
      ? (policyRef as AnyDoc).id
      : policyRef
    if (!policyId) return

    if (typeof policyRef === 'object' && (policyRef as AnyDoc).escalateOnBreach !== undefined) {
      policy = policyRef
    } else {
      policy = await dbFindByID(payload, slugs.slaPolicies, {
        id: policyId as number,
        depth: 0,
        overrideAccess: true,
        req: serverReq(req),
      })
    }
  } catch {
    return
  }

  if (!policy?.escalateOnBreach || !policy.escalateTo) return

  // Send escalation email
  try {
    const escalateToId = typeof policy.escalateTo === 'object'
      ? (policy.escalateTo as AnyDoc).id
      : policy.escalateTo
    if (!escalateToId) return

    const escalateUser = typeof policy.escalateTo === 'object' && (policy.escalateTo as AnyDoc).email
      ? policy.escalateTo
      : await dbFindByID(payload, slugs.users, {
          id: escalateToId as number,
          depth: 0,
          overrideAccess: true,
          req: serverReq(req),
        })

    if (!escalateUser?.email) return

    const baseUrl = process.env.NEXT_PUBLIC_SERVER_URL || ''
    const adminUrl = `${baseUrl}/admin/collections/${slugs.tickets}/${ticket.id}`
    const settings = await readSupportSettings(payload, undefined, serverReq(req))
    const supportEmail = settings.email.replyToAddress || settings.sla.escalationEmail || process.env.SUPPORT_EMAIL || ''

    await onceCommitted(req, () => payload.sendEmail({
      to: escalateUser.email as string,
      ...(supportEmail ? { replyTo: supportEmail } : {}),
      subject: `SLA depasse : [${ticketNumber}] ${subject}`,
      html: emailWrapper(`SLA depasse — ${ticketNumber}`, [
        emailParagraph(`Le delai de <strong>${typeLabel}</strong> a ete depasse pour le ticket <strong>${ticketNumber}</strong> — <em>${subject}</em>.`),
        emailParagraph(`Ce ticket necessite une attention immediate.`),
        emailButton('Ouvrir le ticket', adminUrl, 'dark'),
      ].join('')),
    }))

    console.log(`[sla] Escalation email sent to ${escalateUser.email} for ${ticketNumber} (${type})`)
  } catch (err) {
    console.error('[sla] Failed to send escalation email:', err)
  }
}

/**
 * Factory: Assign SLA deadlines when a ticket is created or SLA policy changes.
 * Runs as afterChange on tickets collection.
 */
export function createAssignSlaDeadlines(slugs: CollectionSlugs, notificationSlug = 'admin-notifications'): CollectionAfterChangeHook {
  return async ({ doc, previousDoc, operation, req }) => {
    const { payload } = req

    // Only compute on create, or when slaPolicy/priority changes on update
    const isCreate = operation === 'create'
    const policyChanged = operation === 'update' && (
      resolveId(field(doc, 'slaPolicy')) !== resolveId(field(previousDoc, 'slaPolicy')) ||
      field(doc, 'priority') !== field(previousDoc, 'priority')
    )

    if (!isCreate && !policyChanged) return doc

    // `features.sla: false`: no policy, and no deadline from the settings either.
    if (!payload.collections[slugs.slaPolicies as never]) return doc

    try {
      const policy = await resolveSlaPolicy(payload, doc, slugs, req)
      // Without a policy, the delays of the Settings screen apply to new tickets
      // only: an existing ticket keeps the deadlines it has.
      if (!policy && !isCreate) return doc

      const { sla } = await readSupportSettings(payload, undefined, serverReq(req))
      const createdAt = new Date(doc.createdAt as string)
      const businessOnly = policy ? (policy.businessHoursOnly as boolean) : sla.businessHoursOnly
      const firstResponseMinutes = (policy ? policy.firstResponseTime : sla.firstResponseMinutes) as number
      const resolutionMinutes = (policy ? policy.resolutionTime : sla.resolutionMinutes) as number

      const calcDeadline = (minutes: number): string => (businessOnly
        ? calculateBusinessHoursDeadline(createdAt, minutes, sla.timeZone)
        : calculateCalendarDeadline(createdAt, minutes)
      ).toISOString()

      // The settings only fill a deadline the ticket was not created with, and a
      // delay left at zero there sets none.
      const applies = (key: string, minutes: number): boolean =>
        Boolean(policy) || (minutes > 0 && !field(doc, key))
      const updateData: Record<string, unknown> = {
        ...(applies('slaFirstResponseDue', firstResponseMinutes) ? { slaFirstResponseDue: calcDeadline(firstResponseMinutes) } : {}),
        ...(applies('slaResolutionDue', resolutionMinutes) ? { slaResolutionDue: calcDeadline(resolutionMinutes) } : {}),
      }

      // Also link default policy if none was explicitly set
      if (!field(doc, 'slaPolicy') && policy?.id) {
        updateData.slaPolicy = policy.id
      }
      if (Object.keys(updateData).length === 0) return doc

      await dbUpdate(payload, slugs.tickets, {
        id: doc.id,
        data: updateData,
        overrideAccess: true,
        req: serverReq(req),
      })
    } catch (err) {
      console.error('[sla] Failed to assign SLA deadlines:', err)
    }

    return doc
  }
}

/**
 * Factory: Check SLA resolution breach when ticket is resolved.
 * Runs as afterChange on tickets collection.
 */
export function createCheckSlaOnResolve(slugs: CollectionSlugs, notificationSlug = 'admin-notifications'): CollectionAfterChangeHook {
  return async ({ doc, previousDoc, operation, req }) => {
    if (operation !== 'update') return doc
    if (previousDoc?.status === doc.status) return doc
    if (doc.status !== 'resolved') return doc
    if (!doc.slaResolutionDue) return doc

    // Skip if already checked
    if (doc.slaResolutionBreached !== undefined && doc.slaResolutionBreached !== null) return doc

    try {
      const { payload } = req
      const now = new Date()

      // `createPauseSlaOnHold` is registered just before this hook and, when the
      // ticket is resolved straight out of `waiting_client`, it pushes
      // `slaResolutionDue` forward by the paused span. That write lands in the
      // database, but the `doc` handed to THIS hook was captured before it — so
      // reading `doc.slaResolutionDue` here compares against the un-extended
      // deadline and persists a breach that never happened.
      //
      // Re-adding the pause locally gives the same deadline the sibling hook
      // just wrote, without depending on hook ordering or on re-reading the row.
      const pausedMs = doc.slaPausedAt
        ? Math.max(0, now.getTime() - new Date(doc.slaPausedAt as string).getTime())
        : 0
      const deadline = new Date(new Date(doc.slaResolutionDue as string).getTime() + pausedMs)
      const breached = now > deadline

      await dbUpdate(payload, slugs.tickets, {
        id: doc.id,
        data: { slaResolutionBreached: breached },
        overrideAccess: true,
        req: serverReq(req),
      })

      if (breached) {
        await handleSlaBreach(payload, doc, 'resolution', slugs, notificationSlug, req)
      }
    } catch (err) {
      console.error('[sla] Failed to check SLA on resolve:', err)
    }

    return doc
  }
}

/**
 * SLA pause-on-hold: time spent in `waiting_client` should not count against the
 * resolution SLA (the agent is waiting on the customer). Entering hold stamps
 * `slaPausedAt`; leaving it pushes `slaResolutionDue` forward by the paused span.
 */
export function createPauseSlaOnHold(slugs: CollectionSlugs): CollectionAfterChangeHook {
  return async ({ doc, previousDoc, operation, req }) => {
    if (operation !== 'update' || !previousDoc) return doc
    if (previousDoc.status === doc.status) return doc
    if (!doc.slaResolutionDue) return doc

    const wasWaiting = previousDoc.status === 'waiting_client'
    const isWaiting = doc.status === 'waiting_client'

    try {
      if (!wasWaiting && isWaiting && !doc.slaPausedAt && doc.status !== 'resolved') {
        // Entering hold — stop the resolution clock.
        await req.payload.update({
          collection: slugs.tickets,
          id: doc.id,
          data: { slaPausedAt: new Date().toISOString() },
          overrideAccess: true,
          req: serverReq(req),
        })
      } else if (wasWaiting && !isWaiting && doc.slaPausedAt) {
        // Leaving hold — extend the deadline by however long we were paused.
        const pausedMs = Date.now() - new Date(doc.slaPausedAt as string).getTime()
        const data: Record<string, unknown> = { slaPausedAt: null }
        if (pausedMs > 0) {
          data.slaResolutionDue = new Date(new Date(doc.slaResolutionDue as string).getTime() + pausedMs).toISOString()
        }
        await req.payload.update({ collection: slugs.tickets, id: doc.id, data, overrideAccess: true, req: serverReq(req) })
      }
    } catch (err) {
      console.error('[sla] Failed to pause/resume SLA on hold:', err)
    }
    return doc
  }
}

/**
 * Factory: Check SLA breach on first admin response.
 * Runs as afterChange on ticket-messages collection.
 */
export function createCheckSlaOnReply(slugs: CollectionSlugs, notificationSlug = 'admin-notifications'): CollectionAfterChangeHook {
  return async ({ doc, previousDoc, operation, req }) => {
    if (!isNewlyPublished(doc, previousDoc, operation)) return doc
    if (doc.authorType !== 'admin' || doc.isInternal) return doc

    try {
      const { payload } = req
      const ticketId = typeof doc.ticket === 'object' ? (doc.ticket as AnyDoc).id : doc.ticket

      const ticket = await dbFindByID(payload, slugs.tickets, {
        id: ticketId as number,
        depth: 1,
        overrideAccess: true,
        req: serverReq(req),
      })

      if (!ticket) return doc

      // Only check first response SLA if not already breached/recorded
      if (ticket.slaFirstResponseBreached !== undefined && ticket.slaFirstResponseBreached !== null) return doc
      if (!ticket.slaFirstResponseDue) return doc

      const now = new Date()
      const deadline = new Date(ticket.slaFirstResponseDue as string)
      const breached = now > deadline

      await dbUpdate(payload, slugs.tickets, {
        id: ticketId as number,
        data: { slaFirstResponseBreached: breached },
        overrideAccess: true,
        req: serverReq(req),
      })

      // Notify on breach if escalation is configured
      if (breached) {
        await handleSlaBreach(payload, ticket, 'first_response', slugs, notificationSlug, req)
      }
    } catch (err) {
      console.error('[sla] Failed to check SLA on reply:', err)
    }

    return doc
  }
}
