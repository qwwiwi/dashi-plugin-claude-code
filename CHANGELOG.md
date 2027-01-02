# Changelog

All notable changes to the dashi-channel plugin are documented here.

Format: [Keep a Changelog](https://keepachangelog.com/en/1.1.0/). Versioning:
[Semantic Versioning](https://semver.org). The single source of truth for the
current version is `.claude-plugin/plugin.json`; `plugin/package.json` is kept
in lockstep (enforced by `plugin/tests/version-sync.test.ts`), and the MCP
server identity reads `package.json` at runtime. Release process:
`docs/RELEASING.md`.

Versions before 1.0.0 were not tracked — the project shipped ~60 merged PRs
between 2026-05-14 and 2026-06-14 without a version discipline. 1.0.0
retroactively marks the state of `main` on 2026-06-14.

## [1.11.0] — 2027-01-02

### Added
- Answers survive a flood ban (#123). When Telegram answers 429 with a long
  `retry_after`, a reply, a group answer, the fallback reply and their
  attachments are kept in `held-outbound/` of the state folder and sent in
  order after the ban has ended, also after a restart. The reply tool then says
  «queued … do NOT resend» instead of an error. The texts are masked and the
  files private; the queue holds up to 500 messages and 200 MB of attachments,
  beyond that a send fails as before, and it never overtakes the answers that
  wait. A message that may have been delivered already is repeated once with the
  line «Возможный повтор:» (left out when the text has no room for it), never a
  second time. A kept answer goes only from the bot it was written for and only to
  a chat that its sender may write to at that moment: the reply tool and group
  answers obey the policy when multichat is on, the fallback reply obeys
  `allowed_chat_ids`. Otherwise it stays on disk, unsent. What could not be
  delivered keeps its text there as `.dead`. Everything unsent is removed after 30
  days, at a start and once a day, except a record that could not be read.
- Dead letters of kept answers: the method is `held:message`, `held:document` or
  `held:photo`, and the new class `refused` marks an answer that Telegram turned
  down or whose chat is no longer allowed.

### Changed

- Documentation brought in line with the code of 1.10.0: both READMEs, the
  guides, the installation, migration and troubleshooting pages.
- The status card of an earlier message ends with «Продолжение в новом
  сообщении» instead of «Остановлено: superseded» when the next message comes (#119).
- One process per state folder is now guaranteed by a lock of the operating
  system (`bot.pid.lock`) next to `bot.pid`, held until the process exits. A new
  process waits up to 5 seconds for the old one. Before, two processes started at
  the same moment after a crash could both take the bot. Under the lock a live
  number in `bot.pid` stops the start only if it is an older version of the
  plugin; a number that another program got after a crash or a container restart
  is taken over, with a line in the log. Where the lock cannot be used (read-only
  file, network disk without locks), the plugin warns once and `bot.pid` alone
  decides, as before. The message of a refused start no longer advises to remove
  the file.
- The pause after a 429 is honoured up to 30 days; it used to be cut to 24 hours.
- An ordinary rich edit (`editRichMessage`) that meets a 429 is tried again after
  the pause, like a plain edit. Before, it failed at once.

### Fixed
- After a 429 of any call, also of the status card, the same method is no longer
  called in that chat until the full `retry_after` has passed: each further send
  used to make one more call into the active ban (#123). A reply waits for the
  end of a pause of up to 60 seconds. The known bans are saved in
  `flood-bans.json` and survive a restart. Guest answers are paused per chat of
  the question, not all together.
- When a reply of several parts fails in the middle, the reply tool now says which
  parts were sent, which are queued and which are missing. It used to report only
  the error, and the agent sent everything again.
- The status card and «печатает…» no longer stop after five minutes of one long
  tool run (#119). `status.ttl_ms` now counts from the last sign of life, and a
  running tool holds it back for up to an hour. If the end of a tool is never
  reported (you interrupted it), the card and «печатает…» can stay for that hour
  too, where it was five minutes. After the first minute
  of a turn the timer refreshes the card every 30 seconds instead of every tick;
  news from the tools still shows within seconds.
- The context window of Claude Opus 5.x is 1M without the `[1m]` marker (#122).
  If your plan gives 200k, set `context_window_tokens`.
- `git-exec-surface` no longer asks about an unpaired apostrophe that is plain
  text: in a comment, in a heredoc for `cat` or `tee`, or in a one-line `echo`
  (#134). With `git` in the command, or when it cannot be read with certainty, it
  still asks.

## [1.10.0] — 2027-01-01

### Added
- GigaAM-Dev as a local voice provider with a per-agent installer for Linux x64
  and macOS arm64, plus status and removal commands.
- An optional cloud fallback for GigaAM. With fallback enabled, Loore or Groq
  can transcribe a recording after a local failure.

## [1.9.0] — 2026-12-30

### Added
- `live_phrase.sticker`: an optional sticker (`.tgs` up to 64 KB, `.webp` or `.webm`) shown
  above the live phrase when Telegram refuses or strips the custom emoji. It is sent silently
  before the phrase of a new line, goes away with the line (also after a restart), is uploaded
  once and then reused by `file_id`. The phrase waits for it 3 seconds at most; after a failed
  send it stays off until the next start. Without the setting nothing changes.
  The file is read once at start and those bytes are uploaded: it must be a regular file (not
  a symlink) of that type, `.webp` up to 512 KB and `.webm` up to 256 KB. The sticker is
  deleted at once when the phrase fails to send or is gone, and a line opens without it when
  replies need the send budget or the previous sticker was moments ago.

- `live_phrase.topics` matches tools, file extensions, and commands to an ordered list of
  phrases, custom emoji, and stickers. Sticker replacements are silent and rate-limited,
  and their message IDs are recoverable after a restart. The agent can select a configured
  topic with `show_topic`.

## [1.8.0] — 2026-12-29

### Added
- `voice.local` runs an optional local command first for Telegram voice messages.
  If it fails, produces no text, or waits too long in the queue, the configured
  Loore or Groq provider can use the same download in a single request.

## [1.7.5] — 2026-12-27

### Added
- «Switch model?» is a known window: it arrives as buttons like the model picker, also in a
  narrow pane and when a PreModelSwitch hook raised it. The plugin never answers it by itself;
  with the buttons off it comes as text with the `/keys` keypad.
- `/cc model` and `/cc effort` without an argument, and the buttons of `/cc` (new: effort),
  lead to a choice by buttons.
- «печатает…» under the bot's name in the owner's private chat while the agent works, together
  with the live phrase. `live_phrase.typing: false` switches it off.

### Changed
- `/cc model <name>` and `/cc effort <level>` answer with the result read back from the session
  («Модель: Sonnet 5.6», «Усилие: high»), or say that it is not visible yet. The wait takes up to
  10 seconds and holds nothing: `/stop`, `/keys` and buttons work meanwhile.
- `/cc` types only when Claude Code is the program in front of the pane and its input box is
  on the screen, and looks again right before Enter: the line must hold the command and nothing
  else. On any doubt nothing is entered and the answer says so. A `/keys` tap waits its turn in
  the same queue.
- `/cc` no longer clears the input line first: a draft in it is neither wiped nor sent. The
  command is then not entered, and the answer points to 🧹 clear in `/keys`.
- `/compact`, a confirmed `/new` and the «Сжать» button go the same way as `/cc`, with the same
  checks, and hold neither `/stop` nor buttons while they wait. A busy session is still
  interrupted for them. When the sign that they ran is not seen, the answer says so.
- `/stop` takes the commands that still wait in the queue off it; when the plugin stops, they are
  not run either. The owner gets a short answer for each of them.
- A button of a dialog card looks at the window and the cursor inside the queue of the pane, right
  before Enter. When another window stands there, nothing is pressed and that window is shown.
- What the screen says is shown by `/cc` only in the private chat of the verified owner (the one
  that gets the terminal mirror); another allowed user gets a general status.
- When the session waits on a window, `/cc` says so in plain words and brings that window with
  its buttons or the `/keys` keypad at once, instead of «сессия не готова (dialog)».
- A 429 answered to a typing action no longer costs a reply its retries, and a typing action is
  skipped while a reply is on its way or the budget of the chat is spent.

## [1.7.4] — 2026-12-27

### Added
- `ask_user_question.yield_to_message` (off by default): an ordinary message closes the open
  question of its chat, and the agent goes on with that message at once instead of waiting for
  a button until the timeout (#195). Text, voice, photo, file, sticker and forwards count, only
  from a person who may answer. The question closes on arrival, before a voice note is
  transcribed; the message is forwarded as always, exactly once. The hook tells the agent what
  had already been chosen. After «Другое» a text without a reply is the answer too.
- With the same key a card does not outlive its turn: a confirmed `/new` and any Escape the
  plugin sends into the pane (`/stop`, `/compact`, `/keys`) withdraw it. Without a pane `/stop`
  withdraws the questions of its own chat.

Without the key nothing changes. Permission cards and mandates are not affected. The guide now
says which `settings.json` the hook belongs in.

## [1.7.3] — 2026-12-27

Two new features, both off by default: the live phrase (`live_phrase`) and updates of
groups and channels as files (`update_tap`). Without their keys messages and answers are
delivered as in 1.7.2; what changes for everybody are the album fixes and the path of the
config file, see «Fixed».

### Added
- Live phrase (`live_phrase`, off by default): while an answer is prepared, the owner's
  private chat shows one line «icon + phrase» («Думаю», «Читаю файл», «Ищу в интернете»,
  «Работаю с файлом», «Выполняю команду», «Пишу ответ»). It follows real hook events,
  never a timer, and carries no arguments, paths or commands. It belongs to the questions
  that have no answer yet and is deleted at the first delivered part of the answer
  (`reply`, `edit_message`, a widget, a component, the Stop-hook fallback), when the turn
  ends, on `/stop` and on `/compact` from the chat or the terminal, after a TTL and after a
  restart. A late hook, a repeated answer or an old album's error does not touch the line of
  another question, and the fallback answer of a turn ends only the questions that turn
  took. The delete is repeated until Telegram confirms it. When the answer to
  the very first send is lost, the line has no known id and stays; the log says so.
  The icon is a custom emoji per state; when Telegram refuses or strips it (the bot owner
  has no Premium), the phrase goes on alone.
- Where the live phrase is on it wins over `status`, `live_progress`, `progress` and
  `task_mirror`, and the terminal mirror is not started at boot.
- `install-hooks.sh` registers the step feeders, `Read|Grep|Glob` included, when
  `live_phrase.enabled` is set: run it again after switching the key. For `Read|Grep|Glob`
  the hook sends the event, the tool name and ids only, never a path, query or content.
  Without the key the registered hooks are the same as before. See `plugin/docs/live-phrase.md`.
- `update_tap` (off by default): updates of groups and channels, and `my_chat_member`,
  as files for another program on this machine, one file per batch of `getUpdates`.
  Any loss or doubt begins a new epoch, which tells the reader to ask for consent anew.
  Of a private chat with a stranger only id, name and login are written, of the owner's
  nothing. A folder that is replaced while the plugin runs is checked and locked anew before
  anything is written into it. Without the key the calls, files and offset are those of 1.7.2.
- With `update_tap` only: what was handed to the session is noted apart from the offset
  (`update-offset.handed`), so it does not come twice after a crash. In dead-letter only the
  private chat of the owner is kept whole; of any other update or album that failed, what it
  was and where it came from. The log gets codes for these failures, not the texts of errors.
- With either key: `bot.pid` is kept until the process ends, and the next one waits up to 5 s
  for it.

### Fixed
- Clearing away an album that was handed over (or refused) no longer takes the files of
  parts that came during the hand-over.
- Album fragments written within the same millisecond keep their order on disk.
- `install-hooks.sh` and the reminder hook find the config file as the server does, also when
  `TELEGRAM_CONFIG_FILE` is set only in `<state>/.env`.

## [1.7.2] — 2026-12-26

Guest mode takes orders only from the person who wrote the message.

### Security
- A guest mention is accepted by its author (`from`) only. Before, the user named in
  `guest_bot_caller_user` was checked first. Telegram sets that field on a message
  sent by another guest bot, so text written by somebody else's bot passed as an order
  of the owner who had called that bot.
- Dropped before any download, transcription or answer: a message by a bot, on behalf
  of a chat (`sender_chat`: anonymous admins, channels), with
  `guest_bot_caller_user` / `guest_bot_caller_chat`, or with text written by an inline
  or a business bot (`via_bot`, `sender_business_bot`). The log names the reason, never
  the text.
- Media of a forwarded guest message is not downloaded or transcribed: the transcript
  of somebody else's voice note would have read as the caller's own words.
- Known limit: a business bot connected to the allowlisted account that writes in that
  person's name cannot be told apart in guest mode, the Bot API does not mark it there.
- The metadata given to the agent names the author as `sender`, not the user who
  caused a bot's reply.

## [1.7.1] — 2026-12-24

The live progress message names each step in plain words and no longer lists calls
that tell the owner nothing.

### Changed
- Steps have Russian labels: `Bash` and `Agent` use their Russian description; files,
  search, tasks, skills and MCP tools (by known server or by the verb in the action
  name) get fixed ones (#189).
- Service calls (`owner_replied`, the acknowledgement of an agent's message) are not
  steps: they are neither counted nor listed and open no message (#189).

### Fixed
- A deletion, a send or a payment no longer reads as a lookup. The `loore` and
  documentation servers have a reading label for lookups only; a changing verb beats
  `list` or `search` in the name; `issue`, `publish`, `pay`, `cancel`, `trash`,
  `clear`, `revoke` and `topup` get a neutral label.
- CRM and artifact servers name a deletion and a send; `agent-jobs` plan and outcome
  lists are lookups.
- A helper's service calls and channel calls no longer count as its actions.
- A tool name with a line break no longer makes the name parser backtrack
  quadratically.

## [1.7.0] — 2026-12-24

The owner can decide that silence on a permission card allows the action. Off by default.

### Added
- `permission_gate.on_silence`: `"deny"` (default, also for a missing or unreadable
  value) or `"allow"`. With `"allow"` a permission card nobody answered within
  `permission_gate.timeout_ms` is allowed, whatever the action. **While the owner
  sleeps, irreversible actions pass too**; deny rules of `settings.json`, hard denies
  of the gate and other blocking hooks still win. Set it in `config.json` of the
  channel only (no tool, command or environment variable), read once at start.
- Silence allows only when Telegram accepted the card, the full time passed since then
  and the plugin then proved that no press is waiting: one more round of updates that
  started after the deadline came back and was handled completely, within 10 seconds.
  A press found by that round wins. Everything else (no connection, a 409 from another
  consumer or a webhook, a flood wait longer than the 10 seconds, an update that failed,
  not delivered, plugin down or restarted, an error, a withdrawn request) is a refusal.
- Silence never answers a question to the owner: AskUserQuestion, ExitPlanMode and
  EnterPlanMode stay refusals. An MCP tool is an ordinary permission.
- The card says what silence will do, and after the wait «Разрешено автоматически:
  ответа не было 2 минуты». A failed closing edit is repeated once, then a short message
  tells the verdict. One line per automatic permission in `logs/permission-gate.jsonl`
  (`"status":"silence_allow"`): programs and subcommands, a file path or the names of
  the input fields, never a value.

### Changed
- With `"allow"` only: a press on a decided card says what was decided, for example
  «Запрос уже закрыт: разрешено автоматически, ответа не было»; the permission-gate
  hook gives up 30 s after its wait (otherwise 5 s, as before) and waits at most
  9 minutes. The hook asks the running plugin first (`GET /hooks/permission/silence`).
- The gate's `settings.json` entry names its limit, `timeout: 600`. An installed entry
  gets the key on the next `install-hooks.sh --permission-gate`.

### Fixed
- The same permission request posted twice while the first card was still being sent
  produced two cards, and only the second one could be pressed.

## [1.6.0] — 2026-12-23

A new installation works at once: nothing to switch on, nothing to edit by hand.

### Added
- The terminal mirror and the live progress message are on after `./install.sh`,
  together, in the owner's private chat only. The installer writes the keys
  explicitly (`tmux_mirror.enabled`, `live_progress.enabled`,
  `live_progress.with_mirror`); the defaults in the code stay off.
- The installer creates `TELEGRAM_WEBHOOK_TOKEN` (mode 600, never printed), without
  which the plugin refused every hook event, and picks a free port from 8089 up, so
  a second agent no longer collides with the first.
- `./update.sh` adds the same keys and the token when they are absent, with a backup
  of the config. An explicit value, `false` included, is never changed.
- Doctor: checks of the mirror, its terminal, the live message, its hooks and its
  local address; `--fix` repairs them; `--state-dir` names an installation, and
  without options the only one is found; `--not-started`; status INFO for a
  deliberate choice.

### Changed
- `install.sh` and `update.sh` end with a `RESULT:` line. New exit code `3`: done, but
  the doctor found a FAIL (before, the finding was printed and the code was `0`).
- New installations have the `status` bubble off: the live message replaces it.
- With an empty `pane_target` the plugin reads the tmux pane it runs in, then the
  session `channel-<AGENT_ID>`. The session name of one particular server is no
  longer built in.
- **`bot_id` has no built-in value any more.** The plugin takes
  `TELEGRAM_EXPECTED_BOT_ID`, then `bot_id` in the config, then the number at the
  start of the bot token. Existing installations need no change.

### Fixed
- The doctor reported a FAIL on every installation made by `install.sh`: the session
  «not found» before the first start, and the channel server «dropped on next
  restart» although the launcher passes it with `--mcp-config`.
- The «agent is busy» message carried the name of one particular agent; it is neutral now.
- Real chat and bot numbers are gone from code, scripts and documents.

- The terminal mirror and the live message go only to a verified owner: the person in
  `owner_chat_ids`, or the only person in `allowed_user_ids`. Before, with several
  allowed people or a chat blocked in `policy.yaml`, the mirror could go to the first
  private chat of the list. Now nothing is sent and the doctor prints the line to add.
- The hooks of an agent installed by `install.sh` got `404` from the plugin, because the
  plugin accepted one built-in agent name only. It now also accepts its own `AGENT_ID`.
- With several panes in the session the mirror could read whichever was active. It
  reads its own pane, the one you name, or the only one; otherwise it sends nothing.
- A tmux session is looked up by its exact name everywhere. A bare name also matched a
  session whose name only starts with it, so the terminal of `channel-ab` could be taken
  for that of `channel-a`.
- With several people in `owner_chat_ids` the live message goes to one chat, the same as
  the mirror; a chat removed from `allowed_chat_ids` gets no more edits of old messages.
- While the owner is unclear, installer and update create no webhook password and
  register no hooks; what was there stays as it is.
- The hooks also find a webhook password that is only in the `.env` of the state directory.
- Installer, update and doctor take one lock per installation and replace files as a
  whole, so two runs at once cannot create two webhook passwords or leave half a file.
  A password set in the environment or in a sourced file is not replaced.
- The doctor asks the plugin itself who receives the displays and what `policy.yaml`
  allows; maps written on one line are read correctly.
- `update.sh` names a failed switch-on in its `RESULT:` line (exit code `3`) and does
  not restart the channel after it. «Update validated» appears only when every check passed.

### Upgrading
- `./update.sh` is enough, also from 1.5.1: the mirror, the live message, the password
  and the hooks are switched on without another command. Then restart the channel.
- Several people in `allowed_user_ids`? Add `"owner_chat_ids": [<your Telegram user ID>]`
  to `config.json`; until then the mirror and the live message stay silent.
- Multichat: the owner's chat in `policy.yaml` needs `live_progress: true`. The update does
  not edit this file; the doctor names the file and the line.
- Going back to 1.5.1: before switching the version run
  `bun plugin/scripts/display-defaults.ts --state-dir <state> --undo`. It takes out only
  what the installer or the update switched on.

## [1.5.1] — 2026-12-22

### Added
- `live_progress.with_mirror` (boolean, default `false`): the terminal mirror
  and the live message run in the same private chat at the same time. `/live`
  and `/mirror` then switch separately. Each keeps its own `policy.yaml` flag
  and edit limits; no limit is raised, and there is no shared edit budget, so
  one chat can get up to 9 edits a minute with the default limits.
  Older versions ignore the key, so it may stay in the config after a rollback.

### Fixed
- With `with_mirror`, the mirror starts only in an allowlisted private chat,
  with preference for a chat eligible for live progress.
- Mirror updates in this mode use the live message's background path, leaving
  ordinary replies their queue and 429 retries. The two background surfaces
  pause together after a 429.
- `/mirror on` reports the effective state and explains a policy refusal.
  In coexistence mode, `/mirror` and `/live` preserve the current live segment
  unless the live switch itself closes it.
- In coexistence mode, a bump keeps the old mirror until Telegram accepts its
  replacement. Stopping waits for an in-flight bump and keeps track of any
  unconfirmed deletions for the next mirror start or stop.

## [1.5.0] — 2026-12-22

### Added
- Voice messages can be transcribed by Whisper through Loore
  (`LOORE_API_KEY`), now the recommended way. `voice.model` keeps its values:
  `whisper-large-v3-turbo` and `whisper-large-v3` (also `fast`, `accurate`).
  A failed Loore transcription puts a readable reason into the
  `transcription_error` attribute of the `<media>` tag. The key is masked in
  logs and messages and is not passed to per-chat sessions.

### Changed
- `voice.provider` accepts `auto`, `loore`, `groq`, `none` and defaults to
  `auto`: Loore when `LOORE_API_KEY` is set, otherwise Groq. Installations
  with only `GROQ_API_KEY` work as before. With both keys and no explicit
  provider Loore is used; set `"provider": "groq"` to stay on Groq.

### Fixed
- Joined release of the live message, the screen dialogs, quotes and the
  permission card; the last review notes are closed. Install notes:
  `plugin/docs/install-live-progress-and-dialogs.md`.
  - Screen alert: a secret the terminal broke over several lines is hidden.
    The rules also run over a copy of the screen without line breaks, and
    the masking comes before the cut to 30 lines.
  - Watchdog: a dialog inside a turn no longer leads to a false «события от
    неё не приходят»; events of the live-message feeders count as hook events;
    an open alert stops holding back the dead-man after 3 minutes without a
    readable screen; alerts and cards of the watchdog are not counted as a
    report of the agent. The fingerprint of the `/resume` list includes the
    branch (and the size for rows with one title and branch).
  - DM Stop answer: the hook sends the text unmasked and the server masks it,
    so a configured secret is hidden whole (the hook used to turn it into
    `Work***ABCD` first). When the hook cuts a long answer, the start of the
    cut part comes along (`cut_tail`) so a secret across the cut is still seen.
    An answer of several messages that stopped in the middle continues from
    the message that failed on the next Stop.
  - Quotes: a fence closer indented by 4+ spaces is code, not a closer. The
    plain-text retry of the group outbox and of the Stop answer happens only
    on a Telegram 400 parse refusal.
  - Live message: a 429 on a live-message call silences the live message and
    other background calls for `retry_after`; a reply made meanwhile goes out
    at once and keeps all its attempts (it used to wait the same
    `retry_after`). An event without a turn id later than 15 minutes
    after the owner message opens nothing. The HTML form of a fold waits for
    the gap and the caps like any other call.
  - Permission card and redaction: configured secrets are masked before the
    Zoom join link exemption (card, file and every outgoing text); a long value
    after a hidden part of a URL gets a normal «[скрыто: N знаков]» label; a
    hidden program name is also recognised after `sudo -u user`, `exec -a`,
    `nice`, `xargs`, a leading redirect and in a function body (no card, deny).
  - `install-hooks.sh`: one run may carry the permission flags and the live
    flags together; a re-run keeps both kinds of entries, an earlier sentence
    opt-in and foreign hooks.
  - Installer ownership: an entry is ours only by our marker or by the exact
    path of our script in this plugin directory, never by a file name. A
    foreign command in the same matcher group stays. An entry without a marker
    that points at another plugin directory is no longer removed.
  - DM Stop answer: overlapping requests of one chat and turn deliver once; a
    repeat after a full delivery is answered `sent` without sending (in memory,
    256 turns, 6 hours).
  - `/live` exists only with a `live_progress` block in the config; without it
    the text goes to the session. `TELEGRAM_LIVE_PROGRESS=0` adds no block.
  - Watchdog: the time an open dialog stands is not counted as busy time.
  - Permission card: the wrapper itself (`nice`, `env`, `sudo`, `nohup`, …) is
    a program word, so a card that hides it cannot be approved.
- Live message, review fixes before the first release. Replies come first: a
  live-message call stays out of the per-chat reply queue, takes no token a
  reply needs and goes out only when no reply waits and the chat budget is
  full; a 429 on it silences the live message for `retry_after`, and a reply
  made meanwhile goes out at once and keeps all its attempts. Step
  descriptions pass the masking of ordinary replies (patterns and the exact
  values of our secrets), and a description with a path, a command, an address
  or an id in any alphabet falls back to the fixed label. Events of the live
  feeders are marked (`TELEGRAM_HOOK_SOURCE=live`) and never reach the classic
  status bubble, the progress card or the memory writer. The installer touches
  only entries with its own marker on `MessageDisplay` / `PreCompact`. Events
  carry their turn (`prompt_id`): a repeated event counts once, a late Stop of
  an older turn changes nothing, a step with no end folds after 15 minutes of
  silence. A segment keeps its last 50 steps plus a counter; folds are paced
  like edits; an open-message record is dropped only when Telegram confirmed
  the fold or says the message is gone. `--live-sentences` is experimental and
  off by default (a sentence may arrive after the step it precedes); a re-run
  keeps an earlier explicit opt-in, `--no-live-sentences` removes it. With
  `live_progress.enabled: false` nothing is recovered at start.
### Removed
- Messages to the owner about unanswered questions: the 2-hour reminder and the
  6-hour sticky (security) reminder of the liveness monitor, with the
  `questionReminderMs` / `stickyReminderMs` options. After a restart they could
  all come due at once, long after the questions had stopped mattering.
- The «Вопросы без ответа» part of the pinned context card. The card now shows
  active mandates only. The records and the `autonomy` tool stay.

### Added
- Dialogs on the session's screen (`dialogs` in the config, off by default).
  The watchdog (`dialogs.watchdog`) reads the agent's pane every 5 s; a dialog
  with no card in Telegram gives the owner ONE message within a minute: the
  redacted text of the screen and the `/keys` keypad. With `dialogs.relay` a
  menu from the table in `plugin/src/dialogs/detector.ts` (model, effort and
  resume pickers, folder trust, the bypass-mode warning; screens of Claude Code
  2.1.354) arrives as «Сессия ждёт выбора» with one button per option. A press
  is applied only by the owner, in the private chat, once, and only while the
  same dialog is still on the screen (fingerprint check, arrows, cursor check,
  Enter); otherwise «Уже неактуально» and no key. Folder trust and bypass mode
  need a second press and are never answered automatically; a picker nobody
  answered is closed with Esc after `dialogs.picker_timeout_ms`. Text printed
  by a tool never becomes buttons: a dialog must replace the input box and be
  the last block of the screen. One message per dialog, a reminder only after
  10 minutes and after 1 hour; silent while a card of the ask hook or of the
  permission gate is pending. Also reports a session that works for 2 minutes
  with no hook events. README "Dialogs on the session's screen".
- `PermissionRequest` hook (`scripts/permission-request-hook.ts`, opt-in via
  `install-hooks.sh --permission-request`): the permission dialogs Claude Code
  itself raises (its built-in safety checks survive `bypassPermissions`) reach
  the owner's private chat as the permission card with «Разрешить» /
  «Отклонить», and the press decides the dialog. The hook has no rules of its
  own: nothing that runs without a dialog starts asking. Plugin down, an error,
  a malformed answer or a timeout always deny with a message for the agent, and
  the card is marked expired; there is no "always allow". A request the hook
  withdraws (`POST /hooks/permission/cancel`, sent when the hook is stopped
  because the dialog was answered in the terminal) marks its card closed.
  Needs `permission_gate.enabled=true`; README "Claude Code's own dialogs in
  Telegram" has the settings fragment, the switch-off and the limits.
  The card shows the working directory, every argument (the new content for
  Write, the change for Edit, the whole input for other tools) and invisible
  characters as `[U+202E]`; a hidden secret reads «[скрыто: 40 знаков]», in the
  attached file too. When the program name or more than half of the call is
  hidden, the call is denied without a card.
- `install-hooks.sh`: registering, re-running or removing one permission hook no
  longer drops the entry of the other. A plain re-run therefore keeps an
  installed `--permission-gate` entry; remove it from `settings.json` by hand.
- Live message hooks and sentences: `install-hooks.sh --live-progress` registers
  the step feeders the live message needs (async `PreToolUse` / `PostToolUse`
  scoped to the tools that make a step, plus `PreCompact`; picked up
  automatically when the plugin config has `live_progress.enabled: true`,
  removed by `--no-live-progress`). `--live-sentences` adds a `MessageDisplay`
  feeder: text the model shows becomes a sentence of the live message only once
  a tool call follows it, so the text before a reply and the final text are
  never repeated; code, links and anything technical are stripped or dropped.
  `MessageDisplay` is not yet proven on a live session, hence the separate flag.
- Live message (`live_progress`, off by default; `plugin/docs/live-progress.md`):
  instead of a raw piece of terminal the owner sees one silent Telegram message
  per turn segment with short human-readable steps in Russian, edited in place
  and folded into one line («Ход работы: 3 шага, 3 мин», opens on a tap) when
  the agent replies, the owner writes again, or the turn ends; a short segment
  is deleted. Steps come from `PreToolUse`: a Bash / Agent `description` is
  shown only when it is a Russian human step with nothing technical in it,
  every other call gets a fixed label, so a command, path, file name, id,
  address or tool output never reaches the message. Private owner chat only
  (multichat: policy flag `live_progress: true`). Flood rules: an edit only when
  the content changed, at least 6 s apart, at most 6 a minute and 90 an hour;
  every call is a background call, and a 429 pauses the message for the real
  `retry_after` without a retry. Runtime switch `/live on|off`; the live message
  and the terminal mirror never run together in one chat; kill switch
  `TELEGRAM_LIVE_PROGRESS=0`. A message left open by a plugin restart is folded
  as «Ход работы прерван перезапуском» at the next start. While it is on, the
  channel reminder asks the agent for Russian step descriptions.
- Doctor: process-level channel checks (`channel-single-claude`,
  `channel-dev-channels`, `channel-plugin-process`, `channel-webhook-owner`,
  `channel-mcp-log`) for a channel session that looks alive but loses inbound:
  more than one `claude` on the channel tmux socket (duplicate session, pids and
  start times listed), a `claude` started without
  `--dangerously-load-development-channels` / `--channels` naming the channel
  server (for example after `/restart`), no `bun … server.ts` child of claude
  (dead plugin), the webhook port not owned by that child, and an
  "Executable not found in $PATH" error in the newest MCP log (`bun` missing from
  the PATH of the window that relaunched claude). Process, tmux and lsof
  inspection is injected, so the checks are unit-tested on fixtures; macOS and
  Linux use the same `ps -axo pid=,ppid=,lstart=,args=` layout. Failure modes
  11–13 and lesson 13 document the incidents: never `/restart` inside a channel
  session, relaunch only with the launcher's exact command from a window whose
  PATH includes `~/.bun/bin`, then verify banner, plugin child, port and one test
  inbound message, and run the doctor after any restart or duplicate cleanup.
- `scripts/confirm-startup-screen.sh`: content-aware confirm of the Claude Code
  "Loading development channels" startup screen. It presses Enter only while that
  warning shows with option 1 under the cursor (at most two presses, verified
  after each); every other screen is only classified. `--classify` prints how the
  current pane is seen without pressing anything. Patterns sit at the top of the
  file and can be overridden through the environment. The key is sent only when
  the pane holds exactly one dialog (no marker of any other dialog, one confirm
  hint, one cursor); the target is pinned to its tmux pane id and one confirmer
  per pane is enforced with a lock (exit 8 for the second one); the deadline is
  taken again after every look at the pane, so a slow look never leads to a late
  key; a logged-out session is `login`, not `ready`; a missing tmux binary is
  exit 9. Text above the warning may only be plain text: a line starting with a
  selection cursor or a dialog footer phrase there means another dialog, nothing
  is pressed. A run that is still alive 30 s after its timeout (a tmux call that
  never answered) is ended by its own watchdog (exit 11). The look-then-send
  window between `capture-pane` and `send-keys` remains and is documented.
- Lock model of both scripts (`docs/07-startup-screen-confirm.md`, "Locking
  model"): the owner record is published with a hard link (one owner, complete
  from its first moment) and carries pid, a token and the process start time. A
  lock is taken over only from an owner that is provably gone (no such process,
  or the pid belongs to another process now), never because of its age; recovery
  is bound to the token of the dead record, so it cannot remove the record of a
  new owner.
- `scripts/check-startup-screen.sh`: periodic hung-startup-screen check with one
  alert per incident through a pluggable `STARTUP_ALERT_CMD` (per-agent lock and
  atomic state file, so concurrent runs alert once). The alert command and the
  look at the pane are time-limited (`STARTUP_ALERT_TIMEOUT`, 30 s;
  `STARTUP_CHECK_CLASSIFY_TIMEOUT`, 20 s): a hung alert command is killed with
  its process group, counts as not delivered and is retried. Examples for launchd,
  a systemd timer, the agent list and an alert command under `examples/`.
- `docs/07-startup-screen-confirm.md`.

### Changed
- Permission card look: bold «Нужно твоё разрешение», one sentence of what
  will happen, the exact command in a code block, the line «Без ответа N минут
  – не выполняю.» with the real timeout, and one row of two buttons,
  «Разрешить» (green) and «Отклонить» (red). Folder, arguments, the notes on
  hidden and cut text, the agent's words and a given reason stay on the card;
  the filler reason line for `PermissionRequest` is gone. The press checks are
  unchanged.
- Permission card content: the plain-words description of the call, then the
  exact command or path in a code block, then the reason. The card redacts
  secrets itself. A command longer than the card shows is marked as cut and
  its full redacted text is attached as a file; when the file cannot be
  delivered the request is denied. An expired card keeps its content.
- A press on a permission card is accepted only from the chat the card was
  sent to (in addition to the allowed user id and the message id).
- The open-question list injected into the agent's turn is short: a repeated
  question replaces the earlier one in the list, a non-sticky question older than
  24 h leaves it, and at most the newest three non-sticky ones are shown. Sticky
  questions stay listed until resolved. The registry is not changed: a question
  outside the list stays open, grants nothing, and is counted in one extra line.
  The monitor and the card change after a channel restart; the injected list
  changes on the next prompt.
- A listed plain question older than 2 h now tells the agent to decide it itself,
  close the record and mention the decision only in the next ordinary report
  (it used to say «бери дефолт и сообщи»); a default is named only when one is
  recorded. Sticky questions still wait for the owner, with no reminder message.
  A step that needs the owner's explicit yes (money and prices, deletion without a
  copy, access and keys, messages or posts in the owner's name) is excluded: it is
  not done and not replaced by a default, the record stays open and is named in
  the next ordinary report.
- A resolved repeat keeps the earlier card of the same subject out of the list.
  The subject of a new question is keyed by its full text, so long questions that
  share the first 100 characters stay distinct. A record written before this key
  existed is matched by its cut summary.
- At startup the channel redraws the already pinned context card once, by a
  silent edit; it never sends a new message for this. A pinned card that turns out
  to be deleted is forgotten; the ids of ended sessions stay on disk.
- Reading the autonomy registry (prompt, HUD, tools) no longer changes any file.
  A damaged registry is copied aside by the locked writer, right before it
  replaces the original atomically. If the copy or the save fails (a full disk
  included), the original stays where it was and the update reports the failure.
- The wrapper template (`examples/launchd-wrapper.sh.example`) starts a plain shell
  in tmux, types the start command into it and calls the confirm script. The blind
  timed double Enter is gone, so the "external CLAUDE.md imports" prompt is no
  longer answered automatically: an operator confirms it after reading the pane.

### Fixed
- Markdown quotes (`> …`) arrive as a Telegram quote instead of raw `>`
  characters: consecutive lines form one `<blockquote>`, `>>` is flattened, code
  keeps its `>`. Long quotes split into whole quotes; plain-text fallbacks drop
  the markers.
- The «Другое» reply prompt is deleted as soon as it can no longer be answered
  (answered, advanced, timed out, expired, replaced, shutdown), so the reply panel
  does not stay above the input field. A reply to the prompt of a closed question
  is delivered as an ordinary message instead of being swallowed.
- Secrets are masked in the source text before formatting and splitting (reply,
  edit, guest, Stop hook, rich and plain retries), so a quote tag or a chunk
  boundary no longer hides one from the check made at send time.
- A hard split never cuts an emoji in half. An edit whose visible text does not
  fit is retried as bounded plain text instead of being refused.
- The Stop-hook answer is sent as formatted HTML with a plain-text retry, like an
  ordinary reply.
- A group answer whose HTML Telegram refuses is sent again as plain text instead
  of being dead-lettered.
- Quote detection is one linear pass: `>` inside an unclosed code fence stays,
  and tens of thousands of lines no longer take seconds.
- Shutdown waits for a reply prompt that is still being sent; prompts left by a
  crashed run are deleted at the next start.

### Breaking
- `install.sh` no longer accepts `--bot-token TOKEN`: a secret in argv is readable
  in `ps` and `/proc/<pid>/cmdline` and stays in shell history. Supply the token via
  `TELEGRAM_BOT_TOKEN` or the hidden prompt; the flag now fails without echoing it.
- Removed the repository owner's baked-in Telegram user/chat IDs and permission
  approvers. Startup now refuses a missing or empty owner allowlist. Before the
  first restart after upgrading, set your own `allowed_user_ids` in the effective
  `config.json` (for example `{"allowed_user_ids":[123456789]}`), or set
  `TELEGRAM_ALLOWED_USER_IDS=123456789` in the channel environment. Env wins over
  config; existing installs that relied on the old default must migrate explicitly.
  Missing chat and permission-relay lists inherit the configured owner list;
  explicitly configured lists remain unchanged. Doctor reports
  “owner ID configured”. `TELEGRAM_OWNER_ID` is an installer input only.
  (#157) An install that relied on the old implicit owner loses its channel on the
  first restart after this update: the server exits with «owner ID not configured».
  `update.sh` now refuses such an update before touching code (see Fixed, #167).

### Fixed
- `update.sh` (#167): before any pull, backup, test or restart it asks the runtime
  itself whether the channel would start: `plugin/scripts/config-probe.ts` starts
  `/bin/bash` the way the installed launcher does (cwd = workspace, HOME/PATH only,
  `set -a; source channel.env; set +a`, the wrapper's pinned
  `TELEGRAM_CONFIG_FILE=<state>/config.json`), then runs server.ts's `<state>/.env`
  preboot loader and the real `loadConfig`. So `unset`, comments, quoting and
  relative paths behave exactly as at boot. After the pull and `bun install` the
  new code is probed again, before tests, hook registration and any restart; a
  refusal there restores the recorded commit. With no owner, an empty or invalid
  owner list, or an unreadable `config.json` (a directory included) it stops (also
  in `--dry-run`) with a Russian + English message naming the exact fix: add
  `"allowed_user_ids": [<your Telegram user ID>]` to `<path>/config.json` or set
  `TELEGRAM_ALLOWED_USER_IDS` in the channel env file. It prints neither IDs nor env
  values and never writes the ID itself. The lifecycle context (owner, chat, webhook
  for hooks and doctor) and doctor's “owner ID configured” check for an installed
  channel use the same probe, so all three agree with the runtime.
  The probe executes the env file as shell, so it runs only as the account that
  owns the state dir, `install.json`, the env file and the workspace: any other
  account, root included, is refused before anything is sourced (run
  `sudo -u <service user> ./update.sh`, restart separately). Its internal
  `--inner` step returns the result over a private inherited file descriptor and
  prints nothing when started by hand. When the probe cannot run (recorded
  workspace removed, another account, missing dependencies) doctor reports the
  owner check as unverified (WARN) instead of a static PASS.
- Linux installer: the rendered systemd unit quoted `WorkingDirectory=`, which
  systemd does not unquote ("path is not absolute", fatal), so the unit never loaded.
  The path is now unquoted (spaces are accepted); `systemd-analyze verify` is tested.
- Installer: the generated wrapper no longer sources `channel.env` before starting the
  tmux session (a tmux server copies its first client's environment into its global
  environment, exposing the bot token to every session); the pane script still sources it.
- Installer: a rerun with an existing `channel.env` no longer demands a token; a token
  supplied anyway prints a warning that it was NOT applied and that rotation means
  editing `channel.env`.
- Installer: a user-exported `TELEGRAM_BOT_TOKEN` is dropped from the environment right
  after it is read, so `claude --version` and `bun install` never receive it; only the
  renderer call gets it. `update.sh` drops it too.
- `update.sh`: no longer backs up `channel.env` (it never rewrites it); any backup of
  `channel.env` is created mode 600. Plugin tests run with every `TELEGRAM_*` variable
  cleared, so they cannot touch the real state dir or webhook.
- `update.sh`: the clean-tree guard (no tracked edits, no untracked files) and the
  `git reset --hard` rollback scope (tracked files only; ignored/untracked files are not
  deleted) are now documented in `--help` and covered by real-git tests.
- systemd unit: `WorkingDirectory=` escapes only `%` (as `%%`); backslashes stay literal
  because systemd does not process backslash escapes in that directive.

### Added
- English and Russian guides for agent-assisted server installation.
- Root `install.sh` for Linux/systemd and macOS/launchd: prerequisite checks,
  interactive or non-interactive owner setup, hidden token input, private env file,
  timestamped backups, standard plugin hooks, service rendering and doctor summary.
  `--dry-run` previews actions; starting is opt-in with `--start`. Linux prints
  exact `sudo` installation/enable commands; macOS registers launchd only on start.
- Root `update.sh`: clean-checkout check, config/settings backups, fast-forward
  pull, dependency install and plugin tests, rollback to the recorded commit on
  test failure, hook refresh and doctor `--check-latest`. Restart commands are
  printed; `--restart` is refused inside the channel's own tmux session.
- Installation/update shell regressions run with plugin tests via
  `cd plugin && bun test`; doctor tests run separately from the repository root
  with `bun test skills/doctor-dashi-plugin/scripts/doctor.test.ts`; quick-install sections retain the manual Linux/macOS path.

### Changed
- Installation templates, Linux/macOS guides and English/Russian launch examples
  use the autonomous `--permission-mode bypassPermissions` profile by default;
  agent-rule templates keep only the owner's secret/deletion/force-push red lines
  and explain how to opt into confirmations.

### Fixed
- Doctor accepts bypass without a gate as an autonomous profile, including fleet
  checks; it still reports configured gate/hook mismatches and incomplete evidence.
  macOS probes fall back to `/usr/sbin/lsof` and discover exact launchd
  WorkingDirectory matches with conservative literal wrapper input inference.
- Post-hook HTTP forwarding now fails open on a 3000 ms deadline; positive finite
  `TELEGRAM_HOOK_TIMEOUT_MS` overrides the deadline. The standard hook profile
  remains plugin-only, with the permission gate opt-in and no fallback reply hook.
- Doctor resolves effective configuration and settings-only bypass permissions,
  validates current lifecycle/task/reminder hooks, explains private terminal mirror
  prerequisites, and checks DM chat membership when only a user ID is supplied.
- Doctor skill now documents version evidence, Linux/macOS inputs, mirror setup,
  warning actions and manual updates; Russian README invocation works from `plugin/`.
- Doctor reports installed manifest/package versions and an explicit update verdict;
  upstream main-manifest lookup is opt-in (`--check-latest`) with source/time.

## [Unreleased]

### Added
- `send_widget` and `edit_widget_data` MCP tools (#151, slice 1): Bot API
  `sendWidget` / `editMessageWidgetData` through grammY's raw escape hatch (no
  dependency change). Sizes (32768 bytes html, 4096 bytes after zlib level 9,
  no NUL, 1024 bytes chat_data), a required caption and the private-chat-only
  rule are checked before the call; a Bot API error is returned to the agent
  with secrets redacted and is never retried. Send and state update only
  (`allow_queries` is not set). Ships `plugin/templates/status.html`, a compact
  dark status card driven by `TelegramWidget.chatData`. See
  `plugin/docs/widgets.md`.
### Fixed
- Widgets (#151, review fix loop 1): a secret-looking string in widget `html` or
  `chat_data` now fails the call with its offset instead of being masked into
  broken code; every size limit is re-checked on the final payload at the last
  layer; the caption is limited to 1024 characters; `edit_widget_data` retries
  transient errors and treats `message is not modified` as success; an empty
  `chat_data` removes the state (documented).
- `edit_message` renders text exactly like `reply` (#149): same `format`
  values (`text`/`markdownv2`/`html`/`rich`) and the same `html` default, so
  markdown (code blocks, bold, lists) is converted to Telegram HTML instead of
  showing raw backticks. A body that renders past 4096 chars is refused with a
  tool error (an edit is one message); an HTML parse failure retries the edit
  once as plain text. Explicit `format: 'text'` no longer enters the rich-edit
  gate, matching `reply`.

## [1.4.2] — 2026-10-17

### Security
- **`pipe-interpreter` and `git-exec-surface` are now overridable by explicit
  operator opt-in** (owner decision 2026-10-17: the owner's agent runs
  autonomously, without approval cards). Both detector confirms were
  non-overridable; `confirm_overrides.builtin_rules` now also accepts these two
  exact names (a typo still fails schema validation and drops the policy to
  confirm-everything). When listed, `curl … | sh`-style download-and-execute
  and git config/hook execution surfaces (`git -c`, `GIT_SSH_COMMAND` /
  `GIT_CONFIG_*`, `.git/hooks` / `.git/config` writes) fall through to the
  normal tiers — i.e. run silently under `default_tier: allow`. Not listed,
  behavior is unchanged. Listing one detector does not relax the other; the
  built-in hard-deny (secrets, catastrophic shell, own-channel `systemctl`) and
  the operator `deny` list are untouched. The doctor surfaces a lifted
  detector as a WARN, like `sudo`/`rm -rf`. Documented in README (EN + RU) and
  the example policy.
- **Detector lifts are allowlist-only** (PR #145 review: Fable, Codex,
  Silvana, automated security review; a denylist of "complex" forms kept
  leaking). A listed detector is skipped only for an exact allowlisted shape
  and confirms on everything else. `git-exec-surface`: one segment, first word
  `git`, no wrapper / env prefix / redirection / expansion / operator, `-c`
  keys only from an allowlist (`user.name`, `user.email`, `color.*`,
  `advice.*`, `init.defaultBranch`, `core.quotepath`, `pull.rebase`,
  `push.autoSetupRemote`, `commit.gpgsign=false`), an allowlisted subcommand,
  and push only without force / delete / mirror / prune / `+` / colon refspecs
  (`gitLiftAllowed`). `pipe-interpreter`: `curl|wget <one URL> | sh|bash|python3`
  with allowlisted flags only (`pipeLiftAllowed`). When a lift applies, the
  secret-path, catastrophic and own-channel checks re-run on the command with
  adjacent quoted word parts joined (`.e""nv` → `.env`). Not listed, both
  detectors behave exactly as before (same rule id and reason).
- **A push that deletes a remote ref is never lifted.** With the `git push`
  rule overridden, `git push origin :main`, `--delete`, `-d`, `--prune`
  still confirm (`git-push-delete`). In defaults the `git push` rule already
  confirms them, unchanged.
- **New built-in hard-deny `git-force-push` (not overridable, fail-closed).**
  A linear text check (a `git` / `git-push` / `send-pack` word + a `push`
  word + a force marker anywhere) is OR'ed with an argv parser that skips
  assignments, redirections, wrappers with their flags (`time -p`,
  `xargs -I {}`, `env -C` / `env -S`, `flock`, `parallel`, `find -exec`, …)
  and git global options, resolves abbreviated force options, and catches
  alias / `GIT_CONFIG_*` / `remote.*.push=+` / `remote.*.mirror` definitions
  inside git invocations (not in plain data such as
  `echo remote.origin.mirror=true`). Accepted false positives: `git push`
  next to another `-f` flag, or a quoted mention of a force push. Residual:
  a force-push alias already in `~/.gitconfig`. This is the only change to
  default behavior in 1.4.2: force push used to confirm (`git push`
  built-in) unless the operator denied it by substring. Docs now note that
  operator deny is substring-based and recommend patterns without the
  `git ` prefix.

### Fixed
- **tmux mirror can no longer flood Telegram into a 429 ban.** Volatile pane
  counters (elapsed timers, token counters, clocks, spinners) changed the
  dedup hash on almost every 5s poll, giving up to 12 edits/min to one
  message and a ~7h bot-wide 429 ban that the mirror kept hitting. Now:
  the hash masks counters only inside Claude Code's volatile status rows
  (spinner row, `esc to interrupt`, agent `<elapsed> · ↓ <n>k tokens` rows,
  a trailing elapsed column) – other lines stay verbatim – and a
  counter-only change refreshes at most every 5 minutes; mirror edits are spaced by
  `tmux_mirror.min_edit_interval_ms` (default 20000) and capped by
  `tmux_mirror.max_edits_per_min` (default 3); a 429 pauses the mirror for
  the real `retry_after`.
- **Bot-wide flood gate in the rate-limited layer.** Any 429 closes the gate
  until the real `retry_after` (no 60s cap). While it is closed, `background`
  calls (mirror / status / progress edits, chat-action pulses) are skipped
  without calling the API (status cancel / TTL / supersede edits, status
  bubble sends, progress, task-mirror and HUD edits included), and
  user-facing calls get a single attempt. A
  `retry_after` above 60s is no longer slept on in-process. Background 429s
  are not dead-lettered.

## [1.4.1] — 2026-10-11

### Fixed
- **Rich messages from the owner no longer lose their text.** Bot API 10.1
  rich messages carry content in `rich_message.blocks`, not `text`/`caption`,
  so the `message:text` / media handlers dropped the text and only an attached
  screenshot reached the session. A middleware now flattens the blocks
  (paragraphs, headings, lists, quotes, code, tables, media captions) into
  `text`, or into `caption` when the message has media, and promotes the first
  media block to its top-level field when the media lives only inside a block.
  Existing `text`/`caption` are never overwritten. Applies to `message` and
  `guest_message` and to the message they reply to (a reply to a bot's rich card keeps its context). Media blocks not attached are listed in the text; nesting is capped and a normalizer error never blocks the update. New module `src/telegram/rich-inbound.ts`, 23 tests.

## [1.4.0] — 2026-10-04

### Security
- **Search tools no longer bypass the secret-read block** (PR #124). `Grep`,
  `Glob` and `LS` carry their target in `path`, not `file_path`, so the policy
  saw them as path-less calls, skipped the built-in secret-path check, and the
  read-only default let them through — `Grep` over a secrets directory returned
  the key lines. These tools are now path-checked exactly like `Read`, and the
  bare `secrets` / `.secrets` / `.ssh` / `.aws` / gcloud directories themselves
  (not only their contents) are blocked, so listing them is denied too.

### Added
- **Config-driven secret-path allowlist** (`DASHI_SECRET_PATH_ALLOWLIST`). An
  operator may name exact secret file paths (`:`- or `,`-separated, absolute or
  `~/…`) for which Bash may run one command shape only: a standalone
  `test -s <path>` existence check. Every other use of the path — reads,
  copies, suffixes, child paths, neighbours, derivations, compound commands —
  stays hard-denied, and `Read`/`Grep` of the file are never relaxed. Unset
  (the default) means no exception. This replaces an operator-specific
  exception that was hardcoded in the policy (see Changed).
- **Selective rich-message delivery** (PR #127). Rich messages are no longer
  sent for every DM: they switch on by content, only when the body holds a
  construct the HTML path degrades (GFM table, task list, `<details>`, block
  formula). Two client-bug shields fall back to the HTML path instead of
  losing the message: a formula inside `<details>` (crashes Telegram Desktop)
  and CJK/Hangul text (glyph overlap on Mac/Desktop).
- **Rich on edit** (PR #128). `edit_message` re-renders a rich card in place
  via `editMessageText` + `rich_message`, so progress cards with tables no
  longer collapse into lists on update. "Message is not modified" counts as
  success; capability errors latch a fallback once per session; transient
  errors are surfaced rather than retried.
- **Rich tables in groups** (PR #129). The multichat outbox router now sends
  rich messages for `format: 'auto'` replies, so tables in group chats are no
  longer drawn with spaces. Writer-chosen `html`/`markdown`/`text` formats are
  left untouched.

### Changed
- **HUD 1M context marker from the launch flag** (PR #125). When the
  transcript reports a bare model id but the session was launched with a
  `[1m]` model flag for the same model, the pinned card and `/status` now show
  the 1M window instead of 200k. Operator overrides still win; a mid-session
  `/model` switch does not inherit the launch window.
- **TOV reminder dash** (PR #130). The per-turn tone-of-voice reminder now uses
  an en dash (`–`) instead of a double hyphen, in both the doc and the embedded
  fallback.
- The operator-specific secret-path exception that was hardcoded in
  `permission-policy.ts` (PRs #137–#139) is gone; the same guarded behaviour is
  now available to any operator through `DASHI_SECRET_PATH_ALLOWLIST`.
  **Upgrade note:** an operator who relied on that exception must set the env
  var for the channel process before restarting it.

### Fixed
- **Rich in groups: network failures no longer eat the message, kill-switch
  covers groups** (PR #131). A transient error on the group rich send escaped
  `deliverClaim`, leaving the claim stuck in `outbox/processing/` and dropping
  the rest of the drain pass; it now goes to dead-letter like a failed first
  chunk, with an explicit "possibly delivered" marker for ambiguous network
  errors. `TELEGRAM_RICH_MESSAGES=0` and per-chat opt-out now also apply to
  group chats.

### Removed
- Private ElevenLabs broker deployment tooling (a bridge script, a setuid
  launcher and their tests, PRs #137–#139) — it was operator-specific and does
  not belong in the public plugin.

## [1.3.0] — 2026-07-22

### Added
- **Guest Mode media parity.** A guest `@`-mention now delivers inbound media
  at DM parity: the mention's own photo (eager-downloaded to the inbox), voice
  (transcribed), and document/audio/video/video_note/sticker/animation (as
  `file_id` `<media>` descriptors), plus the replied-to message's media surfaced
  as **metadata-only** `<media>` tags inside the `<untrusted_metadata>` reply
  block. Previously the guest path was text-only and dropped a media-only
  mention with no caption.
- **`download_attachment` works in guest/foreign chats.** When called with a
  `guest_query_id`, it authorizes via a **non-consuming** registry check
  (`GuestQueryRegistry.hasActiveEntry` — matches a still-live entry created by
  an allowlisted caller, with a chat-id origin guard) instead of the chat
  allowlist. It never widens the legacy allowlist path (no `guest_query_id` =
  unchanged `assertAllowedChat`), and the check does not consume the one-shot
  reply.
- **Animation (GIF)** as a first-class media kind on both the DM and guest
  paths (previously a GIF surfaced only as its back-compat `document` twin).

### Changed
- Reply-target media is **never eager-downloaded or transcribed** — the replied-to
  author is not the allowlisted caller, so reply media stays metadata-only for
  every kind. The mention's own media (from the allowlisted caller) is still
  eager.
- Per-kind media descriptor builders extracted into `src/telegram/media-descriptors.ts`
  (single source of truth, reused by the DM own-message, guest own-message, and
  all reply paths). Pure refactor — no behavior change on existing paths.

### Fixed
- GIF de-dup: a GIF carries both `animation` and a compatibility `document`; the
  media aggregators now emit it once (as `animation`), not twice.
- A reply to a caption-less photo/voice/document no longer swallows the entire
  reply-context block — the `<untrusted_metadata>` reply is emitted with its
  media even when the reply itself has no text.

## [1.2.1] — 2026-07-21

### Changed
- **`plugin/.mcp.json` ships only the `dashi-channel` server.** The four
  `dashi-gbrain-*` HTTP servers pointed at a shared-memory service on the
  author's private host, which issues no public tokens — fresh installs
  saw a permanent auth warning and agents wasted time probing an unreachable
  service. Shared-memory MCP entries now live in
  `examples/mcp.gbrain.example.json` as an opt-in template: self-host your own
  brain (https://github.com/qwwiwi/public-gbrain-agentos), point the template
  at YOUR host and merge it in. `.env.example` comment updated to match.

## [1.2.0] — 2026-07-10

### Added
- **Expandable task list in the pinned status card** (PR #100): the single
  pinned card can expand to show the full current task list.
- **tmux-pane task reality mirror** (PR #104): a new `task-reality-mirror.ts`
  reconciler reconciles the pinned task list with the state detected in the
  tmux pane, so the pin reflects the session's actual tasks rather than only
  hook-derived events. Ships alongside narrower task feeders.
- **Tone-of-voice contract document** (PR #105): a new
  [plugin/docs/TOV.md](plugin/docs/TOV.md) documents the output tone-of-voice
  contract.

### Changed
- **Telegram output formatting** (PR #105): newline preservation in the rich
  message path and a heading-affinity chunker that keeps a heading with the
  block it introduces.
- **Context HUD window is model-aware** (PRs #106, #107): the context-%
  denominator is now resolved from the session model instead of a fixed
  default — Fable-class models report their true 1M-token window, and the
  session model is read from the transcript so no manual override is needed.
  An explicit operator override is still available and always wins over the
  per-model table; precedence is config `context_window_tokens` > env
  `JARVIS_CONTEXT_WINDOW` > per-model table.
- **`webhook/server.ts` split into route modules** (PR #108): the webhook
  server is refactored into focused route modules — a move-only refactor with
  no behavior change.
- **`.gitignore` hardened** (PR #108): the ignore rules are tightened so
  build/junk artifacts are no longer tracked.

### Fixed
- **`classifyPane` recognizes the Claude Code v2.1.201 busy spinner** (PR #101)
  — the pane classifier no longer misreads a working session as idle on the
  newer harness build.
- **Session task snapshot reset on session start** (PR #100): the pinned task
  snapshot is reset when a new session starts, so a fresh session no longer
  inherits the previous one's tasks.
- **Task pin session-lifecycle fixes** (PR #104): Stop is treated as
  end-of-turn, not end-of-session, so tasks are no longer finalized or cleared
  on Stop; task snapshots are namespaced by session id (reset on a session
  change, preserved across compaction); a phantom `PreToolUse` task feeder that
  raced the permission gate is removed; and the snapshot TTL only evicts
  orphaned sessions, never the active one.
- **Zoom join-URL redaction exemption** (PR #102): the `pwd=` parameter is
  intentionally preserved in recognized `zoom.us` join URLs so shared meeting
  links stay usable; the exemption is scoped by a query-param allowlist (`pwd`,
  `uname`, `omn`), with a raw-NUL strip on input to mitigate placeholder
  spoofing.
- **Precise git-exec-surface gate detector** (PR #103): the permission gate
  no longer raises false confirmation cards for benign git usage while keeping
  its RCE protection intact.

### Removed
- **Dead code and tracked-junk purge** (PR #108): the unused
  `persona-manager.ts` is removed (the per-chat persona overlay is applied by
  the `chats/hooks/session-start.sh` SessionStart hook), and tracked build/junk
  artifacts are purged from the index.

## [1.1.0] — 2026-07-04

### Added
- **Rich messages** (PR #86): DM replies auto-upgrade to Telegram Bot API 10.1
  `sendRichMessage` — raw markdown rendered server-side (tables, headings,
  task-lists, math, `<details>`, footnotes), 32 KB in a single message.
  Transparent HTML fallback, session capability latch, killswitch
  `TELEGRAM_RICH_MESSAGES=0`, per-chat opt-out.
- **Guest Mode** (PR #96): one-shot @-mention answers in chats the bot is not
  a member of, via `answerGuestQuery`; fail-closed allowlist gate on the
  caller's user id.
- **Context HUD + state-aware controls** (PR #94): pinned context-% HUD,
  reliable `/compact`, `/new`, `/status` driven through the TUI, owner-scoped
  command menu, AskUserQuestion relayed as Telegram inline buttons.
- **Single pinned status card** (PR #95): one pinned message combining
  context %, mode, and task list, re-anchored above the tmux mirror on every
  inbound message; service bubbles auto-deleted.

### Fixed
- HUD dialog no longer renders a stray second button row (PR #97).

## [1.0.0] — 2026-06-14

Retroactive baseline — first stable state, in production for the whole agent
fleet (silvana, kaelthas, garrosh, arthas). Highlights accumulated since
2026-05-14:

- Telegram DM bridge: inbound injection into a tmux-hosted Claude Code
  session, `reply`/`edit_message`/`react`/`download_attachment` MCP tools.
- Multichat: public group/supergroup sessions with an outbox delivery path.
- Permission gate + relay: sensitive tool calls confirmed via Telegram.
- Confirm-panel keys (PRs #79–#84): one-tap button keypad for native TUI
  dialogs, OOB slash commands, backspace/passthrough handling.
- Terminal mirror, voice-message transcription, photo/document intake.
- Secret redaction on every outbound path; bot-token scrubbing.
- `doctor` self-diagnostics (fleet checks, bridge checks, socket checks).
- Session auto-restart watchdog.
