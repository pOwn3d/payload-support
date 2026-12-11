import { describe, expect, it } from 'vitest'
import { guardStaffAccess } from '../utils/staffAccountAccess'
import { resolveSlugs } from '../utils/slugs'
import { supportPlugin } from '../plugin'

const slugs = resolveSlugs()
const as = (collection: string | null) => ({ req: { user: collection ? { id: 1, collection } : null } }) as never

describe('host rules on staff accounts are kept', () => {
  it('passes the host answer through for staff, query constraints included', () => {
    const access = guardStaffAccess({ delete: () => false, update: () => ({ id: { equals: 1 } }) }, slugs)
    expect(access.delete?.(as('users'))).toBe(false)
    expect(access.update?.(as('users'))).toEqual({ id: { equals: 1 } })
    expect(access.update?.(as('another-auth-collection'))).toEqual({ id: { equals: 1 } })
  })

  it('lets a host publish staff data to visitors, but not writes', () => {
    const everyone = () => true
    const access = guardStaffAccess({ read: everyone, create: everyone }, slugs)
    expect(access.read?.(as(null))).toBe(true)
    expect(access.create?.(as(null))).toBe(false)
  })

  it('does not stack when applied twice', () => {
    const once = guardStaffAccess({}, slugs)
    expect(guardStaffAccess(once, slugs).update).toBe(once.update)
  })
})

describe('plugin registration', () => {
  it('protects the staff collection in the config itself, without waiting for onInit', async () => {
    const config = await supportPlugin({ skipViews: true })({
      collections: [{ slug: 'users', auth: true, fields: [] }],
    } as never)
    const users = config.collections?.find((collection) => collection.slug === 'users')
    expect(users?.access?.update?.(as('support-clients'))).toBe(false)
    expect(users?.access?.update?.(as('users'))).toBe(true)
  })

  it('still runs the host onInit', async () => {
    let ran = false
    const config = await supportPlugin({ skipViews: true })({ onInit: () => { ran = true } } as never)
    await config.onInit?.({ collections: {} } as never)
    expect(ran).toBe(true)
  })
})
