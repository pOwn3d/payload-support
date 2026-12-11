import type { RateLimitStore } from './utils/rateLimiter'
import type { RetentionConfig } from './utils/retention'
import type { InboundEmailInput } from './utils/webhookSecurity'
import type { Payload, PayloadRequest } from 'payload'

// ─── Feature flags ───────────────────────────────────────

export interface SupportFeatures {
  /** Time tracking: timer, manual entries, billing */
  timeTracking?: boolean
  /** AI features: sentiment, synthesis, suggestion, rewrite */
  ai?: boolean
  /** Satisfaction surveys: CSAT rating after resolution */
  satisfaction?: boolean
  /** Live chat integration: chat → ticket conversion */
  chat?: boolean
  /** Email tracking: pixel tracking, open/sent status per message */
  emailTracking?: boolean
  /** Canned responses: quick reply templates */
  canned?: boolean
  /** Ticket merge: combine two tickets into one */
  merge?: boolean
  /** Snooze: temporarily hide a ticket */
  snooze?: boolean
  /** External messages: add messages received outside the system */
  externalMessages?: boolean
  /** Client history: past tickets, projects, notes sidebar */
  clientHistory?: boolean
  /** Activity log: audit trail of actions on the ticket */
  activityLog?: boolean
  /** Split ticket: extract a message into a new ticket */
  splitTicket?: boolean
  /** Scheduled replies: send a message at a future date */
  scheduledReplies?: boolean
  /** Auto-close: automatically resolve inactive tickets */
  autoClose?: boolean
  /** Auto-close delay in days */
  autoCloseDays?: number
  /** Round-robin: distribute new tickets evenly among agents */
  roundRobin?: boolean
  /** SLA policies: response & resolution time targets */
  sla?: boolean
  /** Webhooks: outbound HTTP hooks on ticket events */
  webhooks?: boolean
  /** Macros: multi-action shortcuts */
  macros?: boolean
  /** Custom statuses: configurable ticket statuses */
  customStatuses?: boolean
  /** Collision detection: warn when multiple agents view same ticket */
  collisionDetection?: boolean
  /** Per-agent email signatures */
  signatures?: boolean
  /** AI chatbot for self-service */
  chatbot?: boolean
  /** Bulk actions on multiple tickets */
  bulkActions?: boolean
  /** Command palette (⌘K) */
  commandPalette?: boolean
  /** Knowledge base / FAQ */
  knowledgeBase?: boolean
  /** Pending email queue */
  pendingEmails?: boolean
  /** Authentication audit logs */
  authLogs?: boolean
  /**
   * Local MCP access: read tickets and save reply drafts, never send.
   * Opt-in (default `false`): it adds three collections.
   */
  mcp?: boolean
}

// ─── AI provider ─────────────────────────────────────────

export interface AIProviderConfig {
  provider: 'anthropic' | 'openai' | 'ollama' | 'custom'
  apiKey?: string
  model?: string
  baseUrl?: string
}

// ─── Email configuration ─────────────────────────────────

export interface EmailConfig {
  fromAddress?: string
  fromName?: string
  replyTo?: string
}

export interface SmsSendResult {
  sent: boolean
  skipped?: boolean
  error?: string
}

export interface SmsAdapter {
  isConfigured?: () => boolean
  send: (input: {
    message: string
    to: string
    payload: Payload
    ticket: Record<string, unknown>
    client: Record<string, unknown>
  }) => Promise<SmsSendResult>
}

export interface SupportCapabilities {
  /** Optional SMS transport. The module never depends on a concrete provider. */
  sms?: {
    adapter: SmsAdapter
    buildMessage?: (input: {
      client: Record<string, unknown>
      ticket: Record<string, unknown>
    }) => string | Promise<string>
  }
  /** Native daily/weekly notification queue. */
  digests?: boolean
  /** Incoming email business adapter, protected and validated by the module. */
  inboundEmail?: {
    handle: (req: PayloadRequest, input: InboundEmailInput) => Promise<Response>
    secret?: string
    secretHeader?: string
  }
  /** Generate a short, editable display title after ticket creation. */
  aiTitles?: {
    generate: (payload: Payload, ticketId: number | string) => Promise<unknown>
  }
  /** Override the module's default resolved-ticket synthesis generator. */
  aiSummaries?: {
    generate: (payload: Payload, ticketId: number | string) => Promise<unknown>
  }
  /** Persist billing lines and their invoicing state. */
  detailedBilling?: boolean
  /** Persist pro-bono work and its estimated value. */
  volunteering?: boolean
  /** Best-effort cleanup of noisy messages after an inbound client reply. */
  threadCleanup?: {
    clean: (payload: Payload, ticketId: number | string, messageId: number | string) => Promise<unknown>
  }
  /** Deployment-specific project suggestion adapter. */
  projectSuggestions?: {
    suggest: (req: PayloadRequest) => Promise<Response>
  }
}

// ─── Plugin configuration ────────────────────────────────

export interface SupportPluginConfig {
  /** Enable/disable individual features (all enabled by default) */
  features?: SupportFeatures

  /** AI provider configuration */
  ai?: AIProviderConfig

  /** Email configuration for ticket notifications */
  email?: EmailConfig

  /** Shared rate-limit storage. Defaults to process-local memory. */
  rateLimitStore?: RateLimitStore | 'payload'

  /**
   * Automatic retention of the journals the plugin writes.
   *
   * The plugin registers a daily Payload Jobs task that deletes rows older
   * than the configured number of days. Set a value to 0 to keep that journal
   * forever (the manual `DELETE /api/support/purge-logs` endpoint stays
   * available either way, for `auth-logs` and `email-logs`).
   *
   * Defaults: auth-logs 180 days, email-logs 365 days, MCP audit log 180 days, cron `0 30 3 * * *`.
   *
   * `false` registers no task at all. That is the ONLY value that changes the
   * schema footprint: registering a task turns Payload's job queue on, which
   * adds the `payload-jobs` collection and the `payload-jobs-stats` global to
   * an app that had no jobs — two tables you would have to migrate. Pass
   * `false` if you would rather purge from your own cron, calling
   * `DELETE /api/support/purge-logs`. That endpoint does not reach the MCP
   * audit log, which only this task purges.
   */
  retention?: RetentionConfig | false

  /** Sequential ticket number formatting. */
  ticketNumber?: { prefix?: string; padding?: number }

  /** Optional generic capabilities backed by deployment-specific adapters. */
  capabilities?: SupportCapabilities

  /** Locale: 'fr' or 'en' (default: 'fr') */
  locale?: 'fr' | 'en'

  /** Nav group label in Payload admin sidebar */
  navGroup?: string

  /** Base path for admin views (default: '/support') */
  basePath?: string

  /** User collection slug for agent relationships (default: 'users') */
  userCollectionSlug?: string

  /**
   * Restrict Google OAuth auto-registration to specific email domains.
   * When set and non-empty, only emails matching one of these domains can
   * create an account via OAuth. Existing accounts are unaffected.
   * Example: ['acme.com', 'partner.org']
   */
  allowedEmailDomains?: string[]

  /** Skip injecting collections (use your own custom collections) */
  skipCollections?: boolean

  /** Skip injecting admin views (use your own custom views) */
  skipViews?: boolean

  /** Skip injecting endpoints (use your own custom API routes) */
  skipEndpoints?: boolean

  /** Collection slug overrides */
  collectionSlugs?: {
    tickets?: string
    ticketMessages?: string
    supportClients?: string
    timeEntries?: string
    cannedResponses?: string
    ticketActivityLog?: string
    satisfactionSurveys?: string
    knowledgeBase?: string
    chatMessages?: string
    pendingEmails?: string
    emailLogs?: string
    authLogs?: string
    webhookEndpoints?: string
    slaPolicies?: string
    macros?: string
    ticketStatuses?: string
    ticketFeedback?: string
    rateLimits?: string
    counters?: string
    mcpKeys?: string
    mcpAuditLogs?: string
    replyDrafts?: string
    /**
     * Collection attachments are uploaded to, when you bring your own. It needs
     * a `client` relationship to the portal accounts, set by your server.
     * Leave unset to use the plugin's private `ticket-attachments` collection.
     */
    media?: string
    /** Slug of the plugin's attachment collection (default: 'ticket-attachments') */
    attachments?: string
  }

  /** Settings of the plugin's own attachment collection. */
  attachments?: {
    /** Folder of the files, outside `public/` (default: 'private/ticket-attachments') */
    staticDir?: string
    /** Accepted types. SVG and HTML are left out on purpose. */
    mimeTypes?: string[]
  }

  /** Admin notification collection slug (default: 'admin-notifications') */
  notificationSlug?: string

  /** Custom component path for ticket conversation UI field */
  conversationComponent?: string

  /** Project collection slug — adds a project relationship to tickets (optional) */
  projectCollectionSlug?: string

  /** Documents upload collection slug — adds quote/invoice upload fields to tickets (optional) */
  documentsCollectionSlug?: string
}

// ─── Ticket data types ───────────────────────────────────

export interface TicketData {
  id: number | string
  ticketNumber: string
  subject: string
  status: string
  priority: string
  category?: string
  client?: number | string
  assignedTo?: number | string
  totalTimeMinutes?: number
  createdAt: string
  updatedAt: string
}

export interface MessageData {
  id: number | string
  ticket: number | string
  body: string
  bodyHtml?: string
  authorType: 'admin' | 'client' | 'email'
  isInternal?: boolean
  attachments?: Array<{ uploads?: Array<number | string>; file?: number | string }>
  createdAt: string
}

export interface TimeEntryData {
  id: number | string
  ticket: number | string
  minutes: number
  description?: string
  date: string
}

export interface ClientData {
  id: number | string
  email: string
  firstName: string
  lastName: string
  company?: string
  phone?: string
}

export interface CannedResponseData {
  id: number | string
  title: string
  body: string
  category?: string
}

export interface ActivityEntryData {
  id: number | string
  ticket: number | string
  action: string
  field?: string
  oldValue?: string
  newValue?: string
  actorType: 'admin' | 'client' | 'system'
  actorEmail?: string
  createdAt: string
}

export interface SatisfactionSurveyData {
  id: number | string
  ticket: number | string
  client: number | string
  rating: number
  comment?: string
}

export type TicketStatus =
  | 'open'
  | 'waiting_client'
  | 'resolved'
  | 'closed'
  | 'escalated'

export interface TicketFeedbackData {
  id: number | string
  ticket: number | string
  client?: number | string
  rating: number
  comment?: string
  submittedFrom?: 'portal' | 'email' | 'admin'
  createdAt: string
  updatedAt: string
}

// ─── Default feature values ──────────────────────────────

export const DEFAULT_FEATURES: Required<SupportFeatures> = {
  timeTracking: true,
  ai: true,
  satisfaction: true,
  chat: true,
  emailTracking: true,
  canned: true,
  merge: true,
  snooze: true,
  externalMessages: true,
  clientHistory: true,
  activityLog: true,
  splitTicket: true,
  scheduledReplies: true,
  autoClose: true,
  autoCloseDays: 7,
  roundRobin: false,
  sla: true,
  webhooks: true,
  macros: true,
  customStatuses: false,
  collisionDetection: true,
  signatures: true,
  chatbot: true,
  bulkActions: true,
  commandPalette: true,
  knowledgeBase: true,
  pendingEmails: true,
  authLogs: true,
  mcp: false,
}
