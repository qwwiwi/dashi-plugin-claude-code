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
    expect(words('A=1 B="x y" sudo -n run --x | tee f; done2 && (inner a)')).toEqual(['run', 'tee', 'done2', 'inner'])
    expect(words('echo "a; b && c $(sub x) d" \'e; f\' next')).toEqual(['echo', 'sub'])
    expect(words('x=$(sub y) prog')).toEqual(['sub', 'prog'])
    expect(words("# don't\ncmd `sub`")).toEqual(['cmd', 'sub'])
  })
})
