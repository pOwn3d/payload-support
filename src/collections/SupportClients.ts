import type { CollectionConfig, CollectionAfterChangeHook, CollectionBeforeLoginHook } from 'payload'
import { APIError } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import type { SupportCapabilities } from '../types'
import { escapeHtml, emailWrapper, emailButton, emailParagraph } from '../utils/emailTemplate'
import { readSupportSettings } from '../utils/readSettings'
import { hasTwoFactorProof } from '../utils/twoFactorChallenge'
import { onceCommitted, rollbackHooks } from '../utils/transaction'

// ─── Hooks ───────────────────────────────────────────────

function createSendInvitationOnCreate(slugs: CollectionSlugs): CollectionAfterChangeHook {
  return async ({ doc, operation, req }) => {
    if (operation !== 'create') return doc

    // Only when an admin creates the client (not self-registration)
    if (req.user?.collection !== slugs.users) return doc

    // After the commit: the reset token cannot be stored on an uncommitted row.
    await onceCommitted(req, async () => {
    try {
      const { payload } = req
      const settings = await readSupportSettings(payload)

      // Generate reset token without sending the default forgotPassword email
      const token = await payload.forgotPassword({
        collection: slugs.supportClients,
        data: { email: doc.email },
        disableEmail: true,
      })

      const baseUrl = process.env.NEXT_PUBLIC_SERVER_URL || ''
      const resetUrl = `${baseUrl}/support/reset-password?token=${token}`

      const replyTo = settings.email.replyToAddress || process.env.SUPPORT_EMAIL || ''
      await payload.sendEmail({
        to: doc.email,
        ...(replyTo ? { replyTo } : {}),
        subject: 'Activez votre compte support',
        html: emailWrapper('Bienvenue sur votre espace support', [
          emailParagraph(`Bonjour <strong>${escapeHtml(doc.firstName || '')}</strong>,`),
          emailParagraph('Un espace support a ete cree pour vous. Vous pourrez y soumettre vos demandes, suivre vos tickets et echanger directement avec notre equipe.'),
          emailParagraph('Pour activer votre compte, cliquez sur le bouton ci-dessous pour definir votre mot de passe :'),
          emailButton('Definir mon mot de passe', resetUrl),
          `<table cellpadding="0" cellspacing="0" border="0" width="100%" style="margin: 20px 0;">
            <tr><td style="padding: 6px 0; font-size: 14px; color: #374151; line-height: 1.6;">&#8226; Soumettre des demandes de support</td></tr>
            <tr><td style="padding: 6px 0; font-size: 14px; color: #374151; line-height: 1.6;">&#8226; Suivre l'avancement de vos tickets en temps reel</td></tr>
            <tr><td style="padding: 6px 0; font-size: 14px; color: #374151; line-height: 1.6;">&#8226; Joindre des fichiers et captures d'ecran</td></tr>
            <tr><td style="padding: 6px 0; font-size: 14px; color: #374151; line-height: 1.6;">&#8226; Consulter l'historique complet de vos echanges</td></tr>
          </table>`,
          emailParagraph('<span style="font-size: 13px; color: #6b7280;">Ce lien est valable 1 heure.</span>'),
        ].join('')),
      })

      // Invitation email sent successfully
    } catch (err) {
      console.error('[support-clients] Failed to send invitation email:', err)
    }
    })

    return doc
  }
}

// ─── 2FA enforcement ─────────────────────────────────────

// A successful /support/2fa "verify" stamps `twoFactorVerifiedAt` and gives the browser the
// matching proof cookie. Login needs both, then consumes the marker (single-use).
/**
 * Enforce 2FA at the auth layer for EVERY login path (custom endpoint AND the
 * native /api/<collection>/login), closing the bypass where a token was issued
 * before any 2FA check. Payload verifies the password BEFORE beforeLogin, and
 * throwing here rolls back the session it just created — so no token is issued.
 */
function createEnforce2FA(slugs: CollectionSlugs): CollectionBeforeLoginHook {
  return async ({ req, user }) => {
    if (!(user as { twoFactorEnabled?: boolean })?.twoFactorEnabled) return user
    const verifiedAt = (user as { twoFactorVerifiedAt?: string | null }).twoFactorVerifiedAt
    if (!hasTwoFactorProof(req.headers, user.id, verifiedAt)) {
      // Credentials valid, but a fresh 2FA verification is required.
      throw new APIError('2FA_REQUIRED', 401)
    }
    // Single-use: consume the marker so the verified window can't be replayed.
    await req.payload.update({
      collection: slugs.supportClients,
      id: user.id,
      data: { twoFactorVerifiedAt: null },
      req,
      overrideAccess: true,
    })
    ;(user as { twoFactorVerifiedAt?: string | null }).twoFactorVerifiedAt = null
    return user
  }
}

/**
 * Field-level write guard for the commercial / security fields.
 *
 * `access.update` on this collection intentionally lets a support-client PATCH
 * their OWN document (the portal profile page writes firstName, phone, the
 * notification toggles and the 2FA switch). Payload persists every other field of
 * that same PATCH too, so without a field guard a client could self-promote
 * (`tier`), rewrite the sales notes, or — worst — set `googleId`, which the Google
 * OAuth callback resolves BEFORE the email and would hand them another account.
 *
 * Internal writers (2FA endpoints, OAuth linking, beforeLogin) all go through
 * `overrideAccess: true`, which bypasses field access, so they are unaffected.
 * `twoFactorEnabled` is deliberately NOT locked: it is a legitimate self-service
 * toggle on the portal profile page.
 */
function createAdminOnlyFieldUpdate(slugs: CollectionSlugs) {
  return ({ req }: { req: { user?: { collection?: string } | null } }) =>
    req.user?.collection === slugs.users
}

// ─── Collection factory ──────────────────────────────────

export function createSupportClientsCollection(
  slugs: CollectionSlugs,
  options?: { capabilities?: SupportCapabilities },
): CollectionConfig {
  const adminOnlyFieldUpdate = createAdminOnlyFieldUpdate(slugs)
  return {
    slug: slugs.supportClients,
    labels: {
      singular: 'Client Support',
      plural: 'Clients Support',
    },
    auth: {
      tokenExpiration: 7200, // 2 hours
      maxLoginAttempts: 10,
      lockTime: 300 * 1000, // 5 minutes
      cookies: {
        secure: process.env.NODE_ENV === 'production',
        sameSite: 'Lax',
      },
      forgotPassword: {
        generateEmailSubject: () => 'Reinitialisation de votre mot de passe',
        generateEmailHTML: (args) => {
          const token = args?.token || ''
          const user = args?.user as { firstName?: string } | undefined
          const baseUrl = process.env.NEXT_PUBLIC_SERVER_URL || ''
          const resetUrl = `${baseUrl}/support/reset-password?token=${token}`
          const name = user?.firstName || ''

          return emailWrapper('Reinitialisation de mot de passe', [
            emailParagraph(`Bonjour${name ? ` <strong>${escapeHtml(name)}</strong>` : ''},`),
            emailParagraph('Vous avez demande la reinitialisation de votre mot de passe pour votre espace support.'),
            emailParagraph('Cliquez sur le bouton ci-dessous pour definir un nouveau mot de passe :'),
            emailButton('Definir mon mot de passe', resetUrl),
            emailParagraph('<span style="font-size: 13px; color: #6b7280;">Ce lien est valable 1 heure. Si vous n\'avez pas effectue cette demande, vous pouvez ignorer cet email.</span>'),
          ].join(''))
        },
      },
    },
    admin: {
      useAsTitle: 'company',
      group: 'Support',
      defaultColumns: ['company', 'email', 'firstName', 'lastName', 'createdAt'],
    },
    // Replaces Payload's route of the same name: portal accounts are never created by "first
    // user" registration. They come from staff, Google sign-in, a ticket owner inviting a
    // collaborator, the conversation import and channel webhooks, or the host's own code.
    endpoints: [
      {
        path: '/first-register',
        method: 'post',
        handler: () => Response.json({ errors: [{ message: 'Forbidden' }] }, { status: 403 }),
      },
    ],
    fields: [
      {
        // Merged with Payload's auth email field: the address identifies the account
        // (tickets, invitations, Google sign-in), so only staff change it.
        name: 'email',
        type: 'email',
        required: true,
        access: { update: adminOnlyFieldUpdate },
      },
      {
        type: 'row',
        fields: [
          {
            name: 'company',
            type: 'text',
            required: true,
            label: 'Entreprise',
            admin: { width: '50%' },
          },
          {
            name: 'phone',
            type: 'text',
            label: 'Telephone',
            admin: { width: '50%' },
          },
        ],
      },
      {
        type: 'row',
        fields: [
          {
            name: 'firstName',
            type: 'text',
            required: true,
            label: 'Prenom',
            admin: { width: '50%' },
          },
          {
            name: 'lastName',
            type: 'text',
            required: true,
            label: 'Nom',
            admin: { width: '50%' },
          },
        ],
      },
      {
        type: 'row',
        fields: [
          {
            name: 'city',
            type: 'text',
            label: 'Ville',
            admin: { width: '50%' },
          },
          {
            name: 'country',
            type: 'text',
            label: 'Pays',
            admin: { width: '50%' },
          },
        ],
      },
      {
        name: 'additionalContacts',
        type: 'array',
        label: 'Contacts additionnels',
        labels: {
          singular: 'Contact',
          plural: 'Contacts',
        },
        fields: [
          {
            type: 'row',
            fields: [
              {
                name: 'email',
                type: 'email',
                required: true,
                label: 'Email',
                admin: { width: '50%' },
              },
              {
                name: 'name',
                type: 'text',
                label: 'Nom',
                admin: { width: '50%' },
              },
            ],
          },
        ],
      },
      {
        name: 'opportunities',
        type: 'textarea',
        label: 'Opportunites commerciales',
        access: {
          // Admin-only: never serialize commercial notes onto the client's own doc.
          read: ({ req }) => req.user?.collection === slugs.users,
          update: adminOnlyFieldUpdate,
        },
        admin: {
          description: 'Notes commerciales (visible uniquement par les admins)',
        },
      },
      {
        name: 'tier',
        type: 'select',
        label: 'Plan',
        access: { update: adminOnlyFieldUpdate },
        options: [
          { label: 'Free', value: 'free' },
          { label: 'Basic', value: 'basic' },
          { label: 'Pro', value: 'pro' },
          { label: 'Enterprise', value: 'enterprise' },
        ],
        admin: { position: 'sidebar' },
      },
      {
        name: 'accountManager',
        type: 'relationship',
        relationTo: slugs.users,
        label: 'Agent referent',
        access: { update: adminOnlyFieldUpdate },
        admin: { position: 'sidebar' },
      },
      {
        name: 'twoFactorEnabled',
        type: 'checkbox',
        defaultValue: false,
        label: '2FA active',
        admin: {
          description: 'Verification par email a chaque connexion',
          position: 'sidebar',
        },
      },
      {
        name: 'twoFactorCode',
        type: 'text',
        access: { update: adminOnlyFieldUpdate },
        admin: { hidden: true },
      },
      {
        name: 'twoFactorExpiry',
        type: 'date',
        access: { update: adminOnlyFieldUpdate },
        admin: { hidden: true },
      },
      {
        // Set by /support/2fa "verify"; gates login via the beforeLogin hook.
        name: 'twoFactorVerifiedAt',
        type: 'date',
        access: { update: adminOnlyFieldUpdate },
        admin: { hidden: true },
      },
      {
        // Google OAuth subject id — accounts are linked by this, not email alone.
        name: 'googleId',
        type: 'text',
        index: true,
        access: { update: adminOnlyFieldUpdate },
        admin: { hidden: true },
      },
      {
        name: 'notifyOnReply',
        type: 'checkbox',
        defaultValue: true,
        label: 'Notifications reponses',
        admin: {
          description: 'Recevoir un email a chaque reponse du support',
          position: 'sidebar',
        },
      },
      {
        name: 'notifyOnStatusChange',
        type: 'checkbox',
        defaultValue: true,
        label: 'Notifications statut',
        admin: {
          description: 'Recevoir un email quand le statut d\'un ticket change',
          position: 'sidebar',
        },
      },
      {
        name: 'notifyReminders',
        type: 'checkbox',
        defaultValue: true,
        label: 'Notifications rappels',
        admin: {
          description: 'Recevoir un email pour les rappels',
          position: 'sidebar',
        },
      },
      {
        name: 'notifyResolution',
        type: 'checkbox',
        defaultValue: true,
        label: 'Notifications resolution',
        admin: {
          description: 'Recevoir un email a la resolution d\'un ticket',
          position: 'sidebar',
        },
      },
      {
        name: 'notifyNews',
        type: 'checkbox',
        defaultValue: false,
        label: 'Notifications actualites',
        admin: {
          description: 'Recevoir les actualites et nouveautes',
          position: 'sidebar',
        },
      },
      {
        name: 'notificationFrequency',
        type: 'select',
        defaultValue: 'immediate',
        label: 'Frequence des notifications',
        options: [
          { label: 'Immediate', value: 'immediate' },
          { label: 'Quotidienne', value: 'daily' },
          { label: 'Hebdomadaire', value: 'weekly' },
        ],
        admin: { position: 'sidebar' },
      },
      {
        name: 'notes',
        type: 'textarea',
        label: 'Notes internes',
        access: {
          // Admin-only: never serialize internal notes onto the client's own doc.
          read: ({ req }) => req.user?.collection === slugs.users,
          update: adminOnlyFieldUpdate,
        },
        admin: {
          description: 'Visible uniquement par les admins',
          position: 'sidebar',
        },
      },
      ...(options?.capabilities?.sms ? [
        {
          name: 'notifyBySmsChannel',
          type: 'checkbox' as const,
          defaultValue: false,
          label: 'Canal SMS activé',
          admin: { position: 'sidebar' as const },
        },
      ] : []),
      ...(options?.capabilities?.aiTitles || options?.capabilities?.aiSummaries ? [
        {
          name: 'preferredFormality',
          type: 'select' as const,
          defaultValue: 'auto',
          label: 'Formule IA',
          options: [
            { label: 'Auto', value: 'auto' },
            { label: 'Tutoiement', value: 'tutoyer' },
            { label: 'Vouvoiement', value: 'vouvoyer' },
          ],
          admin: { position: 'sidebar' as const },
        },
        {
          name: 'preferredTone',
          type: 'select' as const,
          defaultValue: 'auto',
          label: 'Ton IA',
          options: [
            { label: 'Auto', value: 'auto' },
            { label: 'Neutre / professionnel', value: 'neutre' },
            { label: 'Amical', value: 'amical' },
            { label: 'Direct / concis', value: 'direct' },
            { label: 'Formel', value: 'formel' },
          ],
          admin: { position: 'sidebar' as const },
        },
        { name: 'lastRewriteStyle', type: 'text' as const, admin: { hidden: true } },
      ] : []),
    ],
    hooks: {
      ...rollbackHooks,
      beforeLogin: [createEnforce2FA(slugs)],
      afterChange: [createSendInvitationOnCreate(slugs)],
    },
    access: {
      create: ({ req }) => req.user?.collection === slugs.users,
      update: ({ req }) => {
        if (req.user?.collection === slugs.users) return true
        if (req.user?.collection === slugs.supportClients) {
          return { id: { equals: req.user.id } }
        }
        return false
      },
      delete: ({ req }) => req.user?.collection === slugs.users,
      unlock: ({ req }) => req.user?.collection === slugs.users,
      read: ({ req }) => {
        if (req.user?.collection === slugs.users) return true
        if (req.user?.collection === slugs.supportClients) {
          return { id: { equals: req.user.id } }
        }
        return false
      },
    },
    timestamps: true,
  }
}
