import { buildTestPayload } from './buildTestPayload'
import { describeAccountPermissions } from './accountScenario'

// Official "blank" template: `users` declares no access rules at all.
describeAccountPermissions('host without access rules', () => buildTestPayload())
