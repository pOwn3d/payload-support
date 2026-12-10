import { APIError, type CollectionBeforeChangeHook, type CollectionConfig, type Where } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import { MCP_TOKEN_PATTERN, hashMcpToken } from '../utils/mcpToken'
import { dbFind } from '../utils/db'

/**
 * Collections behind `features.mcp` (PS-002): access keys, audit journal and
 * reply drafts.
 */

/** Longest reply draft accepted. */
export const MAX_DRAFT_LENGTH = 20_000

function createPrepareMcpKey(slugs: CollectionSlugs): CollectionBeforeChangeHook {
  return ({ data, operation, req }) => {
    if (operation !== 'create') return data
    const token = typeof data.token === 'string' ? data.token.trim() : ''
    if (!MCP_TOKEN_PATTERN.test(token)) {
      throw new APIError('The token must be 32 to 256 characters among A-Z a-z 0-9 _ - (e.g. `openssl rand -hex 32`).', 400)
    }
    delete data.token
    data.tokenHash = hashMcpToken(token)
    // A key acts as its owner, so an agent may only mint one for themselves:
    // otherwise any agent could read through a colleague's team scope.
    if (req.user?.collection === slugs.users) data.user = req.user.id
    if (data.user === undefined || data.user === null) {
      throw new APIError('An MCP key needs a staff user.', 400)
    }
    return data
  }
}

export function createSupportMcpKeysCollection(slugs: CollectionSlugs): CollectionConfig {
  const staffOnly = ({ req }: { req: { user?: { collection?: string } | null } }) =>
    req.user?.collection === slugs.users

  return {
    slug: slugs.mcpKeys,
    labels: { singular: 'MCP access key', plural: 'MCP access keys' },
    admin: { useAsTitle: 'label', group: 'Support', defaultColumns: ['label', 'user', 'createdAt'] },
    disableDuplicate: true,
    access: {
      read: staffOnly,
      create: staffOnly,
      // Rotation is a new key; revocation is a delete.
      update: () => false,
      delete: staffOnly,
    },
    fields: [
      { name: 'label', type: 'text', required: true, label: 'Label' },
      {
        name: 'token',
        type: 'text',
        virtual: true,
        label: 'Token (write-only)',
        // Both matter in the admin form: Payload forces virtual fields read-only,
        // and hides a field whose read access is denied. Nothing is ever stored,
        // so there is nothing to protect on read.
        admin: {
          readOnly: false,
          description: 'Paste a random token (`openssl rand -hex 32`). Only its hash is stored. Delete the key to revoke it.',
        },
      },
      {
        name: 'tokenHash',
        type: 'text',
        unique: true,
        index: true,
        admin: { hidden: true },
        access: { read: () => false, create: () => false, update: () => false },
      },
      {
        name: 'user',
        type: 'relationship',
        relationTo: slugs.users,
        index: true,
        label: 'Acts as',
        admin: { readOnly: true, description: 'Set to the agent who creates the key.' },
      },
    ],
    hooks: { beforeChange: [createPrepareMcpKey(slugs)] },
    timestamps: true,
  }
}

export function createSupportMcpAuditLogsCollection(slugs: CollectionSlugs): CollectionConfig {
  return {
    slug: slugs.mcpAuditLogs,
    labels: { singular: 'MCP audit entry', plural: 'MCP audit log' },
    admin: { group: 'Support', defaultColumns: ['createdAt', 'userEmail', 'tool', 'ticketRef', 'outcome'] },
    access: {
      read: ({ req }) => req.user?.collection === slugs.users,
      // Written by the MCP endpoint only, removed by the retention purge only.
      create: () => false,
      update: () => false,
      delete: () => false,
    },
    // No field may hold message content, a draft or a search query.
    fields: [
      { name: 'tool', type: 'text', required: true },
      { name: 'ticketRef', type: 'text', index: true },
      { name: 'userId', type: 'text', required: true, index: true },
      { name: 'userEmail', type: 'text' },
      { name: 'keyId', type: 'text' },
      { name: 'outcome', type: 'select', required: true, options: ['accepted', 'rejected', 'rate_limited'] },
    ],
    timestamps: true,
  }
}

function createGuardReplyDraft(slugs: CollectionSlugs): CollectionBeforeChangeHook {
  return async ({ data, operation, originalDoc, req }) => {
    const staff = req.user?.collection === slugs.users ? req.user : null
    if (operation === 'update') {
      if (staff) {
        data.author = originalDoc?.author
        data.ticket = originalDoc?.ticket
      }
      return data
    }

    const ticketId = data.ticket && typeof data.ticket === 'object' ? data.ticket.id : data.ticket
    if (ticketId === undefined || ticketId === null || ticketId === '') {
      throw new APIError('A reply draft needs a ticket.', 400)
    }
    if (staff) {
      data.author = staff.id
      // `access.create` cannot see the target ticket: apply the ticket read
      // scope here so a draft cannot be attached outside the agent's teams.
      const visible = await dbFind(req.payload, slugs.tickets, {
        where: { id: { equals: ticketId } },
        limit: 1,
        depth: 0,
        overrideAccess: false,
        user: staff,
        req,
      })
      if (visible.docs.length === 0) throw new APIError('Ticket not found.', 404)
    }
    return data
  }
}

/**
 * Reply drafts live in their own collection on purpose: every `ticket-messages`
 * row runs the notification chain (client email, webhooks, mentions, chat sync),
 * and this collection has no hook that sends anything.
 */
export function createSupportReplyDraftsCollection(slugs: CollectionSlugs): CollectionConfig {
  const ownDrafts = ({ req }: { req: { user?: { id: number | string; collection?: string } | null } }): Where | false =>
    req.user?.collection === slugs.users ? { author: { equals: req.user.id } } : false

  return {
    slug: slugs.replyDrafts,
    labels: { singular: 'Reply draft', plural: 'Reply drafts' },
    admin: {
      group: 'Support',
      defaultColumns: ['ticket', 'body', 'createdAt'],
      description: 'Nothing here is ever sent. Copy the text into the ticket reply box once you have reviewed it.',
    },
    access: {
      create: ({ req }) => req.user?.collection === slugs.users,
      read: ownDrafts,
      update: ownDrafts,
      delete: ownDrafts,
    },
    fields: [
      // Not `required` at database level: turning the feature off must not make
      // ticket or account deletion fail on a foreign key.
      { name: 'ticket', type: 'relationship', relationTo: slugs.tickets, index: true, label: 'Ticket' },
      { name: 'body', type: 'textarea', required: true, maxLength: MAX_DRAFT_LENGTH, label: 'Draft' },
      { name: 'author', type: 'relationship', relationTo: slugs.users, index: true, label: 'Author', admin: { readOnly: true } },
    ],
    hooks: { beforeChange: [createGuardReplyDraft(slugs)] },
    timestamps: true,
  }
}
