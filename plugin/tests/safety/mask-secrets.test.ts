import { describe, expect, test } from 'bun:test'

import { maskSecrets, redactSecrets } from '../../src/safety/redact.js'
import { programSpans } from '../../src/safety/program-words.js'

const HASH = 'a1'.repeat(20)
const SAMPLES = [
  'nothing to hide in ls -la /tmp',
  `git show ${HASH}`,
  'curl -H "Authorization: Bearer abcdefgh12345678" https://example.org',
  'curl https://example.org/a?token=abc&x=1',
  'curl "https://example.org/#access_token=abc"',
  'psql https://user:pa55@db.example.org/x',
  'cat /home/a/secrets/x.key',
  'cat secrets/x.key ~/.foo/secrets/y',
  'ping 10.20.30.40 && curl 127.0.0.1',
  'curl https://abcdefghijklmnop.supabase.co/rest',
  '{"private_key": "abc\\n", "client_email": "a@b.c"}',
  'curl https://discord.com/api/webhooks/123/abc-def',
  'curl https://hooks.slack.com/services/T0/B0/xyz',
  'echo 123456789:AAH-fake_test_token_with_at_least_thirty_chars',
  'echo sk-abcdefghijklmnopqrstuvwxyz',
  'open https://us02web.zoom.us/j/1234567890?pwd=abc',
  'curl https://example.org/secrets/a?token=sk-abcdefghijklmnopqrstuvwxyz',
  'say hyphen-token-value now',
]
const EXTRAS = ['hyphen-token-value']

describe('maskSecrets', () => {
  test('hides exactly where redactSecrets hides, and a second redaction changes nothing', () => {
    for (const s of SAMPLES) {
      const masked = maskSecrets(s, EXTRAS)
      expect({ s, hidden: masked.hidden.length > 0 }).toEqual({ s, hidden: redactSecrets(s, EXTRAS) !== s })
      expect(redactSecrets(masked.text, EXTRAS)).toBe(masked.text)
      if (masked.hidden.length === 0) expect(masked.text).toBe(s)
    }
  })

  test('says the kind and the length', () => {
    expect(maskSecrets(`git show ${HASH}`).text).toBe('git show [скрыто: 40 знаков]')
    expect(maskSecrets('say hyphen-token-value', EXTRAS).text).toBe('say [скрыто: секрет из настроек, 18 знаков]')
    expect(maskSecrets('cat /home/a/secrets/x.key').text).toBe('cat /home/a/[скрыто: путь в папке секретов, 13 знаков]')
  })

  test('positions refer to the input', () => {
    const s = `a ${HASH} b hyphen-token-value`
    expect(maskSecrets(s, EXTRAS).hidden.map((h) => s.slice(h.start, h.end))).toEqual([HASH, 'hyphen-token-value'])
    const nested = 'x https://e.org/a?token=sk-abcdefghijklmnopqrstuvwxyz end'
    expect(maskSecrets(nested).hidden.map((h) => nested.slice(h.start, h.end))).toEqual([
      'token=sk-abcdefghijklmnopqrstuvwxyz',
    ])
  })
})

describe('programSpans', () => {
  const words = (c: string): string[] => programSpans(c).map((s) => c.slice(s.start, s.end))
  test('finds the program of every part of a command', () => {
    expect(words('ls -la /x')).toEqual(['ls'])
    expect(words('A=1 B="x y" sudo -n run --x | tee f; done2 && (inner a)')).toEqual(['sudo', 'run', 'tee', 'done2', 'inner'])
    expect(words('echo "a; b && c $(sub x) d" \'e; f\' next')).toEqual(['echo', 'sub'])
    expect(words('x=$(sub y) prog')).toEqual(['sub', 'prog'])
    expect(words("# don't\ncmd `sub`")).toEqual(['cmd', 'sub'])
  })
})

// Review b102.
describe('configured secrets come before the Zoom link exemption (N1)', () => {
  const SECRET = 'hyphen-token-value'
  const ZOOM = `https://us02web.zoom.us/j/1234567890?pwd=${SECRET}`

  test('maskSecrets hides a configured secret inside a Zoom join link', () => {
    const s = `curl "${ZOOM}"`
    const masked = maskSecrets(s, [SECRET])
    expect(masked.text).not.toContain(SECRET)
    expect(masked.text).toBe('curl "https://us02web.zoom.us/j/1234567890?pwd=[скрыто: секрет из настроек, 18 знаков]"')
    expect(masked.hidden.map((h) => s.slice(h.start, h.end))).toEqual([SECRET])
    expect(redactSecrets(masked.text, [SECRET])).toBe(masked.text)
  })

  test('redactSecrets hides it too', () => {
    expect(redactSecrets(`open ${ZOOM} now`, [SECRET])).toBe(
      'open https://us02web.zoom.us/j/1234567890?pwd=[REDACTED] now',
    )
  })

  test('a Zoom link without a configured secret stays as it is', () => {
    const s = 'open https://us02web.zoom.us/j/1234567890?pwd=abcDEF123 now'
    expect(redactSecrets(s, [SECRET])).toBe(s)
    expect(maskSecrets(s, [SECRET])).toEqual({ text: s, hidden: [] })
  })
})

describe('a long value after a hidden part of a URL gets a label (N2)', () => {
  const ID = '0123456789abcdef'.repeat(2)

  test('the value is hidden with its length, and the wire redaction changes nothing', () => {
    const s = `curl "https://api.example.com/v1/run?token=abc123&session=${ID}"`
    const masked = maskSecrets(s)
    expect(masked.text).toBe(
      'curl "https://api.example.com/v1/run?[скрыто: секретный параметр, 12 знаков]&session=[скрыто: 32 знака]"',
    )
    expect(redactSecrets(masked.text)).toBe(masked.text)
    expect(masked.hidden.map((h) => s.slice(h.start, h.end))).toEqual(['token=abc123', ID])
  })

  test('a long id in a URL with nothing hidden before it stays readable', () => {
    const s = `curl https://example.org/builds/${ID}/log`
    expect(maskSecrets(s)).toEqual({ text: s, hidden: [] })
  })
})

describe('programSpans: wrappers with option values, redirects, function bodies (N3)', () => {
  const words = (c: string): string[] => programSpans(c).map((s) => c.slice(s.start, s.end))

  test('the program after `sudo -u user`', () => {
    expect(words('sudo -u deploy ./run.sh --all x')).toContain('./run.sh')
  })

  test('the program after `exec -a name`, `nice -n 10`, `xargs -n 1`', () => {
    expect(words('exec -a name ./prog x')).toContain('./prog')
    expect(words('nice -n 10 ./prog x')).toContain('./prog')
    expect(words('find . | xargs -n 1 ./prog')).toContain('./prog')
  })

  test('the program after a leading redirect', () => {
    expect(words('>/dev/null ./prog a')).toEqual(['./prog'])
    expect(words('2>/dev/null ./prog a')).toEqual(['./prog'])
    expect(words('< in.txt ./prog a')).toEqual(['./prog'])
  })

  test('the program in a function body', () => {
    expect(words('f() { ./prog a; }; f')).toContain('./prog')
    expect(words('function g { ./other; }')).toContain('./other')
  })

  test('the wrapper itself is a program word', () => {
    for (const w of ['sudo', 'doas', 'env', 'exec', 'nice', 'ionice', 'xargs', 'timeout', 'stdbuf', 'setsid', 'chrt', 'taskset', 'nohup', 'command', 'time']) {
      expect(words(`${w} ./prog`)).toEqual([w, './prog'])
    }
  })

  test('a keyword takes no option value: only the next word is the program', () => {
    expect(words('if ./check a; then ./run b c; fi')).toEqual(['./check', './run', 'fi'])
    expect(words('ls -la > out.txt')).toEqual(['ls'])
  })
})
