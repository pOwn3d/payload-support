import sanitizeHtml from 'sanitize-html'
import { describe, expect, it } from 'vitest'
import { emailRichContent } from '../utils/emailTemplate'

const config = { websiteUrl: 'https://example.test' }

interface Element {
  tag: string
  attribs: Record<string, string>
}

/** Parses the output the way a mail client would, and lists its elements. */
function elementsOf(html: string): Element[] {
  const elements: Element[] = []
  sanitizeHtml(html, {
    allowedTags: false,
    allowedAttributes: false,
    allowVulnerableTags: true,
    transformTags: {
      '*': (tagName, attribs) => {
        elements.push({ tag: tagName.toLowerCase(), attribs: { ...attribs } })
        return { tagName, attribs }
      },
    },
  })
  return elements
}

function expectOnlyInertMarkup(input: string) {
  const elements = elementsOf(emailRichContent(input, config))
  for (const { tag, attribs } of elements) {
    expect(['script', 'style', 'iframe', 'embed', 'object']).not.toContain(tag)
    for (const [name, value] of Object.entries(attribs)) {
      expect(name.toLowerCase().startsWith('on')).toBe(false)
      // Browsers ignore blanks and control characters inside a URL scheme.
      const compact = Array.from(value).filter((char) => char > ' ').join('').toLowerCase()
      expect(compact).not.toMatch(/^(javascript|vbscript|data:text)/)
    }
  }
}

describe('emailRichContent — only allowed markup reaches the email', () => {
  it.each([
    ['script element', '<script>run()</script>'],
    ['script with spaced, upper-case tags', '<SCRIPT >run()</SCRIPT >'],
    ['script without end tag', '<script src="https://example.test/a.js">'],
    ['nested script fragments', '<scr<script></script>ipt>run()</script>'],
    ['style with a spaced end tag', '<style>p{display:none}</style >'],
    ['iframe', '<iframe src="https://example.test"></iframe>'],
    ['iframe without end tag', '<IFRAME/src="https://example.test">'],
    ['nested iframe fragments', '<ifr<iframe></iframe>ame src="https://example.test">'],
    ['embed', '<EMBED src="a.bin">'],
    ['object', '<object data="a.bin"><param name="a" value="b"></object >'],
  ])('drops the %s', (_label, input) => {
    expectOnlyInertMarkup(`<p>before</p>${input}<p>after</p>`)
  })

  it.each([
    ['unquoted', '<img src="a.png" onerror=run()>'],
    ['slash separated', '<img/onerror=run() src="a.png">'],
    ['upper-case and spaced', '<p ONCLICK = "run()">x</p>'],
    ['single-quoted', "<span onmouseover='run()'>x</span>"],
    ['repeated prefix', '<p oonclick="x"nclick="run()">x</p>'],
  ])('drops an event handler attribute (%s)', (_label, input) => {
    expectOnlyInertMarkup(input)
  })

  it.each([
    'javascript:run()',
    'JaVaScRiPt:run()',
    '  java\tscript:run()',
    '&#106;avascript:run()',
    'javasjavascript:cript:run()',
    'vbscript:run()',
    'data:text/html,x',
  ])('drops the link target %j', (href) => {
    expectOnlyInertMarkup(`<a href="${href}">x</a>`)
    expectOnlyInertMarkup(`<a href=${href.replace(/\s/g, '')}>x</a>`)
  })

  it.each([
    ['link', '<a href="java style=" title="script:run()">x</a>'],
    ['image', '<img src="java style=" alt="script:run()">'],
  ])('never joins two attribute values when restyling (%s)', (_label, input) => {
    expectOnlyInertMarkup(input)
  })

  it('keeps a tag whole when an attribute value spans lines next to a code block', () => {
    const output = emailRichContent(
      '<p>```</p><p>code</p><p>```</p><a title="one style\ntwo" href="https://example.test">x</a>',
      config,
    )
    const link = elementsOf(output).find(({ tag }) => tag === 'a')

    expect(link?.attribs.title).toBe('one style\ntwo')
    expect(link?.attribs.href).toBe('https://example.test')
  })

  it('does not let the input stand in for a code block placeholder', () => {
    const output = emailRichContent(
      '<p>```code```</p><img alt="a\u0000CODEBLOCK_0\u0000b" src="/shot.png">',
      config,
    )
    const image = elementsOf(output).find(({ tag }) => tag === 'img')

    expect(image?.attribs.src).toBe('https://example.test/shot.png')
    expect(output.match(/<pre/g)).toHaveLength(1)
  })

  it('never opens or closes a code block inside a tag', () => {
    const output = emailRichContent(
      '<p><a title="```" href="https://example.test">x</a></p><p>```</p>',
      config,
    )
    const link = elementsOf(output).find(({ tag }) => tag === 'a')

    expect(link?.attribs.href).toBe('https://example.test')
    expect(output).not.toContain('<pre')
  })
})

describe('emailRichContent — ordinary content keeps its rendering', () => {
  const render = (input: string) => emailRichContent(input, config)

  it('styles paragraphs, quotes and lists inline', () => {
    const output = render('<p>Hello <strong>there</strong></p><blockquote>quoted</blockquote><ul><li>one</li></ul><ol><li>two</li></ol>')

    expect(output).toContain('<p style="margin: 0 0 12px 0; line-height: 1.75; font-size: 15px; color: #2a3142;">Hello <strong>there</strong></p>')
    expect(output).toContain('<blockquote style="border-left: 3px solid #17807c;')
    expect(output).toContain('<ul style="margin: 8px 0; padding-left: 24px;"><li style="margin: 4px 0; line-height: 1.6; color: #2a3142;">one</li></ul>')
    expect(output).toContain('<ol style="margin: 8px 0; padding-left: 24px;">')
  })

  it('keeps link targets and styles them', () => {
    const output = render('<a href="https://example.test/page?a=1&amp;b=2">docs</a> <a href="mailto:help@example.test">mail</a>')

    expect(output).toContain('href="https://example.test/page?a=1&amp;b=2"')
    expect(output).toContain('href="mailto:help@example.test"')
    expect(output).toContain('style="color: #17807c; text-decoration: underline; font-weight: 600;">docs</a>')
  })

  it('makes relative image URLs absolute and writes a well-formed tag', () => {
    const output = render('<img src="/media/shot.png" alt="Screenshot" style="max-width:100%">')

    expect(output).toContain('<img src="https://example.test/media/shot.png" alt="Screenshot" style="max-width: 100%; height: auto; border-radius: 8px; margin: 12px 0; display: block;">')
  })

  it('only rewrites relative URLs inside tags, not in the text before them', () => {
    const output = render('<p>write src="/</p><img src="/media/shot.png">')

    expect(output).toContain('write src="/</p>')
    expect(output).toContain('<img src="https://example.test/media/shot.png"')
  })

  it('turns a fenced block spread over paragraphs into a code block', () => {
    const output = render('<p>```js</p><p>const a = 1</p><p>```</p>')

    expect(output).toContain('>js</div>')
    expect(output).toContain('<code style="background: transparent; padding: 0; color: inherit; font-family: inherit; font-size: inherit;">const a = 1</code></pre>')
  })

  it('keeps inline code and allowed text colour', () => {
    const output = render('<p><span style="color: #ff0000">red</span> <code>x()</code></p>')

    expect(output).toContain('<span style="color:#ff0000">red</span> <code>x()</code>')
  })

  it('leaves prose that merely looks like an attribute or a scheme untouched', () => {
    const output = render('<p>Set online=true, then read about javascript: URLs.</p>')

    expect(output).toContain('Set online=true, then read about javascript: URLs.')
  })
})
