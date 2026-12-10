import { describe, expect, it } from 'vitest'
import { hasCodeBlocks, htmlToText } from '../components/TicketConversation/components/CodeBlock'

describe('htmlToText — plain text read from a message body', () => {
  it('keeps one line per block and drops the tags', () => {
    expect(htmlToText('<p>one</p><ul><li><b>two</b></li></ul>three<br/>four')).toBe('one\ntwo\nthree\nfour')
  })

  it('decodes the common entities', () => {
    expect(htmlToText('a&nbsp;&lt;b&gt; &amp; &quot;c&quot; &#39;d&#39;')).toBe('a <b> & "c" \'d\'')
  })

  it('decodes each entity once, so written entities stay readable', () => {
    expect(htmlToText('type &amp;lt; or &amp;quot; here')).toBe('type &lt; or &quot; here')
  })

  it('finds a fenced block written across paragraphs', () => {
    expect(hasCodeBlocks(htmlToText('<p>```</p><p>x = 1</p><p>```</p>'))).toBe(true)
  })
})
