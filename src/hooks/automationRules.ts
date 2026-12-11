import type { CollectionAfterChangeHook, PayloadRequest } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import { dbCount, dbFind } from '../utils/db'
import { serverReq } from '../utils/transaction'

interface Condition { field?: string; operator?: string; value?: string }
interface Action { type?: string; value?: string }
interface Rule { matchType?: string; conditions?: Condition[]; actions?: Action[] }

function evaluateConditions(doc: Record<string, unknown>, rule: Rule): boolean {
  const conds = Array.isArray(rule.conditions) ? rule.conditions : []
  if (conds.length === 0) return true
  const results = conds.map((c) => {
    const fieldVal = String(doc[c.field as string] ?? '')
    const v = String(c.value ?? '')
    switch (c.operator) {
      case 'equals': return fieldVal === v
      case 'not_equals': return fieldVal !== v
      case 'contains': return fieldVal.toLowerCase().includes(v.toLowerCase())
      default: return false
    }
  })
  return rule.matchType === 'any' ? results.some(Boolean) : results.every(Boolean)
}

const OPTION_FIELDS: Record<string, string> = {
  set_status: 'status',
  set_priority: 'priority',
  set_category: 'category',
  add_tag: 'tags',
}

/** Largest value of an integer id column. */
const MAX_ID = 2_147_483_647

/**
 * Whether the action value can be written. Rules hold free text, and a rejected
 * write would roll back the whole ticket operation on a transactional database.
 */
async function isWritable(req: PayloadRequest, slugs: CollectionSlugs, action: Action): Promise<boolean> {
  const value = String(action.value)
  if (action.type === 'assign') {
    // Strict form: databases coerce "1 " or "1.0" on read, then refuse the write.
    if (!/^[1-9]\d*$/.test(value) || Number(value) > MAX_ID) return false
    const found = await dbCount(req.payload, slugs.users, {
      where: { id: { equals: Number(value) } },
      overrideAccess: true,
      req: serverReq(req),
    })
    return found.totalDocs > 0
  }
  const name = OPTION_FIELDS[action.type as string]
  const field = req.payload.collections[slugs.tickets as never]?.config.flattenedFields.find((f) => f.name === name)
  if (field?.type !== 'select') return false
  return field.options.some((o) => (typeof o === 'string' ? o : o.value) === value)
}

/**
 * Evaluate enabled automation rules against a ticket and apply their actions.
 * Runs as afterChange on the Tickets collection. All matched actions are applied
 * in a SINGLE update flagged `skipAutomation` to avoid re-triggering (no loop).
 */
export function createApplyAutomationRules(slugs: CollectionSlugs): CollectionAfterChangeHook {
  return async ({ doc, previousDoc, operation, req }) => {
    if (req.context?.skipAutomation) return doc

    const events: string[] = []
    if (operation === 'create') events.push('ticket_created')
    if (operation === 'update') {
      events.push('ticket_updated')
      if (previousDoc && previousDoc.status !== doc.status) events.push('ticket_status_changed')
    }
    if (events.length === 0) return doc

    try {
      const rules = await dbFind<Rule & { actions?: Action[] }>(req.payload, slugs.automationRules, {
        where: { and: [{ enabled: { equals: true } }, { event: { in: events } }] },
        sort: 'order',
        limit: 200,
        depth: 0,
        overrideAccess: true,
        req: serverReq(req),
      })

      const changes: Record<string, unknown> = {}
      const tags: string[] = Array.isArray(doc.tags) ? [...(doc.tags as string[])] : []
      let tagsTouched = false

      for (const rule of rules.docs) {
        if (!evaluateConditions(doc as Record<string, unknown>, rule)) continue
        for (const a of Array.isArray(rule.actions) ? rule.actions : []) {
          if (!a.value) continue
          if (!(await isWritable(req, slugs, a))) {
            req.payload.logger.warn(`[support] Automation rule action ${a.type} ignored: invalid value "${a.value}"`)
            continue
          }
          switch (a.type) {
            case 'set_status': changes.status = a.value; break
            case 'set_priority': changes.priority = a.value; break
            case 'set_category': changes.category = a.value; break
            case 'assign': changes.assignedTo = Number(a.value); break
            case 'add_tag': if (!tags.includes(a.value)) { tags.push(a.value); tagsTouched = true } break
          }
        }
      }

      if (tagsTouched) changes.tags = tags
      if (Object.keys(changes).length > 0) {
        await req.payload.update({
          collection: slugs.tickets,
          id: doc.id,
          data: changes,
          overrideAccess: true,
          req: serverReq(req, { skipAutomation: true }),
        })
      }
    } catch (err) {
      console.error('[support] Failed to apply automation rules:', err)
    }
    return doc
  }
}
