import type { CollectionConfig } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import { agentLinkedWhere } from '../utils/teamAccess'

// ─── Collection factory ──────────────────────────────────

export function createSatisfactionSurveysCollection(slugs: CollectionSlugs): CollectionConfig {
  return {
    slug: slugs.satisfactionSurveys,
    labels: {
      singular: 'Enquête satisfaction',
      plural: 'Enquêtes satisfaction',
    },
    admin: {
      hidden: true,
      group: 'Support',
      defaultColumns: ['source', 'rating', 'client', 'createdAt'],
    },
    fields: [
      {
        name: 'source',
        type: 'select',
        options: [
          { label: 'Ticket', value: 'ticket' },
          { label: 'Live Chat', value: 'live-chat' },
        ],
        defaultValue: 'ticket',
        required: true,
        label: 'Source',
        admin: {
          description: 'Ticket de support ou session de chat en direct',
        },
      },
      {
        name: 'ticket',
        type: 'relationship',
        relationTo: slugs.tickets,
        unique: true,
        label: 'Ticket',
        admin: {
          condition: (data) => data?.source === 'ticket',
        },
      },
      {
        name: 'chatSession',
        type: 'text',
        unique: true,
        label: 'Session Chat',
        admin: {
          condition: (data) => data?.source === 'live-chat',
          description: 'ID de la session live chat',
        },
      },
      {
        name: 'client',
        type: 'relationship',
        relationTo: slugs.supportClients,
        required: true,
        label: 'Client',
      },
      {
        name: 'rating',
        type: 'number',
        min: 1,
        max: 5,
        label: 'Note (1-5)',
        admin: {
          description: '1 = Très insatisfait, 5 = Très satisfait (CSAT)',
        },
      },
      {
        name: 'nps',
        type: 'number',
        min: 0,
        max: 10,
        label: 'NPS (0-10)',
        admin: {
          description: '« Recommanderiez-vous ? » — promoteur 9-10, passif 7-8, détracteur 0-6',
        },
      },
      {
        name: 'comment',
        type: 'textarea',
        label: 'Commentaire',
        admin: {
          description: 'Feedback libre du client',
        },
      },
    ],
    access: {
      create: ({ req }) => {
        if (req.user?.collection === slugs.users) return true
        if (req.user?.collection === slugs.supportClients) return true
        return false
      },
      read: async ({ req }) => {
        if (req.user?.collection === slugs.users) {
          return (await agentLinkedWhere(req.payload, slugs, req.user.id, { allowUnlinked: true })) ?? true
        }
        if (req.user?.collection === slugs.supportClients) {
          return { client: { equals: req.user.id } }
        }
        return false
      },
      update: () => false, // Surveys are immutable once submitted
      delete: async ({ req }) => {
        if (req.user?.collection !== slugs.users) return false
        return (await agentLinkedWhere(req.payload, slugs, req.user.id, { allowUnlinked: true })) ?? true
      },
    },
    timestamps: true,
  }
}
