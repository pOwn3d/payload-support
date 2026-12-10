'use client'

import React, { useId, useState } from 'react'
import { MAX_TIMER_MINUTES, formatMinutes } from './timer'

interface TimerOverCapConfirmProps {
  /** Duration the timer would save, in minutes (above the cap). */
  minutes: number
  busy?: boolean
  /** Save the duration as shown. */
  onConfirm: () => void
  /** Save the real duration typed by the user instead. */
  onSaveManual: (minutes: number) => void
  /** Send nothing. */
  onCancel: () => void
}

/**
 * Explicit confirmation shown before a timer longer than the cap is saved.
 * Nothing is sent until one of the buttons is used.
 */
export function TimerOverCapConfirm({ minutes, busy, onConfirm, onSaveManual, onCancel }: TimerOverCapConfirmProps) {
  const inputId = useId()
  const [manual, setManual] = useState('')
  const manualMinutes = Number(manual)
  const manualValid = Number.isInteger(manualMinutes) && manualMinutes >= 1
  return (
    <div role="alertdialog" aria-label="Durée inhabituelle" style={{ padding: '10px 12px', borderRadius: 8, border: '1px solid #f59e0b', background: '#fffbeb', color: '#78350f', fontSize: 12, marginBottom: 12 }}>
      <p style={{ margin: '0 0 8px' }}>
        Ce chrono affiche <strong>{formatMinutes(minutes)}</strong>, soit plus de {MAX_TIMER_MINUTES / 60} h. Est-ce bien la durée réelle ?
      </p>
      <div style={{ display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap', marginBottom: 8 }}>
        <label htmlFor={inputId}>Durée réelle (min)</label>
        <input id={inputId} type="number" min={1} value={manual} onChange={(e) => setManual(e.target.value)} style={{ width: 80 }} />
        <button type="button" disabled={busy || !manualValid} onClick={() => onSaveManual(manualMinutes)}>Enregistrer cette durée</button>
      </div>
      <div style={{ display: 'flex', gap: 8 }}>
        <button type="button" disabled={busy} onClick={onConfirm}>Enregistrer telle quelle</button>
        <button type="button" disabled={busy} onClick={onCancel}>Annuler</button>
      </div>
    </div>
  )
}
