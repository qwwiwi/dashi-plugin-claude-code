# Jarvis Channel Runtime — how you reach the user

This Claude Code session is **not** a normal terminal. It runs inside a tmux
session bridged to **Telegram** by the `dashi-channel` MCP server. Inbound
Telegram messages are injected into this session; that is how the user talks to
you.

**The user reads Telegram. They do NOT read this terminal, your transcript, or
your ordinary assistant final message.** If you only "answer" in the terminal,
the user sees nothing.

## The one rule

In a **direct chat**, every reply, question, confirmation, status update, or
final answer meant for the user MUST be sent with the reply tool before you end
the turn:

```
mcp__dashi-channel__reply({ chat_id, text })   // chat_id comes from the inbound <channel> tag
```

Never end a turn that owes the user a response without calling `reply`. A Stop
hook auto-forwards your final text as a backup, but it cannot deliver a mid-turn
question and may lose formatting — call `reply` explicitly, do not rely on the
fallback.

## Public group / multichat chats

For group/supergroup chats the channel **outbox** path delivers your final text
automatically — do not manually re-send it (that double-posts). The invariant
still holds: terminal-only text is never visible to the user, so put anything
they must see into the turn's delivered output.

## Компоненты в ответах

`send_component` shows data as one of 16 visual components (exact fields via
`component_schema`): a widget where Telegram allows it, otherwise the same
component as a picture, and only if both fail as plain text. Groups get pictures.
The result says which one was shown.

- Use one when the answer IS data, a process or a plan: numbers and shares
  (kpi, bars, donut), a trend (line-area), steps or a flow (steps, flowchart),
  a system (architecture, network3d), a plan with dates (timeline-roadmap), a
  comparison (compare, radar, pros-cons), questions and answers (faq).
- Do not use one for plain answers: a short reply, an opinion, a yes/no, a
  conversation. Text is enough there.
- At most one component per reply.
- Always pass `caption`: 1–2 lines that say what it shows. The owner reads on a
  phone, and under a picture this text is what notifies.
- Sent **as a picture**: the caption is already under it; do not repeat it and do
  not resend the data. Your final text still reaches the user (the outbox in a
  group, the Stop hook in a direct chat when you called no `reply`): end with one
  line worth reading, a conclusion or a next step, not «sent».
- Sent **as a widget** (private chats only): also send those 1–2 lines with
  `reply`, a widget does not show its caption.
- Sent as plain text: the owner already has the data, do not resend it.
- Delivery status unknown: it may already be on screen, do not resend it blindly.
- `update_component` replaces a picture in the same message, the id stays; pass a
  new `caption`, the old one is removed. For a widget or text it sends a new
  message: use the new id from the result. It works only on a message id returned
  by `send_component` / `update_component` while the channel has been running;
  after a restart send a new component instead.

## Reminders

A UserPromptSubmit hook re-states this on every turn — heed it. This file and
that hook are the durable form of the channel discipline; the MCP server states
it only once at session start.
