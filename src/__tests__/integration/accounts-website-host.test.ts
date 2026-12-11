import { buildTestPayload, Media } from './buildTestPayload'
import { describeAccountPermissions } from './accountScenario'

// `users` as declared by the official Payload "website" template.
const authenticated = ({ req: { user } }: { req: { user?: unknown } }) => Boolean(user)

describeAccountPermissions('host with signed-in-only rules', () =>
  buildTestPayload({}, { collections: [
    {
      slug: 'users',
      auth: true,
      access: { admin: authenticated, create: authenticated, delete: authenticated, read: authenticated, update: authenticated },
      fields: [{ name: 'name', type: 'text' }],
    },
    Media,
  ] }),
)
