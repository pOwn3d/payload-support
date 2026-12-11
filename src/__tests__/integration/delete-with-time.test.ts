import { describe } from 'vitest'
import { deletesTicketsWithTimeUnderARule } from './deleteWithTimeScenario'

describe('deleting under an automation rule, without transactions', () => {
  deletesTicketsWithTimeUnderARule(false)
})
