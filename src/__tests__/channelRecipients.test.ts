import { describe, it, expect, vi } from 'vitest'
import type { EmailAdapter, Payload, SendEmailOptions } from 'payload'
import { withoutChannelRecipients } from '../utils/channelRecipients'

describe('withoutChannelRecipients', () => {
  it('filters every address shape, on an adapter given as a promise', async () => {
    const sendEmail = vi.fn(async (_message: SendEmailOptions) => undefined)
    const adapter: EmailAdapter = () => ({ name: 'x', defaultFromAddress: 'a@example.com', defaultFromName: 'A', sendEmail })
    const wrapped = await withoutChannelRecipients(Promise.resolve(adapter))!
    const email = wrapped({ payload: { logger: { warn: () => {} } } as unknown as Payload })

    await email.sendEmail({ subject: 'only a channel', to: 'Jean <1@whatsapp.channel>' })
    expect(sendEmail).not.toHaveBeenCalled()

    await email.sendEmail({
      subject: 'mixed',
      to: '1@messenger.channel, real@example.com',
      bcc: [{ name: 'J', address: '1@WhatsApp.Channel' }],
      replyTo: 'someone@whatsapp.channel.example.com',
    })
    expect(sendEmail.mock.calls[0]![0]).toMatchObject({
      to: ['real@example.com'], bcc: undefined, replyTo: 'someone@whatsapp.channel.example.com',
    })
  })
})
