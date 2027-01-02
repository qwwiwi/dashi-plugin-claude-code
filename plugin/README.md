# dashi-channel

Плагин-канал Claude Code для Telegram-агентов. Замена Python `claude -p` gateway; основан на идее Telegram-плагина Anthropic.

Этот README — plugin-scoped (как запускать из `plugin/`, env vars, hooks, multichat). Общий обзор архитектуры и сравнение с gateway — в [../docs/GUIDE.ru.md](../docs/GUIDE.ru.md#1-как-работает-плагин) и [../docs/01-what-is-this.md](../docs/01-what-is-this.md).

## Why this exists

Одна живая сессия Claude Code вместо отдельного `claude -p` на каждое сообщение. Переезд со старого шлюза – см. [../DEPRECATION-PATH.md](../DEPRECATION-PATH.md).

## Status

Что изменилось в каждой версии — [CHANGELOG.md](../CHANGELOG.md). Перед pull request: `bun test` и `bun run typecheck`.

## Quick start

Для обычной установки возьмите `./install.sh` из корня ([README](../README.ru.md#быстрый-старт)). Ниже – запуск вручную для разработки.

```bash
cd plugin/
bun install

# Direct mode (token from env):
TELEGRAM_BOT_TOKEN=... TELEGRAM_ALLOWED_USER_IDS=<your-telegram-user-id> \
  TELEGRAM_STATE_DIR=/tmp/dashi-channel-test bun run start

# Via Claude Code with isolated state dir:
TELEGRAM_BOT_TOKEN=... TELEGRAM_ALLOWED_USER_IDS=<your-telegram-user-id> \
  TELEGRAM_STATE_DIR=/tmp/dashi-channel-test \
  claude --dangerously-load-development-channels server:dashi-channel
```

`bun run start` — это `bun run src/server.ts`. Standalone-режим удобен для быстрой проверки токена; production-режим — через `claude --dangerously-load-development-channels`, чтобы Claude Code сам держал runtime плагина.

## Hook integration (обязательно для прогресса в Telegram)

`./install.sh` и `./update.sh` ставят хуки сами. Вручную (из корня репозитория) – в тот файл настроек, который читает сессия агента; он записан в поле `settings` файла `install.json`. Без хуков `ProgressReporter`, `TaskMirror` и `ActivityRenderer` остаются молчаливыми.

```bash
TELEGRAM_STATE_DIR=~/.claude/channels/myagent bash plugin/scripts/install-hooks.sh \
  --settings <workspace>/.claude/settings.json \
  --chat-id <your-telegram-chat-id> \
  --webhook-url http://127.0.0.1:8089/hooks/agent \
  --agent-id myagent
```

Обычный запуск ставит `SessionStart`, `UserPromptSubmit`, `PostToolUse` (только список задач), `Stop` и `SessionEnd`. Хуки шагов (`PreToolUse`, `PostToolUse`, `PreCompact`) добавляются, если в `config.json` включён `live_progress` или `live_phrase`, либо по флагу `--live-progress`. Полная таблица – в [руководстве](../docs/GUIDE.ru.md#4-хуки).

Идемпотентно. Marker-based replacement — повторный запуск не дублирует записи. Запись без маркера считается нашей, только если запускает скрипт хука по точному пути из этого каталога плагина; чужие команды, даже с таким же именем файла или в той же группе, остаются.

## Метаданные входящих сообщений Telegram

Сессия получает JSON в блоке `<untrusted_metadata type="telegram_message">` как в личке и Guest Mode через MCP, так и в групповых сессиях. В блоке есть даты Telegram, отправитель, ответ и его краткая выдержка, цитата, внешний ответ, подпись, сведения о боте-посреднике и чате-отправителе, медиа, подпись к медиа и сущности Telegram, включая URL текстовых ссылок. Поля добавляются по мере наличия в сообщении. Для альбома один блок содержит массив `items` с данными каждого фрагмента.

Пересланные сообщения помечены `attribution: "forwarded"` и `author_is_forwarding_user: false`. Текст пересылки передаётся внутри блока как данные третьей стороны, даже в личке владельца. `user_id` в метаданных доставки указывает на отправителя пересылки. Telegram указывает исходного пользователя, скрытого пользователя, чат или канал. Ссылка на оригинал появляется при наличии публичного имени чата и ID оригинального сообщения. Скрытый источник отмечен как «скрыт». Токен бота и содержащие его файловые URL исключаются.

## Read receipts (реакция 👀)

**Зачем.** Реакция `👀` на входящем сообщении — это сигнал «агент это **прочитал**». Главная её ценность в том, что вождь видит, какие сообщения уже дошли до агента и обработаны, а какие ещё нет — особенно для голосовых, файлов и фото, где иначе непонятно, «увидел» ли их агент вообще. Поэтому момент постановки реакции критичен: `👀` должна означать «прочитано агентом», а не «бот принял апдейт».

**Как это работает (детерминистски).** Реакция ставится НЕ в момент приёма апдейта ботом. Если так делать, при занятой сессии сообщение стоит в очереди, а глаза уже горят — сигнал врёт. Вместо этого:

1. Сообщение доходит до сессии Claude (через MCP-нотификацию в личке владельца или через per-chat сессию в мультичате) и попадает в её ход как блок `<channel source="telegram" ... chat_id="X" message_id="Y">`.
2. По событию `Stop` (конец хода) хук `scripts/read-receipt-hook.ts` читает транскрипт сессии, находит telegram-блоки, которые ход реально прочитал, и POST'ит их в роут плагина `POST /hooks/react`.
3. Роут (loopback + bearer + chat-allowlist) ставит `👀` единственным ботом.

Так `👀` = «прочитано агентом» одинаково для текста, голоса, фото — и в личке, и в мультичате (каждая per-chat сессия гоняет тот же Stop-хук против своего транскрипта). Хук берёт сообщения именно текущего хода (идёт по транскрипту с конца, пропуская хвост из ответа+тулов — длинный ход с кучей tool-вызовов не «теряет» входящее). Пер-сессионный дедуп-лог (`<state>/read-receipts/<session_id>.log`) гарантирует ровно одну реакцию на сообщение и исключает гонку между параллельными сессиями.

**Почему через env-файл (важно для мультичата).** Per-chat сессии стартуют под `env -i` со строгим allowlist (`src/router/tmux-session-pool.ts`), который вырезает ВСЕ `TELEGRAM_*`. Поэтому хук НЕ читает webhook-конфиг из `process.env` — он берёт `TELEGRAM_WEBHOOK_PORT/HOST/TOKEN` и `TELEGRAM_STATE_DIR` (для дедуп-лога) из env-файла, путь до которого вписан прямо в команду хука (shell-присваивание перед `bun` переживает `env -i`). Токен в `settings.json` НЕ пишется — только путь до файла. В per-chat сессии дедуп дополнительно умеет падать на `MULTICHAT_STATE_DIR` (он в allowlist).

**Регистрация хука** (в дополнение к `install-hooks.sh` выше) — добавь в `Stop` своего `settings.json` команду с путём до env-файла плагина:

```json
{
  "hooks": {
    "Stop": [
      {
        "marker": "dashi-channel-read-receipt",
        "hooks": [
          {
            "type": "command",
            "command": "TELEGRAM_CHANNEL_ENV_FILE='/abs/path/to/channel.env' bun '/abs/path/to/plugin/scripts/read-receipt-hook.ts'"
          }
        ]
      }
    ]
  }
}
```

Хук всегда exit 0 и не пишет в stdout — read receipt никогда не блокирует и не загрязняет контекст модели. Если роут недоступен (или реакция не вписана в деплой) — хук тихо ничего не делает.

## DM fallback reply (Stop hook → `/hooks/fallback-reply`)

**Зачем (2026-06-03).** Личка владельца (главная/launcher-сессия) отвечает ему через MCP-тул `mcp__dashi-channel__reply` — именно этот вызов доходит до Telegram, транскрипт сессии — нет. Если ход завершился БЕЗ вызова `reply()`/`edit_message()`, вождь получает тишину, хотя финальный ответ хода есть. Этот fallback закрывает разрыв.

**Как работает.** По событию `Stop` хук `scripts/fallback-reply-hook.ts` читает транскрипт текущего хода (идёт с конца до последнего настоящего user-промпта — та же логика, что в `src/chats/hooks/stop-to-outbox.py`) и:

1. Если ход вызвал `mcp__dashi-channel__reply` ИЛИ `mcp__dashi-channel__edit_message` — ответ уже дошёл до владельца → молчит (без дубля).
2. Если у хода нет финального assistant-текста (чистый tool/thinking-ход) → молчит.
3. Если ход не отвечал на Telegram-сообщение (в его user-промпте нет `<channel source="telegram" ... chat_id="...">`) → молчит. Этот же блок даёт `chat_id` назначения — не доверяя никакому chat_id из env.
4. Иначе POST'ит `{chat_id, text}` в `POST /hooks/fallback-reply`. Роут (loopback + bearer + chat-allowlist) шлёт текст единственным ботом через `sendMessage`.

Пер-сессионный дедуп (`<state>/fallback-reply/<session_id>.json`, по `session_id`+`transcript_path`+`dedupe_token`) гарантирует не более одного fallback на ход. Хук всегда exit 0 и не пишет в stdout. Это **DM-only**: per-chat мультичат-сессии уже автодоставляют ответ через `stop-to-outbox.py` + outbox — этот хук туда НЕ регистрируется.

**Регистрация хука** (в дополнение к `install-hooks.sh` и read-receipt выше) — добавь в `Stop` своего DM `settings.json` ещё одну команду с путём до env-файла плагина:

```json
{
  "hooks": {
    "Stop": [
      {
        "marker": "dashi-channel-fallback-reply",
        "hooks": [
          {
            "type": "command",
            "command": "TELEGRAM_CHANNEL_ENV_FILE='/abs/path/to/channel.env' bun '/abs/path/to/plugin/scripts/fallback-reply-hook.ts'"
          }
        ]
      }
    ]
  }
}
```

Если роут недоступен (или `sendMessage` не вписан в деплой — отвечает 503) — хук тихо ничего не делает.

## Environment variables

Полный список — `plugin/src/config.ts` (`RuntimeEnvSchema`). Минимум:

| Var | Что делает |
|---|---|
| `TELEGRAM_BOT_TOKEN` | Bot API token. **Обязательно.** |
| `TELEGRAM_STATE_DIR` | Корень runtime-state (логи, allowlist, pid, inbox). Default `~/.claude/channels/dashi-telegram-canary`. |
| `TELEGRAM_CONFIG_FILE` | Путь до `config.json`. Default — внутри `TELEGRAM_STATE_DIR`. |
| `TELEGRAM_EXPECTED_BOT_ID` | Защита от подмены: при несовпадении с `getMe()` плагин падает. |
| `TELEGRAM_ALLOWED_USER_IDS` | CSV — кто имеет право писать боту (legacy DM-режим). |
| `TELEGRAM_WORKSPACE_ROOT` | Корень agent workspace (где CLAUDE.md). |
| `TELEGRAM_WEBHOOK_HOST` / `TELEGRAM_WEBHOOK_PORT` / `TELEGRAM_WEBHOOK_TOKEN` | Bind для webhook-сервера хуков. |
| `TELEGRAM_CHANNEL_ENV_FILE` | Путь до env-файла плагина — read-receipt хук (`Stop`) берёт из него `WEBHOOK_PORT/HOST/TOKEN`, чтобы ставить `👀` даже из per-chat сессии с очищенным env. См. секцию «Read receipts». |
| `TELEGRAM_READ_RECEIPT_URL` | Явный URL роута `/hooks/react` (альтернатива выводу из `HOST`+`PORT`). |
| `TELEGRAM_READ_RECEIPT_STATE` | Явный путь до дедуп-лога (single-writer). По умолчанию — пер-сессионный `<state>/read-receipts/<session_id>.log` в `TELEGRAM_STATE_DIR` (или `MULTICHAT_STATE_DIR`). |
| `TELEGRAM_FALLBACK_REPLY_URL` | Явный URL роута `/hooks/fallback-reply` (альтернатива выводу из `HOST`+`PORT`). См. секцию «DM fallback reply». |
| `TELEGRAM_FALLBACK_REPLY_STATE` | Явный путь до дедуп-стейта fallback-хука. По умолчанию — пер-сессионный `<state>/fallback-reply/<session_id>.json`. |
| `FALLBACK_REPLY_RETRY_ATTEMPTS` / `FALLBACK_REPLY_RETRY_DELAY_MS` | Ограниченный retry на пустую экстракцию (гонка extended-thinking: [thinking] и [text] в двух строках). Defaults 4 / 120ms, оба клампятся сверху. |
| `TELEGRAM_MEMORY_*` | Memory hook config (см. секцию ниже). |
| `TELEGRAM_MULTICHAT_*` | Multichat router config (см. секцию ниже). |
| `ASK_GUARD_MODE` | Ask-guard (autonomy M3): `off` \| `advisory` \| `block`. Перекрывает `config.json` → `ask_guard.mode` (default `advisory`). При активном мандате перехватывает self-gating «жду го / дай добро»: `advisory` — шлёт ответ + hint, `block` — отказывает в отправке (агент действует сам или спрашивает карточкой AskUserQuestion). |
| `ASK_GUARD_ENABLED` | Kill-switch ask-guard: `0`/`false`/`no`/`off` → полностью `off` (бьёт любой режим). |
| `LOORE_API_KEY` | Распознавание голосовых через Loore (Whisper), рекомендуемый способ (опционально). См. «Голосовые сообщения». |
| `GROQ_API_KEY` | Распознавание голосовых через Groq – альтернатива (опционально). |

## Голосовые сообщения

Бот превращает голосовое в текст. Для GigaAM-Dev выполните `./install-gigaam.sh --agent myagent` из корня репозитория, подставив имя своего агента. [Установка и ограничения GigaAM](../docs/GUIDE.ru.md#gigaam-локальное-распознавание)

Чтобы использовать собственную программу для локального распознавания, задайте `voice.local.command` в `config.json`. Первый элемент массива — абсолютный путь к программе, остальные — её аргументы. Плагин добавляет путь к аудио последним аргументом и читает текст из stdout. Настройка `voice.local.timeout_ms` по умолчанию равна `60000`. При ошибке, пустом тексте или истечении времени ожидания плагин передаёт аудио выбранному сервису при наличии ключа.

Рекомендуемый способ – Loore:

1. Зарегистрируйтесь: <https://loore.ai/register>.
2. На странице <https://app.loore.ai/cabinet/management-keys> нажмите «Создать ключ» и выберите **«Ключ агента»** (не «Главный ключ»). Он показывается один раз. Лучше отдельный ключ для бота, с лимитом расходов.
3. Добавьте в env-файл плагина (там же, где `TELEGRAM_BOT_TOKEN`) строку `LOORE_API_KEY=loore_live_ваш_ключ`.
4. Перезапустите бота.
5. Отправьте боту голосовое и попросите повторить, что вы сказали.

Модели: **Whisper Large V3 Turbo** (по умолчанию) – 1 монета за начатую минуту; **Whisper Large V3** (`"voice": { "model": "whisper-large-v3" }` в `config.json`) – 2 монеты за начатую минуту. Монеты списываются с баланса Loore.

Альтернатива – Groq: задайте `GROQ_API_KEY`. Существующие настройки с Groq продолжают работать без изменений. `voice.provider`: `auto` (по умолчанию: сначала Loore, если есть его ключ, иначе Groq) | `loore` | `groq` | `gigaam` | `none`. Подробности и ошибки – в [руководстве, раздел 7](../docs/GUIDE.ru.md#7-медиа-и-голосовые).

## Memory hooks (опционально)

Чтобы плагин писал turn'ы в `<workspace>/core/hot/recent.md` + `<workspace_parent>/logs/verbose-YYYY-MM-DD.jsonl` (cognee cron подхватит автоматически), добавь в `config.json`:

```json
{
  "memory": {
    "enabled": true,
    "workspace_path": "/Users/<you>/.claude-lab/<agent>/.claude",
    "agent_label": "Alice",
    "source_tag": "tg"
  }
}
```

Env overrides: `TELEGRAM_MEMORY_ENABLED`, `TELEGRAM_MEMORY_WORKSPACE`, `TELEGRAM_MEMORY_LOGS_PATH`, `TELEGRAM_MEMORY_SOURCE_TAG`, `TELEGRAM_MEMORY_AGENT_LABEL`.

## Multichat router (опционально, default OFF)

`MultichatRouter` разводит входящие сообщения по нескольким per-chat tmux-сессиям `claude` (одна identity, разные чаты — DM владельца, рабочая группа, sandbox). По умолчанию выключен: legacy single-DM-режим продолжает работать без изменений.

Минимальный config:

```json
{
  "multichat": {
    "enabled": true,
    "workspace_dir": "/home/you/.claude-lab/myagent/.claude",
    "policy_path": "/home/you/.claude-lab/myagent/.claude/chats/policy.yaml",
    "state_dir": "/home/you/.claude-lab/myagent/.claude/state/multichat"
  }
}
```

Env overrides: `TELEGRAM_MULTICHAT_ENABLED`, `TELEGRAM_MULTICHAT_POLICY_PATH`, `TELEGRAM_MULTICHAT_STATE_DIR`, `TELEGRAM_MULTICHAT_WORKSPACE_DIR`.

`policy.yaml` (`MultichatPolicySchema` в `src/chats/policy-loader.ts`, strict Zod):

```yaml
version: 1
allowlist:
  chats: ["123456789", "-1001234567890"]   # chat_id строкой — отрицательные group id обязаны быть в кавычках
  users: ["123456789"]                       # кто вообще может писать
mention_allowlist: ["123456789"]             # кто может звать через @mention в группах
chats:
  "123456789":
    mode: private                             # private | public (public: «печатает», ответ реплаем); сам ничего не выключает
    streaming: progress                       # progress | off
    tmux_mirror: true                         # включить TmuxMirror в этом чате
    edit_message_progress: true               # обязателен, значение пока не используется
    delivery: streamed                        # streamed | final_only; обязателен, значение пока не используется
    persona_file: chats/personas/owner.md     # обязателен, значение пока не используется (см. ниже)
    handoff_file: core/hot/handoff.md         # обязателен, значение пока не используется
    system_reminder: "Это личный DM владельца."
    idle_ttl_ms: 1800000                      # 30 мин до выгрузки tmux-сессии (default)
    max_queue_depth: 1                        # сколько inbound сообщений можно поставить в очередь (default 1)
```

Персона чата читается из одного места: `{workspace}/chats/{chat_id}/persona.md`. Её накладывает SessionStart-хук `chats/hooks/session-start.sh`: он читает файл внутри tmux-сессии и инжектит поверх единой identity агента через `additionalContext`. Никаких отдельных CLAUDE.md per chat не нужно.

Логи: `{state_dir}/chats/<chat_id>/{inbox,outbox,processing,dead-letter}/*.json` — JSON-pipe между плагином и tmux-сессией. Outbox dead-letter содержит сообщения которые не удалось отправить в Telegram даже после retry — оператор разбирает руками.

Failure mode: если `policy.yaml` невалидна, плагин логирует ошибку и деградирует в multichat-OFF (legacy single-DM). Это специально — лучше работать с одним чатом, чем падать целиком.

## Terminal mirror

`TmuxMirror` (PR #15) мирорит pane агентского tmux session в ОДНО rolling Telegram сообщение через `editMessageText`. Полезно когда оператор хочет видеть raw bash output без SSH доступа.

После `./install.sh` включено (только личный чат владельца). В коде выключено: при ручной настройке включите сами. `pane_target` не нужен: без него плагин читает терминал, в котором работает.

```json
{
  "tmux_mirror": {
    "enabled": true,
    "poll_interval_ms": 5000,
    "line_count": 50,
    "mode": "latest_inbound_only",
    "max_lines": 14,
    "min_edit_interval_ms": 20000,
    "max_edits_per_min": 3,
    "hide_segments": ["boot_banner", "inbound_warning", "footer_hints", "input_box"]
  }
}
```

Поведение:
- Polls `tmux capture-pane -p -t <pane_target> -S -<line_count>` каждые `poll_interval_ms`
- ANSI/CSI/OSC/DCS sequences стрипаются, control chars (кроме `\n`, `\t`) удаляются
- Текст пропускается через `redactSecrets` (тот же что в safe-telegram-api), затем HTML-escape, затем оборачивается в `<pre>`
- Hash-based dedup: identical poll → нет API call. Хеш по нормализованному тексту: счётчики маскируются только в служебных строках Claude Code (спиннер, `esc to interrupt`, строки агентов, хвостовая колонка времени), остальное – как есть; смена одних счётчиков обновляет зеркало не чаще раза в 5 минут
- Flood control: не чаще одной правки в `min_edit_interval_ms` (20000) и не больше `max_edits_per_min` (3); 429 – пауза на реальный `retry_after`, пока 429 активен, flood gate бота пропускает фоновые правки (зеркало/статус/прогресс) без вызова API
- Edit «message to edit not found» (400 с подходящим description) → re-send. Прочие 4xx (403, 413 и т.д.) НЕ триггерят resend, чтобы не было storm
- `mode: latest_inbound_only` (default с PR #21) обрезает всё до последнего `← <channel>: …` preview — видно только то, что агент делает после последнего сообщения владельца
- `max_lines` cap (default 14, диапазон 4..100 или 0=off) — топ обрезается с маркером `… +N lines`
- `hide_segments` фильтрует boot banner, footer hints, input box и т.д.
- SIGINT/SIGTERM → попытка `deleteMessage` (best-effort cleanup)

OOB-управление: `/mirror on|off|status` (PR #17) — тогглит TmuxMirror runtime через Telegram-команду, без рестарта плагина. Регистрируется через `setMyCommands`, локализован на русский (PR #18). Доступность команды управляется `tmux_mirror` policy-флагом (в multichat-режиме — per chat).

Keystroke-команды (PR #81/#83): `/keys` — инлайн-панель кнопок «в одно касание» для ответа на нативные диалоги Claude Code (тап = одна whitelisted-клавиша в tmux-pane; есть ⌫ backspace и 🧹 clear), `/cc <команда>` — прокидывает встроенные slash-команды Claude Code в сессию (`/cc compact`, `/cc model opus`). Обе требуют резолвимый tmux-pane и слушаются только в личке из allowlist. Полная таблица всех OOB-команд и whitelist клавиш — в руководстве, [«Команды управления каналом»](../docs/GUIDE.ru.md#команды-управления-каналом); авторитетный источник — `src/commands/oob.ts` (`BOT_COMMANDS` + `OobCommandName`) и `src/commands/keys.ts`. Прежней текст-команды `/key <токены>` больше нет — её заменила панель `/keys`.

## Ход работы (живое сообщение)

Рядом с зеркалом терминала владелец видит шаги агента по-русски одним тихим сообщением, которое сворачивается в строку. После `./install.sh` включено вместе с зеркалом (`live_progress.with_mirror: true`), только личный чат владельца, переключатель `/live on|off`. В коде выключено, а без `with_mirror` в чате работает что-то одно. С `with_mirror: true` работают оба: `/live` и `/mirror` переключаются по отдельности, а 429 на любом из двух ставит на паузу правки обоих. Подробности – [`docs/live-progress.md`](docs/live-progress.md).

Остаточный риск: описание шага пишет сам агент, и секрет, записанный обычными словами, распознать нельзя — маскировка ловит шаблоны и точные значения наших секретов, а путь, команду, адрес или номер заменяет постоянной подписью.

## Живая строка «значок + фраза» (`live_phrase`, по умолчанию выключена)

Пока агент готовит ответ, в личном чате владельца стоит одна строка: «Думаю», «Читаю файл», «Ищу в интернете», «Работаю с файлом», «Выполняю команду», «Пишу ответ». Она следует за настоящими шагами и исчезает, когда ответ ушёл. Включается ключом `"live_phrase": {"enabled": true}` в `config.json`, повторным запуском `install-hooks.sh` и перезапуском сессии. Фразы и живые значки (custom emoji) задаются там же; значки видны, только если у владельца бота есть Telegram Premium, иначе остаётся одна фраза. Без Premium над фразой можно показывать стикер своего персонажа: `live_phrase.sticker`, полный путь к файлу `.tgs`, `.webp` или `.webm`.

Там, где она включена, пузырь статуса, «Ход работы», карточка шагов и список задач не показываются, а зеркало терминала само не запускается. Подробности – [`docs/live-phrase.md`](docs/live-phrase.md).

## Обновления чатов файлами (`update_tap`, по умолчанию выключено)

Без multichat сообщения групп и каналов плагин отбрасывает, сессия их не видит; с multichat сообщения разрешённых групп идут в сессии этих групп. С ключом `"update_tap": {"dir": "/полный/путь", "max_files": 10000}` в `config.json` он кладёт их файлами для другой программы на той же машине и дополнительно просит у Telegram `my_chat_member`. Без ключа плагин ничего не пишет и просит у Telegram то же, что раньше.

Одна мысль вместо учёта потерь: **любая потеря или сомнение начинает новую эпоху**, и читающая программа по ней заново спрашивает согласие во всех чатах. Потерянное не повторяется и не считается.

| Имя | Что это |
|---|---|
| `<эпоха>-<номер>.json` | одна пачка `getUpdates`: `{"v":3,"bot":…,"epoch":"…","n":…,"updates":[…]}`. Номера с 1 подряд, без пропусков |
| `<эпоха>-0.json` | эпоха началась, список пустой. Лежит раньше первого подтверждения Telegram |
| `.<имя>` | черновик, читать и удалять нельзя |
| `.lock` | замок на папку. Держит ядро: снимается сам, как бы ни закончился процесс |

Папка должна существовать, принадлежать пользователю процесса, иметь права `0700` и не быть ссылкой; файлы – `0600`. Если это не так, если папку держит другой процесс или если разрешено несколько человек, а `owner_chat_ids` не назван, запись до следующего запуска выключена: одна строка в журнале, остальное работает как без ключа. Файлы версии 2 и оставшиеся черновики плагин убирает при запуске, файлы прошлых эпох оставляет читающей программе.

**Что попадает в файл.** Сообщения и правки групп и каналов, переезд группы и `my_chat_member` – как прислал Telegram, до обработчиков плагина. Из личного чата с посторонним и личных сообщений канала – только номер, имя и логин человека. Личная переписка владельца и `my_chat_member` личных чатов – никогда.

**Когда начинается новая эпоха.** При каждом запуске; если файл не записался или не успел за секунду; если в папке уже `max_files` файлов; после ответа Telegram 409 (обновления мог забрать кто-то ещё); если обновление не удалось разобрать; если папку или её замок подменили на ходу (новую плагин проверяет и запирает до первой записи); если связи с Telegram не было 23 часа (он хранит обновления сутки). Новая эпоха открывается со следующим ответом Telegram, даже пустым, как только файл 0 удалось положить. Пока зависшая запись не закончилась, новая не начинается, поэтому поздний файл старой эпохи всегда раньше файла 0 следующей и ничего не заменяет.

**Личные сообщения важнее.** Уже полученное сообщение владельца уходит в сессию, не дожидаясь записи. Следующий запрос к Telegram ждёт файл не дольше секунды, а зависший диск – один раз; таймер альбома на это время стоит. Подтверждение (`update-offset`) пишется после файла, а граница переданного – сразу, в `update-offset.handed`: после жёсткого падения переданное не приходит второй раз. Граница действует только на номера от сохранённого `update-offset`: номер ниже него – новое сообщение. Остаётся тот же зазор, что и без ключа: процесс умер, когда обработчик ещё не закончил.

С ключом `bot.pid` освобождается только при выходе процесса, следующий запуск ждёт его до 5 секунд. То же с `live_phrase`.

**Что остаётся после ошибки.** В `dead-letter/updates` и `albums/dead-letter` целиком попадает только личный чат владельца. О личке других разрешённых людей, о группах и каналах – номера, вид и чат, без текстов, подписей и имён. Владелец не назван, а разрешённых несколько – целиком не хранится ничего. В журнал об этих ошибках идёт код (`TypeError`, `Telegram 400`), а не текст исключения.

Код: `src/telegram/update-tap.ts`.

## WARNING

- НЕ использовать production bot токены здесь без явного OK владельца.
- Тестовый бот: `<test-bot>` (id `<test-bot-id>`).
- Production cutover — отдельный план, RED operation, требует явное «да, на prod» от владельца.

## Smoke test

Локальная проверка (`bun install` может скачивать пакеты):

```bash
./scripts/smoke-local
```

Запускает `bun install`, `bun run typecheck`, `bun test tests/`. Exit non-zero на первой ошибке.

Live smoke против `<test-bot>` (таблица проверок, выполняет человек): см. [`docs/canary-smoke.md`](docs/canary-smoke.md). Покрывает text, HTML chunking, reply anti-spoof, photo/document/voice/album, OOB (`/status`, `/help`, `/stop`, `/new`, `/mirror`), permission relay (allow/deny), webhook путь. Включает rollback procedure на Python canary.

End-to-end Progress Reporter (после установки хуков):

```bash
TELEGRAM_HOOK_CHAT_ID=<chat_id> \
TELEGRAM_WEBHOOK_URL=http://127.0.0.1:<port>/hooks/agent \
TELEGRAM_WEBHOOK_TOKEN=<token> \
bash scripts/smoke-test-progress.sh --bot-id <expected_bot_id>
```

Прогоняет синтетические hook-event-ы (PreToolUse/PostToolUse для Bash и Edit, плюс Stop) через `post-hook.ts` → webhook → ProgressReporter. Печатает табличный pass/fail summary. См. [`docs/progress-reporter-setup.md`](docs/progress-reporter-setup.md) — установка в 3 шага, troubleshooting, что работает / чего ещё нет.

## Tests

- `bun test` — полный suite
- `bun test tests/memory/` — memory hooks
- `bun test tests/hooks/` — hooks + claude-events + install-hooks + post-hook
- `bun test tests/status/` — StatusManager, TmuxMirror, ProgressReporter, TaskMirror, ActivityRenderer
- `bun test tests/router/` — MultichatRouter, TmuxSessionPool, inbox-bridge
- `bun test tests/chats/` — PolicyLoader, session-start persona-хук, multichat entrypoint
- `bun run typecheck` — `tsc --noEmit` strict
- `bash scripts/smoke-test-progress.sh` — end-to-end webhook + ProgressReporter check (см. секцию Smoke test выше)

Число тестов меняется от версии к версии; признак успеха – код выхода 0.

## Architecture (per-agent process model)

Один plugin process = один Telegram бот = одна set of allowed chats. В legacy single-DM режиме — один workspace, один CLAUDE.md. В multichat-режиме — один workspace, одна identity агента, **N tmux-сессий** `claude` (по одной на чат) с per-chat persona overlay. State-dir изолирован через `TELEGRAM_STATE_DIR`. Все file-locking — внутри-процессное (`Mutex` per path), потому что single-writer invariant.

## Attribution

Основан на идее Telegram-плагина Anthropic. Лицензия Apache 2.0. См. LICENSE.
