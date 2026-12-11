/**
 * Turn plain text into the HTML the editor expects. The editor writes its
 * content with `innerHTML`, so anything that is not meant to be markup (client
 * fields, message bodies, AI output) goes through here first.
 */
export function plainTextToEditorHtml(text: string): string {
  return text
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/\n/g, '<br/>')
}
