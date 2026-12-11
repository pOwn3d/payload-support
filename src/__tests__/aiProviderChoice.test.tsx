// @vitest-environment happy-dom
/** The settings screen offers only the AI providers the plugin can call. */
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { afterEach, describe, expect, it, vi } from 'vitest'

vi.mock('next/navigation', () => ({ useRouter: () => ({ push: () => {} }), usePathname: () => '', useSearchParams: () => new URLSearchParams() }))
vi.mock('../components/TicketConversation/hooks/useTranslation', () => {
  const value = { t: (key: string) => key, locale: 'fr', setLocale: () => {} }
  return { useTranslation: () => value }
})
vi.mock('../components/TicketConversation/hooks/useFeatures', () => {
  const value = { features: {}, setFeatures: () => {}, save: async () => true }
  return { useFeatures: () => value }
})

import { TicketingSettingsClient } from '../views/TicketingSettingsView/client'

async function providerChoices(stored: string) {
  ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
  vi.stubGlobal('localStorage', { getItem: () => null, setItem: () => {}, removeItem: () => {} })
  vi.stubGlobal('fetch', async (url: string) => ({
    ok: true,
    status: 200,
    json: async () => (url.startsWith('/api/support/settings') ? { ai: { provider: stored } } : { docs: [] }),
  }))
  const host = document.body.appendChild(document.createElement('div'))
  const root = createRoot(host)
  await act(async () => root.render(<TicketingSettingsClient />))
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)) })
  // The AI section is collapsed by default.
  const header = [...host.querySelectorAll<HTMLElement>('[role="button"]')].find((e) => e.textContent?.includes('settingsView.aiTitle'))!
  await act(async () => header.click())
  const select = [...host.querySelectorAll('select')].find((s) => s.querySelector('option[value="anthropic"]'))!
  const result = {
    selected: select.value,
    offered: [...select.options].filter((o) => !o.disabled).map((o) => o.value),
  }
  act(() => root.unmount())
  host.remove()
  return result
}

describe('AI provider setting', () => {
  afterEach(() => vi.unstubAllGlobals())

  it('offers Ollama and Anthropic only', async () => {
    expect((await providerChoices('anthropic')).offered).toEqual(['ollama', 'anthropic'])
  })

  it('still shows a stored provider it cannot call, without offering it', async () => {
    expect(await providerChoices('openai')).toEqual({ selected: 'openai', offered: ['ollama', 'anthropic'] })
  })
})
