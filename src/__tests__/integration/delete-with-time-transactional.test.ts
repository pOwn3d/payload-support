import { describe } from 'vitest'
import { deletesTicketsWithTimeUnderARule } from './deleteWithTimeScenario'

describe('deleting under an automation rule, on a transactional database', () => {
  deletesTicketsWithTimeUnderARule(true)
})
