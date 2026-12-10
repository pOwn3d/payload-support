import type { CollectionConfig } from 'payload'
import type { CollectionSlugs } from '../utils/slugs.js'
import { agentClientSummaryWhere } from '../utils/teamAccess'

/**
 * Client Intelligence Summaries
 * Stores AI-generated summaries per client: recurring topics, patterns, satisfaction trends.
 * Summaries are cached and refreshed on-demand or when a ticket is resolved.
 */
export function createClientSummariesCollection(slugs: CollectionSlugs): CollectionConfig {
  return {
    slug: 'client-summaries',
    labels: { singular: 'Résumé client', plural: 'Résumés clients' },
    admin: {
      group: 'Support',
      hidden: true, // Not directly editable — managed via API
      defaultColumns: ['client', 'generatedAt', 'ticketCount'],
      useAsTitle: 'clientName',
    },
    fields: [
      {
        name: 'client',
        type: 'relationship',
        relationTo: slugs.supportClients,
        required: true,
        index: true,
        label: 'Client',
      },
      {
        name: 'clientName',
        type: 'text',
        label: 'Nom client',
        admin: { readOnly: true },
      },
      // ── AI-generated content ──
      {
        name: 'summary',
        type: 'textarea',
        label: 'Résumé global',
        admin: { readOnly: true },
      },
      {
        name: 'recurringTopics',
        type: 'json',
        label: 'Sujets récurrents',
        admin: { readOnly: true },
        // Array of { topic: string, count: number, lastSeen: string }
      },
      {
        name: 'patterns',
        type: 'json',
        label: 'Patterns détectés',
        admin: { readOnly: true },
        // Array of strings: "Revient souvent pour X", "Préfère le tutoiement", etc.
      },
      {
        name: 'keyFacts',
        type: 'json',
        label: 'Faits clés',
        admin: { readOnly: true },
        // Array of strings: "Hébergé chez OVH", "Site WordPress", etc.
      },
      {
        name: 'nextActions',
        type: 'array',
        label: 'Prochaines actions suggérées',
        admin: { description: 'Liste des actions suggérées par l\'IA' },
        fields: [
          { name: 'label', type: 'text', required: true },
          {
            name: 'priority',
            type: 'select',
            options: ['now', 'today', 'this-week'],
            defaultValue: 'today',
          },
          { name: 'done', type: 'checkbox', defaultValue: false },
        ],
      },
      // ── Stats ──
      {
        name: 'ticketCount',
        type: 'number',
        label: 'Nombre de tickets analysés',
        defaultValue: 0,
        admin: { readOnly: true },
      },
      {
        name: 'messageCount',
        type: 'number',
        label: 'Nombre de messages analysés',
        defaultValue: 0,
        admin: { readOnly: true },
      },
      {
        name: 'averageSatisfaction',
        type: 'number',
        label: 'Satisfaction moyenne',
        admin: { readOnly: true },
      },
      {
        name: 'firstTicketAt',
        type: 'date',
        label: 'Premier ticket',
        admin: { readOnly: true },
      },
      {
        name: 'lastTicketAt',
        type: 'date',
        label: 'Dernier ticket',
        admin: { readOnly: true },
      },
      // ── Meta ──
      {
        name: 'generatedAt',
        type: 'date',
        label: 'Généré le',
        admin: { readOnly: true, date: { displayFormat: 'dd/MM/yyyy HH:mm' } },
      },
      {
        name: 'aiModel',
        type: 'text',
        label: 'Modèle IA utilisé',
        admin: { readOnly: true },
      },
    ],
    // Staff-only, on the SAME source of truth as every other collection and as
    // `requireAdmin`: `slugs.users`. The literal `'users'` this used to compare
    // against is the DEFAULT slug, not the configured one — on a host app whose
    // staff collection is renamed (`collectionSlugs.users: 'admins'`) it named
    // the front-office collection instead, opening read/create/update/delete on
    // AI-generated client intelligence to it while locking the real agents out.
    access: {
      create: ({ req }) => req.user?.collection === slugs.users,
      read: async ({ req }) => {
        if (req.user?.collection !== slugs.users) return false
        return (await agentClientSummaryWhere(req.payload, slugs, req.user.id)) ?? true
      },
      update: async ({ req }) => {
        if (req.user?.collection !== slugs.users) return false
        return (await agentClientSummaryWhere(req.payload, slugs, req.user.id)) ?? true
      },
      delete: async ({ req }) => {
        if (req.user?.collection !== slugs.users) return false
        return (await agentClientSummaryWhere(req.payload, slugs, req.user.id)) ?? true
      },
    },
    timestamps: true,
  }
}
