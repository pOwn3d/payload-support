import type { Config, EmailAdapter, SendEmailOptions } from 'payload'

/**
 * Contacts created by the inbound channel webhook only have a made-up address
 * (`<sender>@<provider>.channel`). `.channel` is a real top-level domain: mail
 * sent there leaves the machine for whoever owns it, so it is never addressed.
 */
const CHANNEL_ADDRESS = /@(?:whatsapp|messenger)\.channel\s*>?\s*$/i

/** Callers that record or report a delivery must check this first: the adapter drops it silently. */
export function isChannelAddress(address: string | null | undefined): boolean {
  return CHANNEL_ADDRESS.test(address ?? '')
}

type Recipients = SendEmailOptions['to']

function withoutChannel(value: Recipients): Recipients {
  if (!value) return value
  const list = (Array.isArray(value) ? value : [value]).flatMap((entry) =>
    typeof entry === 'string' ? entry.split(',').map((address) => address.trim()) : [entry],
  )
  const kept = list.filter((entry) => !CHANNEL_ADDRESS.test(typeof entry === 'string' ? entry : entry.address))
  if (kept.length === list.length) return value
  return kept.length > 0 ? (kept as Recipients) : undefined
}

/** Wrap the host's email adapter so that every send, from any code path, is filtered. */
export function withoutChannelRecipients(email: Config['email']): Config['email'] {
  if (!email) return email
  const wrap = (adapter: EmailAdapter): EmailAdapter => (args) => {
    const initialized = adapter(args)
    return {
      ...initialized,
      sendEmail: async (message) => {
        const to = withoutChannel(message.to)
        if (message.to && !to) {
          args.payload.logger.warn(`[support] Email not sent, channel contact without a mailbox: ${message.subject}`)
          return undefined
        }
        return initialized.sendEmail({
          ...message,
          to,
          cc: withoutChannel(message.cc),
          bcc: withoutChannel(message.bcc),
          replyTo: withoutChannel(message.replyTo),
        })
      },
    }
  }
  return email instanceof Promise ? email.then(wrap) : wrap(email)
}
