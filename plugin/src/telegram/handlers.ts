// Inbound message handlers for Telegram.
//
// Allowed messages carry attributed Telegram metadata and attachment
// descriptors to the main MCP channel or the per-chat inbox.
//
// Photo handler additionally downloads the photo after the allowlist gate
// passes (mirrors gateway.py:863-901 + server.ts:791-815). Voice handler
// optionally calls Whisper (Loore or Groq) via maybeTranscribeVoice — failure does
// not crash, the descriptor records transcription_status=failed/missing_key.
import type { Context } from 'grammy'
import type { Server } from '@modelcontextprotocol/sdk/server/index.js'

import type { AppConfig, StatePaths } from '../config.js'
import {
  resolveContextWindowOverride,
  resolveContextWindowTokens,
  resolveGuestModeAllowedUserIds,
  resolveGuestModeEnabled,
} from '../config.js'
import type { GuestQueryRegistry } from './guest-queries.js'
import type { Logger } from '../log.js'
import type { TelegramApi } from '../channel/tools.js'
import type { StatusManager } from '../status/status-manager.js'
import type { MultichatPolicy } from '../chats/policy-loader.js'
import type { MultichatRouter } from '../router/multichat-router.js'
import type { InboundMessage } from '../router/inbox-bridge.js'
import { sendChannelNotification, type ChannelEvent } from '../channel/notify.js'
import { errorForLog, mayKeepWhole } from '../safety/diagnostics.js'
import { gateTelegramMessage, type GateInput } from './gate.js'
import { isAddressedToBot } from './addressing.js'
import {
  buildChannelContent,
  buildReplyContext,
  type BotIdentity,
  type TelegramReplyMessage,
} from '../prompt/build.js'
import {
  renderMediaDescriptor,
  type BotApiForDownload,
  type MediaDescriptor,
  type VoiceEnv,
} from './media.js'
import {
  buildAnimationDescriptor,
  buildAudioDescriptor,
  buildDocumentDescriptor,
  buildOwnMediaDescriptors,
  buildPhotoDescriptor,
  buildReplyMediaDescriptors,
  buildStickerDescriptor,
  buildVideoDescriptor,
  buildVideoNoteDescriptor,
  buildVoiceDescriptor,
  type PhotoDownloadDeps,
  type VoiceTranscribeDeps,
} from './media-descriptors.js'
import {
  executeOobResult,
  handleOobCommand,
  hasLiveCommand,
  parseOobCommand,
  type OobContext,
  type LiveProgressControl,
  type TmuxMirrorControl,
} from '../commands/oob.js'
import type { SessionPane } from '../commands/session-command.js'
import {
  isPermissionApprover,
  parsePermissionTextReply,
  type PermissionRelayHooks,
} from '../channel/permissions.js'
import type { AskUserQuestionUi } from './ask-user-question.js'
import { AlbumBuffer, type Album } from './album-buffer.js'
import {
  compositeAlbumKey,
  persistFragment,
  recoverPendingAlbums,
  settlePortion,
  type PersistedAlbumMeta,
} from './album-persistence.js'
import type { InboundWatcher } from './watcher.js'
import {
  collectTelegramMetadata,
  formatTelegramInbound,
  isTelegramForward,
  redactInboundTelegramCredentials,
  type TelegramMetadata,
} from './inbound-metadata.js'

// A single buffered album item — one Telegram update that belongs to an
// album. We capture everything needed to emit a combined channel notification
// without re-parsing the original ctx (which is short-lived per update).
export interface AlbumEntry {
  /** Pre-rendered `<media .../>` descriptor strings for this item. */
  descriptors: string[]
  /** Local filesystem paths for downloaded media in this item (router path).
   *  Empty when no media in this item was downloaded inline (only `photo`
   *  triggers an immediate download today). */
  mediaPaths: string[]
  /** Trimmed caption text for this item ('' when no caption). */
  caption: string
  /** Per-item message_id — used to surface first message_id in meta. */
  messageId: number | undefined
  /** Reply context, if this item was a reply. */
  reply: TelegramReplyMessage | undefined
  /** Absent on fragments persisted before Telegram metadata was captured. */
  telegramMetadata?: TelegramMetadata
  /** FIX-D B1 (2026-05-27): whether `isAddressedToBot` returned true for
   *  THIS fragment at push time. Telegram only carries the caption/@mention
   *  on one fragment of an album — sibling fragments arrive bare. We must
   *  buffer them anyway and aggregate at flush: any fragment with
   *  `addressedAtPush=true` ⇒ the whole album is addressed. In DMs the
   *  flag is always true (private chat ⇒ addressed unconditionally).
   *  Optional for back-compat with disk-recovered entries written by
   *  pre-FIX-D versions; the album dispatch treats `undefined` as true
   *  (those builds dropped unaddressed fragments at the gate, so anything
   *  on disk was addressed at the time). */
  addressedAtPush?: boolean
  /** Where this fragment is kept until the album is handed over. Never on disk. */
  file?: string
}

// Album-level dispatch deps. Subset of HandlerDeps used by sendAlbumNotification.
export interface AlbumDispatchDeps {
  server: Server
  config: AppConfig
  log: Logger
  bot: BotIdentity
  telegramApi: TelegramApi
  botToken?: string
  statusManager?: StatusManager
  livePhrase?: LivePhraseControl
  // Multichat router + policy. When both present, album flushes are
  // dispatched as a single InboundMessage (captions merged, media_paths
  // concatenated). Otherwise the legacy MCP notify path runs.
  router?: MultichatRouter
  policy?: MultichatPolicy
}

// What the inbound handlers need of the live phrase (status/live-phrase.ts).
export interface LivePhraseControl {
  onQuestion(chatId: string, messageId?: number): void
  onQuestionLost(chatId: string, messageIds: ReadonlyArray<number>): void
  finish(chatId: string, reason: string): void
}

export interface HandlerDeps {
  server: Server
  config: AppConfig
  statePaths: StatePaths
  telegramApi: TelegramApi
  log: Logger
  // BotIdentity is shared by reference from server.ts — its id/username are
  // populated by grammy's onStart callback before any update reaches us.
  bot: BotIdentity
  // Bot.api passthrough for photo download (getFile). Kept narrow so the
  // handler module never reaches into grammY internals.
  botApi: BotApiForDownload
  // Telegram bot token, used to build file-CDN URLs. Redacted in logs by
  // config.redactToken before any error escapes the process.
  botToken: string
  // Minimal env subset — only the voice transcription keys.
  env: VoiceEnv
  // Permission relay hooks — when present, the text handler intercepts
  // "yes <id>" / "no <id>" replies from approvers and emits verdicts.
  // Optional so older tests that don't exercise permissions still compile.
  permissionHooks?: PermissionRelayHooks
  // T11: status manager owns the "Печатает.../🔧 tool" transient. Optional
  // so older T4-T10 tests that pre-date T11 still compile against this
  // type — when absent we just skip status creation.
  statusManager?: StatusManager
  // T9: album buffer collects per-mgid items and fires a flush callback
  // after `config.album.flush_ms` of silence. Optional so older T4-T8
  // tests still compile — when absent, every media message goes through
  // the single-media path (no album merging).
  albumBuffer?: AlbumBuffer<AlbumEntry>
  // PR-A3 (2026-05-20): InboundWatcher fires an auto-reply «Агент занят»
  // when the owner sends plain text mid-tool. Optional so older tests
  // compile — when absent, the watcher branch is skipped and behaviour
  // matches the pre-A3 path. Insertion point in handleInboundText sits
  // AFTER OOB resolution and BEFORE gateAndNotify: OOB still wins, and
  // Claude still receives the channel notification regardless.
  watcher?: InboundWatcher
  // TmuxMirror control surface, used by /mirror OOB command. Optional —
  // when tmux_mirror.enabled=false at startup the mirror instance is
  // never created and the OOB handler replies «disabled in config».
  tmuxMirror?: TmuxMirrorControl
  // Live message: told about every owner message (it closes the current
  // segment and arms the next one) and driven by the /live OOB command.
  liveProgress?: LiveProgressControl
  // Live phrase: opened by an owner question; removed on /stop, /compact and
  // when the question could not be delivered. Synchronous, never throws.
  livePhrase?: LivePhraseControl
  // /card — the model-free status card service (undefined when the feature is
  // off). Structural, so handlers stay decoupled from the service module.
  statusWidget?: OobContext['statusWidget']
  // Context HUD / status pin (2026-07-04): bump() re-anchors the pinned
  // status card at the bottom of the chat on every inbound owner message —
  // sequenced BEFORE tmuxMirror.bump so the card lands ABOVE the mirror.
  // Optional so older tests compile; the HUD gates on owner internally.
  contextHud?: { bump(chatId: string): Promise<void> }
  // /keys target — resolved tmux pane of the agent session (server.ts wiring).
  tmuxKeys?: SessionPane
  // Session facts (transcript_path + model) learned from Claude hook events,
  // surfaced by /status (context usage). Structural getter so handlers stay
  // decoupled from the concrete SessionInfoStore. Optional — absent in legacy
  // wiring / tests, in which case /status shows «контекст: —».
  sessionInfo?: { get(chatId?: string): { transcriptPath?: string; model?: string } }
  // The model id the hosting Claude Code process was launched with (readLaunchModelId,
  // resolved once at boot). Carries the `[1m]` window marker that the transcript's
  // model id drops, so /status can resolve a 1M window exactly like the pinned HUD.
  launchModel?: string | undefined
  // Multichat router. When present together with `policy`, all gated
  // inbound traffic is dispatched to the per-chat tmux session via
  // `router.dispatch(InboundMessage)` instead of the legacy
  // sendChannelNotification path. Absent in legacy single-chat
  // deployments — handlers fall back to the historical MCP notify path.
  router?: MultichatRouter
  // Multichat policy. Drives gate.ts group-chat allowlist, addressing
  // mention_allowlist, and per-chat behaviour. MUST be paired with
  // `router` to flip the dispatch path; passing one without the other
  // is a wiring bug at the server.ts level (Batch 5 enforces this).
  policy?: MultichatPolicy
  // PRX-1 TASK-2 (2026-05-27): AskUserQuestion Telegram UX. The text
  // handler consults `tryHandleOtherText` BEFORE the permission-reply
  // short-circuit so a follow-up «Другое» text answer never gets
  // mis-parsed as `yes <id>` / `no <id>`. Optional — when absent (old
  // wiring / tests that predate TASK-2), the consumption is skipped
  // and inbound text flows through the existing paths unchanged.
  askUserQuestionUi?: AskUserQuestionUi
  // Whether any permission card waits for a verdict. A text of the form
  // `yes <id>` is then never taken for the answer to a question.
  permissionCardOpen?: () => boolean
  // Guest Mode (2026-07-04): registry of pending one-shot guest queries.
  // handleGuestMessage registers allowlisted queries here; the `reply`
  // tool claims them when answering via answerGuestQuery. Optional so
  // pre-guest tests compile — when absent, guest updates are dropped
  // with a wiring warning.
  guestQueries?: GuestQueryRegistry
}

// Coerce grammY's reply_to_message Message shape into the narrower
// TelegramReplyMessage that prompt/build.ts consumes. Only the fields the
// classifier uses are forwarded — full Message type carries dozens of
// service-message fields that the prompt builder ignores by design.
function adaptReply(
  reply: NonNullable<Context['message']>['reply_to_message'] | undefined,
  botToken: string,
): TelegramReplyMessage | undefined {
  if (!reply) return undefined
  const clean = (value: string) => redactInboundTelegramCredentials(value, botToken)
  const out: TelegramReplyMessage = {
    message_id: reply.message_id,
    date: reply.date,
  }
  if (reply.from) {
    out.from = {
      id: reply.from.id,
      is_bot: reply.from.is_bot,
      ...(reply.from.username !== undefined ? { username: clean(reply.from.username) } : {}),
    }
  }
  if (reply.text !== undefined) out.text = clean(reply.text)
  if (reply.caption !== undefined) out.caption = clean(reply.caption)
  // Reply-target media — METADATA ONLY. The reply author is NOT the
  // allowlisted caller, so we never download a reply photo nor transcribe a
  // reply voice; we only surface file_id + <media> descriptors so the agent
  // can decide whether to fetch via download_attachment. This one fix point
  // covers every reply path (DM, router, guest, album — all funnel through
  // adaptReply → buildReplyContext).
  const replyMedia = renderInboundMedia(buildReplyMediaDescriptors(reply), botToken)
  if (replyMedia.length > 0) out.media = replyMedia
  return out
}

function renderInboundMedia(descriptors: MediaDescriptor[], botToken: string): string[] {
  return descriptors.map(media => redactInboundTelegramCredentials(renderMediaDescriptor(media), botToken))
}

// PR-A3 — auto-reply gate. The InboundWatcher must never fire for
// senders/chats that aren't on the allowlist: a future group-chat use of
// the bot would otherwise leak bot activity to non-allowed senders. We
// mirror the OOB short-circuit's allowlist check (allowed_user_ids AND
// allowed_chat_ids — defence in depth even when the gate lets the message
// through). DM-only is NOT required here; auto-reply makes sense in any
// allowlisted chat. Returns true when the watcher is permitted to fire.
function watcherAllowed(
  ctx: Context,
  config: AppConfig,
  policy?: MultichatPolicy,
): boolean {
  const senderNum = ctx.from?.id
  const chatNum = ctx.chat?.id
  if (senderNum === undefined || chatNum === undefined) return false
  // Multichat: defer to policy.allowlist for both user and chat. Symmetric
  // with the gate's group branch — a sender allowed by policy in a
  // policy-listed chat may trigger the auto-reply even in a group.
  if (policy) {
    const userOk = policy.allowlist.users.includes(String(senderNum))
    const chatOk = policy.allowlist.chats.includes(String(chatNum))
    return userOk && chatOk
  }
  if (!config.allowed_user_ids.includes(senderNum)) return false
  // allowed_chat_ids may be a mix of strings and numbers — coerce both
  // sides to string for comparison, same as the OOB block does.
  const allowedChatSet = new Set(config.allowed_chat_ids.map((v) => String(v)))
  if (!allowedChatSet.has(String(chatNum))) return false
  return true
}

// Bug #3 (TASK-4, 2026-05-27) — addressed-only side effects.
//
// `watcherAllowed` checks who the sender/chat are, but in groups any
// allowed sender's message would trigger auto-reply and tmux-mirror
// bump even when the bot was not addressed. That leaks bot activity
// (typing bubble, status edits, mirror re-anchor) on every normal
// group message — the owner and other speakers would see the bot
// "react" to traffic that wasn't directed at it.
//
// Composite gate: allowlist-pass (chat/sender) AND addressing-pass
// (DM, or group with @mention / reply-to-bot). DMs pass addressing
// unconditionally because `isAddressedToBot` returns true for private
// chat regardless of mention_allowlist. We reuse the existing
// `isAddressedToBot` helper so addressing semantics stay in one place
// (DM vs group rules, mention_allowlist for groups) and side-effect
// triggers can never disagree with the reaction gate.
function isSideEffectAllowed(
  ctx: Context,
  config: AppConfig,
  policy?: MultichatPolicy,
): boolean {
  if (!watcherAllowed(ctx, config, policy)) return false
  // Addressing gate. mention_allowlist defends groups; DM passes through.
  return isAddressedToBot(ctx, policy?.mention_allowlist)
}

// Fire-and-forget watcher trigger. Encapsulates the allowlist gate +
// `void`/`.catch` boilerplate so every inbound handler (text + media) can
// invoke the watcher with one call. Optional `deps.watcher` makes this a
// no-op when the watcher isn't configured — older tests stay compatible.
//
// Bug #3 (TASK-4): use `isSideEffectAllowed` (allowlist AND addressing)
// so a non-addressed group message never triggers «Агент занят».
function maybeTriggerWatcher(ctx: Context, deps: HandlerDeps): void {
  if (!deps.watcher) return
  if (!isSideEffectAllowed(ctx, deps.config, deps.policy)) return
  const chatNum = ctx.chat?.id
  const msgId = ctx.message?.message_id
  if (chatNum === undefined || msgId === undefined) return
  void deps.watcher
    .maybeAutoReply({ chatId: String(chatNum), messageId: msgId })
    .catch((err) => {
      deps.log.warn('watcher auto-reply error (ignored)', {
        chat_id: String(chatNum),
        error: err instanceof Error ? err.message : String(err),
      })
    })
}

// Live message: an inbound owner message closes the current segment and arms
// the next one. Synchronous and best-effort: the live message gates on the
// owner's private chat itself, and a failure here must never touch the
// inbound path.
function noteOwnerMessageForLive(deps: HandlerDeps, chatId: string): void {
  if (deps.liveProgress === undefined) return
  try {
    deps.liveProgress.onOwnerMessage(chatId)
  } catch (err) {
    deps.log.warn('live progress owner-message signal failed (ignored)', {
      chat_id: chatId,
      error: err instanceof Error ? err.message : String(err),
    })
  }
}

// Fire-and-forget mirror bump. Triggered by an inbound message from an
// allowed sender so the rolling tmux-mirror message is re-anchored at
// the bottom of the chat (owner asked for this 2026-05-20: the mirror
// was scrolling up out of view as the conversation progressed). Reuses
// the same allowlist gate as the watcher so a non-allowed message never
// disturbs the mirror. `bump` is optional on TmuxMirrorControl, so when
// the wired mirror predates this method we silently skip.
//
// Bug #3 (TASK-4): use `isSideEffectAllowed` so a non-addressed group
// message never re-anchors the mirror.
function maybeBumpMirror(ctx: Context, deps: HandlerDeps): void {
  const hasMirror = deps.tmuxMirror?.bump !== undefined
  const hasHud = deps.contextHud !== undefined
  if (!hasMirror && !hasHud && deps.liveProgress === undefined && deps.livePhrase === undefined) return
  if (!isSideEffectAllowed(ctx, deps.config, deps.policy)) return
  const chatNum = ctx.chat?.id
  if (chatNum === undefined) return
  const chatId = String(chatNum)
  deps.livePhrase?.onQuestion(chatId, ctx.message?.message_id)
  noteOwnerMessageForLive(deps, chatId)
  if (!hasMirror && !hasHud) return
  // Sequence matters (status-pin wave, 2026-07-04): the pinned status card
  // re-anchors FIRST, the tmux mirror second, so the chat bottom always reads
  // «status card above, mirror below». Each leg is best-effort — a HUD
  // failure must never rob the mirror of its bump, and vice versa.
  void (async () => {
    if (hasHud) {
      try {
        await deps.contextHud!.bump(chatId)
      } catch (err) {
        deps.log.warn('context hud bump error (ignored)', {
          chat_id: chatId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
    if (hasMirror) {
      try {
        await deps.tmuxMirror!.bump!()
      } catch (err) {
        deps.log.warn('tmux mirror bump error (ignored)', {
          chat_id: chatId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }
  })()
}

// FIX-D M1 (2026-05-27): chat-type detection from a stringified Telegram
// chat id. Telegram uses negative ids for groups, supergroups, and
// channels; positive ids are user/bot DMs. We rely on this convention so
// the album-dispatch path can enforce the policy+router XOR check even
// when it only has `ids.chatId` to work with (the original ctx is gone
// by flush time). Defensively coerced — non-numeric ids return false.
function isGroupChatId(chatId: string): boolean {
  if (chatId === '') return false
  return chatId.startsWith('-')
}

// FIX-D M1 (2026-05-27): defence-in-depth wiring check.
//
// The server boots with `policy` and `router` together (or both absent).
// A wiring bug that supplies only one half would otherwise let group
// traffic past gate.ts (because the policy unlocks the group branch)
// and into `sendChannelNotification` (because no router exists), which
// leaks chat-specific traffic into the master legacy session.
//
// Returns true when the current dispatch is in the BAD half of the XOR
// AND the chat is non-private (DMs are unaffected — they use the legacy
// notify path even in multichat builds).
function isPolicyRouterMisconfig(
  hasPolicy: boolean,
  hasRouter: boolean,
  isGroup: boolean,
): boolean {
  if (!isGroup) return false
  // XOR: exactly one of policy/router is set.
  return (hasPolicy && !hasRouter) || (!hasPolicy && hasRouter)
}

// Will gateAndNotify / the album path hand this message to the agent?
function isForwardedToAgent(ctx: Context, deps: HandlerDeps): boolean {
  const input = gateInputFromContext(ctx)
  if (gateTelegramMessage(input, deps.config, deps.policy).kind === 'drop') return false
  const isGroup = input.chatType !== 'private'
  if (isPolicyRouterMisconfig(deps.policy !== undefined, deps.router !== undefined, isGroup)) return false
  return isAddressedToBot(ctx, deps.policy?.mention_allowlist)
}

// `yes <id>` typed while a permission card waits is about that card, even when
// the id is mistyped.
function isPermissionVerdictText(ctx: Context, deps: HandlerDeps): boolean {
  const msg = ctx.message
  if (msg?.text === undefined || isTelegramForward(msg)) return false
  return parsePermissionTextReply(msg.text) !== null && deps.permissionCardOpen?.() === true
}

// `yield_to_message`: an ordinary message closes the open question of its chat,
// so that the agent goes on with the message. Runs before any slow work
// (download, transcription) and takes nothing from the message: the caller
// forwards it as always. Returns whether a question was closed.
function yieldOpenQuestion(ctx: Context, deps: HandlerDeps): boolean {
  if (deps.config.ask_user_question?.yield_to_message !== true) return false
  if (deps.askUserQuestionUi === undefined) return false
  if (ctx.from?.id === undefined || ctx.chat?.id === undefined) return false
  if (!isForwardedToAgent(ctx, deps) || isPermissionVerdictText(ctx, deps)) return false
  try {
    const mediaGroupId = ctx.message?.media_group_id
    return deps.askUserQuestionUi.closeByMessage({
      chatId: String(ctx.chat.id),
      fromUserId: ctx.from.id,
      ...(mediaGroupId !== undefined ? { mediaGroupId } : {}),
    })
  } catch (err) {
    // The message matters more than the card.
    deps.log.error('closing a question by a message failed (message goes on)', {
      error: err instanceof Error ? err.message : String(err),
    })
    return false
  }
}

// What every ordinary message does before it is forwarded. The «Агент занят»
// auto-reply is left out when the message has just freed the agent.
function noteInbound(ctx: Context, deps: HandlerDeps): void {
  if (!yieldOpenQuestion(ctx, deps)) maybeTriggerWatcher(ctx, deps)
  maybeBumpMirror(ctx, deps)
}

// Extract the four fields the gate cares about from a grammY Context. Kept
// separate so unit tests for gate.ts don't need a real Context shape.
function gateInputFromContext(ctx: Context): GateInput {
  const chatType = ctx.chat?.type
  const chatId = ctx.chat?.id !== undefined ? String(ctx.chat.id) : undefined
  const senderId = ctx.from?.id !== undefined ? String(ctx.from.id) : undefined
  const isBot = ctx.from?.is_bot
  return {
    // grammY's chat.type is a wider union (incl. 'channel') — we narrow here.
    chatType: chatType as GateInput['chatType'],
    chatId,
    senderId,
    isBot,
  }
}

// Shared metadata layout. Identifier-style keys only — notify.normalizeMeta
// will silently drop hyphens, but we never emit them in the first place.
function buildMeta(
  decision: { kind: 'allow'; senderId: string; chatId: string },
  ctx: Context,
): Record<string, string> {
  const meta: Record<string, string> = {
    source: 'telegram',
    chat_id: decision.chatId,
    user_id: decision.senderId,
    ts: new Date().toISOString(),
  }
  if (ctx.message?.message_id !== undefined) {
    meta.message_id = String(ctx.message.message_id)
  }
  return meta
}

// Common gate+notify body. Each per-kind handler computes its primary text
// and (in T8+) a list of MediaDescriptors via buildMedia. We render the
// descriptors and feed them to buildChannelContent so the agent sees
// `<media .../>` tags above the user's text and reply block.
async function gateAndNotify(
  ctx: Context,
  deps: HandlerDeps,
  buildText: () => string,
  buildMedia: (() => Promise<MediaDescriptor[]>) | undefined,
  kind: string,
): Promise<void> {
  const input = gateInputFromContext(ctx)
  // Multichat-aware gate: policy unlocks group/supergroup paths. Without
  // policy the legacy "DM-only or drop" behaviour is preserved by gate.ts.
  const decision = gateTelegramMessage(input, deps.config, deps.policy)
  if (decision.kind === 'drop') {
    deps.log.debug('inbound dropped', {
      reason: decision.reason,
      chat_type: input.chatType,
      kind,
      // sender_id / chat_id only at debug — operator can opt in via LOG_LEVEL.
      sender_id: input.senderId,
      chat_id: input.chatId,
    })
    return
  }

  // Group/supergroup addressing gate: only senders in `mention_allowlist`
  // (typically just the owner) may summon the bot via @-mention or
  // reply-to-bot. Silent drop — no reaction, no notify, no router dispatch.
  // DM passes through unchanged because isAddressedToBot returns true for
  // private chats regardless of the allowlist parameter.
  if (deps.policy && input.chatType !== 'private') {
    const addressed = isAddressedToBot(ctx, deps.policy.mention_allowlist)
    if (!addressed) {
      deps.log.debug('handlers.not_addressed', {
        chat_id: decision.chatId,
        user_id: decision.senderId,
        kind,
      })
      return
    }
  }

  // FIX-D M1 (2026-05-27) — policy/router XOR defence-in-depth.
  //
  // The server is supposed to wire `policy` and `router` together. A
  // wiring bug that supplies only `policy` would otherwise let group
  // traffic past the gate (policy unlocks the group branch) and into
  // `sendChannelNotification` (no router → fall through to legacy),
  // which leaks chat-specific traffic into the master legacy session.
  // The symmetric case (`router` without `policy`) is benign in
  // practice — gate.ts keeps the legacy DM-only behaviour — but we
  // still flag it as a wiring error so the operator notices.
  //
  // DM dispatch is unaffected: legacy notify of DMs is intentional in
  // single-chat builds.
  const hasPolicy = deps.policy !== undefined
  const hasRouter = deps.router !== undefined
  const isGroup = input.chatType === 'group' || input.chatType === 'supergroup'
  if (isPolicyRouterMisconfig(hasPolicy, hasRouter, isGroup)) {
    deps.log.error('handlers.policy_router_misconfig — dropping group dispatch', {
      chat_id: decision.chatId,
      user_id: decision.senderId,
      kind,
      has_policy: hasPolicy,
      has_router: hasRouter,
      chat_type: input.chatType,
      hint: 'policy and router MUST be wired together; configure both or neither',
    })
    return
  }

  // Media build runs ONLY after the gate allows the message — never download
  // or transcribe for un-allowlisted senders. Mirrors gateway.py: download
  // path is guarded by allowlist check at 2117+ (auto_transcribe_group_voice
  // is invoked from already-allowlisted handlers).
  const descriptors = buildMedia ? await buildMedia() : []
  const renderedMedia = renderInboundMedia(descriptors, deps.botToken)
  const metadata = collectTelegramMetadata(ctx.message, descriptors.map(m => m.kind), deps.botToken)
  const text = redactInboundTelegramCredentials(buildText(), deps.botToken)
  const inbound = formatTelegramInbound(metadata, text)
  const reply = adaptReply(ctx.message?.reply_to_message, deps.botToken)

  // Router path: route GROUP/supergroup chats to their per-chat tmux
  // session via the file-based inbox. Private DMs deliberately fall
  // through to the legacy sendChannelNotification path below so they
  // land in the master (channel-<agent>) session — the owner's main
  // Telegram channel lives there, not in a spawned per-chat session
  // (explicit requirement 2026-05-28; matches the long-standing comments
  // that "DMs use the legacy notify path even in multichat builds").
  // For groups the router still takes full ownership — no fallback — so
  // the master session never sees traffic belonging to a different chat.
  if (deps.router && deps.policy && isGroup) {
    // Open a status before dispatch — symmetric with the legacy path so
    // the user sees "Печатает..." within a tick. Streaming is per-chat
    // gated inside StatusManager.start via shouldStreamForChat(policy,
    // chatId) — chats with `streaming: 'off'` (or chats absent from
    // policy) get a sentinel handle and no Telegram traffic.
    if (deps.statusManager && deps.config.status.enabled) {
      try {
        await deps.statusManager.start(decision.chatId, ctx.message?.message_id)
      } catch (err) {
        deps.log.warn('status start failed (continuing without status)', {
          chat_id: decision.chatId,
          error: err instanceof Error ? err.message : String(err),
        })
      }
    }

    // Extract media local paths from descriptors. Only `photo` carries
    // localPath today (downloaded inline in handleInboundPhoto); the
    // rest are pure metadata — the tmux session can call
    // `download_attachment` if it wants the bytes. We filter to defined
    // strings so the DTO never holds `undefined` entries.
    const mediaPaths = descriptors
      .map((m) =>
        m.kind === 'photo' && typeof m.localPath === 'string' ? m.localPath : undefined,
      )
      .filter((p): p is string => p !== undefined)

    // Reply-context payload: serialise via the same buildChannelContent
    // helper so the tmux side sees the identical `<reply>` block format
    // the master session would have received. Cheap defence against
    // schema drift between the two paths.
    const replyContext = reply
      ? buildChannelContent({ text: '', bot: deps.bot, reply })
      : undefined

    const inboundMsg: InboundMessage = {
      text: inbound.text,
      chat_id: decision.chatId,
      user_id: decision.senderId,
      user: inbound.untrusted ? '' : redactInboundTelegramCredentials(
        ctx.from?.username ?? ctx.from?.first_name ?? 'unknown', deps.botToken,
      ),
      timestamp: new Date().toISOString(),
      telegram_metadata: inbound.metadata,
      ...(replyContext !== undefined ? { reply_context: replyContext } : {}),
      ...(mediaPaths.length > 0 ? { media_paths: mediaPaths } : {}),
      // Rendered descriptors carry what `text` cannot — notably the voice
      // transcript. Dropping them here was the 2026-06-11 bug: group voice
      // messages reached the per-chat session as empty text.
      ...(renderedMedia.length > 0 ? { media_descriptors: renderedMedia } : {}),
      ...(ctx.message?.message_id !== undefined
        ? { message_id: String(ctx.message.message_id) }
        : {}),
    }

    deps.log.info('inbound dispatched to router', { kind, chat_id: decision.chatId })
    try {
      await deps.router.dispatch(inboundMsg)
    } catch (err) {
      // Router errors are logged and swallowed inside dispatch() for the
      // pool/spawn/inbox-write branches, but a top-level throw is still
      // possible (e.g. policy mutation mid-flight). Surface as throw so
      // the poller dead-letters the update — symmetric with the legacy
      // sendChannelNotification path.
      throw new Error(
        `router dispatch failed — ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    return
  }

  // Legacy path: MCP-notify the master Claude session. Kept for the
  // single-chat (DM-only) wiring; will be removed once all deployments
  // run multichat.
  const content = buildChannelContent({
    text: inbound.text,
    bot: deps.bot,
    telegramMetadata: inbound.metadata,
    ...(reply ? { reply } : {}),
    ...(renderedMedia.length > 0 ? { mediaDescriptors: renderedMedia } : {}),
  })

  const event: ChannelEvent = {
    content,
    meta: buildMeta(decision, ctx),
  }

  // Open a status before notifying the channel — this way the user sees
  // "Печатает..." within a tick of sending their message, not after the
  // first tool call completes. Errors here are best-effort: a failed
  // sendMessage must not block delivery of the actual channel event.
  if (deps.statusManager && deps.config.status.enabled) {
    const replyTo = ctx.message?.message_id
    try {
      await deps.statusManager.start(decision.chatId, replyTo)
    } catch (err) {
      deps.log.warn('status start failed (continuing without status)', {
        chat_id: decision.chatId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  deps.log.info('inbound delivered', { kind, chat_id: decision.chatId })
  const delivered = await sendChannelNotification(deps.server, event, deps.log, (err) => errorForLog(deps.config, err))
  if (!delivered) {
    const messageId = ctx.message?.message_id
    if (messageId !== undefined) deps.livePhrase?.onQuestionLost(decision.chatId, [messageId])
    // Throw so the poller dead-letters this update AND advances offset (it
    // does that on every handler throw). We never want infinite redelivery
    // for a notify-transport failure — the channel may be torn down.
    throw new Error('channel notify failed — message dead-lettered')
  }
}

// ─────────────────────────────────────────────────────────────────────
// Guest Mode (Bot API 10.0, 2026-07-04) — handle a one-shot guest
// @-mention from a chat the bot is NOT a member of.
//
// Deliberately does NOT reuse gateAndNotify: the gate there reasons
// about chats the bot belongs to (DM allowlist / multichat policy),
// while a guest message arrives from an arbitrary foreign chat. The
// only authentication primitive that makes sense is the user id of the
// message AUTHOR (`from`), a person writing as themselves — fail-closed
// against resolveGuestModeAllowedUserIds. Everything
// about the drop path is silent (no reaction, no answerGuestQuery
// spent) so strangers mentioning the bot learn nothing.
//
// No status bubble and no router dispatch: the bot cannot sendMessage
// into the foreign chat (not a member), and guest interactions are
// one-shot by contract — they always flow to the master session via
// the MCP notify path with `guest_query_id` in meta. The reply tool
// closes the loop through answerGuestQuery.
// ─────────────────────────────────────────────────────────────────────

// Why a guest message cannot be an order of a person, or undefined when it can.
// The text belongs to whoever wrote it, not to whoever caused it.
function guestAuthorRejection(msg: NonNullable<Context['update']['guest_message']>): string | undefined {
  if (msg.from?.is_bot === true) return 'author_is_bot'
  // Anonymous admins and channels: `from` is then a fake user (Bot API).
  if (msg.sender_chat !== undefined) return 'sent_on_behalf_of_chat'
  // Set only on a message SENT BY a guest bot (TDLib: «the user or chat that caused
  // the bot to send the guest message»). The text is the bot's, whoever `from` is.
  if (msg.guest_bot_caller_user !== undefined || msg.guest_bot_caller_chat !== undefined) {
    return 'sent_by_guest_bot'
  }
  // The person pressed send, but a bot wrote the text.
  if (msg.via_bot !== undefined || msg.sender_business_bot !== undefined) return 'written_by_bot'
  return undefined
}

export async function handleGuestMessage(ctx: Context, deps: HandlerDeps): Promise<void> {
  if (!resolveGuestModeEnabled(deps.config)) return

  const msg = ctx.update?.guest_message
  if (!msg) return

  const rejection = guestAuthorRejection(msg)
  if (rejection !== undefined) {
    deps.log.info('guest_message dropped', {
      reason: rejection,
      from_id: msg.from?.id,
      chat_id: msg.chat?.id,
    })
    return
  }

  // The caller is the author of the message, nobody else.
  const caller = msg.from
  if (caller === undefined) {
    deps.log.debug('guest_message dropped', { reason: 'missing_caller' })
    return
  }
  const allowed = new Set(
    resolveGuestModeAllowedUserIds(deps.config).map((n) => String(n)),
  )
  if (!allowed.has(String(caller.id))) {
    deps.log.info('guest_message dropped', {
      reason: 'caller_not_allowed',
      caller_id: caller.id,
      chat_id: msg.chat?.id,
    })
    return
  }

  const guestQueryId = msg.guest_query_id
  if (guestQueryId === undefined || guestQueryId === '') {
    deps.log.warn('guest_message without guest_query_id — dropped', {
      chat_id: msg.chat?.id,
    })
    return
  }

  const text = redactInboundTelegramCredentials((msg.text ?? msg.caption ?? '').trim(), deps.botToken)

  // Registry must be wired before any eager media work — a misconfigured
  // deployment drops here without wasting a download / transcription.
  if (deps.guestQueries === undefined) {
    deps.log.error('guest_message dropped — guest_mode.enabled but no GuestQueryRegistry wired', {
      hint: 'server.ts must construct GuestQueryRegistry when guest_mode.enabled',
    })
    return
  }

  // The guest CALLER is allowlisted (gated above), so the guest's OWN media
  // is handled exactly like a DM attachment: photo eager-downloaded to the
  // inbox, voice transcribed, everything else surfaced as a descriptor. This
  // is the SAME shared builder the DM per-kind handlers use. Computed BEFORE
  // the drop gate so a media-only mention is never dropped for empty text.
  // A forward is not the caller's own media: its transcript would stand outside
  // the untrusted block, as if the caller had said it. So it is not opened.
  const descriptors = isTelegramForward(msg)
    ? []
    : await buildOwnMediaDescriptors(msg, {
        photo: photoDownloadDeps(deps),
        voice: voiceTranscribeDeps(deps),
      })
  const renderedMedia = renderInboundMedia(descriptors, deps.botToken)

  // Drop only when the mention carries NOTHING — no text/caption AND no
  // media. A media-only @-mention (e.g. a photo with no caption) is a
  // legitimate request and must survive (the pre-fix gate dropped it before
  // media was ever looked at).
  if (text === '' && renderedMedia.length === 0) {
    deps.log.info('guest_message dropped', { reason: 'empty_text', chat_id: msg.chat?.id })
    return
  }

  const chatIdStr = msg.chat?.id !== undefined ? String(msg.chat.id) : undefined
  const admitted = deps.guestQueries.register({
    guestQueryId,
    callerUserId: String(caller.id),
    ...(chatIdStr !== undefined ? { callerChatId: chatIdStr } : {}),
    messageText: text,
  })
  if (!admitted) {
    // Registry at cap with every entry inflight — pathological (needs 64
    // concurrent unanswered claims). Dropping is safer than evicting an
    // inflight entry and stranding its post-failure retry (dual review
    // 2026-07-04, Codex #2).
    deps.log.warn('guest_message dropped — registry at capacity, all entries inflight', {
      caller_id: caller.id,
      chat_id: chatIdStr,
    })
    return
  }

  const metadata = collectTelegramMetadata(msg, descriptors.map(m => m.kind), deps.botToken)
  const inbound = formatTelegramInbound(metadata, text)
  const reply = adaptReply(msg.reply_to_message, deps.botToken)
  const content = buildChannelContent({
    text: inbound.text,
    bot: deps.bot,
    telegramMetadata: inbound.metadata,
    ...(renderedMedia.length > 0 ? { mediaDescriptors: renderedMedia } : {}),
    ...(reply ? { reply } : {}),
  })

  const meta: Record<string, string> = {
    source: 'telegram',
    guest: '1',
    guest_query_id: guestQueryId,
    user_id: String(caller.id),
    ts: new Date().toISOString(),
  }
  if (chatIdStr !== undefined) meta.chat_id = chatIdStr
  if (msg.message_id !== undefined) meta.message_id = String(msg.message_id)

  deps.log.info('guest inbound delivered', {
    caller_id: caller.id,
    chat_id: chatIdStr,
    pending: deps.guestQueries.pendingCount(),
  })
  const delivered = await sendChannelNotification(deps.server, { content, meta }, deps.log, (err) => errorForLog(deps.config, err))
  if (!delivered) {
    throw new Error('channel notify failed — guest message dead-lettered')
  }
}

// ─────────────────────────────────────────────────────────────────────
// Album path — buffer media-group items and emit ONE combined channel
// notification after `config.album.flush_ms` of silence. Mirrors
// gateway.py:3154-3234 (_buffer_media_group + _flush_media_group).
// ─────────────────────────────────────────────────────────────────────

// Try to route this update into the album buffer. Returns true if the
// item was buffered (caller MUST NOT continue with single-media path).
// Returns false when the message has no media_group_id or no buffer
// configured — caller proceeds with the existing gateAndNotify flow.
//
// Bug #1 (TASK-4): the buffer key is `${chatId}:${media_group_id}`, not
// the raw mgid. Telegram can re-use mgids across chats, so two chats
// sending an album within the same time window would otherwise merge —
// captions/media from chat B would dispatch under chat A's identity.
//
// Bug #2 (TASK-4): every fragment is persisted to disk BEFORE the buffer
// receives it. The poller advances its offset cursor as soon as the
// handler returns, so without this any of (a) plugin crash before the
// flush timer fires, (b) router/MCP failure inside the flush callback,
// (c) shutdown drain that fails — would silently lose fragments. The
// on-disk dir is the source of truth: the flush callback walks it,
// dispatches once, and only then drops the dir. On flush failure the
// dir is moved into `<state>/albums/dead-letter/`.
async function tryRouteToAlbumBuffer(
  ctx: Context,
  deps: HandlerDeps,
  buildDescriptors: () => Promise<MediaDescriptor[]>,
  kind: string,
): Promise<boolean> {
  const mgid = ctx.message?.media_group_id
  if (!mgid) return false
  if (!deps.albumBuffer) return false

  // Gate FIRST — never download/transcribe for non-allowlisted senders,
  // and never start an album buffer entry for a dropped sender either
  // (otherwise allowlisted noise could be merged into a denied bucket).
  const input = gateInputFromContext(ctx)
  const decision = gateTelegramMessage(input, deps.config, deps.policy)
  if (decision.kind === 'drop') {
    deps.log.debug('inbound dropped', {
      reason: decision.reason,
      chat_type: input.chatType,
      kind,
      sender_id: input.senderId,
      chat_id: input.chatId,
    })
    return true // we *handled* it (by dropping) — do NOT fall through
  }

  // FIX-D M1 (2026-05-27) — policy/router XOR defence-in-depth, mirrors
  // the same check in gateAndNotify. A group album buffered without a
  // router wired alongside policy would otherwise fall through to the
  // legacy notify path at flush time, leaking traffic into the master
  // session. Drop the whole album silently (no buffer entry, no
  // persistence) so even one bad fragment never enters the pipeline.
  const hasPolicy = deps.policy !== undefined
  const hasRouter = deps.router !== undefined
  const isGroup = input.chatType === 'group' || input.chatType === 'supergroup'
  if (isPolicyRouterMisconfig(hasPolicy, hasRouter, isGroup)) {
    deps.log.error('handlers.album.policy_router_misconfig — dropping group album', {
      chat_id: decision.chatId,
      user_id: decision.senderId,
      kind,
      has_policy: hasPolicy,
      has_router: hasRouter,
      chat_type: input.chatType,
      media_group_id: mgid,
      hint: 'policy and router MUST be wired together; configure both or neither',
    })
    return true
  }

  // FIX-D B1 (2026-05-27) — album aggregate addressing.
  //
  // Pre-FIX-D: a group fragment that wasn't itself addressed was dropped
  // here. That broke real albums: Telegram puts the caption/@mention on
  // ONE fragment (typically the first), and the rest arrive bare. The
  // captioned fragment would pass; siblings dropped silently → the agent
  // saw a one-photo "album" while the user thought they had sent 5.
  //
  // Post-FIX-D: buffer ALL allowlisted-sender fragments and record
  // per-fragment `addressedAtPush`. At flush time the dispatcher
  // aggregates with `.some(...)` — any addressed fragment ⇒ whole album
  // dispatches; zero addressed fragments ⇒ silent drop of the whole
  // album (legitimate group post, NOT an error → no dead-letter).
  //
  // DMs always evaluate to `true` (isAddressedToBot returns true for
  // private chat regardless of mention_allowlist), so private albums
  // behave exactly as before.
  const addressedAtPush = isAddressedToBot(ctx, deps.policy?.mention_allowlist)

  const descriptors = await buildDescriptors()
  const rendered = renderInboundMedia(descriptors, deps.botToken)
  const caption = redactInboundTelegramCredentials((ctx.message?.caption ?? '').trim(), deps.botToken)
  const reply = adaptReply(ctx.message?.reply_to_message, deps.botToken)
  const mediaPaths = descriptors
    .map((m) => (m.kind === 'photo' && typeof m.localPath === 'string' ? m.localPath : undefined))
    .filter((p): p is string => p !== undefined)
  const entry: AlbumEntry = {
    descriptors: rendered,
    mediaPaths,
    caption,
    messageId: ctx.message?.message_id,
    reply,
    telegramMetadata: collectTelegramMetadata(ctx.message, descriptors.map(m => m.kind), deps.botToken),
    addressedAtPush,
  }

  // Open the status transient on first inbound — gateway.py does this
  // on EVERY message but for albums one "Печатает..." per album is more
  // honest about what's happening. We attempt on every push; status
  // manager dedups via isActive check internally (best-effort).
  //
  // FIX-D B1: gate on addressedAtPush. Unaddressed group fragments must
  // stay silent (no "Печатает..." in the chat). If ALL fragments turn
  // out unaddressed the album will be dropped at flush — flashing a
  // typing bubble for it would leak bot activity into a chat that did
  // not summon us.
  if (deps.statusManager && deps.config.status.enabled && addressedAtPush) {
    try {
      await deps.statusManager.start(decision.chatId, ctx.message?.message_id)
    } catch (err) {
      deps.log.warn('status start failed (continuing without status)', {
        chat_id: decision.chatId,
        error: err instanceof Error ? err.message : String(err),
      })
    }
  }

  const chatIdAtPush = decision.chatId
  const senderIdAtPush = decision.senderId
  // Capture sender's display handle at push time — by the time the album
  // flushes the ctx is long gone, and the router DTO requires a `user`.
  const userAtPush = redactInboundTelegramCredentials(
    ctx.from?.username ?? ctx.from?.first_name ?? 'unknown', deps.botToken,
  )

  // Composite buffer key — see Bug #1 above. The same string is the
  // on-disk dir name for persistence.
  const bufferKey = compositeAlbumKey(chatIdAtPush, mgid)

  // Bug #2 — durability. Persist the fragment to disk BEFORE the
  // poller's offset advances past this update. If anything below this
  // line fails (timer cancellation, crash, flush failure), the
  // on-disk fragment is replayed by `recoverPendingAlbums` at the
  // next startup. Failure to persist degrades to "in-memory only,
  // same as pre-fix behaviour" — we still buffer + log the warning
  // so operators see persistence regressions, but we do not refuse
  // delivery: losing the fragment from disk is strictly worse than
  // losing it from memory (the user still wants their photo to
  // arrive when things are green).
  const meta: PersistedAlbumMeta = {
    chatId: chatIdAtPush,
    senderId: senderIdAtPush,
    user: userAtPush,
    mediaGroupId: mgid,
    kind,
    firstAt: Date.now(),
  }
  if (deps.statePaths?.root) {
    try {
      entry.file = await persistFragment(deps.statePaths.root, bufferKey, meta, entry)
    } catch (err) {
      deps.log.warn('album persist failed (continuing in-memory only)', {
        kind,
        media_group_id: mgid,
        chat_id: chatIdAtPush,
        error: errorForLog(deps.config, err),
      })
    }
  }

  deps.albumBuffer.push(bufferKey, entry, (album) => void handOverAlbum(album, bufferKey, meta, deps))
  deps.log.debug('album buffered', {
    kind,
    media_group_id: mgid,
    chat_id: decision.chatId,
    buffer_key: bufferKey,
  })
  return true
}

function albumDispatchDeps(deps: HandlerDeps): AlbumDispatchDeps {
  return {
    server: deps.server,
    config: deps.config,
    log: deps.log,
    bot: deps.bot,
    telegramApi: deps.telegramApi,
    botToken: deps.botToken,
    ...(deps.statusManager !== undefined ? { statusManager: deps.statusManager } : {}),
    ...(deps.livePhrase !== undefined ? { livePhrase: deps.livePhrase } : {}),
    ...(deps.router !== undefined ? { router: deps.router } : {}),
    ...(deps.policy !== undefined ? { policy: deps.policy } : {}),
  }
}

// Flush callback of the buffer: dispatch once, then either drop the files of
// the portion (success) or move them to dead-letter (failure inside dispatch).
// Nobody waits for it, the buffer's timer is sync; it cannot double-fire, the
// buffer entry is already deleted by the time it runs.
async function handOverAlbum(
  album: Album<AlbumEntry>, bufferKey: string, meta: PersistedAlbumMeta, deps: HandlerDeps,
): Promise<void> {
  // No failure covers both a real dispatch and an intentional silent drop
  // (FIX-D B1: unaddressed group album, FIX-D M1: wiring misconfig). Only a
  // thrown exception escalates to dead-letter.
  let failure: string | undefined
  try {
    await sendAlbumNotification(album, meta, albumDispatchDeps(deps))
  } catch (err) {
    failure = 'sendAlbumNotification threw during flush'
    deps.log.warn('album dispatch failed — moving to dead-letter', {
      kind: meta.kind,
      media_group_id: meta.mediaGroupId,
      chat_id: meta.chatId,
      error: errorForLog(deps.config, err),
    })
  }
  if (!deps.statePaths?.root) return
  const files = album.messages.flatMap((m) => m.file ?? [])
  await settlePortion(deps.statePaths.root, bufferKey, files, failure, mayKeepWhole(deps.config, meta.chatId)).catch((err: unknown) => {
    deps.log.warn(failure === undefined ? 'album cleanup failed (dir lingers; harmless)' : 'album dead-letter move failed', {
      key: bufferKey,
      error: errorForLog(deps.config, err),
    })
  })
}

/**
 * The albums an earlier process left on the disk. Runs before the poller starts.
 * Those older than the grace period go out now, a fresh one waits for the next
 * start: to send it here safely one has to know which parts were handed over.
 */
export async function resumeAlbums(deps: HandlerDeps): ReturnType<typeof recoverPendingAlbums> {
  return await recoverPendingAlbums<AlbumEntry>({
    stateDir: deps.statePaths.root,
    log: deps.log,
    keepWhole: (chatId) => mayKeepWhole(deps.config, chatId),
    errorText: (err) => errorForLog(deps.config, err),
    flush: async ({ meta, fragments }) => {
      await sendAlbumNotification(
        { mediaGroupId: meta.mediaGroupId, messages: fragments, firstAt: meta.firstAt, lastAt: meta.firstAt },
        meta, albumDispatchDeps(deps),
      )
    },
  })
}

/** Outcome of {@link sendAlbumNotification}. The flush wrapper uses it
 *  to decide disk cleanup: `dispatched=true` ⇒ delivery succeeded, drop
 *  the dir. `dispatched=false` with `silentDrop` set ⇒ intentional drop
 *  (e.g. unaddressed group album, wiring misconfig), drop the dir
 *  without dead-lettering. A throw ⇒ delivery failed, dead-letter. */
export interface AlbumDispatchOutcome {
  dispatched: boolean
  /** Reason string when `dispatched=false`. Helps observability and
   *  lets tests assert the specific silent-drop branch that fired. */
  silentDrop?: string
}

// Build one combined channel notification from a flushed Album. Captions
// are merged with blank-line separators (matches gateway.py:3184-3193);
// media descriptors are concatenated in insertion order; meta carries
// album_size and media_group_id so the agent can recognise this as a
// single album rather than a deluge of photos.
export async function sendAlbumNotification(
  album: Album<AlbumEntry>,
  ids: {
    chatId: string
    senderId: string
    user: string
    mediaGroupId: string
    kind: string
  },
  deps: AlbumDispatchDeps,
): Promise<AlbumDispatchOutcome> {
  const isGroup = isGroupChatId(ids.chatId)

  // FIX-D M1 (2026-05-27) — policy/router XOR defence-in-depth at the
  // dispatch site. If we somehow buffered a group album despite the
  // wiring being broken (e.g. recovery from a previous bad-build run),
  // silently drop instead of falling into legacy notify. The dir is
  // dropped by the flush wrapper because this is not a delivery
  // failure, just a wiring refusal.
  const hasPolicy = deps.policy !== undefined
  const hasRouter = deps.router !== undefined
  if (isPolicyRouterMisconfig(hasPolicy, hasRouter, isGroup)) {
    deps.log.error('album.policy_router_misconfig — dropping group album', {
      kind: ids.kind,
      chat_id: ids.chatId,
      media_group_id: ids.mediaGroupId,
      album_size: album.messages.length,
      has_policy: hasPolicy,
      has_router: hasRouter,
      hint: 'policy and router MUST be wired together; configure both or neither',
    })
    return { dispatched: false, silentDrop: 'policy_router_misconfig' }
  }

  // FIX-D B1 (2026-05-27) — aggregate addressing.
  //
  // Telegram puts the @mention/caption on exactly one fragment of an
  // album. Pre-FIX-D we filtered per-fragment at the gate, which dropped
  // every sibling and broke real albums. Now we buffer every allowlisted
  // fragment with a per-fragment `addressedAtPush` flag and aggregate
  // here: if ANY fragment was addressed at push time, the whole album
  // dispatches. If NONE were addressed (group post the user did not
  // direct at the bot), the album drops silently — legitimate content,
  // not an error, so no dead-letter.
  //
  // Back-compat with disk-recovered entries: `addressedAtPush` may be
  // undefined on entries written by pre-FIX-D builds. We treat undefined
  // as true (those builds only persisted addressed fragments at the gate).
  const aggregateAddressed = album.messages.some(
    (m) => m.addressedAtPush === undefined || m.addressedAtPush === true,
  )
  if (!aggregateAddressed) {
    deps.log.debug('album.not_addressed_aggregate — dropping silently', {
      kind: ids.kind,
      chat_id: ids.chatId,
      media_group_id: ids.mediaGroupId,
      album_size: album.messages.length,
    })
    return { dispatched: false, silentDrop: 'aggregate_not_addressed' }
  }

  // Merge captions: non-empty in order, joined by blank line. This matches
  // gateway.py's `"\n\n".join(captions)`. When every caption is empty the
  // merged text is empty — buildChannelContent skips it correctly.
  const clean = (value: string) => redactInboundTelegramCredentials(value, deps.botToken ?? '')
  const captions = album.messages.map((m) => clean(m.caption)).filter((c) => c.length > 0)
  const mergedText = captions.join('\n\n')

  // Concatenate all media descriptors in insertion order.
  const combinedDescriptors: string[] = []
  for (const m of album.messages) {
    for (const d of m.descriptors) combinedDescriptors.push(clean(d))
  }

  const albumMessageId = album.messages.find((m) => m.messageId !== undefined)?.messageId
  const items = album.messages.map(m => {
    const metadata = m.telegramMetadata ?? {
      attribution: 'unknown' as const,
      message_id: m.messageId,
      caption: clean(m.caption) || undefined,
    }
    const replyContext = m.reply && buildReplyContext(m.reply, deps.bot)
    return replyContext ? { ...metadata, reply_context: replyContext } : metadata
  })
  const inbound = formatTelegramInbound(
    { message_id: albumMessageId, media_group_id: clean(ids.mediaGroupId), items },
    mergedText,
  )

  // Router path: GROUP albums go to the per-chat session (merged caption
  // + every downloaded media path). Private-DM albums fall through to the
  // legacy notify path below, landing in the master (channel-<agent>)
  // session — symmetric with the single-message branch in gateAndNotify.
  // Reuse the `isGroup` local set above (isGroupChatId(ids.chatId)) — it
  // is the only group signal here since the original Context/chatType is
  // gone by album flush time. Channel-type posts never reach this path
  // (gate.ts drops chatType==='channel' before buffering), so the
  // negative-id check cannot misclassify a channel as a group here.
  if (deps.router && deps.policy && isGroup) {
    const combinedMediaPaths: string[] = []
    for (const m of album.messages) {
      for (const p of m.mediaPaths) combinedMediaPaths.push(p)
    }
    const inboundMsg: InboundMessage = {
      text: inbound.text,
      chat_id: ids.chatId,
      user_id: ids.senderId,
      user: inbound.untrusted ? '' : clean(ids.user),
      timestamp: new Date().toISOString(),
      telegram_metadata: clean(inbound.metadata),
      ...(combinedMediaPaths.length > 0 ? { media_paths: combinedMediaPaths } : {}),
      ...(combinedDescriptors.length > 0 ? { media_descriptors: combinedDescriptors } : {}),
      ...(albumMessageId !== undefined ? { message_id: String(albumMessageId) } : {}),
    }
    deps.log.info('album dispatched to router', {
      kind: ids.kind,
      chat_id: ids.chatId,
      media_group_id: ids.mediaGroupId,
      album_size: album.messages.length,
    })
    // Bug #2 (TASK-4): throw on router failure so the caller's
    // flush-callback can move the on-disk album dir into dead-letter
    // instead of silently logging "content lost".
    await deps.router.dispatch(inboundMsg)
    return { dispatched: true }
  }

  const content = buildChannelContent({
    text: inbound.text,
    bot: deps.bot,
    telegramMetadata: inbound.metadata,
    ...(combinedDescriptors.length > 0 ? { mediaDescriptors: combinedDescriptors } : {}),
  })

  const firstMessageId = album.messages[0]?.messageId
  const meta: Record<string, string> = {
    source: 'telegram',
    chat_id: ids.chatId,
    user_id: ids.senderId,
    ts: new Date().toISOString(),
    album_size: String(album.messages.length),
    media_group_id: clean(ids.mediaGroupId),
  }
  if (firstMessageId !== undefined) {
    meta.message_id = String(firstMessageId)
  }

  const event: ChannelEvent = { content: clean(content), meta }
  deps.log.info('album delivered', {
    kind: ids.kind,
    chat_id: ids.chatId,
    media_group_id: ids.mediaGroupId,
    album_size: album.messages.length,
  })
  const delivered = await sendChannelNotification(deps.server, event, deps.log, (err) => errorForLog(deps.config, err))
  if (!delivered) {
    // The items of this album only: a newer question keeps its line.
    deps.livePhrase?.onQuestionLost(
      ids.chatId,
      album.messages.flatMap((m) => (m.messageId !== undefined ? [m.messageId] : [])),
    )
    // Bug #2 (TASK-4): throw so the caller dead-letters the on-disk
    // album dir. Pre-fix this logged "content lost"; now persistence
    // gives us a recovery path.
    throw new Error(
      `album notify failed — channel transport refused delivery (mgid=${ids.mediaGroupId})`,
    )
  }
  return { dispatched: true }
}

// ─────────────────────────────────────────────────────────────────────
// Text handler — no media descriptors.
// ─────────────────────────────────────────────────────────────────────

export async function handleInboundText(ctx: Context, deps: HandlerDeps): Promise<void> {
  const text = ctx.message?.text ?? ''
  const forwarded = ctx.message !== undefined && isTelegramForward(ctx.message)

  // fix/eyes-on-read (2026-05-28): the 👀 read receipt is NO LONGER set
  // here. Setting it at bot-receive time made 👀 mean "the bot saw the
  // update", not "the agent read it" — if a turn was busy, the message queued
  // while the eyes already showed, so the signal lied. The reaction now
  // fires deterministically from the Stop hook (scripts/read-receipt-hook.ts
  // → POST /hooks/react) once the message has actually entered and been read
  // in a session turn. This covers every message type (text, voice, photo,
  // document) and both the DM and per-chat multichat sessions uniformly,
  // because all of them run the same Stop hook against their transcript.

  // FIX-T1 F3 (PRX-1 Phase 5, 2026-05-27): permission verdicts ALWAYS take
  // priority over the AskUserQuestion «Other» text consumer. Previously the
  // Other-text path ran first and would swallow a perfectly-formed
  // `yes <id>` / `no <id>` reply — the permission relay timed out and the
  // owner's intent was lost. SECURITY gate: live permission verdict
  // wins so the approve/deny channel cannot be hijacked by a parallel
  // AskUserQuestion prompt.
  //
  // DM-only guard: permission verdicts MUST come from a private chat. In a
  // group/supergroup/channel we fall through to the normal channel forward
  // so the agent still sees the text — we never emit a verdict from a
  // non-DM context.
  if (!forwarded && deps.permissionHooks && ctx.from?.id !== undefined && ctx.chat?.type === 'private') {
    const decision = parsePermissionTextReply(text)
    if (decision && isPermissionApprover(ctx.from.id, deps.config)) {
      if (deps.permissionHooks.isPending(decision.requestId)) {
        deps.permissionHooks.consumePending(decision.requestId)
        await deps.permissionHooks.emitVerdict(decision)
        const chatNum = ctx.chat?.id
        const msgId = ctx.message?.message_id
        if (chatNum !== undefined && msgId !== undefined) {
          const emoji = decision.behavior === 'allow' ? '✅' : '❌'
          try {
            await deps.telegramApi.setMessageReaction(String(chatNum), msgId, emoji)
          } catch (err) {
            deps.log.debug('permission text reply reaction failed', {
              chat_id: String(chatNum),
              message_id: msgId,
              error: err instanceof Error ? err.message : String(err),
            })
          }
        }
        deps.log.info('permission text verdict', {
          request_id: decision.requestId,
          behavior: decision.behavior,
        })
        return
      }
      deps.log.warn('permission text reply with unknown request_id', {
        request_id: decision.requestId,
      })
      // fall through — text might genuinely be "yes abcde fix it" if the user
      // ever starts a sentence that way. Channel sees the message.
    }
  }

  const parsed = forwarded
    ? undefined
    : parseOobCommand(text, deps.bot.username, { live: hasLiveCommand(deps.config) })
  // `yield_to_message`: a command or a permission verdict typed into the reply
  // field of the prompt keeps its own meaning.
  const notAnAnswer = deps.config.ask_user_question?.yield_to_message === true
    && (Boolean(parsed) || isPermissionVerdictText(ctx, deps))

  // PRX-1 TASK-2 (2026-05-27): AskUserQuestion «Other» text-reply
  // consumption. Runs AFTER the permission-reply gate so a live `yes <id>`
  // / `no <id>` verdict is never swallowed (FIX-T1 F3). The UI itself
  // enforces:
  //   - approver allowlist (only the owner may answer)
  //   - reply_to_message_id matches the awaiting prompt (FIX-T1 F4 — narrow
  //     hijack surface; only an explicit reply to «Введи ответ» consumes
  //     the awaiting slot, freeform text falls through to channel forward)
  if (
    !forwarded
    && !notAnAnswer
    && deps.askUserQuestionUi
    && ctx.from?.id !== undefined
    && ctx.chat?.id !== undefined
  ) {
    const replyToId = ctx.message?.reply_to_message?.message_id
    const consumed = await deps.askUserQuestionUi.tryHandleOtherText({
      chatId: String(ctx.chat.id),
      fromUserId: ctx.from.id,
      text,
      ...(replyToId !== undefined ? { replyToMessageId: replyToId } : {}),
    })
    if (consumed) return
  }
  // OOB short-circuit: when the sender is allowed AND the chat is a DM AND
  // the text parses as a known /command, handle it inline and DO NOT fall
  // through to the normal channel notification. Mirrors gateway.py:3037-3133
  // (_is_oob_command + _handle_oob_command running on the producer thread
  // before the consumer ever sees the update).
  if (parsed) {
    const chatType = ctx.chat?.type
    const chatId = ctx.chat?.id !== undefined ? String(ctx.chat.id) : undefined
    const senderId = ctx.from?.id !== undefined ? String(ctx.from.id) : undefined
    const senderNum = ctx.from?.id
    const chatNum = ctx.chat?.id
    const allowedSender =
      senderNum !== undefined
      && deps.config.allowed_user_ids.includes(senderNum)
    // Defence-in-depth: even DM from allowed user must come from a chat in
    // allowed_chat_ids. The allowlists can drift (chat list tighter than user
    // list); without this check an OOB command could run from an unverified
    // chat slot. Coerce config ids to string for comparison since the gate
    // does the same elsewhere.
    const allowedChatSet = new Set(deps.config.allowed_chat_ids.map((v) => String(v)))
    const allowedChat = chatNum !== undefined && allowedChatSet.has(String(chatNum))
    if (chatType === 'private' && chatId && senderId && allowedSender && allowedChat) {
      // Session facts for /status context usage: transcript_path + model
      // learned from hook events (per chat when multichat). Snapshot at
      // command time — /status is itself a snapshot.
      const session = deps.sessionInfo?.get(chatId)
      // Operator override resolved once — passed SEPARATELY so /status can
      // resolve the window model-aware (transcript model → 1M) like the HUD.
      const windowOverride = resolveContextWindowOverride(deps.config)
      const oobCtx: OobContext = {
        chatId,
        senderId,
        config: deps.config,
        telegramApi: deps.telegramApi,
        log: deps.log,
        botId: deps.bot.id,
        stateDir: deps.statePaths.root,
        contextWindowTokens: resolveContextWindowTokens(deps.config),
        uptimeSeconds: process.uptime(),
        ...(ctx.message?.message_id !== undefined ? { messageId: ctx.message.message_id } : {}),
        ...(windowOverride !== undefined ? { contextWindowOverride: windowOverride } : {}),
        ...(deps.launchModel !== undefined && deps.launchModel.length > 0
          ? { launchModel: deps.launchModel }
          : {}),
        ...(session?.transcriptPath ? { transcriptPath: session.transcriptPath } : {}),
        ...(session?.model ? { modelName: session.model } : {}),
        ...(deps.statusManager
          ? {
              statusManager: {
                isActive: (id: string) => deps.statusManager!.isActive(id),
                cancel: (id: string, reason: string) => deps.statusManager!.cancel(id, reason),
              },
            }
          : {}),
        ...(deps.tmuxMirror ? { tmuxMirror: deps.tmuxMirror } : {}),
        ...(deps.liveProgress ? { liveProgress: deps.liveProgress } : {}),
        ...(deps.tmuxKeys ? { tmuxKeys: deps.tmuxKeys } : {}),
        ...(deps.statusWidget ? { statusWidget: deps.statusWidget } : {}),
      }
      // Coexistence controls manage the displays without opening a new turn.
      const displayControl = parsed.name === 'mirror' || parsed.name === 'live'
      if (!displayControl || (
        deps.config.live_progress?.with_mirror !== true && deps.liveProgress?.status(chatId).combined !== true
      )) {
        noteOwnerMessageForLive(deps, chatId)
      }
      // Both interrupt the running turn, and an interrupted turn sends no Stop hook.
      if (parsed.name === 'stop' || parsed.name === 'compact') deps.livePhrase?.finish(chatId, parsed.name)
      const result = await handleOobCommand(parsed, oobCtx)
      // With a pane this is up to the Escape (TmuxKeysTarget.onInterrupt): one
      // that did not arrive stopped nothing. Without a pane the session reads
      // /stop only once its question is closed.
      if (parsed.name === 'stop' && deps.tmuxKeys === undefined) {
        deps.askUserQuestionUi?.cancelOpenQuestions('/stop', chatId)
      }
      await executeOobResult(result, oobCtx, deps.server)
      return
    }
  }

  // `yield_to_message`: after «Другое» a plain text is the answer. A reply to
  // some other message is not, it closes the question below.
  if (
    deps.config.ask_user_question?.yield_to_message === true
    && deps.askUserQuestionUi !== undefined
    && !forwarded
    && ctx.from?.id !== undefined
    && ctx.chat?.id !== undefined
    && ctx.message?.reply_to_message === undefined
    && ctx.message?.external_reply === undefined
    && isForwardedToAgent(ctx, deps)
    && !isPermissionVerdictText(ctx, deps)
    && await deps.askUserQuestionUi.tryHandleBareOtherText({
      chatId: String(ctx.chat.id), fromUserId: ctx.from.id, text,
    })
  ) return

  // PR-A3 watcher hook (after OOB resolution, before gate/notify): if Claude
  // is mid-tool for this chat, auto-reply «Агент занят». Gated on the
  // allowlist — only allowed senders in allowed chats can trigger it.
  // Fire-and-forget — channel-notification latency must NOT depend on the
  // auto-reply round-trip. Auto-reply does NOT replace the channel notification
  // — gateAndNotify still runs below so Claude sees the message normally.
  noteInbound(ctx, deps)

  await gateAndNotify(ctx, deps, () => text, undefined, 'text')
}

// ─────────────────────────────────────────────────────────────────────
// Eager media-descriptor deps, derived from HandlerDeps. The per-kind
// handlers below are thin wrappers over the shared builders in
// media-descriptors.ts — the builders are the single source of truth for
// descriptor shape, reused by the guest path (own media) and the reply
// path (metadata only).
// ─────────────────────────────────────────────────────────────────────

function photoDownloadDeps(deps: HandlerDeps): PhotoDownloadDeps {
  return { botApi: deps.botApi, botToken: deps.botToken, inboxDir: deps.statePaths.inbox }
}

function voiceTranscribeDeps(deps: HandlerDeps): VoiceTranscribeDeps {
  return {
    config: deps.config,
    env: deps.env,
    downloadFile: (fileId: string) =>
      deps.telegramApi.downloadFile(fileId, deps.statePaths.inbox),
    log: deps.log,
  }
}

// ─────────────────────────────────────────────────────────────────────
// Photo — picks largest size, downloads to inbox after the gate allows.
// ─────────────────────────────────────────────────────────────────────

export async function handleInboundPhoto(ctx: Context, deps: HandlerDeps): Promise<void> {
  // PR-A3: same watcher hook as text. Media handlers must surface
  // «Агент занят» too — otherwise a busy-session photo/voice silently waits.
  noteInbound(ctx, deps)
  const buildPhoto = (): Promise<MediaDescriptor[]> =>
    buildPhotoDescriptor(ctx.message?.photo, photoDownloadDeps(deps))
  if (await tryRouteToAlbumBuffer(ctx, deps, buildPhoto, 'photo')) return
  await gateAndNotify(ctx, deps, () => ctx.message?.caption ?? '', buildPhoto, 'photo')
}

// ─────────────────────────────────────────────────────────────────────
// Document — pure metadata, no download. Claude triggers download via the
// download_attachment tool when needed.
// ─────────────────────────────────────────────────────────────────────

export async function handleInboundDocument(ctx: Context, deps: HandlerDeps): Promise<void> {
  noteInbound(ctx, deps)
  const buildDoc = async (): Promise<MediaDescriptor[]> =>
    buildDocumentDescriptor(ctx.message?.document)
  if (await tryRouteToAlbumBuffer(ctx, deps, buildDoc, 'document')) return
  await gateAndNotify(ctx, deps, () => ctx.message?.caption ?? '', buildDoc, 'document')
}

// ─────────────────────────────────────────────────────────────────────
// Voice — transcribes with a local command, Loore, or Groq.
// The descriptor carries the transcript or failure status.
// ─────────────────────────────────────────────────────────────────────

export async function handleInboundVoice(ctx: Context, deps: HandlerDeps): Promise<void> {
  noteInbound(ctx, deps)
  await gateAndNotify(
    ctx,
    deps,
    () => ctx.message?.caption ?? '',
    () => buildVoiceDescriptor(ctx.message?.voice, voiceTranscribeDeps(deps)),
    'voice',
  )
}

// ─────────────────────────────────────────────────────────────────────
// Audio — metadata only (title/performer for songs).
// ─────────────────────────────────────────────────────────────────────

export async function handleInboundAudio(ctx: Context, deps: HandlerDeps): Promise<void> {
  noteInbound(ctx, deps)
  const buildAudio = async (): Promise<MediaDescriptor[]> =>
    buildAudioDescriptor(ctx.message?.audio)
  if (await tryRouteToAlbumBuffer(ctx, deps, buildAudio, 'audio')) return
  await gateAndNotify(ctx, deps, () => ctx.message?.caption ?? '', buildAudio, 'audio')
}

// ─────────────────────────────────────────────────────────────────────
// Video — metadata only.
// ─────────────────────────────────────────────────────────────────────

export async function handleInboundVideo(ctx: Context, deps: HandlerDeps): Promise<void> {
  noteInbound(ctx, deps)
  const buildVideo = async (): Promise<MediaDescriptor[]> =>
    buildVideoDescriptor(ctx.message?.video)
  if (await tryRouteToAlbumBuffer(ctx, deps, buildVideo, 'video')) return
  await gateAndNotify(ctx, deps, () => ctx.message?.caption ?? '', buildVideo, 'video')
}

// ─────────────────────────────────────────────────────────────────────
// Animation (GIF / silent looping MP4) — metadata only. Telegram sets the
// `document` field on the same message for backward compatibility, so the
// server MUST register this handler BEFORE `message:document` (otherwise
// the document handler swallows the GIF and it never gets an animation
// descriptor). Mirrors handleInboundVideo — an animation is a soundless
// short video from the API's point of view.
// ─────────────────────────────────────────────────────────────────────

export async function handleInboundAnimation(ctx: Context, deps: HandlerDeps): Promise<void> {
  noteInbound(ctx, deps)
  const buildAnimation = async (): Promise<MediaDescriptor[]> =>
    buildAnimationDescriptor(ctx.message?.animation)
  if (await tryRouteToAlbumBuffer(ctx, deps, buildAnimation, 'animation')) return
  await gateAndNotify(ctx, deps, () => ctx.message?.caption ?? '', buildAnimation, 'animation')
}

// ─────────────────────────────────────────────────────────────────────
// Video note — round selfie videos. Always square, no name/mime in the
// Telegram object (only length+duration+thumb).
// ─────────────────────────────────────────────────────────────────────

export async function handleInboundVideoNote(ctx: Context, deps: HandlerDeps): Promise<void> {
  noteInbound(ctx, deps)
  await gateAndNotify(
    ctx,
    deps,
    () => '',
    () => Promise.resolve(buildVideoNoteDescriptor(ctx.message?.video_note)),
    'video_note',
  )
}

// ─────────────────────────────────────────────────────────────────────
// Sticker — emoji + optional set name.
// ─────────────────────────────────────────────────────────────────────

export async function handleInboundSticker(ctx: Context, deps: HandlerDeps): Promise<void> {
  noteInbound(ctx, deps)
  await gateAndNotify(
    ctx,
    deps,
    () => '',
    () => Promise.resolve(buildStickerDescriptor(ctx.message?.sticker)),
    'sticker',
  )
}
