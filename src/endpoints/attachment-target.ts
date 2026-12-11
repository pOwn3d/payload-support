import type { Endpoint } from 'payload'
import type { CollectionSlugs } from '../utils/slugs'
import { attachmentTarget } from '../utils/attachments'

/** GET /api/support/attachment-target — where the upload forms send their files. */
export function createAttachmentTargetEndpoint(slugs: CollectionSlugs): Endpoint {
  return {
    path: '/support/attachment-target',
    method: 'get',
    handler: (req) => {
      const collection = req.user?.collection
      if (collection !== slugs.users && collection !== slugs.supportClients) {
        return Response.json({ error: 'Unauthorized' }, { status: 401 })
      }
      return Response.json(attachmentTarget(slugs))
    },
  }
}
