// @vitest-environment happy-dom
import React, { act } from 'react'
import { createRoot } from 'react-dom/client'
import { describe, it, expect, vi } from 'vitest'
import { existsSync, readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'

vi.mock('next/navigation', () => {
  const params = new URLSearchParams('error=google_2fa')
  const router = { push: () => {}, replace: () => {}, refresh: () => {} }
  return { useSearchParams: () => params, useRouter: () => router }
})
vi.mock('next/link', () => ({ default: (props: React.ComponentProps<'a'>) => <a {...props} /> }))

const portal = join(process.cwd(), 'src', 'portal')
const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
    entry.isDirectory() ? sources(join(dir, entry.name)) : [join(dir, entry.name)])

describe('portal sign-in', () => {
  // There is no registration endpoint: neither the page nor a link to it ships.
  it('offers no registration', () => {
    expect(existsSync(join(portal, 'register'))).toBe(false)
    expect(sources(portal).filter((file) => /support-register|support\/register|action=register/.test(readFileSync(file, 'utf8')))).toEqual([])
  })

  it('explains why a Google sign-in came back to the login page', async () => {
    ;(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true
    const { default: LoginPage } = await import('../portal/login/page')
    const host = document.body.appendChild(document.createElement('div'))
    const root = createRoot(host)

    await act(async () => root.render(<LoginPage />))

    expect(host.textContent).toContain('double authentification')
    act(() => root.unmount())
    host.remove()
  })
})
