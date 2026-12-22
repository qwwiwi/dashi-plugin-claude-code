// Unified secret redactor for all outbound text destined for Telegram, logs,
// or any other channel that might leak to operators.
//
// ORDER MATTERS. Patterns are applied in the sequence declared in the
// `RULES` array below. More specific shapes (Telegram bot tokens, provider
// API keys, IPs, Supabase hosts, Firebase JSON fields, secret paths) MUST
// run BEFORE the generic ≥24-char [A-Za-z0-9_-] long-token rule, otherwise
// the generic rule would chew through the head/tail of a token and produce
// a partially-masked-but-still-recognisable string that a careful eye can
// reverse. We pin order via a flat list rather than calling N replace()s in
// arbitrary order; if you add a new rule, slot it where its specificity
// belongs in the constant below.
//
// The redactor is IDEMPOTENT: `redactSecrets(redactSecrets(x))` equals
// `redactSecrets(x)` for every input. The `[REDACTED]` placeholder itself
// contains no characters matched by any pattern (no digits, no slashes,
// no ≥24-char run), so re-running cannot expand the mask. Tests pin this.

// Internal rule shape — kept unexported because no caller outside this
// module composes rules dynamically. If a future caller needs to inject
// a custom rule, expose this then.
interface RedactionRule {
  pattern: RegExp
  replacement: string | ((match: string, ...groups: string[]) => string)
  // For maskSecrets only: what the hidden part is, in the owner's language,
  // and the ends of the match that stay readable. Without `keep` they are the
  // ends `replacement` leaves as they were. A rule whose replacement matches
  // its own pattern again (a named parameter, a secrets/ path) needs `keep`:
  // the marker must survive a second redaction on the wire.
  kind: string
  keep?: (match: string, firstGroup: string) => readonly [head: string, tail: string]
}

// ─────────────────────────────────────────────────────────────────────
// Pattern definitions. Each entry is a single global regex + replacement.
// Order is load-bearing — see header comment.
// ─────────────────────────────────────────────────────────────────────

// Telegram bot token: `<8-12 digits>:<30+ urlsafe base64 chars>`.
// Port of TELEGRAM_TOKEN_RE in config.ts:134.
const TELEGRAM_TOKEN_RE = /\d{8,12}:[A-Za-z0-9_-]{30,}/g

// Provider API keys. Each shape is well-known and the prefix anchors the
// match so we don't collide with random base64 in URLs.
const GROQ_KEY_RE = /gsk_[A-Za-z0-9]{40,}/g
// Loore agent and management keys. A bare prefix in help text stays readable.
const LOORE_KEY_RE = /loore_(?:live|mgmt)_[A-Za-z0-9_-]{4,}/g
const OPENAI_PROJ_RE = /sk-proj-[A-Za-z0-9_-]{20,}/g
const OPENAI_RE = /sk-[A-Za-z0-9_-]{20,}/g
const GITHUB_PAT_RE = /ghp_[A-Za-z0-9]{30,}/g
const RESEND_RE = /re_[A-Za-z0-9_]{20,}/g
const SLACK_BOT_RE = /xoxb-[A-Za-z0-9-]+/g

// Firebase service-account JSON fields: keep the key visible, replace the
// value with `[REDACTED]`. Use a tight pattern that matches a JSON string
// value (`"…"`) only — we don't want to swallow trailing commas/braces.
// The (\\.|[^"\\])* body permits escaped quotes/newlines inside the value
// (Firebase keys have literal `\n` sequences in JSON).
const FIREBASE_FIELDS = ['private_key', 'private_key_id', 'client_email']
const FIREBASE_REs: RedactionRule[] = FIREBASE_FIELDS.map((field) => ({
  pattern: new RegExp(`("${field}"\\s*:\\s*)"(?:\\\\.|[^"\\\\])*"`, 'g'),
  replacement: '$1"[REDACTED]"',
  kind: `поле ${field}`,
  keep: () => ['', ''],
}))

// Authorization: Bearer <opaque> — preserve the "Bearer " prefix so the
// type of header remains obvious in logs (helps spot missing auth, etc.).
// Match the casing flexibly but not the "Bearer" word itself.
const BEARER_RE = /(Bearer\s+)[A-Za-z0-9._\-+/=]{8,}/gi

// A value that runs «up to the next space» must also stop before what only
// wraps it: the closing tags of rendered HTML (`secrets/x</blockquote>`) and
// the «)» that closes a markdown link. Eating those breaks the whole message.
const VALUE_END = [
  String.raw`(?:</(?:a|b|i|s|u|em|del|pre|code|strong|strike|blockquote|tg-spoiler)>)+(?:\s|$)`,
  String.raw`\)(?<=\]\([^\s()]*\))(?:[\s.,;:!?*_|]|$)`,
].join('|')
const valueRun = (chars: string): string => `(?:(?!${VALUE_END})${chars})+`

// Query-string / fragment tokens. Anchored by `[?&#]` and the param name
// so we don't match `&keyword=` etc. The name list deliberately covers
// signed-URL shapes (AWS/GCS/CloudFront) and OAuth params — with the URL
// exemption on the generic rule (below), these named params are the main
// line of defense for secrets riding in URLs. `#` anchor: OAuth implicit
// flow puts access_token in the FRAGMENT, which is easy to forget is
// sensitive (Codex review 2026-06-05).
const QUERY_TOKEN_RE = new RegExp(
  '([?&#](?:access_token|refresh_token|id_token|api_key|apikey|token|key|secret|auth|password|passwd|pwd|sig|signature|code|policy|key-pair-id|x-amz-signature|x-amz-credential|x-goog-signature)=)' +
    valueRun(String.raw`[^&#\s"']`),
  'gi',
)

// URL userinfo password: `https://user:secret@host/...`. Keep the user
// visible (debugging), mask the password. Without this the URL exemption
// would carry basic-auth credentials verbatim.
const URL_USERINFO_RE = /(https?:\/\/[^/\s:@]+:)[^@/\s]+(@)/gi

// Zoom join links: the `pwd=` query param on a zoom.us `/j/<id>` (meeting)
// or `/w/<id>` (webinar) join URL is a PUBLIC join passcode — the link
// exists to be shared with attendees, and QUERY_TOKEN_RE would mask the
// passcode and break it (prince directive 2026-07-06). These URLs are
// swapped out before the rules run and restored verbatim afterwards.
// Tight shape: real zoom.us subdomain host, numeric meeting id, pwd param.
const ZOOM_JOIN_URL_RE =
  /https:\/\/[a-z0-9-]+\.zoom\.us\/[jw]\/\d{8,12}\?[^\s"'<>]*\bpwd=[^\s"'<>]+/gi

// Placeholder wrapper for swapped-out Zoom links. Raw NUL bytes are
// stripped from the input before the swap runs (see redactSecrets), so a
// placeholder in the output can only be one WE inserted - no collision or
// index-injection from crafted input.
const ZOOM_PLACEHOLDER_RE = /\u0000ZOOMJOIN(\d+)\u0000/g

// Query params allowed to ride inside an exempted Zoom join link. Anything
// else (token=, access_token=, ...) means the URL is NOT a plain join link -
// the exemption is refused and the normal rules mask it (fail closed).
// pwd = join passcode, uname = prefill display name, omn = one-meeting id.
const ZOOM_ALLOWED_PARAMS = new Set(['pwd', 'uname', 'omn'])

// True iff every query param name in the matched join URL is allowlisted.
function isCleanZoomJoinUrl(url: string): boolean {
  const qIdx = url.indexOf('?')
  if (qIdx < 0) return false
  for (const pair of url.slice(qIdx + 1).split('&')) {
    const name = pair.split('=', 1)[0]?.toLowerCase() ?? ''
    if (!ZOOM_ALLOWED_PARAMS.has(name)) return false
  }
  return true
}

// JWT anywhere (path, query, fragment, prose): three dot-separated
// base64url segments, the first two starting with `eyJ` (= `{"`). The
// generic rule never caught these reliably (dots break the char class),
// and the URL exemption would otherwise let them ride inside URLs.
const JWT_RE =
  /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g

// Webhook URLs whose PATH SEGMENT is the secret — no prefix and no param
// name to anchor on, so the URL exemption would leak them verbatim.
const DISCORD_WEBHOOK_RE =
  /(discord(?:app)?\.com\/api\/webhooks\/\d+\/)[A-Za-z0-9_-]+/gi
const SLACK_WEBHOOK_RE = /(hooks\.slack\.com\/services\/)[A-Za-z0-9/]+/gi

// IPv4 — keep first and last octet (helps debugging) and mask the middle
// two. Loopback (127.*) and 0.* placeholders are pure debug noise; the
// callback returns the raw match unchanged for those so operators can read
// "127.0.0.1" verbatim. Port of activity-renderer.ts:62-73.
const IPV4_RE = /\b(\d{1,3})\.\d{1,3}\.\d{1,3}\.(\d{1,3})\b/g
function ipv4Replacer(full: string, first: string, last: string): string {
  if (first === '127' || first === '0') return full
  return `${first}.***.***.${last}`
}

// Secret paths.
//   1. `~/.foo/secrets/<file>` — legacy tilde-anchored form.
//   2. anchored `secrets/<file>` — catches collapsed summaries like
//      `secrets/openviking.key`. Must match at string start OR after a
//      whitespace/path separator so we don't mangle `my-secrets/x`.
const SECRET_PATH_TILDE_RE = new RegExp(
  String.raw`(~\/?\.\w+\/)secrets\/` + valueRun(String.raw`\S`),
  'g',
)
const SECRET_PATH_ANCHORED_RE = new RegExp(
  String.raw`(^|[\s/])secrets\/` + valueRun(String.raw`\S`),
  'g',
)

// Supabase project host: `<projectid>.supabase.co`. The callback masks the
// inner project-id segment while leaving `.supabase.co` intact so the
// provider remains identifiable in logs.
const SUPABASE_HOST_RE = /[a-z0-9]{10,}\.supabase\.co/g
function supabaseReplacer(host: string): string {
  const parts = host.split('.')
  if (parts.length === 0) return host
  const first = parts[0] ?? ''
  if (first.length > 8) {
    parts[0] = `${first.slice(0, 4)}*****${first.slice(-4)}`
  }
  if (parts.length > 1) {
    const idx = parts.length - 2
    const seg = parts[idx] ?? ''
    if (seg.length > 5) {
      parts[idx] = `${seg.slice(0, 4)}***`
    }
  }
  return parts.join('.')
}

// Telegram bot token (mid-shape variant from activity-renderer.ts): emits
// `NNN***:AA***` instead of `[REDACTED]` so the prefix shape stays visible.
// We keep this AFTER the canonical TELEGRAM_TOKEN_RE rule because the
// canonical rule replaces the whole token with `[REDACTED]` — once that
// fires, this regex no longer matches (no digits remain). Order ensures
// idempotency.
const TELEGRAM_TOKEN_PARTIAL_RE = /\b(\d{3})\d{7,}:(AA\w{2})\w+/g

// Generic long token rule (≥24 chars). LAST — keeps head and tail visible
// so a partial mask is still useful for debugging.
//
// HYPHEN EXEMPTION (2026-06-09): the character class is [A-Za-z0-9_] — a
// HYPHEN now BREAKS the run instead of extending it. Every false positive
// the warchief hit was a kebab-case identifier: repo slugs
// (`dashi-plugin-claude-code`), feature-branch names, multichat link slugs.
// These are public, not secrets, and masking them ("validate only secrets")
// produced dead links and noise. Opaque secrets that matter are caught by
// the SPECIFIC prefix/shape rules above (bot tokens, gsk_/sk-/ghp_ prefixes,
// Bearer, JWT, ?token= params, Supabase hosts, IPs) plus caller `extras`;
// a hyphen-free high-entropy run is still masked by this rule as a backstop.
//
// URL exemption (2026-06-05): this rule also does NOT fire inside http(s)
// URLs — long path segments there are overwhelmingly public identifiers.
const GENERIC_LONG_TOKEN_RE = /\b([A-Za-z0-9_]{4})[A-Za-z0-9_]{16,}([A-Za-z0-9_]{4})\b/g

// URL detector for the exemption above. Tighter than a linkifier needs to
// be — when in doubt the range SHRINKS, which merely re-enables generic
// masking for the tail (fail-closed). `,;` excluded entirely: rare in
// real links, but a comma can glue a secret onto a URL and smuggle it
// into the exempt range (Codex review 2026-06-05).
const URL_RE = /https?:\/\/[^\s<>"'),;\]]+/g

// Trailing prose punctuation that linkifiers drop but our char class
// admits — trimmed off the detected range so `…/pull/49.` doesn't extend
// the exemption past the real link.
const URL_TRAILING_PUNCT_RE = /[.:!?]+$/

// Replace GENERIC_LONG_TOKEN_RE matches everywhere EXCEPT inside http(s)
// URLs. Ranges are recomputed per call from the current text (earlier
// rules may have shifted offsets). Idempotent: skipped matches are left
// byte-identical, masked ones no longer match the pattern.
function maskLongTokensOutsideUrls(
  text: string,
  mask: (match: string, head: string, tail: string) => string = (_m, head, tail) => `${head}***${tail}`,
  urlEndsAt?: string,
): string {
  const urlRanges: Array<[number, number]> = []
  for (const m of text.matchAll(URL_RE)) {
    if (m.index !== undefined) {
      const cut = urlEndsAt === undefined ? -1 : m[0].indexOf(urlEndsAt)
      const trimmed = (cut < 0 ? m[0] : m[0].slice(0, cut)).replace(URL_TRAILING_PUNCT_RE, '')
      urlRanges.push([m.index, m.index + trimmed.length])
    }
  }
  return text.replace(
    GENERIC_LONG_TOKEN_RE,
    (match: string, head: string, tail: string, offset: number) => {
      const inUrl = urlRanges.some(
        ([start, end]) => offset >= start && offset < end,
      )
      return inUrl ? match : mask(match, head, tail)
    },
  )
}

// The placeholder and the «*» runs the rules above write, each recognised by
// its surroundings. Text is masked BEFORE it is formatted, so a markdown
// converter must keep these literal. A new mask shape belongs here too.
export const REDACTION_MASK_RE = new RegExp(
  [
    String.raw`\[REDACTED\]`,
    String.raw`(?<=secrets\/)\*{3}`,
    String.raw`(?<=\d\.)\*{3}\.\*{3}(?=\.\d)`, // IPv4
    String.raw`(?<=[A-Za-z0-9_]{4})\*{3}(?=[A-Za-z0-9_]{4})`, // long token
    String.raw`(?<=\d{3})\*{3}(?=:AA)|(?<=:AA\w{2})\*{3}`, // bot token shape
    String.raw`(?<=[a-z0-9]{4})\*{5}(?=[a-z0-9]{4})|(?<=\.[a-z0-9]{4})\*{3}(?=\.co\b)`, // Supabase
  ].join('|'),
  'g',
)

// ─────────────────────────────────────────────────────────────────────
// Public API
// ─────────────────────────────────────────────────────────────────────

const RULES: ReadonlyArray<RedactionRule> = [
  // 1. Provider tokens with anchored prefixes — most specific first.
  { pattern: TELEGRAM_TOKEN_RE, replacement: '[REDACTED]', kind: 'токен бота' },
  { pattern: GROQ_KEY_RE, replacement: '[REDACTED]', kind: 'ключ API' },
  { pattern: LOORE_KEY_RE, replacement: '[REDACTED]', kind: 'ключ API' },
  { pattern: OPENAI_PROJ_RE, replacement: '[REDACTED]', kind: 'ключ API' },
  { pattern: OPENAI_RE, replacement: '[REDACTED]', kind: 'ключ API' },
  { pattern: GITHUB_PAT_RE, replacement: '[REDACTED]', kind: 'токен GitHub' },
  { pattern: RESEND_RE, replacement: '[REDACTED]', kind: 'ключ API' },
  { pattern: SLACK_BOT_RE, replacement: '[REDACTED]', kind: 'токен Slack' },
  // 2. Firebase JSON fields — value replaced, key preserved.
  ...FIREBASE_REs,
  // 3. Auth header + query/fragment params + URL-borne secrets. These
  //    MUST stay ahead of the generic rule's URL exemption: they are what
  //    keeps a secret from riding inside an exempt URL.
  { pattern: BEARER_RE, replacement: '$1[REDACTED]', kind: 'токен' },
  { pattern: QUERY_TOKEN_RE, replacement: '$1[REDACTED]', kind: 'секретный параметр', keep: (m) => [m.slice(0, 1), ''] },
  { pattern: URL_USERINFO_RE, replacement: '$1[REDACTED]$2', kind: 'пароль' },
  { pattern: JWT_RE, replacement: '[REDACTED]', kind: 'токен' },
  { pattern: DISCORD_WEBHOOK_RE, replacement: '$1[REDACTED]', kind: 'адрес вебхука' },
  { pattern: SLACK_WEBHOOK_RE, replacement: '$1[REDACTED]', kind: 'адрес вебхука' },
  // 4. IPv4 — middle-octet mask.
  { pattern: IPV4_RE, replacement: ipv4Replacer, kind: 'IP-адрес' },
  // 5. Secret paths.
  { pattern: SECRET_PATH_TILDE_RE, replacement: '$1secrets/***', kind: 'путь в папке секретов', keep: (_m, head) => [head, ''] },
  { pattern: SECRET_PATH_ANCHORED_RE, replacement: '$1secrets/***', kind: 'путь в папке секретов', keep: (_m, head) => [head, ''] },
  // 6. Supabase host.
  { pattern: SUPABASE_HOST_RE, replacement: supabaseReplacer, kind: 'проект Supabase', keep: () => ['', '.supabase.co'] },
  // 7. Telegram partial-mask shape (renderer-style).
  { pattern: TELEGRAM_TOKEN_PARTIAL_RE, replacement: '$1***:$2***', kind: 'токен бота' },
  // 8. Generic long-token rule — LAST, applied via the URL-aware wrapper
  //    in redactSecrets() (NOT listed here; see maskLongTokensOutsideUrls).
]

/**
 * Apply every redaction rule to `text` in declaration order, then mask
 * caller-supplied exact-substring secrets (`extras`). Returns the redacted
 * string. Idempotent for any input.
 *
 * @param text  Arbitrary string. Treated as untrusted — may contain secrets.
 * @param extras Optional list of exact substrings to mask (e.g. webhook
 *               tokens that have no public pattern). Strings shorter than
 *               4 chars are ignored to avoid catastrophic false positives.
 */
export function redactSecrets(
  text: string,
  extras?: ReadonlyArray<string>,
): string {
  // Strip raw NUL bytes first: they never appear in legitimate Telegram
  // text or model output, and this guarantees any ZOOM placeholder in the
  // string below is one we inserted ourselves (no index injection).
  let out = text.replace(/\u0000/g, '')
  // Extras FIRST: caller-supplied exact substrings (e.g. webhook tokens with
  // no public shape) are masked before anything else, so that no exemption
  // below (a Zoom join link) can carry one out, and the downstream generic
  // long-token rule doesn't partially eat them and leave a recoverable
  // prefix/suffix. Short (<4 chars) entries are ignored as catastrophic-
  // false-positive guards.
  if (extras && extras.length > 0) {
    for (const secret of extras) {
      if (!secret || secret.length < 4) continue
      const escaped = secret.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
      out = out.replace(new RegExp(escaped, 'g'), '[REDACTED]')
    }
  }
  // Zoom join links are swapped out before the pattern rules and restored
  // LAST: their pwd= param is a public join passcode, not a secret, and must
  // survive every rule (incl. QUERY_TOKEN_RE) byte-identical. Only links whose
  // query params are ALL allowlisted qualify - a zoom-shaped URL carrying e.g.
  // &token=... is left to the normal rules. See ZOOM_JOIN_URL_RE.
  const zoomLinks: string[] = []
  out = out.replace(ZOOM_JOIN_URL_RE, (m) => {
    if (!isCleanZoomJoinUrl(m)) return m
    zoomLinks.push(m)
    return `\u0000ZOOMJOIN${zoomLinks.length - 1}\u0000`
  })
  for (const rule of RULES) {
    // String replacement: replace() accepts string OR callback. We narrow
    // explicitly so TS picks the right overload.
    if (typeof rule.replacement === 'string') {
      out = out.replace(rule.pattern, rule.replacement)
    } else {
      // Cast to satisfy String.prototype.replace's variadic callback shape.
      // The replacer is typed (match, ...groups) which matches replace()'s
      // contract for capturing groups.
      out = out.replace(rule.pattern, rule.replacement as (sub: string, ...args: unknown[]) => string)
    }
  }
  // Generic long-token rule runs LAST and outside RULES: it needs the
  // final post-specific-rules text to compute URL ranges (offsets shift
  // as earlier rules rewrite the string).
  out = maskLongTokensOutsideUrls(out)
  // Restore the swapped-out Zoom join links byte-identical. Runs after
  // every rule so nothing can touch the passcode inside.
  if (zoomLinks.length > 0) {
    out = out.replace(
      ZOOM_PLACEHOLDER_RE,
      (whole, idx: string) => zoomLinks[Number(idx)] ?? whole,
    )
  }
  return out
}

/** `40 знаков`, `1 знак`, `3 знака`. */
function countedChars(n: number): string {
  const tens = n % 100
  const ones = n % 10
  if (tens >= 11 && tens <= 14) return `${n} знаков`
  if (ones === 1) return `${n} знак`
  return ones >= 2 && ones <= 4 ? `${n} знака` : `${n} знаков`
}

export interface MaskedText {
  text: string
  /** Hidden parts as positions in the input. */
  hidden: ReadonlyArray<{ readonly start: number; readonly end: number }>
}

/**
 * Same rules as redactSecrets, but each hidden part says what it is and how
 * long it is («[скрыто: 40 знаков]»), and its position in the input is
 * returned, for a text a person has to approve. The result passes
 * redactSecrets unchanged, so the redaction on the wire does not garble it.
 *
 * `identifier: true` skips the generic long-token rule: a tool or argument
 * name is an identifier, however long. `text` must not contain NUL bytes.
 */
export function maskSecrets(
  text: string,
  extras?: ReadonlyArray<string>,
  opts: { readonly identifier?: boolean } = {},
): MaskedText {
  // Every hidden (or, for a public Zoom link, protected) part is swapped for a
  // NUL-delimited placeholder; a later rule may swallow an earlier one whole.
  const parts: Array<{ raw: string; label: string | null }> = []
  const placeholder = (raw: string, label: string | null): string => {
    parts.push({ raw, label })
    return `\u0000M${parts.length - 1}\u0000`
  }
  const PLACEHOLDER_RE = /\u0000M(\d+)\u0000/g
  const expand = (s: string): string =>
    s.replace(PLACEHOLDER_RE, (_whole, idx: string) => expand(parts[Number(idx)]!.raw))

  // Configured secrets first: no exemption below may carry one out.
  let out = text
  for (const secret of extras ?? []) {
    if (!secret || secret.length < 4) continue
    out = out.split(secret).join(placeholder(secret, 'секрет из настроек'))
  }
  out = out.replace(ZOOM_JOIN_URL_RE, (m) => (isCleanZoomJoinUrl(m) ? placeholder(m, null) : m))
  for (const rule of RULES) {
    out = out.replace(rule.pattern, (match: string, ...rest: unknown[]) => {
      let ends: readonly [string, string]
      if (rule.keep) {
        ends = rule.keep(match, typeof rest[0] === 'string' ? rest[0] : '')
      } else {
        const groups = rest.filter((g): g is string => typeof g === 'string')
        const { replacement } = rule
        const replaced =
          typeof replacement === 'string'
            ? replacement.replace(/\$(\d)/g, (_r, n: string) => groups[Number(n) - 1] ?? '')
            : replacement(match, ...groups)
        if (replaced === match) return match
        let head = 0
        while (match[head] === replaced[head]) head++
        let tail = 0
        while (tail < match.length - head && match.at(-1 - tail) === replaced.at(-1 - tail)) tail++
        ends = [match.slice(0, head), match.slice(match.length - tail)]
      }
      const [head, tail] = ends
      return `${head}${placeholder(match.slice(head.length, match.length - tail.length), rule.kind)}${tail}`
    })
  }
  // A hidden part ends the URL it stands in: its label has blanks, so on the
  // wire the rest of the URL is no longer part of a link, and a long value
  // there would be masked without a label.
  if (opts.identifier !== true) out = maskLongTokensOutsideUrls(out, (match) => placeholder(match, ''), '\u0000M')

  const hidden: Array<{ start: number; end: number }> = []
  let shown = ''
  let source = 0 // position in `text`
  const emit = (s: string): void => {
    let at = 0
    for (const m of s.matchAll(PLACEHOLDER_RE)) {
      const plain = s.slice(at, m.index)
      shown += plain
      source += plain.length
      at = m.index + m[0].length
      const part = parts[Number(m[1])]!
      if (part.label === null) {
        // A public part is shown, but what was hidden inside it stays hidden.
        emit(part.raw)
        continue
      }
      const raw = expand(part.raw)
      hidden.push({ start: source, end: source + raw.length })
      shown += `[скрыто: ${part.label === '' ? '' : `${part.label}, `}${countedChars(raw.length)}]`
      source += raw.length
    }
    const rest = s.slice(at)
    shown += rest
    source += rest.length
  }
  emit(out)
  return { text: shown, hidden }
}

/**
 * True when `url` carries a secret in its raw form or after percent-decoding
 * (up to 3 rounds): `?%74oken=…` or a percent-encoded known secret slip past
 * redaction of the raw string. Redaction is idempotent, so "the redacted text
 * differs from the input" is the detector.
 */
export function urlCarriesSecret(
  url: string,
  extras?: ReadonlyArray<string>,
): boolean {
  let current = url
  for (let round = 0; round < 4; round++) {
    if (redactSecrets(current, extras) !== current) return true
    const next = current.replace(/(?:%[0-9a-fA-F]{2})+/g, (run) => {
      try {
        return decodeURIComponent(run)
      } catch {
        return run
      }
    })
    if (next === current) return false
    current = next
  }
  return false
}
