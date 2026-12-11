'use client'

import React, { useState, useEffect, useCallback, useId, useRef } from 'react'
import { useSearchParams } from 'next/navigation'
import Link from 'next/link'
import { RichTextEditor, type RichTextEditorHandle } from '../../components/RichTextEditor/index'
import { plainTextToEditorHtml } from '../../components/RichTextEditor/plainText'
import { hasCodeBlocks, htmlToText, MessageWithCodeBlocks, CodeBlockRendererHtml } from '../../components/TicketConversation/components/CodeBlock'
import { CodeBlockInserter } from '../../components/TicketConversation/components/CodeBlockInserter'
import { useFeatures } from '../../components/TicketConversation/hooks/useFeatures'
import { computeSlaState, formatSlaRemaining } from '../shared/sla'
import { useTranslation } from '../../components/TicketConversation/hooks/useTranslation'
import { DATE_LOCALE } from '../shared/dateLocale'
import {
  beatTimer, decideSave, elapsedSeconds, haltTimer, idleTimer, loadTimer,
  postTimer, startExclusive, stopOwnTimer, syncTimer, timerOutcomeMessage, type TimerState,
} from '../shared/timer'
import { TimerOverCapConfirm } from '../shared/TimerOverCapConfirm'
import s from '../../styles/TicketDetail.module.scss'
import type { Message, ClientInfo, TimeEntry, ActivityEntry } from './types'
import { ALIASES, STATUS_STYLE } from './constants'
import { timeAgo, dateLabel } from './helpers'
import { RewriteDropdown } from './RewriteDropdown'
import { NextActionItem } from './NextActionItem'
import { attachedFiles, uploadAttachments } from '../../portal/attachmentUpload'
import { isChannelAddress } from '../../utils/channelRecipients'
import { fetchTicketMessages } from '../../components/TicketConversation/fetchTicketMessages'
import { TICKET_TAGS } from '../../utils/ticketTags'

/** `YYYY-MM-DD` of a stored date in the browser's zone, '' without one. */
const localDay = (value: unknown): string => (value ? new Date(String(value)).toLocaleDateString('en-CA') : '')

export const TicketDetailClient: React.FC = () => {
  const { t } = useTranslation()
  const searchParams = useSearchParams()
  const ticketId = searchParams.get('id')
  const { features } = useFeatures()
  const editorRef = useRef<RichTextEditorHandle>(null)
  const threadEndRef = useRef<HTMLDivElement>(null)
  const dropdownRef = useRef<HTMLDivElement>(null)
  const fileInputRef = useRef<HTMLInputElement>(null)
  // Generated ids so every control below carries the name of the text next to
  // it. useId, never a literal: this view can be mounted more than once.
  const manualTimeId = useId()
  const billingTypeId = useId()
  const flatAmountId = useId()
  const billedAmountId = useId()
  const billingDateId = useId()
  const paymentStatusId = useId()

  const [ticket, setTicket] = useState<Record<string, unknown> | null>(null)
  const [messages, setMessages] = useState<Message[]>([])
  const [client, setClient] = useState<ClientInfo | null>(null)
  const [timeEntries, setTimeEntries] = useState<TimeEntry[]>([])
  const [activityLog, setActivityLog] = useState<ActivityEntry[]>([])
  const [cannedResponses, setCannedResponses] = useState<Array<{ id: string | number; title: string; body: string }>>([])
  const [loading, setLoading] = useState(true)

  const [replyBody, setReplyBody] = useState('')
  const [replyHtml, setReplyHtml] = useState('')
  const [isInternal, setIsInternal] = useState(false)
  const [notifyClient, setNotifyClient] = useState(true)
  const [sendAsClient, setSendAsClient] = useState(false)
  const [fromAlias, setFromAlias] = useState<string>('')
  // Inline message edit
  const [editingMsgId, setEditingMsgId] = useState<string | number | null>(null)
  const [editingBody, setEditingBody] = useState('')
  const [editingHtml, setEditingHtml] = useState('')
  const [editSaving, setEditSaving] = useState(false)
  const editEditorRef = useRef<RichTextEditorHandle>(null)
  const [sending, setSending] = useState(false)

  const [showMenu, setShowMenu] = useState(false)
const [clientTyping, setClientTyping] = useState(false)
  const [aiReplying, setAiReplying] = useState(false)
  const [aiSuggestion, setAiSuggestion] = useState<string | null>(null)
  const [aiRewriting, setAiRewriting] = useState(false)
  const [sentiment, setSentiment] = useState<{ emoji: string; label: string; color: string } | null>(null)
  const [statusUpdating, setStatusUpdating] = useState(false)
  // Sidebar tabs (overview | client | activity) — persisted in localStorage
  type SidebarTab = 'overview' | 'client' | 'activity'
  const [sidebarTab, setSidebarTab] = useState<SidebarTab>(() => {
    if (typeof window === 'undefined') return 'overview'
    const v = localStorage.getItem('support_sidebar_tab')
    return v === 'client' || v === 'activity' ? v : 'overview'
  })
  useEffect(() => {
    if (typeof window === 'undefined') return
    localStorage.setItem('support_sidebar_tab', sidebarTab)
  }, [sidebarTab])
  // Previous tickets of the same client (loaded only for the "client" tab)
  const [previousTickets, setPreviousTickets] = useState<Array<{ id: number; subject?: string; status?: string; createdAt: string }>>([])
  // Client Intelligence
  const [clientSummary, setClientSummary] = useState<{ id?: string | number; summary: string; recurringTopics?: { topic: string; count: number }[]; keyFacts?: string[]; nextActions?: Array<{ id?: string; label: string; priority?: 'now' | 'today' | 'this-week'; done?: boolean }> } | null>(null)
  const [summaryLoading, setSummaryLoading] = useState(false)
  // Timer: start timestamp + accumulated ms (views/shared/timer.ts). `timerTick`
  // only forces a re-render; the displayed duration is always derived from the clock.
  const [timer, setTimer] = useState<TimerState>(idleTimer)
  const [, setTimerTick] = useState(0)
  const [timerPending, setTimerPending] = useState<number | null>(null)
  const [timerError, setTimerError] = useState('')
  // The ref blocks a second click before React has re-rendered the disabled buttons.
  const [timerSending, setTimerSending] = useState(false)
  const timerSendingRef = useRef(false)
  const timerStateRef = useRef<TimerState>(timer)
  timerStateRef.current = timer
  const timerRunning = timer.running
  const timerSeconds = elapsedSeconds(timer, Date.now())
  const timerRef = useRef<ReturnType<typeof setInterval> | null>(null)

  // Presence / collision detection
  const [otherViewers, setOtherViewers] = useState<Array<{ name: string; email: string }>>([])

  // Macros
  const [macros, setMacros] = useState<Array<{ id: number; name: string }>>([])
  const [applyingMacro, setApplyingMacro] = useState(false)

  // #2 — Undo toast state
  const [undoToast, setUndoToast] = useState<{ msgId: string | number; timer: ReturnType<typeof setTimeout> } | null>(null)

  // #2 — Split modal state
  const [splitModal, setSplitModal] = useState<{ messageId: string | number; preview: string } | null>(null)
  const [splitSubject, setSplitSubject] = useState('')

  // #5 — File upload state
  const [pendingFiles, setPendingFiles] = useState<File[]>([])
  const [composerDragOver, setComposerDragOver] = useState(false)

  // #6 — Tags state
  const [tags, setTags] = useState<string[]>([])
  const [addingTag, setAddingTag] = useState(false)
  const [tagError, setTagError] = useState(false)
  const [billingDateError, setBillingDateError] = useState(false)

  // ─── DATA FETCHING ───
  const fetchAll = useCallback(async () => {
    if (!ticketId) return
    try {
      const [mr, tr, ter, ar, cr] = await Promise.all([
        fetchTicketMessages(ticketId),
        fetch(`/api/tickets/${ticketId}?depth=1`, { credentials: 'include' }),
        fetch(`/api/time-entries?where[ticket][equals]=${ticketId}&sort=-date&limit=50&depth=0`, { credentials: 'include' }),
        fetch(`/api/ticket-activity-log?where[ticket][equals]=${ticketId}&sort=-createdAt&limit=30&depth=0`, { credentials: 'include' }),
        fetch('/api/canned-responses?sort=sortOrder&limit=50&depth=0', { credentials: 'include' }),
      ])
      if (mr.ok) { const d = await mr.json(); setMessages(d.docs || []) }
      if (tr.ok) {
        const d = await tr.json()
        setTicket(d)
        if (d.client && typeof d.client === 'object') setClient(d.client)
        // #6 — Sync tags
        if (Array.isArray(d.tags)) setTags(d.tags.map((t: { tag?: string } | string) => typeof t === 'object' ? (t.tag || '') : t).filter(Boolean))
      }
      if (ter.ok) { const d = await ter.json(); setTimeEntries(d.docs || []) }
      if (ar.ok) { const d = await ar.json(); setActivityLog(d.docs || []) }
      if (cr.ok) { const d = await cr.json(); setCannedResponses(d.docs || []) }
    } catch { /* silent */ }
    setLoading(false)
  }, [ticketId])

  // Circuit breaker: stop polling after consecutive failures
  const failCountRef = useRef({ messages: 0, typing: 0, presence: 0 })
  const MAX_FAILS = 3

  useEffect(() => { fetchAll() }, [fetchAll])
  // Fetch client summary when ticket loads
  useEffect(() => {
    if (!ticket) return
    const clientId = typeof ticket.client === 'object' ? (ticket.client as any)?.id : ticket.client
    if (!clientId) return
    setSummaryLoading(true)
    fetch(`/api/support/client-intelligence?clientId=${clientId}`, { credentials: 'include' })
      .then((r) => r.ok ? r.json() : null)
      .then((d) => { if (d) setClientSummary(d) })
      .catch(() => {})
      .finally(() => setSummaryLoading(false))
  }, [ticket?.id]) // eslint-disable-line react-hooks/exhaustive-deps
  // Fetch previous tickets of the same client when "Client" tab is active
  useEffect(() => {
    if (sidebarTab !== 'client' || !ticket || !ticketId) return
    const clientId = typeof ticket.client === 'object' ? (ticket.client as { id?: number })?.id : ticket.client
    if (!clientId) return
    let aborted = false
    fetch(
      `/api/tickets?where[client][equals]=${clientId}&where[id][not_equals]=${ticketId}&limit=5&sort=-createdAt&depth=0`,
      { credentials: 'include' },
    )
      .then((r) => (r.ok ? r.json() : null))
      .then((d) => { if (!aborted && d?.docs) setPreviousTickets(d.docs) })
      .catch(() => {})
    return () => { aborted = true }
  }, [sidebarTab, ticket?.id, ticketId]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { // Poll 10s
    if (!ticketId || loading) return
    const iv = setInterval(async () => {
      if (failCountRef.current.messages >= MAX_FAILS) return
      try {
        const [mr, tr] = await Promise.all([
          fetchTicketMessages(ticketId),
          fetch(`/api/tickets/${ticketId}?depth=0`, { credentials: 'include' }),
        ])
        if (mr.ok && tr.ok) {
          failCountRef.current.messages = 0
          const d = await mr.json(); setMessages(d.docs || [])
          const td = await tr.json(); setTicket((p) => p ? { ...p, ...td } : td)
        } else { failCountRef.current.messages++ }
      } catch { failCountRef.current.messages++ }
    }, 10000)
    return () => clearInterval(iv)
  }, [ticketId, loading])
  useEffect(() => { // Mark read
    if (!ticketId) return
    fetch('/api/support/mark-read', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ ticketId }) }).catch(() => {})
  }, [ticketId, messages.length])
  useEffect(() => { // Typing
    if (!ticketId) return
    const iv = setInterval(async () => {
      if (failCountRef.current.typing >= MAX_FAILS) return
      try {
        const r = await fetch(`/api/support/typing?ticketId=${ticketId}`, { credentials: 'include' })
        if (r.ok) { failCountRef.current.typing = 0; const d = await r.json(); setClientTyping(d.typing) }
        else { failCountRef.current.typing++ }
      } catch { failCountRef.current.typing++ }
    }, 3000)
    return () => clearInterval(iv)
  }, [ticketId])
  useEffect(() => { // Sentiment
    if (!features.ai || messages.length === 0) return
    // Use last 3 client messages for better context (not just the last one)
    const clientMsgs = messages.filter((m) => m.authorType === 'client' || m.authorType === 'email').slice(-3)
    if (clientMsgs.length === 0) return
    const contextText = clientMsgs.map((m) => m.body).join('\n---\n').slice(0, 1000)
    fetch('/api/support/ai', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ action: 'sentiment', text: contextText }) })
      .then((r) => r.json()).then((d) => {
        const raw = (d.sentiment || '').toLowerCase().replace(/[^a-zéèêàùûîôëüöç]/g, '')
        const map: Record<string, { emoji: string; label: string; color: string }> = {
          'frustré': { emoji: '😤', label: 'Frustré', color: '#dc2626' }, 'frustre': { emoji: '😤', label: 'Frustré', color: '#dc2626' },
          'mécontent': { emoji: '😠', label: 'Mécontent', color: '#ea580c' }, 'mecontent': { emoji: '😠', label: 'Mécontent', color: '#ea580c' },
          'urgent': { emoji: '🔥', label: 'Urgent', color: '#dc2626' }, 'neutre': { emoji: '😐', label: 'Neutre', color: '#6b7280' }, 'satisfait': { emoji: '😊', label: 'Satisfait', color: '#16a34a' },
        }
        const m = Object.keys(map).find((k) => raw.includes(k))
        setSentiment(m ? map[m] : { emoji: '😐', label: 'Neutre', color: '#6b7280' })
      }).catch(() => {})
  }, [messages.length, features.ai]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => { threadEndRef.current?.scrollIntoView({ behavior: 'smooth' }) }, [messages.length])
  const stopTimerInterval = useCallback(() => {
    if (timerRef.current) { clearInterval(timerRef.current); timerRef.current = null }
  }, [])
  const pauseCurrentTimer = useCallback(() => {
    stopTimerInterval()
    if (!ticketId) return
    const stopped = stopOwnTimer(localStorage, ticketId, timerStateRef.current, Date.now())
    timerStateRef.current = stopped
    setTimer(stopped)
  }, [ticketId, stopTimerInterval])
  const startCurrentTimer = () => {
    if (!ticketId || timerStateRef.current.running) return
    setTimerError('')
    // The duration waiting for confirmation is about to change.
    setTimerPending(null)
    // Resume from the stored total: another tab may have added to it or recorded it.
    const started = startExclusive(localStorage, ticketId, haltTimer(localStorage, ticketId, Date.now()), Date.now())
    timerStateRef.current = started
    setTimer(started)
    stopTimerInterval()
    timerRef.current = setInterval(() => {
      const beat = beatTimer(localStorage, ticketId, timerStateRef.current, Date.now())
      // Replaced by another ticket or another tab: show what is stored.
      if (!beat) { pauseCurrentTimer(); return }
      timerStateRef.current = beat
      setTimer(beat)
      setTimerTick((n) => n + 1)
    }, 1000)
  }
  // Restore the saved timer of this ticket (frozen if the page was left with it running).
  useEffect(() => {
    if (!ticketId) return
    const restored = loadTimer(localStorage, ticketId)
    timerStateRef.current = restored
    setTimer(restored)
    setTimerPending(null)
    const pauseOnLeave = () => {
      if (timerStateRef.current.running) stopOwnTimer(localStorage, ticketId, timerStateRef.current, Date.now())
    }
    // Closing or reloading the tab does not run the cleanup below.
    window.addEventListener('pagehide', pauseOnLeave)
    return () => {
      window.removeEventListener('pagehide', pauseOnLeave)
      stopTimerInterval()
      // Leaving the page or switching ticket pauses the timer, it never keeps counting.
      pauseOnLeave()
    }
  }, [ticketId, stopTimerInterval])

  // ─── PRESENCE / COLLISION DETECTION ───
  useEffect(() => {
    if (!ticketId) return
    const join = () => fetch('/api/support/presence', {
      method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
      body: JSON.stringify({ ticketId: Number(ticketId), action: 'join' }),
    }).catch(() => {})
    join()
    const heartbeat = setInterval(join, 20_000)
    return () => {
      clearInterval(heartbeat)
      fetch('/api/support/presence', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
        body: JSON.stringify({ ticketId: Number(ticketId), action: 'leave' }),
      }).catch(() => {})
    }
  }, [ticketId])

  useEffect(() => {
    if (!ticketId) return
    const poll = setInterval(async () => {
      if (failCountRef.current.presence >= MAX_FAILS) return
      try {
        const r = await fetch(`/api/support/presence?ticketId=${ticketId}`, { credentials: 'include' })
        if (r.ok) { failCountRef.current.presence = 0; const d = await r.json(); setOtherViewers(d.viewers || []) }
        else { failCountRef.current.presence++ }
      } catch { failCountRef.current.presence++ }
    }, 5_000)
    return () => clearInterval(poll)
  }, [ticketId])

  // ─── FETCH MACROS ───
  useEffect(() => {
    fetch('/api/macros?where[isActive][equals]=true&depth=0&limit=50', { credentials: 'include' })
      .then((r) => r.ok ? r.json() : null)
      .then((d) => { if (d?.docs) setMacros(d.docs.map((m: { id: number; name: string }) => ({ id: m.id, name: m.name }))) })
      .catch(() => {})
  }, [])

  // #12 — Close dropdown on outside click
  useEffect(() => {
    if (!showMenu) return
    const handler = (e: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(e.target as Node)) {
        setShowMenu(false)
      }
    }
    document.addEventListener('mousedown', handler)
    return () => document.removeEventListener('mousedown', handler)
  }, [showMenu])

  // #3 — Keyboard shortcuts
  useEffect(() => {
    const handler = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey
      // Cmd/Ctrl+Enter -> send
      if (mod && e.key === 'Enter') {
        e.preventDefault()
        const sendBtn = document.querySelector('[data-action="send-reply"]') as HTMLButtonElement | null
        if (sendBtn && !sendBtn.disabled) sendBtn.click()
      }
      // Cmd/Ctrl+Shift+N -> toggle internal
      if (mod && e.shiftKey && e.key.toLowerCase() === 'n') {
        e.preventDefault()
        setIsInternal((prev) => !prev)
      }
      // Escape -> close dropdown / split modal
      if (e.key === 'Escape') {
        setShowMenu(false)
        setSplitModal(null)
      }
    }
    document.addEventListener('keydown', handler)
    return () => document.removeEventListener('keydown', handler)
  }, [])

  // ─── HANDLERS ───
  const handleSend = async () => {
    if ((!replyBody.trim() && !replyHtml.trim()) || !ticketId) return
    setSending(true)
    try {
      // #5 — Upload pending files first
      let attachments
      try {
        attachments = await uploadAttachments(pendingFiles)
      } catch (err) {
        // Keep the draft: nothing leaves without its files.
        alert(err instanceof Error ? err.message : String(err))
        return
      }
      const finalBody = replyBody.trim() || '[Contenu enrichi]'
      const finalHtml = replyHtml || undefined

      const res = await fetch('/api/ticket-messages', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
        body: JSON.stringify({
          ticket: Number(ticketId),
          body: finalBody,
          ...(finalHtml ? { bodyHtml: finalHtml } : {}),
          ...(attachments.length > 0 ? { attachments } : {}),
          authorType: sendAsClient ? 'client' : 'admin',
          ...(sendAsClient && client ? { authorClient: client.id } : {}),
          ...(fromAlias && !sendAsClient ? { fromAlias } : {}),
          isInternal: sendAsClient ? false : isInternal,
          skipNotification: sendAsClient || isInternal || !notifyClient,
        }) })
      if (res.ok) { setReplyBody(''); setReplyHtml(''); setIsInternal(false); setSendAsClient(false); setFromAlias(''); setPendingFiles([]); editorRef.current?.clear(); fetchAll() }
    } catch {} finally { setSending(false) }
  }

  const handleStatusChange = async (v: string) => {
    if (!ticketId) return; setStatusUpdating(true)
    try { await fetch(`/api/tickets/${ticketId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ status: v }) }); fetchAll() } catch {} finally { setStatusUpdating(false) }
  }

  // #1 — Inline field patch
  const handleFieldPatch = async (field: string, value: string) => {
    if (!ticketId) return
    try {
      await fetch(`/api/tickets/${ticketId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ [field]: value }) })
      fetchAll()
    } catch { /* silent */ }
  }

  // #2 — Delete with undo toast
  const handleDeleteMessage = (msgId: string | number) => {
    if (undoToast) clearTimeout(undoToast.timer)
    const timer = setTimeout(() => {
      fetch(`/api/ticket-messages/${msgId}`, { method: 'DELETE', credentials: 'include' }).then(() => fetchAll())
      setUndoToast(null)
    }, 5000)
    setUndoToast({ msgId, timer })
  }

  const handleUndoDelete = () => {
    if (undoToast) {
      clearTimeout(undoToast.timer)
      setUndoToast(null)
    }
  }

  // Inline edit message (body only, clears bodyHtml so the edit shows as plain text)
  const startEditMessage = (msg: Message) => {
    setEditingMsgId(msg.id)
    setEditingBody(msg.body || '')
    // Prefer existing bodyHtml for WYSIWYG edit, fallback to body with <br/> conversion
    setEditingHtml(msg.bodyHtml || plainTextToEditorHtml(msg.body || ''))
  }

  const cancelEditMessage = () => {
    setEditingMsgId(null)
    setEditingBody('')
    setEditingHtml('')
  }

  const saveEditMessage = async () => {
    if (editingMsgId === null) return
    setEditSaving(true)
    try {
      const res = await fetch(`/api/ticket-messages/${editingMsgId}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({ body: editingBody, bodyHtml: editingHtml || null, skipNotification: true }),
      })
      if (res.ok) {
        setEditingMsgId(null)
        setEditingBody('')
        setEditingHtml('')
        fetchAll()
      }
    } catch { /* silent */ } finally {
      setEditSaving(false)
    }
  }

  // #2 — Split ticket with modal
  const handleSplitConfirm = async () => {
    if (!splitModal || !splitSubject.trim()) return
    try {
      const r = await fetch('/api/support/split-ticket', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ messageId: splitModal.messageId, subject: splitSubject }) })
      const d = await r.json()
      if (d.ticketNumber) { fetchAll() }
    } catch { /* silent */ }
    setSplitModal(null)
    setSplitSubject('')
  }

  const handleAiSuggest = async () => {
    if (messages.length === 0) return
    setAiReplying(true)
    try {
      const r = await fetch('/api/support/ai', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        credentials: 'include',
        body: JSON.stringify({
          action: 'suggest_reply',
          messages: messages.slice(-10).map((m) => ({ authorType: m.authorType, body: m.body })),
          clientName: `${client?.firstName || ''} ${client?.lastName || ''}`.trim(),
          clientCompany: client?.company,
        }),
      })
      if (r.ok) {
        const d = await r.json()
        // Show the suggestion in a preview banner instead of inserting directly into the editor
        if (d.reply) setAiSuggestion(d.reply)
      }
    } catch {
      /* silent */
    } finally {
      setAiReplying(false)
    }
  }

  const handleAiSuggestionInsert = () => {
    if (!aiSuggestion) return
    setReplyBody(aiSuggestion)
    setReplyHtml(plainTextToEditorHtml(aiSuggestion))
    editorRef.current?.setContent(plainTextToEditorHtml(aiSuggestion))
    setAiSuggestion(null)
  }

  const handleAiRewrite = async (style: string = 'auto') => {
    if (!replyBody.trim()) return; setAiRewriting(true)
    try {
      const r = await fetch('/api/support/ai', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ action: 'rewrite', text: replyBody, style }) })
      if (r.ok) { const d = await r.json(); if (d.rewritten) { setReplyBody(d.rewritten); setReplyHtml(plainTextToEditorHtml(d.rewritten)); editorRef.current?.setContent(plainTextToEditorHtml(d.rewritten)) } }
    } catch {} finally { setAiRewriting(false) }
  }

  const submitTimerEntry = async (minutes: number, confirmed: boolean) => {
    if (!ticketId || timerSendingRef.current) return
    timerSendingRef.current = true
    setTimerSending(true)
    setTimerError('')
    // postTimer never throws, so the guard is always released.
    const outcome = await postTimer(localStorage, fetch, timerStateRef.current, { ticketId, minutes, description: 'Timer', now: new Date(), confirmed })
    timerSendingRef.current = false
    setTimerSending(false)
    if (outcome !== 'sent') setTimerError(timerOutcomeMessage(outcome))
    if (outcome === 'sent' || outcome === 'changed') {
      const next = syncTimer(localStorage, ticketId, timerStateRef.current)
      if (!next.running) stopTimerInterval()
      timerStateRef.current = next
      setTimer(next)
      setTimerPending(null)
      fetchAll()
    }
  }
  const handleTimerSave = async () => {
    const decision = decideSave(elapsedSeconds(timerStateRef.current, Date.now()))
    if (decision.kind === 'none') return
    if (decision.kind === 'confirm') { setTimerPending(decision.minutes); return }
    await submitTimerEntry(decision.minutes, false)
  }

  const handleApplyMacro = async (macroId: number) => {
    if (!ticketId || applyingMacro) return
    setApplyingMacro(true)
    try {
      const r = await fetch('/api/support/apply-macro', {
        method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include',
        body: JSON.stringify({ macroId, ticketId: Number(ticketId) }),
      })
      if (r.ok) { fetchAll() }
    } catch { /* silent */ } finally { setApplyingMacro(false) }
  }

// #5 — File handling
  const handleFileSelect = (files: FileList | null) => {
    if (!files) return
    setPendingFiles((prev) => [...prev, ...Array.from(files)])
  }

  const handleFileDrop = (e: React.DragEvent) => {
    e.preventDefault()
    setComposerDragOver(false)
    handleFileSelect(e.dataTransfer.files)
  }

  // #6 — Tags
  const saveTags = async (next: string[]) => {
    if (!ticketId) return
    const previous = tags
    setTags(next)
    setTagError(false)
    const res = await fetch(`/api/tickets/${ticketId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ tags: next }) }).catch(() => null)
    // Show what is stored, not what was asked for.
    if (!res?.ok) { setTags(previous); setTagError(true) }
  }

  const handleRemoveTag = (tag: string) => saveTags(tags.filter((t) => t !== tag))

  const handleAddTag = (tag: string) => {
    setAddingTag(false)
    if (tag && !tags.includes(tag)) saveTags([...tags, tag])
  }

  // ─── RENDER ───
  if (!ticketId) return <div style={{ padding: 60, textAlign: 'center', color: '#94a3b8', fontSize: 14 }}>{t('detail.selectTicket')}</div>
  if (loading) return <div style={{ padding: 60, textAlign: 'center', color: '#94a3b8', fontSize: 14 }}>{t('common.loading')}</div>
  if (!ticket) return <div style={{ padding: 60, textAlign: 'center', color: '#94a3b8', fontSize: 14 }}>{t('detail.notFound')}</div>

  const st = STATUS_STYLE[(ticket.status as string) || 'open'] || STATUS_STYLE.open
  const totalMin = timeEntries.reduce((a, e) => a + (e.duration || 0), 0)
  const initials = client ? `${(client.firstName?.[0] || '').toUpperCase()}${(client.lastName?.[0] || '').toUpperCase()}` : '?'

  return (
    <div className={s.page}>
      {/* TOP BAR — detail__header maquette : back-btn + (id+meta + title) + quick-actions */}
      <div className={s.topBar}>
        <Link href="/admin/support/inbox" className={s.backLink} aria-label={t('detail.backToInbox')}>&larr;</Link>
        <div className={s.ticketMeta}>
          {/* detail__id : ticketNumber · category · source email */}
          <span className={s.ticketNumber}>
            <span>{ticket.ticketNumber as string}</span>
            {ticket.category ? (
              <>
                <span className={s.ticketNumberSep}>·</span>
                <span className={s.ticketNumberCat}>{ticket.category as string}</span>
              </>
            ) : null}
            <span className={s.ticketNumberSep}>·</span>
            <span className={s.ticketNumberSource} aria-label={t('detail.source')}>
              <svg width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden><rect x="3" y="5" width="18" height="14" rx="2" /><path d="m3 7 9 6 9-6" /></svg>
              {(ticket.source as string) === 'email' ? 'Email' : (ticket.source as string) || t('ticket.source.portal')}
            </span>
          </span>
          <h1 className={s.ticketSubject}>{ticket.subject as string}</h1>
        </div>
        <div className={s.topBarRight}>
          <select className={s.statusChip} style={{ background: st.bg, color: st.color }} value={(ticket.status as string) || 'open'} onChange={(e) => handleStatusChange(e.target.value)} disabled={statusUpdating} aria-label={t('ticket.status.label')}>
            <option value="open">{t('detail.statusOpen')}</option>
            <option value="waiting_client">{t('detail.statusWaiting')}</option>
            <option value="resolved">{t('detail.statusResolved')}</option>
          </select>
          {sentiment && features.ai && (
            <span className={s.sentimentBadge} style={{ background: `${sentiment.color}12`, color: sentiment.color }}>
              {sentiment.emoji} {sentiment.label}
            </span>
          )}
          <div className={s.dropdown} ref={dropdownRef}>
            <button className={s.moreBtn} onClick={() => setShowMenu(!showMenu)} aria-label="Plus d&apos;options">&middot;&middot;&middot;</button>
            {showMenu && (
              <div className={s.dropdownMenu}>
                <button className={s.dropdownItem} onClick={() => { navigator.clipboard.writeText(window.location.href); setShowMenu(false) }}>{t('detail.copyLink')}</button>
                <Link href={`/admin/collections/tickets/${ticketId}`} className={s.dropdownItem} onClick={() => setShowMenu(false)}>{t('detail.payloadView')}</Link>
                <a href={`/support/tickets/${ticketId}`} target="_blank" rel="noopener noreferrer" className={s.dropdownItem} onClick={() => setShowMenu(false)}>{t('detail.clientView')}</a>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* SLA BREACH BANNER */}
      {(() => {
        const slaInfo = computeSlaState({
          slaFirstResponseDue: ticket.slaFirstResponseDue as string | null,
          slaFirstResponseBreached: ticket.slaFirstResponseBreached as boolean | null,
          slaResolutionDue: ticket.slaResolutionDue as string | null,
          slaResolutionBreached: ticket.slaResolutionBreached as boolean | null,
          firstResponseAt: ticket.firstResponseAt as string | null,
        })
        if (slaInfo.state !== 'breach') return null
        const duration = formatSlaRemaining(slaInfo.remainingMs).replace(/^−/, '')
        const target = slaInfo.due ? new Date(slaInfo.due).toLocaleString(DATE_LOCALE, { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' }) : ''
        return (
          <div className={s.slaBanner} role="alert">
            <span className={s.slaBannerIcon} aria-hidden>
              <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round"><path d="M12 9v4M12 17h.01" /><path d="M10.3 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z" /></svg>
            </span>
            <div className={s.slaBannerBody}>
              <strong>{t('inbox.slaBanner.breached')}</strong>
              <span className={s.slaBannerSep}>—</span>
              <span>{t('inbox.slaBanner.responseAwaitedFor', { duration })}</span>
              {target && <span className={s.slaBannerTarget}>· {t('inbox.slaBanner.target', { target })}</span>}
            </div>
            <button
              type="button"
              className={s.slaBannerCta}
              onClick={() => handleStatusChange('escalated' as any)}
              aria-label={t('inbox.slaBanner.escalate')}
            >
              ↑ {t('inbox.slaBanner.escalate')}
            </button>
          </div>
        )
      })()}

      {/* PRESENCE BANNER */}
      {otherViewers.length > 0 && (
        <div style={{
          display: 'flex', alignItems: 'center', gap: 8,
          padding: '8px 14px', marginBottom: 12, borderRadius: 8,
          background: '#fef3c7', border: '1px solid #fde68a',
          fontSize: 13, fontWeight: 500, color: '#92400e',
        }}>
          <svg width="16" height="16" viewBox="0 0 16 16" fill="none" style={{ flexShrink: 0 }}><path d="M9 1L3 9h4l-1 6 6-8H8l1-6z" fill="#92400e"/></svg>
          {otherViewers.length === 1 ? t('detail.viewingAlso', { names: otherViewers.map((v) => v.name).join(', ') }) : t('detail.viewingAlsoPlural', { names: otherViewers.map((v) => v.name).join(', ') })}
        </div>
      )}

      {/* LAYOUT */}
      <div className={s.layout}>
        {/* LEFT: Conversation */}
        <div className={s.conversationCol}>
          <div className={s.thread}>
            {messages.map((msg, idx) => {
              const prev = idx > 0 ? messages[idx - 1] : null
              const showDate = msg.createdAt && (!prev?.createdAt || new Date(msg.createdAt).toDateString() !== new Date(prev.createdAt).toDateString())
              const isAdmin = msg.authorType === 'admin'
              // #2 — Hide message visually if pending delete
              const isPendingDelete = undoToast?.msgId === msg.id

              return (
                <React.Fragment key={msg.id}>
                  {showDate && <div className={s.dateSeparator}><span className={s.dateSeparatorText}>{dateLabel(msg.createdAt)}</span></div>}
                  <div className={`${s.message} ${isAdmin ? s.messageAdmin : s.messageClient} ${msg.isInternal ? s.messageInternal : ''}`} style={isPendingDelete ? { opacity: 0.3, pointerEvents: 'none' } : undefined}>
                    {/* #10 — Client avatar purple */}
                    <div
                      className={s.avatar}
                      style={{
                        backgroundColor: isAdmin
                          ? 'var(--theme-info-500, #2a6bd8)'
                          : msg.authorType === 'email'
                            ? 'var(--theme-warning-500, #c97a0a)'
                            : 'var(--theme-accent-500, #6b46e8)',
                      }}
                    >
                      {isAdmin ? 'CW' : initials}
                    </div>
                    <div className={s.messageContent}>
                      <div className={s.messageHeader}>
                        <span className={s.messageAuthor}>{msg.fromAlias || (isAdmin ? 'Support' : msg.authorType === 'email' ? 'Email' : client?.firstName || 'Client')}</span>
                        <span className={s.messageTime}>{timeAgo(msg.createdAt)}</span>
                        {msg.isInternal && <span className={s.badge} style={{ background: '#fef3c7', color: '#92400e' }}>{t('detail.badgeInternal')}</span>}
                        {msg.isSolution && <span className={s.badge} style={{ background: '#dcfce7', color: '#166534' }}>{t('detail.badgeSolution')}</span>}
                        <span className={s.messageMeta}>
                          {isAdmin && !msg.isInternal && (() => {
                            const ext = msg as unknown as { emailOpenedAt?: string; emailSentAt?: string; emailSentTo?: string }
                            if (isChannelAddress(ext.emailSentTo || client?.email)) {
                              return <span style={{ color: '#b45309', cursor: 'help' }} title={t('detail.notSentTitle')}>{t('detail.notSent')}</span>
                            }
                            if (ext.emailOpenedAt) {
                              const d = new Date(ext.emailOpenedAt).toLocaleString(DATE_LOCALE, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
                              return <span style={{ color: '#16a34a', cursor: 'help' }} title={`Ouvert le ${d}`}>✓✓ Lu {d}</span>
                            }
                            if (ext.emailSentAt) {
                              const d = new Date(ext.emailSentAt).toLocaleString(DATE_LOCALE, { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
                              return <span style={{ color: '#2563eb', cursor: 'help' }} title={`Envoyé le ${d}`}>✓ Envoyé {d}</span>
                            }
                            return <span style={{ color: '#94a3b8' }}>✓</span>
                          })()}
                        </span>
                      </div>
                      {editingMsgId === msg.id ? (
                        <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                          <RichTextEditor
                            ref={editEditorRef}
                            initialValue={editingHtml}
                            onChange={(html, text) => { setEditingHtml(html); setEditingBody(text) }}
                            placeholder={t('detail.editPlaceholder')}
                            minHeight={120}
                            onFileUpload={async (file) => {
                              try {
                                const formData = new FormData()
                                formData.append('file', file)
                                formData.append('_payload', JSON.stringify({ alt: file.name }))
                                const ur = await fetch('/api/media', { method: 'POST', credentials: 'include', body: formData })
                                if (!ur.ok) return null
                                const ud = await ur.json()
                                return ud.doc?.url || null
                              } catch { return null }
                            }}
                          />
                          <div style={{ display: 'flex', gap: 6, justifyContent: 'flex-end' }}>
                            <button onClick={cancelEditMessage} disabled={editSaving} style={{ padding: '5px 12px', fontSize: 12, borderRadius: 5, border: '1px solid var(--theme-elevation-200)', background: 'var(--theme-elevation-0)', color: 'var(--theme-text)', cursor: 'pointer' }}>{t('common.cancel')}</button>
                            <button onClick={saveEditMessage} disabled={editSaving || !editingBody.trim()} style={{ padding: '5px 12px', fontSize: 12, fontWeight: 600, borderRadius: 5, border: 'none', background: '#2563eb', color: '#fff', cursor: editSaving ? 'wait' : 'pointer', opacity: editSaving ? 0.6 : 1 }}>{editSaving ? t('detail.editSaving') : t('detail.editSave')}</button>
                          </div>
                        </div>
                      ) : (msg as unknown as { deletedAt?: string }).deletedAt ? (
                        <div className={s.messageBody} style={{ color: '#94a3b8', fontStyle: 'italic' }}>{t('detail.messageDeleted')}</div>
                      ) : msg.bodyHtml && hasCodeBlocks(htmlToText(msg.bodyHtml)) ? (
                        <CodeBlockRendererHtml html={msg.bodyHtml} />
                      ) : msg.bodyHtml ? (
                        <div className={`${s.messageBody} ${s.rteDisplay}`} dangerouslySetInnerHTML={{ __html: msg.bodyHtml }} />
                      ) : hasCodeBlocks(msg.body) ? (
                        <MessageWithCodeBlocks text={msg.body} style={{ fontSize: '13px', lineHeight: 1.5 }} />
                      ) : (
                        <div className={s.messageBody}>{msg.body}</div>
                      )}
                      {Array.isArray(msg.attachments) && msg.attachments.length > 0 && (
                        <div className={s.attachments}>
                          {attachedFiles(msg.attachments).map((file, i) => {
                            return (file.mimeType || '').startsWith('image/')
                              ? <a key={i} href={file.url || '#'} target="_blank" rel="noopener noreferrer"><img src={file.url || ''} alt={file.filename || t('detail.file')} className={s.attachmentImg} /></a>
                              : <a key={i} href={file.url || '#'} target="_blank" rel="noopener noreferrer" className={s.attachmentFile}>PJ {file.filename || 'Fichier'}</a>
                          })}
                        </div>
                      )}
                    </div>
                    {/* Hover actions — icon buttons with aria-labels (#7) */}
                    {editingMsgId !== msg.id && !(msg as unknown as { deletedAt?: string }).deletedAt && (
                      <div className={s.messageActions}>
                        <button className={s.actionIcon} title={t('detail.editMessage')} aria-label={t('detail.editMessageLabel')} onClick={() => startEditMessage(msg)} style={{ fontSize: 11, width: 'auto', padding: '4px 8px' }}>{t('detail.editMessage')}</button>
                        {/* #2 — Undo toast instead of confirm() */}
                        <button className={`${s.actionIcon} ${s.danger}`} title={t('actions.deleteMessage')} aria-label={t('actions.deleteMessage')} onClick={() => handleDeleteMessage(msg.id)} style={{ fontSize: 11, width: 'auto', padding: '4px 8px' }}>{t('actions.deleteMessage')}</button>
                        {/* #2 — Split modal instead of prompt() */}
                        {features.splitTicket && !msg.isInternal && <button className={s.actionIcon} title={t('actions.extractMessage')} aria-label={t('actions.extractToNewTicket')} onClick={() => { setSplitModal({ messageId: msg.id, preview: msg.body.slice(0, 200) }); setSplitSubject(`Split: ${ticket.subject}`) }} style={{ fontSize: 11, width: 'auto', padding: '4px 8px' }}>{t('actions.extractMessage')}</button>}
                        {isAdmin && !msg.isInternal && !isChannelAddress(client?.email) && <button className={s.actionIcon} title={t('actions.resendEmail')} aria-label={t('actions.resendEmail')} onClick={() => fetch('/api/support/resend-notification', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ messageId: msg.id }) })} style={{ fontSize: 11, width: 'auto', padding: '4px 8px' }}>{t('actions.resendEmail')}</button>}
                      </div>
                    )}
                  </div>
                </React.Fragment>
              )
            })}
            <div ref={threadEndRef} />
          </div>

          {clientTyping && (
            <div className={s.typing}>
              <span className={s.typingDots}><span /><span /><span /></span>
              {t('detail.typing', { name: client?.firstName || 'Client' })}
            </div>
          )}

          {/* AI suggestion preview banner — appears above composer, preserves user's draft */}
          {aiSuggestion && (
            <div className={s.aiSuggestionPreview} role="region" aria-label={t('composer.aiSuggestion.label')}>
              <div className={s.aiSuggestionPreviewHeader}>
                <span className={s.aiSuggestionIcon} aria-hidden>✨</span>
                <span className={s.aiSuggestionLabel}>{t('composer.aiSuggestion.label')}</span>
                <button
                  type="button"
                  className={s.aiSuggestionDismiss}
                  onClick={() => setAiSuggestion(null)}
                  aria-label={t('composer.aiSuggestion.ignore')}
                >×</button>
              </div>
              <div className={s.aiSuggestionBody}>{aiSuggestion}</div>
              <div className={s.aiSuggestionActions}>
                <button type="button" className={s.aiSuggestionIgnore} onClick={() => setAiSuggestion(null)}>
                  {t('composer.aiSuggestion.ignore')}
                </button>
                <button type="button" className={s.aiSuggestionInsert} onClick={handleAiSuggestionInsert}>
                  {t('composer.aiSuggestion.insert')}
                </button>
              </div>
            </div>
          )}

          {/* COMPOSER */}
          <div
            className={`${s.composer} ${isInternal ? s.composerInternal : ''} ${composerDragOver ? s.composerDragOver : ''}`}
            onDragOver={(e) => { e.preventDefault(); setComposerDragOver(true) }}
            onDragLeave={() => setComposerDragOver(false)}
            onDrop={handleFileDrop}
          >
            <div className={s.composerToolbar}>
              {features.ai && (
                <>
                  <button
                    className={`${s.toolbarBtn} ${s.toolbarBtnAi}`}
                    data-tooltip={t('detail.iaSuggestion')}
                    aria-label={t('detail.iaSuggestion')}
                    onClick={handleAiSuggest}
                    disabled={aiReplying || messages.length === 0}
                  >
                    {aiReplying ? `⏳ ${t('composer.aiSuggestion.loading')}` : `✨ ${t('detail.iaSuggestion')}`}
                  </button>
                  <RewriteDropdown disabled={aiRewriting || !replyBody.trim()} loading={aiRewriting} onSelect={(style) => handleAiRewrite(style)} toolbarBtnClass={s.toolbarBtn} />
                </>
              )}
              <CodeBlockInserter
                className={s.toolbarBtn}
                onInsert={(block) => {
                  const nb = replyBody ? replyBody + block : block
                  setReplyBody(nb)
                  setReplyHtml(plainTextToEditorHtml(nb))
                  editorRef.current?.setContent(plainTextToEditorHtml(nb))
                }}
              />
              {/* #5 — File upload button */}
              <button className={s.toolbarBtn} data-tooltip={t('detail.file')} aria-label={t('detail.file')} onClick={() => fileInputRef.current?.click()} style={{ fontSize: 11, fontWeight: 700, padding: '4px 10px', width: 'auto' }}>📎 {t('detail.file')}</button>
              <input ref={fileInputRef} type="file" multiple aria-label={t('detail.file')} className={s.hiddenFileInput} onChange={(e) => handleFileSelect(e.target.files)} />
              {macros.length > 0 && (
                <select
                  className={s.cannedSelect}
                  onChange={(e) => { const id = Number(e.target.value); if (id) handleApplyMacro(id); e.target.value = '' }}
                  disabled={applyingMacro}
                  style={{ marginLeft: 0 }}
                  aria-label={t('detail.macros')}
                >
                  <option value="">{applyingMacro ? t('detail.applyingMacro') : t('detail.macros')}</option>
                  {macros.map((m) => <option key={m.id} value={m.id}>{m.name}</option>)}
                </select>
              )}
              <span className={s.toolbarDivider} />
              {/* #9 — "Canned" -> "Réponses types" */}
              {features.canned && cannedResponses.length > 0 && (
                <select className={s.cannedSelect} aria-label={t('detail.cannedResponses')} onChange={(e) => {
                  const cr = cannedResponses.find((c) => String(c.id) === e.target.value)
                  if (cr) { let b = cr.body; if (client) { b = b.replace(/\{\{client\.firstName\}\}/g, client.firstName).replace(/\{\{client\.company\}\}/g, client.company) }; setReplyBody(b); setReplyHtml(plainTextToEditorHtml(b)); editorRef.current?.setContent(plainTextToEditorHtml(b)) }
                  e.target.value = ''
                }}>
                  <option value="">{t('detail.cannedResponses')}</option>
                  {cannedResponses.map((cr) => <option key={cr.id} value={String(cr.id)}>{cr.title}</option>)}
                </select>
              )}
            </div>
            {/* composerBox (composer__box maquette) : wrap the Lexical RTE with maquette box style */}
            <div className={s.composerBox}>
              <RichTextEditor
                ref={editorRef}
                onChange={(html, text) => { setReplyHtml(html); setReplyBody(text) }}
                placeholder={isInternal ? t('composer.placeholderInternal') : t('composer.placeholderReplyTo', { name: client?.firstName || 'client' })}
                minHeight={100}
                borderColor="transparent"
                onFileUpload={async (file) => {
                  try {
                    const formData = new FormData()
                    formData.append('file', file)
                    formData.append('_payload', JSON.stringify({ alt: file.name }))
                    const ur = await fetch('/api/media', { method: 'POST', credentials: 'include', body: formData })
                    if (!ur.ok) return null
                    const ud = await ur.json()
                    return ud.doc?.url || null
                  } catch { return null }
                }}
              />
              {/* #5 — File upload preview */}
              {pendingFiles.length > 0 && (
                <div className={s.uploadPreview}>
                  {pendingFiles.map((f, i) => (
                    <div key={i} className={s.uploadPreviewItem}>
                      <span>{t('detail.uploadItem', { name: f.name })}</span>
                      <button className={s.uploadRemoveBtn} aria-label={t('detail.removeUpload', { name: f.name })} onClick={() => setPendingFiles((prev) => prev.filter((_, j) => j !== i))}>&times;</button>
                    </div>
                  ))}
                </div>
              )}
            </div>
            <div className={s.composerFooter}>
              <div className={s.composerOptions}>
                <select
                  aria-label={t('detail.sendAs')}
                  value={sendAsClient ? 'client' : 'admin'}
                  onChange={(e) => {
                    const asClient = e.target.value === 'client'
                    setSendAsClient(asClient)
                    if (asClient) { setIsInternal(false); setNotifyClient(false) }
                  }}
                  style={{ fontSize: '12px', padding: '4px 8px', fontWeight: 600, borderRadius: 6, border: '1px solid var(--theme-elevation-200)', background: 'var(--theme-elevation-0)', color: 'var(--theme-text)' }}
                >
                  <option value="admin">{t('detail.sendAsSupport')}</option>
                  <option value="client">{t('detail.sendAsClient')}</option>
                </select>
                {!sendAsClient && (
                  <select
                    className={s.composerAliasSelect}
                    value={fromAlias}
                    onChange={(e) => setFromAlias(e.target.value)}
                    aria-label={t('composer.aliases.label')}
                    title={t('composer.aliases.tooltip')}
                  >
                    <option value="">{t('composer.aliases.self')}</option>
                    {ALIASES.map(a => <option key={a.value} value={a.value}>{a.label}</option>)}
                  </select>
                )}
                {!sendAsClient && (
                  <>
                    <label><input type="checkbox" checked={isInternal} onChange={(e) => setIsInternal(e.target.checked)} /> {t('detail.internalNote')}</label>
                    <label><input type="checkbox" checked={notifyClient} onChange={(e) => setNotifyClient(e.target.checked)} disabled={isInternal} /> {t('detail.notify')}</label>
                  </>
                )}
              </div>
              <span className={s.sendShortcut} aria-hidden>
                <kbd>⌘</kbd><kbd>↵</kbd>
              </span>
              <button className={`${s.sendBtn} ${isInternal ? s.sendBtnInternal : ''}`} onClick={handleSend} disabled={sending || !replyBody.trim()} data-action="send-reply">
                {sending ? t('detail.sending') : sendAsClient ? t('detail.addClientMessage') : isInternal ? t('detail.sendNote') : t('detail.sendReply')}
              </button>
            </div>
          </div>
        </div>

        {/* RIGHT: Sidebar */}
        <div className={s.sidebar}>
          {/* Sticky tabs: Overview / Client / Activity */}
          <nav role="tablist" aria-label={t('detail.sidebar.tabs.overview')} className={s.sidebarTabs}>
            <button
              type="button"
              role="tab"
              id="sidebar-tab-overview"
              aria-selected={sidebarTab === 'overview'}
              aria-controls="sidebar-panel-overview"
              tabIndex={sidebarTab === 'overview' ? 0 : -1}
              className={`${s.sidebarTab} ${sidebarTab === 'overview' ? s.sidebarTabActive : ''}`}
              onClick={() => setSidebarTab('overview')}
            >
              {t('detail.sidebar.tabs.overview')}
            </button>
            <button
              type="button"
              role="tab"
              id="sidebar-tab-client"
              aria-selected={sidebarTab === 'client'}
              aria-controls="sidebar-panel-client"
              tabIndex={sidebarTab === 'client' ? 0 : -1}
              className={`${s.sidebarTab} ${sidebarTab === 'client' ? s.sidebarTabActive : ''}`}
              onClick={() => setSidebarTab('client')}
            >
              {t('detail.sidebar.tabs.client')}
            </button>
            <button
              type="button"
              role="tab"
              id="sidebar-tab-activity"
              aria-selected={sidebarTab === 'activity'}
              aria-controls="sidebar-panel-activity"
              tabIndex={sidebarTab === 'activity' ? 0 : -1}
              className={`${s.sidebarTab} ${sidebarTab === 'activity' ? s.sidebarTabActive : ''}`}
              onClick={() => setSidebarTab('activity')}
            >
              {t('detail.sidebar.tabs.activity')}
            </button>
          </nav>

          {/* ===== TAB: OVERVIEW ===== */}
          {sidebarTab === 'overview' && (
          <div role="tabpanel" id="sidebar-panel-overview" aria-labelledby="sidebar-tab-overview">
          {client && (
            <div className={s.sideSection}>
              <div className={s.clientCard}>
                <div className={s.clientAvatar}>{initials}</div>
                <div className={s.clientInfo}>
                  <div className={s.clientName}>{client.firstName} {client.lastName}</div>
                  <div className={s.clientCompany}>{client.company}</div>
                  <a href={`mailto:${client.email}`} className={s.clientEmail}>{client.email}</a>
                </div>
              </div>
              <div className={s.clientActions}>
                <Link href={`/admin/collections/support-clients/${client.id}`} className={s.smallBtn}>{t('client.clientSheet')}</Link>
                <button className={s.smallBtn} onClick={() => window.open(`/api/admin/impersonate?clientId=${client.id}`, '_blank')}>{t('client.clientPortal')}</button>
              </div>
            </div>
          )}

          {/* AI client synthesis — promoted: highest-value briefing for the agent */}
          {clientSummary && clientSummary.summary && (
            <div className={`${s.sideSection} ${s.aiCard}`}>
              <div className={s.aiCardTitle}>
                <span className={s.aiCardIcon} aria-hidden>✨</span>
                {t('detail.aiCard.title')}
              </div>
              <p className={s.aiCardLead}>{clientSummary.summary}</p>
              {clientSummary.recurringTopics && clientSummary.recurringTopics.length > 0 && (
                <div className={s.aiCardChips}>
                  {clientSummary.recurringTopics.slice(0, 5).map((tp, i) => (
                    <span key={`tp-${i}`} className={s.aiChip}>{tp.topic}</span>
                  ))}
                </div>
              )}
              {clientSummary.keyFacts && clientSummary.keyFacts.length > 0 && (
                <ul className={s.aiCardFacts}>
                  {clientSummary.keyFacts.slice(0, 4).map((f, i) => (
                    <li key={`kf-${i}`} className={s.aiCardFact}>
                      <span className={s.aiCardDot} aria-hidden />
                      {f}
                    </li>
                  ))}
                </ul>
              )}
              {clientSummary?.nextActions && clientSummary.nextActions.length > 0 && (
                <>
                  <h5 className={s.aiCardNextTitle}>{t('detail.aiCard.nextActions.title')}</h5>
                  <ul className={s.aiCardNextActions}>
                    {clientSummary.nextActions.map((action: any, i: number) => (
                      <NextActionItem
                        key={action.id || `na-${i}`}
                        action={action}
                        index={i}
                        onToggle={async (done) => {
                          const updatedActions = (clientSummary.nextActions || []).map((a: any, j: number) =>
                            j === i ? { ...a, done } : a,
                          )
                          // PATCH client-summaries to persist
                          if (clientSummary.id != null) {
                            try {
                              await fetch(`/api/client-summaries/${clientSummary.id}`, {
                                method: 'PATCH',
                                credentials: 'include',
                                headers: { 'Content-Type': 'application/json' },
                                body: JSON.stringify({ nextActions: updatedActions }),
                              })
                            } catch {
                              /* keep local state updated even if persist fails */
                            }
                          }
                          setClientSummary({ ...clientSummary, nextActions: updatedActions })
                        }}
                      />
                    ))}
                  </ul>
                </>
              )}
            </div>
          )}

          {/* #1 — Editable sidebar fields */}
          <div className={s.sideSection}>
            <div className={s.sideSectionTitle}>{t('detail.details')}</div>
            <div className={s.sideField}>
              <span className={s.sideLabel}>{t('detail.priority')}</span>
              <select className={s.sideSelect} value={(ticket.priority as string) || 'normal'} onChange={(e) => handleFieldPatch('priority', e.target.value)} aria-label={t('detail.priority')}>
                <option value="low">{t('ticket.priority.low')}</option>
                <option value="normal">{t('ticket.priority.normal')}</option>
                <option value="high">{t('ticket.priority.high')}</option>
                <option value="urgent">{t('ticket.priority.urgent')}</option>
              </select>
            </div>
            <div className={s.sideField}>
              <span className={s.sideLabel}>{t('detail.category')}</span>
              <select className={s.sideSelect} value={(ticket.category as string) || ''} onChange={(e) => handleFieldPatch('category', e.target.value)} aria-label={t('detail.category')}>
                <option value="">—</option>
                <option value="bug">{t('ticket.category.bug')}</option>
                <option value="content">{t('ticket.category.content')}</option>
                <option value="feature">{t('ticket.category.feature')}</option>
                <option value="question">{t('ticket.category.question')}</option>
                <option value="hosting">{t('ticket.category.hosting')}</option>
              </select>
            </div>
            <div className={s.sideField}><span className={s.sideLabel}>{t('detail.source')}</span><span className={s.sideValue}>{(ticket.source as string) || t('ticket.source.portal')}</span></div>
            <div className={s.sideField}><span className={s.sideLabel}>{t('detail.assigned')}</span><span className={s.sideValue}>{typeof ticket.assignedTo === 'object' && ticket.assignedTo ? (ticket.assignedTo as { firstName?: string }).firstName || 'Admin' : '—'}</span></div>
          </div>

          {features.timeTracking && (
            <div className={s.sideSection}>
              <div className={s.sideSectionTitle}>
                <span>{t('detail.time')}</span>
                <span style={{ color: 'var(--theme-text)', fontWeight: 600, textTransform: 'none', letterSpacing: 0 }}>
                  {totalMin > 0 ? `${Math.floor(totalMin / 60)}h${String(totalMin % 60).padStart(2, '0')} ${t('detail.total')}` : '0min'}
                </span>
              </div>
              {/* Timer */}
              <div className={s.timer}>
                <span className={`${s.timerDisplay} ${timerRunning ? s.timerActive : ''}`}>
                  {String(Math.floor(timerSeconds / 60)).padStart(2, '0')}:{String(timerSeconds % 60).padStart(2, '0')}
                </span>
                {!timerRunning ? (
                  <button className={s.timerBtn} onClick={startCurrentTimer} aria-label={t('detail.timerStart')}>{timerSeconds > 0 ? '▶' : '▶ Go'}</button>
                ) : (
                  <button className={`${s.timerBtn} ${s.timerBtnRunning}`} onClick={pauseCurrentTimer} aria-label={t('detail.timerPause')}>⏸ Pause</button>
                )}
                {timerSeconds >= 60 && !timerRunning && (
                  <button className={`${s.timerBtn} ${s.timerBtnGhost}`} onClick={handleTimerSave} disabled={timerSending} aria-label={t('detail.timerSave')}>💾 {Math.round(timerSeconds / 60)}m</button>
                )}
              </div>
              {timerPending !== null && (
                <TimerOverCapConfirm
                  minutes={timerPending}
                  busy={timerSending}
                  onConfirm={() => submitTimerEntry(timerPending, true)}
                  onSaveManual={(m) => submitTimerEntry(m, true)}
                  onCancel={() => setTimerPending(null)}
                />
              )}
              {timerError && <p role="alert" style={{ color: '#b91c1c', fontSize: 12, margin: '4px 0' }}>{timerError}</p>}
              {/* Progress bar (tt__bar maquette) — full = 120 min reference */}
              <div className={s.timerBar} aria-hidden>
                <div className={s.timerBarFill} style={{ width: `${Math.min(100, ((totalMin + Math.floor(timerSeconds / 60)) / 120) * 100)}%` }} />
              </div>
              {/* Manual time entry */}
              <div style={{ display: 'flex', gap: 6, marginTop: 8, alignItems: 'center' }}>
                <input type="number" min="1" placeholder="min" aria-label={t('detail.manualMinutes')} style={{ width: 60, padding: '4px 8px', borderRadius: 6, border: '1px solid var(--theme-elevation-200)', fontSize: 12, color: 'var(--theme-text)', background: 'var(--theme-elevation-0)' }} id={manualTimeId} />
                <button className={`${s.timerBtn} ${s.timerBtnGhost}`} onClick={async () => {
                  const input = document.getElementById(manualTimeId) as HTMLInputElement
                  const mins = Number(input?.value)
                  if (!mins || mins < 1 || !ticketId) return
                  try {
                    await fetch('/api/time-entries', { method: 'POST', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ ticket: Number(ticketId), duration: mins, date: new Date().toISOString(), description: 'Saisie manuelle' }) })
                    if (input) input.value = ''
                    fetchAll()
                  } catch {}
                }} style={{ fontSize: 11 }}>{t('detail.addTime')}</button>
              </div>
              {/* Billing info */}
              <div style={{ marginTop: 8, fontSize: 11, color: 'var(--theme-elevation-650)' }}>
                <div style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 0', alignItems: 'center' }}>
                  <span>{t('detail.billing.billable')}</span>
                  <button
                    onClick={async () => {
                      const newVal = ticket.billable === false ? true : false
                      try { await fetch(`/api/tickets/${ticketId}`, { method: 'PATCH', headers: { 'Content-Type': 'application/json' }, credentials: 'include', body: JSON.stringify({ billable: newVal }) }); fetchAll() } catch {}
                    }}
                    style={{ fontWeight: 600, color: (ticket.billable !== false) ? '#16a34a' : '#dc2626', background: 'none', border: 'none', cursor: 'pointer', fontSize: 11, textDecoration: 'underline' }}
                  >
                    {(ticket.billable !== false) ? t('detail.billing.yes') : t('detail.billing.no')}
                  </button>
                </div>
                {totalMin > 0 && (
                  <div style={{ display: 'flex', justifyContent: 'space-between', padding: '2px 0' }}>
                    <span>{t('detail.billing.estimatedAmount')}</span>
                    <span style={{ fontWeight: 700, color: 'var(--theme-text)' }}>{((totalMin / 60) * 60).toFixed(0)}€</span>
                  </div>
                )}
              </div>
              {/* Time entries */}
              {timeEntries.length > 0 && (
                <div style={{ marginTop: 8, fontSize: 11 }}>
                  {timeEntries.slice(0, 6).map((e) => (
                    <div key={e.id} style={{ display: 'flex', justifyContent: 'space-between', padding: '3px 0', color: 'var(--theme-elevation-650)' }}>
                      <span>{new Date(e.date).toLocaleDateString(DATE_LOCALE, { day: 'numeric', month: 'short' })}</span>
                      <span title={e.description} style={{ fontWeight: 600, cursor: e.description ? 'help' : 'default' }}>{e.duration}min</span>
                    </div>
                  ))}
                </div>
              )}
            </div>
          )}

          {/* #6 — Tags section */}
          <div className={s.sideSection}>
            <div className={s.sideSectionTitle}>{t('detail.tags')}</div>
            <div className={s.tagsWrap}>
              {tags.map((tag) => (
                <span key={tag} className={s.tagChip}>
                  {TICKET_TAGS.find((option) => option.value === tag)?.label ?? tag}
                  <button className={s.tagRemove} aria-label={t('detail.removeTag', { tag })} onClick={() => handleRemoveTag(tag)}>&times;</button>
                </span>
              ))}
              {addingTag ? (
                <select
                  className={s.tagInput}
                  aria-label={t('detail.addTag')}
                  value=""
                  onChange={(e) => handleAddTag(e.target.value)}
                  onKeyDown={(e) => { if (e.key === 'Escape') setAddingTag(false) }}
                  onBlur={() => setAddingTag(false)}
                  autoFocus
                >
                  <option value="">{t('detail.tagPlaceholder')}</option>
                  {TICKET_TAGS.filter((option) => !tags.includes(option.value)).map((option) => (
                    <option key={option.value} value={option.value}>{option.label}</option>
                  ))}
                </select>
              ) : (
                <button className={s.tagAddBtn} onClick={() => setAddingTag(true)} aria-label={t('detail.addTag')}>{t('detail.addTagBtn')}</button>
              )}
            </div>
            {tagError && <div role="alert" style={{ color: '#dc2626', fontSize: 12, marginTop: 6 }}>{t('detail.tagError')}</div>}
          </div>

          {/* ===== BILLING ===== */}
          <div className={s.sideSection}>
            <div className={s.sideSectionTitle}>{t('detail.billing.title')}</div>
            <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <label style={{ fontSize: 12 }} htmlFor={billingTypeId}>{t('detail.billing.type')}</label>
                <select
                  id={billingTypeId}
                  value={(ticket as any)?.billingType || 'hourly'}
                  onChange={async (e) => {
                    try {
                      await fetch(`/api/tickets/${ticketId}`, {
                        method: 'PATCH', credentials: 'include',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ billingType: e.target.value }),
                      })
                      fetchAll()
                    } catch {}
                  }}
                  style={{ fontSize: 12, padding: '4px 8px', borderRadius: 6, border: '1px solid #e5e7eb', background: '#fff' }}
                >
                  <option value="hourly">{t('detail.billing.hourly')}</option>
                  <option value="flat">{t('detail.billing.flat')}</option>
                </select>
              </div>
              {(ticket as any)?.billingType === 'flat' && (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <label style={{ fontSize: 12 }} htmlFor={flatAmountId}>{t('detail.billing.flatAmount')}</label>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                    <input
                      id={flatAmountId}
                      type="number"
                      defaultValue={(ticket as any)?.flatRateAmount ?? ''}
                      placeholder="0"
                      onBlur={async (e) => {
                        const val = e.target.value ? Number(e.target.value) : null
                        try {
                          await fetch(`/api/tickets/${ticketId}`, {
                            method: 'PATCH', credentials: 'include',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ flatRateAmount: val }),
                          })
                          fetchAll()
                        } catch {}
                      }}
                      style={{ fontSize: 12, padding: '4px 8px', borderRadius: 6, border: '1px solid #e5e7eb', width: 80, textAlign: 'right' }}
                    />
                    <span style={{ fontSize: 12, color: '#9ca3af' }}>€</span>
                  </div>
                </div>
              )}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <label style={{ fontSize: 12 }} htmlFor={billedAmountId}>{t('detail.billing.billedAmount')}</label>
                <div style={{ display: 'flex', alignItems: 'center', gap: 4 }}>
                  <input
                    id={billedAmountId}
                    type="number"
                    defaultValue={(ticket as any)?.billedAmount ?? ''}
                    placeholder="0"
                    onBlur={async (e) => {
                      const val = e.target.value ? Number(e.target.value) : null
                      try {
                        await fetch(`/api/tickets/${ticketId}`, {
                          method: 'PATCH', credentials: 'include',
                          headers: { 'Content-Type': 'application/json' },
                          body: JSON.stringify({ billedAmount: val }),
                        })
                        fetchAll()
                      } catch {}
                    }}
                    style={{ fontSize: 12, padding: '4px 8px', borderRadius: 6, border: '1px solid #e5e7eb', width: 80, textAlign: 'right' }}
                  />
                  <span style={{ fontSize: 12, color: '#9ca3af' }}>€</span>
                </div>
              </div>
              {((ticket as any)?.billedAmount != null || ((ticket as any)?.billingType === 'flat' && (ticket as any)?.flatRateAmount != null)) && (
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                  <label style={{ fontSize: 12 }} htmlFor={billingDateId}>{t('detail.billing.billingDate')}</label>
                  <input
                    id={billingDateId}
                    // The server dates the amount: remount to show what it stored.
                    key={String((ticket as any)?.fixedAmountBilledAt ?? '')}
                    type="date"
                    defaultValue={localDay((ticket as any)?.fixedAmountBilledAt)}
                    onBlur={async (e) => {
                      const day = e.target.value
                      if (day === localDay((ticket as any)?.fixedAmountBilledAt)) return
                      setBillingDateError(false)
                      try {
                        const res = await fetch(`/api/tickets/${ticketId}`, {
                          method: 'PATCH', credentials: 'include',
                          headers: { 'Content-Type': 'application/json' },
                          // Noon UTC: the same calendar day in nearly every time zone.
                          body: JSON.stringify({ fixedAmountBilledAt: day ? `${day}T12:00:00.000Z` : null }),
                        })
                        if (!res.ok) throw new Error(`HTTP ${res.status}`)
                        fetchAll()
                      } catch (err) {
                        console.error('[support] Billing date not saved:', err)
                        setBillingDateError(true)
                      }
                    }}
                    style={{ fontSize: 12, padding: '4px 8px', borderRadius: 6, border: '1px solid #e5e7eb' }}
                  />
                </div>
              )}
              {billingDateError && <div role="alert" style={{ color: '#dc2626', fontSize: 12 }}>{t('detail.billing.billingDateError')}</div>}
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between' }}>
                <label style={{ fontSize: 12 }} htmlFor={paymentStatusId}>{t('detail.billing.payment')}</label>
                <select
                  id={paymentStatusId}
                  value={(ticket as any)?.paymentStatus || 'unpaid'}
                  onChange={async (e) => {
                    try {
                      await fetch(`/api/tickets/${ticketId}`, {
                        method: 'PATCH', credentials: 'include',
                        headers: { 'Content-Type': 'application/json' },
                        body: JSON.stringify({ paymentStatus: e.target.value }),
                      })
                      fetchAll()
                    } catch {}
                  }}
                  style={{ fontSize: 12, padding: '4px 8px', borderRadius: 6, border: '1px solid #e5e7eb', background: '#fff' }}
                >
                  <option value="unpaid">{t('detail.billing.unpaid')}</option>
                  <option value="partial">{t('detail.billing.partial')}</option>
                  <option value="paid">{t('detail.billing.paid')}</option>
                </select>
              </div>
            </div>
          </div>

          {summaryLoading && (
            <div className={s.sideSection}>
              <div style={{ fontSize: 11, color: 'var(--theme-elevation-400)', textAlign: 'center', padding: 8 }}>{t('detail.loadingSummary')}</div>
            </div>
          )}
          </div>
          )}

          {/* ===== TAB: CLIENT (extended) ===== */}
          {sidebarTab === 'client' && (
            <div role="tabpanel" id="sidebar-panel-client" aria-labelledby="sidebar-tab-client">
              {client && (
                <div className={s.sideSection}>
                  <div className={s.clientCard}>
                    <div className={s.clientAvatar}>{initials}</div>
                    <div className={s.clientInfo}>
                      <div className={s.clientName}>{client.firstName} {client.lastName}</div>
                      <div className={s.clientCompany}>{client.company}</div>
                      <a href={`mailto:${client.email}`} className={s.clientEmail}>{client.email}</a>
                      {client.phone && (
                        <a href={`tel:${client.phone}`} className={s.clientEmail}>{client.phone}</a>
                      )}
                    </div>
                  </div>
                  <div className={s.clientActions}>
                    <Link href={`/admin/collections/support-clients/${client.id}`} className={s.smallBtn}>{t('client.clientSheet')}</Link>
                    <button className={s.smallBtn} onClick={() => window.open(`/api/admin/impersonate?clientId=${client.id}`, '_blank')}>{t('client.clientPortal')}</button>
                  </div>
                </div>
              )}

              <div className={s.sideSection}>
                <div className={s.sideSectionTitle}>{t('detail.sidebar.previousTickets')}</div>
                {previousTickets.length === 0 ? (
                  <div className={s.previousTicketsEmpty}>—</div>
                ) : (
                  <ul className={s.previousTicketsList}>
                    {previousTickets.map((pt) => (
                      <li key={pt.id} className={s.previousTicketsItem}>
                        <Link href={`/admin/collections/tickets/${pt.id}`} className={s.previousTicketsLink}>
                          <span className={s.previousTicketsSubject}>{pt.subject || `#${pt.id}`}</span>
                          <span className={s.previousTicketsMeta}>
                            {pt.status ? <span className={s.previousTicketsStatus}>{pt.status}</span> : null}
                            <span className={s.previousTicketsDate}>{new Date(pt.createdAt).toLocaleDateString(DATE_LOCALE, { day: 'numeric', month: 'short', year: 'numeric' })}</span>
                          </span>
                        </Link>
                      </li>
                    ))}
                  </ul>
                )}
              </div>
            </div>
          )}

          {/* ===== TAB: ACTIVITY ===== */}
          {sidebarTab === 'activity' && (
            <div role="tabpanel" id="sidebar-panel-activity" aria-labelledby="sidebar-tab-activity">
              {features.activityLog ? (
                <div className={s.sideSection}>
                  <div className={s.sideSectionTitle}>{t('detail.activity')}</div>
                  {activityLog.length === 0 ? (
                    <div className={s.previousTicketsEmpty}>—</div>
                  ) : (
                    activityLog.slice(0, 30).map((a) => (
                      <div key={a.id} className={s.activityItem}>
                        <div className={s.activityDot} style={{ backgroundColor: a.actorType === 'admin' ? '#2563eb' : a.actorType === 'system' ? '#6b7280' : '#16a34a' }} />
                        <div className={s.activityContent}>
                          <div className={s.activityText}>{(a.detail || a.action).slice(0, 120)}</div>
                          <div className={s.activityTime}>{timeAgo(a.createdAt)}</div>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              ) : (
                <div className={s.sideSection}>
                  <div className={s.previousTicketsEmpty}>—</div>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

{/* #2 — Undo delete toast */}
      {undoToast && (
        <div className={s.undoToast} role="alert">
          <span>{t('detail.messageDeletedToast')}</span>
          <button className={s.undoBtn} onClick={handleUndoDelete}>{t('common.cancel')}</button>
        </div>
      )}

      {/* #2 — Split ticket modal */}
      {splitModal && (
        <div className={s.splitOverlay} onClick={(e) => { if (e.target === e.currentTarget) { setSplitModal(null); setSplitSubject('') } }}>
          <div className={s.splitModal} role="dialog" aria-label={t('actions.extractToNewTicket')}>
            <h3 className={s.splitTitle}>{t('actions.extractToNewTicket')}</h3>
            <div className={s.splitPreview}>{splitModal.preview}</div>
            <input
              className={s.splitInput}
              aria-label={t('detail.split.subjectLabel')}
              value={splitSubject}
              onChange={(e) => setSplitSubject(e.target.value)}
              onKeyDown={(e) => { if (e.key === 'Enter') handleSplitConfirm() }}
              placeholder={t('detail.split.subjectPlaceholder')}
              autoFocus
            />
            <div className={s.splitActions}>
              <button className={s.splitCancelBtn} onClick={() => { setSplitModal(null); setSplitSubject('') }}>{t('common.cancel')}</button>
              <button className={s.splitConfirmBtn} onClick={handleSplitConfirm} disabled={!splitSubject.trim()}>{t('detail.split.createBtn')}</button>
            </div>
          </div>
        </div>
      )}
    </div>
  )
}
