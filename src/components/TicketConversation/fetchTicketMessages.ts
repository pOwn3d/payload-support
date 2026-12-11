const PAGE_SIZE = 200

/**
 * Every message of a ticket, oldest first, as a single response. One page alone
 * silently drops the newest messages of a long thread. The first failing page is
 * returned as is, so callers keep their `ok` / `status` handling.
 */
export async function fetchTicketMessages(ticketId: string | number): Promise<Response> {
  const docs: unknown[] = []
  for (let page = 1; ; page++) {
    const res = await fetch(
      `/api/ticket-messages?where[ticket][equals]=${ticketId}&sort=createdAt&limit=${PAGE_SIZE}&depth=1&page=${page}`,
      { credentials: 'include' },
    )
    if (!res.ok) return res
    const data = (await res.json()) as { docs?: unknown[]; hasNextPage?: boolean }
    docs.push(...(data.docs ?? []))
    if (!data.hasNextPage) return new Response(JSON.stringify({ docs }), { status: 200 })
  }
}
