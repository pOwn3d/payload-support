import type { Access, CollectionConfig } from 'payload'
import type { CollectionSlugs } from './slugs'

/**
 * Everything the plugin treats as "staff" is the `slugs.users` collection, so its rules must not
 * rest on "someone is signed in": portal accounts are signed in too. The host's own rules still
 * apply to everyone else; this only adds the two refusals below.
 */

type Operation = 'create' | 'read' | 'readVersions' | 'update' | 'delete' | 'unlock'

const OPERATIONS: Operation[] = ['create', 'read', 'readVersions', 'update', 'delete', 'unlock']

/** A host may publish some staff data to visitors (author pages): reading stays its call. */
const VISITOR_FOLLOWS_HOST: ReadonlySet<Operation> = new Set(['read', 'readVersions'])

const guarded = new WeakSet<Access>()

function guard(operation: Operation, hostRule: Access | undefined, slugs: CollectionSlugs): Access {
  if (hostRule && guarded.has(hostRule)) return hostRule
  // Same fallbacks as Payload's own defaults, spelled out so they do not vary with its version.
  const fallback: Access = operation === 'unlock'
    ? ({ req }) => req.user?.collection === slugs.users
    : ({ req }) => Boolean(req.user)
  const rule = hostRule ?? fallback

  const wrapped: Access = (args) => {
    const user = args.req.user
    if (user?.collection === slugs.supportClients) return false
    if (!user && !VISITOR_FOLLOWS_HOST.has(operation)) return false
    return rule(args)
  }
  guarded.add(wrapped)
  return wrapped
}

/** Safe to call twice on the same collection. */
export function guardStaffAccess(
  access: CollectionConfig['access'],
  slugs: CollectionSlugs,
): NonNullable<CollectionConfig['access']> {
  const next: NonNullable<CollectionConfig['access']> = { ...access }
  for (const operation of OPERATIONS) next[operation] = guard(operation, access?.[operation], slugs)
  return next
}
