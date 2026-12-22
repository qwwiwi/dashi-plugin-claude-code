// Markdown «> » quotes → Telegram <blockquote> (row 252).
//
// Covers the pure layers: the HTML converter, long-message splitting and the
// raw-markdown preparation of the rich path.

import { describe, expect, test } from 'bun:test'

import { splitMessage } from '../../src/format/chunk.js'
import { markdownToTelegramHtml } from '../../src/format/html.js'
import { splitQuotes, stripQuoteMarkers, unquoteLines } from '../../src/format/quote.js'
import { hardenSoftBreaks } from '../../src/format/rich.js'
import { validateTelegramHtml } from '../../src/safety/html-validator.js'

const EXAMPLE = '> First sentence.\n> *step*\n>\n> Second sentence.'

const count = (s: string, needle: string): number => s.split(needle).length - 1

describe('markdownToTelegramHtml — quotes', () => {
  test('consecutive «> » lines become one blockquote, formatting kept, empty line inside', () => {
    expect(markdownToTelegramHtml(EXAMPLE)).toBe(
      '<blockquote>First sentence.\n<i>step</i>\n\nSecond sentence.</blockquote>',
    )
  })

  test('text around a quote stays outside it; separate quotes stay separate', () => {
    expect(markdownToTelegramHtml('Intro:\n> **a**\n> `b`\nOutro\n\n> c\n')).toBe(
      'Intro:\n<blockquote><b>a</b>\n<code>b</code></blockquote>\nOutro\n\n<blockquote>c</blockquote>\n',
    )
  })

  test('CRLF input', () => {
    expect(markdownToTelegramHtml('> a\r\n>\r\n> b\r\n')).toBe('<blockquote>a\n\nb</blockquote>\n')
  })

  test('nested «>>» and «> >» are flattened into one level', () => {
    expect(markdownToTelegramHtml('> a\n>> b\n> > c')).toBe('<blockquote>a\nb\nc</blockquote>')
  })

  test('«>» inside a fenced block, inline code, mid-line or before a digit stays', () => {
    expect(markdownToTelegramHtml('```sh\n> npm run build\n```')).toBe(
      '<pre><code class="language-sh">&gt; npm run build</code></pre>',
    )
    expect(markdownToTelegramHtml('~~~\n> x\n~~~')).toBe('~~~\n&gt; x\n~~~')
    expect(markdownToTelegramHtml('run `> out.txt` now')).toBe('run <code>&gt; out.txt</code> now')
    expect(markdownToTelegramHtml('a > b, c -> d')).toBe('a &gt; b, c -&gt; d')
    expect(markdownToTelegramHtml('>5 minutes')).toBe('&gt;5 minutes')
    expect(markdownToTelegramHtml('<pre>\n> raw\n</pre>')).toBe('<pre>\n&gt; raw\n</pre>')
  })

  test('a half-written tag in prose does not swallow the quote after it', () => {
    expect(markdownToTelegramHtml('type <pre to start\n> quoted')).toBe(
      'type &lt;pre to start\n<blockquote>quoted</blockquote>',
    )
  })

  test('a code block inside a quote keeps its own «>» characters', () => {
    expect(markdownToTelegramHtml('> Output:\n> ```\n> > done\n> ```')).toBe(
      '<blockquote>Output:\n<pre><code>&gt; done</code></pre></blockquote>',
    )
  })

  test('quote lines inside model-written blockquote tags do not nest', () => {
    for (const input of [
      '<blockquote>\n> a\n</blockquote>',
      '> <blockquote>a</blockquote>',
    ]) {
      const html = markdownToTelegramHtml(input)
      expect(count(html, '<blockquote')).toBe(1)
      expect(count(html, '</blockquote>')).toBe(1)
      expect(html).not.toContain('&gt;')
    }
  })
})

describe('splitMessage — quotes', () => {
  function assertWellFormed(chunks: string[], max: number): void {
    expect(chunks.length).toBeGreaterThan(1)
    for (const chunk of chunks) {
      expect(chunk.length).toBeLessThanOrEqual(max)
      expect(validateTelegramHtml(chunk).downgraded).toBe(false)
      expect(count(chunk, '<blockquote')).toBe(count(chunk, '</blockquote>'))
      expect(chunk).not.toMatch(/<blockquote[^>]*><\/blockquote>/)
      expect(chunk.trim()).not.toBe('')
    }
  }

  test('a long quote is split into several complete quotes', () => {
    const lines = Array.from({ length: 40 }, (_, i) => `> line ${i} with **bold** words`)
    const chunks = splitMessage(markdownToTelegramHtml(lines.join('\n')), 200)
    assertWellFormed(chunks, 200)
    for (const chunk of chunks) {
      expect(chunk.startsWith('<blockquote>')).toBe(true)
      expect(chunk.endsWith('</blockquote>')).toBe(true)
    }
    expect(count(chunks.join(''), 'line ')).toBe(40)
  })

  test('paragraph breaks inside a quote leave no blank lines at the cut', () => {
    const lines = Array.from({ length: 20 }, (_, i) => `> paragraph number ${i}`)
    const chunks = splitMessage(markdownToTelegramHtml(lines.join('\n>\n')), 120)
    assertWellFormed(chunks, 120)
    for (const chunk of chunks) {
      expect(chunk).not.toContain('\n</blockquote>')
      expect(chunk).not.toContain('<blockquote>\n')
    }
  })

  test('one huge quoted line is hard-cut without breaking a tag, at any limit', () => {
    const html = markdownToTelegramHtml('> ' + 'x'.repeat(500))
    for (let max = 60; max <= 90; max++) {
      const chunks = splitMessage(html, max)
      assertWellFormed(chunks, max)
      expect(count(chunks.join(''), 'x')).toBe(500)
    }
  })

  test('a hard cut inside bold or a link in a quote keeps every part valid', () => {
    const words = 'plain **bold words here** [a link label](https://example.com/a?x=1&y=2) *tail* '
    const html = markdownToTelegramHtml('> ' + words.repeat(12).trim())
    const visible = (s: string): string => s.replace(/<[^>]*>/g, '').replace(/\s+/g, '')
    for (let max = 100; max <= 220; max++) {
      const chunks = splitMessage(html, max)
      assertWellFormed(chunks, max)
      expect(visible(chunks.join(''))).toBe(visible(html))
      for (const chunk of chunks) expect(chunk).not.toMatch(/<(a|b|i)\b[^>]*><\/\1>/)
    }
  })

  test('a code block inside a quote is closed and reopened in order', () => {
    const body = ['> intro', '> ```', ...Array.from({ length: 30 }, (_, i) => `> code line ${i}`), '> ```']
    const chunks = splitMessage(markdownToTelegramHtml(body.join('\n')), 150)
    assertWellFormed(chunks, 150)
  })

  test('an expandable quote stays expandable in every part', () => {
    const html = `<blockquote expandable>${'word\n'.repeat(60)}end</blockquote>`
    const chunks = splitMessage(html, 100)
    assertWellFormed(chunks, 100)
    for (const chunk of chunks) expect(chunk.startsWith('<blockquote expandable>')).toBe(true)
  })
})

describe('hardenSoftBreaks — quotes on the rich (raw markdown) path', () => {
  test('lines of one quote keep their line breaks; empty «>» stays', () => {
    expect(hardenSoftBreaks(EXAMPLE)).toBe(
      '> First sentence.\\\n> *step*\n>\n> Second sentence.',
    )
  })

  test('nested quotes are flattened', () => {
    expect(hardenSoftBreaks('>> a\n> > b')).toBe('> a\\\n> b')
  })

  test('a plain line after a quote is not pulled into it', () => {
    expect(hardenSoftBreaks('> quoted\nplain')).toBe('> quoted\n\nplain')
  })

  test('lines of a <pre> block are not treated as a quote', () => {
    const pre = '<pre>\n>> a\n> b\n</pre>'
    expect(hardenSoftBreaks(pre)).toContain('\n>> a\n> b\n')
  })

  test('code inside a quoted fence or a top-level fence is untouched', () => {
    const quoted = '> ```\n> > out\n> more\n> ```'
    expect(hardenSoftBreaks(quoted)).toBe(quoted)
    const top = '```\n>> a\n> b\nc\n```'
    expect(hardenSoftBreaks(top)).toBe(top)
  })
})

const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/

// Review b897 (B2).
describe('splitMessage — code-point boundaries', () => {
  test('a hard cut in a quote does not split a surrogate pair', () => {
    const chunks = splitMessage(markdownToTelegramHtml(`> ${'ж'.repeat(3974)}😀${'ж'.repeat(30)}`))
    expect(chunks.length).toBe(2)
    for (const chunk of chunks) expect(chunk).not.toMatch(LONE_SURROGATE)
    expect(chunks.join('').split('😀').length).toBe(2)
  })

  test('neither does a hard cut in ordinary text or code, at any limit', () => {
    for (const text of ['😀'.repeat(200), `<pre>${'a😀'.repeat(100)}</pre>`]) {
      for (let max = 30; max <= 45; max++) {
        for (const chunk of splitMessage(text, max)) {
          expect(chunk).not.toMatch(LONE_SURROGATE)
          expect(chunk.length).toBeLessThanOrEqual(max)
        }
      }
    }
  })

  test('a limit smaller than one character still terminates with whole characters', () => {
    expect(splitMessage('😀😀', 1)).toEqual(['😀', '😀'])
  })
})

// Review b897 (B5): a fence is open until a matching closer or the end.
describe('quotes and code fences', () => {
  const untouched = [
    '```\n> x',
    '```sh\n> x\n> y',
    '~~~\n> x',
    '````\n```\n> x',
    '````\n> x\n```\n> y',
    '~~~~\n~~~\n> x',
    '```\n~~~\n> x',
    'code: ```\n> x\n``` done',
    '<pre>\n> x\n</pre>',
    '<code>\n> x\n</code>',
  ]
  for (const text of untouched) {
    test(`«>» is code in ${JSON.stringify(text)}`, () => {
      expect(stripQuoteMarkers(text)).toBe(text)
      expect(markdownToTelegramHtml(text)).not.toContain('<blockquote')
    })
  }

  test('a quote after the closing fence is a quote again', () => {
    expect(stripQuoteMarkers('````\n```\n> code\n````\n> y')).toBe('````\n```\n> code\n````\ny')
    expect(stripQuoteMarkers('```x``` inline\n> y')).toBe('```x``` inline\ny')
    expect(stripQuoteMarkers('a lone ``` mid-line\n> y')).toBe('a lone ``` mid-line\ny')
    expect(stripQuoteMarkers('a lone <pre> in prose\n> y')).toBe('a lone <pre> in prose\ny')
  })

  test('a fence inside a model-written quote keeps its «>»', () => {
    expect(stripQuoteMarkers('<blockquote>\n> a\n```\n> code\n```\n</blockquote>')).toBe(
      '<blockquote>\na\n```\n> code\n```\n</blockquote>',
    )
  })
})

// Review b897 (N2): one linear pass.
describe('splitQuotes — linear time', () => {
  const inputs: Record<string, string> = {
    'plain lines': `${'plain\n'.repeat(48_000)}> q`,
    'unclosed tags': `${'a <pre> b <code> <blockquote>\n'.repeat(48_000)}> q`,
    'blank quote lines': `${'> \n'.repeat(48_000)}> q\n${'> \n'.repeat(48_000)}> end`,
    'open tags on one line': `${'<pre '.repeat(48_000)}\n> q`,
    'markers on one line': `${'> '.repeat(48_000)}q`,
  }
  for (const [name, input] of Object.entries(inputs)) {
    test(`48 000 × ${name} take under 100 ms`, () => {
      const started = performance.now()
      splitQuotes(input)
      expect(performance.now() - started).toBeLessThan(100)
    })
  }
})

describe('a fence closer indented by four or more spaces is code, not a closer (B5)', () => {
  test('the quote-looking line after it is still inside the fence', () => {
    const src = '```\n> x\n    ```\n> y'
    expect(stripQuoteMarkers(src)).toBe(src)
    expect(splitQuotes(src)).toEqual([{ kind: 'text', text: src }])
  })

  test('up to three spaces still close the fence', () => {
    expect(stripQuoteMarkers('```\n> x\n   ```\n> y')).toBe('```\n> x\n   ```\ny')
  })

  test('the same inside a quoted fence', () => {
    const lines = unquoteLines(['> ```', '> > a', '>     ```', '> > b', '> ```', '> c'])
    expect(lines.map((l) => l.code)).toEqual([true, true, true, true, true, false])
    expect(lines[3]!.text).toBe('> b')
  })
})
