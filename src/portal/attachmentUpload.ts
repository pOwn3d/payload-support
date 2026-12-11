/**
 * Upload of a message attachment, shared by the portal and the admin screens.
 * No import on purpose: the portal is copied into the host application.
 */
export type UploadedAttachment = Record<string, number | number[]>

/** The populated files of a message, whichever field of the row carries them. */
export function attachedFiles<T>(rows: Array<{ uploads?: T[] | null; file?: T }> | null | undefined): Array<Exclude<T, number | string | null | undefined>> {
  return (rows ?? [])
    .flatMap((row) => (row.uploads?.length ? row.uploads : [row.file]))
    .filter((file): file is Exclude<T, number | string | null | undefined> => typeof file === 'object' && file !== null)
}

/**
 * Uploads `files` and returns the rows to put in the message's `attachments`.
 * Throws as soon as one file is refused, so that no message leaves without it.
 */
export async function uploadAttachments(files: File[]): Promise<UploadedAttachment[]> {
  if (files.length === 0) return []
  const targetRes = await fetch('/api/support/attachment-target', { credentials: 'include' })
  if (!targetRes.ok) throw new Error('Envoi de fichiers indisponible.')
  const { collection, field } = (await targetRes.json()) as { collection: string; field: string }

  const rows: UploadedAttachment[] = []
  for (const file of files) {
    const formData = new FormData()
    formData.append('file', file)
    formData.append('_payload', JSON.stringify({ alt: file.name }))
    const res = await fetch(`/api/${collection}`, { method: 'POST', credentials: 'include', body: formData })
    const id = res.ok ? (await res.json()).doc?.id : undefined
    if (!id) throw new Error(`Fichier refusé : ${file.name}`)
    rows.push({ [field]: field === 'file' ? id : [id] })
  }
  return rows
}
