import type { Endpoint } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import crypto, { createHmac } from 'crypto'
import { RateLimiter, type RateLimitStore } from '../utils/rateLimiter'
import { escapeHtml } from '../utils/emailTemplate'
import { dbFind, dbUpdate } from '../utils/db'
import { issueTwoFactorChallenge, normalizeEmail, twoFactorProofCookie, verifyTwoFactorChallenge } from '../utils/twoFactorChallenge'

function generateSecureCode(): string {
  // randomInt is uniform over [min, max): no modulo bias
  return String(crypto.randomInt(100000, 1000000))
}

function hashCode(code: string): string {
  const secret = process.env.PAYLOAD_SECRET
  if (!secret) {
    // Fail closed: never hash 2FA codes with an insecure, source-visible fallback.
    throw new Error('[support][2fa] PAYLOAD_SECRET is not set — refusing to operate 2FA with an insecure fallback secret')
  }
  return createHmac('sha256', secret).update(code).digest('hex')
}

/**
 * POST /api/support/2fa
 * Send or verify a 2FA code.
 */
export function createAuth2faEndpoint(slugs: CollectionSlugs, store?: RateLimitStore): Endpoint {
  const sendLimiter = new RateLimiter(60 * 60 * 1000, 3, store, '2fa:send')
  const verifyLimiter = new RateLimiter(15 * 60 * 1000, 5, store, '2fa:verify')
  return {
    path: '/support/2fa',
    method: 'post',
    handler: async (req) => {
      try {
        const payload = req.payload
        let body: { action?: string; email?: string; code?: string; challenge?: string }
        try {
          body = await req.json!()
        } catch {
          return Response.json({ error: 'Invalid JSON body' }, { status: 400 })
        }
        const { action, email, code, challenge } = body

        if (!action || !email) {
          return Response.json({ error: 'Paramètres manquants' }, { status: 400 })
        }

        // Both limiters are keyed on the SAME normalized address the challenge is
        // signed over. Keyed on the raw input, one challenge bought one budget per
        // casing variant of the address it was minted for.
        const limiterKey = normalizeEmail(email)

        /**
         * A challenge is a 10-minute proof that the password step succeeded. It
         * is refreshed on every accepted `send` so it outlives exactly as long as
         * the code that send just minted: without this, a resend late in the
         * window produced a code whose challenge expired before the user could
         * type it, and `verify` answered 401 on a perfectly valid code.
         *
         * Returned on EVERY `send` reply, including the throttled and the
         * unknown-address ones, so the response shape never tells the caller
         * whether the account exists.
         */
        const sendResponse = (): Response => {
          let refreshed: string | undefined
          try {
            refreshed = issueTwoFactorChallenge(email)
          } catch {
            // PAYLOAD_SECRET vanished mid-flight: answer without a challenge.
          }
          return Response.json({
            success: true,
            message: 'Si un compte existe, un code a été envoyé.',
            ...(refreshed ? { challenge: refreshed } : {}),
          })
        }

        if (action === 'send') {
          // The challenge is checked BEFORE the limiter on purpose: the limiter
          // is keyed on the VICTIM's email, so letting an unauthenticated caller
          // reach it is what made the lockout possible. No challenge, no budget
          // consumed, no mail sent, no code overwritten.
          if (!verifyTwoFactorChallenge(email, challenge)) {
            return Response.json(
              { error: 'Authentification requise avant l\'envoi d\'un code.' },
              { status: 401 },
            )
          }

          if (await sendLimiter.check(limiterKey, req)) {
            return sendResponse()
          }

          const clients = await dbFind(payload, slugs.supportClients, {
            where: { email: { equals: email } },
            limit: 1,
            depth: 0,
            overrideAccess: true,
          })

          if (clients.docs.length === 0) {
            return sendResponse()
          }

          const client = clients.docs[0] as any
          const plainCode = generateSecureCode()
          const twoFactorCode = hashCode(plainCode)
          const twoFactorExpiry = new Date(Date.now() + 10 * 60 * 1000).toISOString()

          await dbUpdate(payload, slugs.supportClients, {
            id: client.id,
            data: { twoFactorCode, twoFactorExpiry },
            overrideAccess: true,
          })

          await payload.sendEmail({
            to: email,
            subject: 'Code de vérification — Support',
            html: `<div style="font-family: system-ui, sans-serif; max-width: 600px; margin: 0 auto;">
              <p>Bonjour <strong>${escapeHtml(client.firstName || '')}</strong>,</p>
              <p>Votre code de vérification :</p>
              <div style="text-align: center; margin: 24px 0;">
                <span style="display: inline-block; font-size: 32px; font-weight: 900; letter-spacing: 8px; padding: 16px 32px; border: 3px solid #000; border-radius: 16px; background: #FFD600;">
                  ${plainCode}
                </span>
              </div>
              <p style="font-size: 13px; color: #6b7280;">Ce code est valable 10 minutes.</p>
            </div>`,
          })

          return sendResponse()
        }

        if (action === 'verify') {
          // Same proof, same reason, same position as `send` above: the limiter
          // below is keyed on the VICTIM's email, so an unauthenticated caller
          // able to reach it could burn the 5 attempts and leave the victim —
          // holding the right password AND the right code — locked out of the
          // only route that clears the 2FA gate, renewably, every 15 minutes.
          // Only `send` got this guard in the previous pass; `verify` is the
          // other half of the same door.
          if (!verifyTwoFactorChallenge(email, challenge)) {
            return Response.json(
              { error: 'Authentification requise avant la vérification d\'un code.' },
              { status: 401 },
            )
          }

          if (!code) {
            return Response.json({ error: 'Code manquant' }, { status: 400 })
          }

          if (await verifyLimiter.check(limiterKey, req)) {
            return Response.json(
              { error: 'Trop de tentatives. Réessayez dans 15 minutes.' },
              { status: 429 },
            )
          }

          const clients = await dbFind(payload, slugs.supportClients, {
            where: { email: { equals: email } },
            limit: 1,
            depth: 0,
            overrideAccess: true,
          })

          if (clients.docs.length === 0) {
            return Response.json({ error: 'Code incorrect' }, { status: 400 })
          }

          const client = clients.docs[0] as any
          const storedCode = client.twoFactorCode
          const storedExpiry = client.twoFactorExpiry

          if (!storedCode || !storedExpiry) {
            return Response.json({ error: 'Aucun code en attente' }, { status: 400 })
          }

          if (new Date() > new Date(storedExpiry)) {
            await dbUpdate(payload, slugs.supportClients, {
              id: client.id,
              data: { twoFactorCode: '', twoFactorExpiry: null },
              overrideAccess: true,
            })
            return Response.json({ error: 'Code expiré. Veuillez en demander un nouveau.' }, { status: 400 })
          }

          // Hash the submitted code and compare with stored hash (constant-time)
          const submittedHash = hashCode(String(code).padStart(6, '0'))
          const enc = new TextEncoder()
          const submittedBuffer = enc.encode(submittedHash)
          const storedBuffer = enc.encode(storedCode)
          if (submittedBuffer.length !== storedBuffer.length || !crypto.timingSafeEqual(submittedBuffer, storedBuffer)) {
            return Response.json({ error: 'Code incorrect' }, { status: 400 })
          }

          const verifiedAt = new Date()
          await dbUpdate(payload, slugs.supportClients, {
            id: client.id,
            data: { twoFactorCode: '', twoFactorExpiry: null, twoFactorVerifiedAt: verifiedAt.toISOString() },
            overrideAccess: true,
          })

          // `req` is REQUIRED here: PayloadRateLimitStore throws without it, and
          // this reset runs after the marker was written — a throw turned a
          // successful verification into a 500 for the caller.
          await verifyLimiter.reset(limiterKey, req)

          return Response.json(
            { success: true, verified: true },
            { headers: { 'Set-Cookie': twoFactorProofCookie(client.id, verifiedAt) } },
          )
        }

        return Response.json({ error: 'Action invalide' }, { status: 400 })
      } catch (err) {
        console.error('[2fa] Error:', err)
        return Response.json({ error: 'Erreur interne' }, { status: 500 })
      }
    },
  }
}
