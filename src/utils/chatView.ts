/**
 * A chat row as the client receives it. Rows are read with `overrideAccess`, so
 * every field is named here: the linked ticket and the agent account stay out.
 */
export function toClientChatMessage(doc: Record<string, unknown>) {
  const agent = doc.agent && typeof doc.agent === 'object' ? (doc.agent as { firstName?: unknown }) : null
  return {
    id: doc.id,
    session: doc.session,
    senderType: doc.senderType,
    message: doc.message,
    status: doc.status,
    createdAt: doc.createdAt,
    updatedAt: doc.updatedAt,
    ...(agent ? { agent: { firstName: agent.firstName } } : {}),
  }
}
