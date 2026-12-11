import { buildTestPayload } from './buildTestPayload'
import { describeAccountPermissions } from './accountScenario'

// A plugin listed after this one replaces the rules of `users`.
const anyAccount = ({ req: { user } }: { req: { user?: unknown } }) => Boolean(user)

describeAccountPermissions('host whose later plugin rewrites the rules', () =>
  buildTestPayload({}, { laterPlugins: [
    (config) => ({
      ...config,
      collections: (config.collections ?? []).map((collection) =>
        collection.slug === 'users'
          ? { ...collection, access: { create: anyAccount, delete: anyAccount, read: anyAccount, unlock: anyAccount, update: anyAccount } }
          : collection,
      ),
    }),
  ] }),
)
