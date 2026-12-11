/** Zone business hours are counted in unless the settings name another one. */
export const DEFAULT_TIME_ZONE = 'Europe/Paris'

function formatter(timeZone: string): Intl.DateTimeFormat {
  const options: Intl.DateTimeFormatOptions = {
    hourCycle: 'h23',
    year: 'numeric', month: '2-digit', day: '2-digit',
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  }
  try {
    return new Intl.DateTimeFormat('en-US', { ...options, timeZone })
  } catch {
    // Unknown zone name (hand-written through the API).
    return new Intl.DateTimeFormat('en-US', { ...options, timeZone: DEFAULT_TIME_ZONE })
  }
}

/**
 * Convert between instants and the wall clock of a zone. A wall clock is held in
 * a `Date` whose UTC fields read as the local time there, so that calendar
 * arithmetic does not depend on the zone of the server.
 */
export function wallClock(timeZone: string = DEFAULT_TIME_ZONE) {
  const format = formatter(timeZone)
  const toWall = (instant: Date): Date => {
    const parts: Record<string, number> = {}
    for (const { type, value } of format.formatToParts(instant)) parts[type] = Number(value)
    return new Date(Date.UTC(parts.year, parts.month - 1, parts.day, parts.hour, parts.minute, parts.second))
  }
  const offset = (time: number): number => toWall(new Date(time)).getTime() - time
  // Second pass: the first guess may sit on the other side of a clock change.
  const fromWall = (wall: Date): Date =>
    new Date(wall.getTime() - offset(wall.getTime() - offset(wall.getTime())))
  return { toWall, fromWall }
}
