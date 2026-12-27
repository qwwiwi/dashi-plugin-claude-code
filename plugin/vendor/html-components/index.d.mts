// Types for index.mjs: the surface of html-components/telegram the plugin uses.

export type ComponentErrorCode = 'UNKNOWN_PACK' | 'INVALID_DATA' | 'CHAT_DATA_LIMIT' | 'HTML_LIMIT'

export type RenderResult =
  | { html: string; caption: string; error?: undefined }
  | { error: { code: ComponentErrorCode }; html?: undefined; caption?: undefined }

export function renderComponent(name: string, data: unknown, opts?: { chatData?: boolean }): RenderResult

export function validate(name: string, data: unknown): boolean

// Per-pack template: `caption` builds the plain-text version of VALID data
// (it may throw on data that failed validation), `body` the markup inside
// <main>, `visual` marks the packs drawn by a script (visuals.css).
export interface PackTemplate {
  caption: (data: unknown) => string
  body: (data: unknown) => string
  visual?: boolean
}

export const templates: Record<string, PackTemplate | undefined>

// The one encoder every text of a pack goes through.
export function escape(value: unknown): string
