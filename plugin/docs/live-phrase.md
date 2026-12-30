# Живая строка «значок + фраза»

Пока агент готовит ответ, в личном чате владельца стоит одна короткая строка: маленький живой значок и фраза о том, чем агент занят. Фраза меняется вместе с настоящим шагом. Ответ пришёл – строка исчезла, остался ответ.

По умолчанию выключена. Без раздела `live_phrase` плагин работает точно так же, как раньше.

## Как включить

1. Добавьте раздел в `config.json` плагина:

```json
{
  "live_phrase": {
    "enabled": true,
    "states": {
      "thinking":  { "phrase": "Думаю",             "custom_emoji_id": "<номер значка>", "fallback": "🤔" },
      "reading":   { "phrase": "Читаю файл",        "custom_emoji_id": "<номер значка>", "fallback": "📖" },
      "searching": { "phrase": "Ищу в интернете",   "custom_emoji_id": "<номер значка>", "fallback": "🔎" },
      "editing":   { "phrase": "Работаю с файлом",  "custom_emoji_id": "<номер значка>", "fallback": "📝" },
      "command":   { "phrase": "Выполняю команду",  "custom_emoji_id": "<номер значка>", "fallback": "💻" },
      "writing":   { "phrase": "Пишу ответ",        "custom_emoji_id": "<номер значка>", "fallback": "✍" }
    }
  }
}
```

Хватает и `{"live_phrase": {"enabled": true}}`: тогда фразы как в примере, без значков.

2. Запустите установщик хуков ещё раз той же командой, что при установке (`scripts/install-hooks.sh …`). Он сам видит `live_phrase.enabled` и подключает события шагов, в том числе чтение файлов, и сжатие контекста. Без этого строка появится и исчезнет вместе с ответом, но останется на «Думаю», а `/compact` из терминала её не уберёт. После обновления плагина установщик тоже нужно запустить ещё раз. Файл настроек он находит так же, как плагин: `TELEGRAM_CONFIG_FILE` из окружения, затем из `.env` в папке состояния, иначе `config.json` в ней. Относительный путь считается от папки запуска, поэтому надёжнее полный.
3. Перезапустите сессию агента: настройки плагина и хуки читаются при старте.

Чтобы выключить, поставьте `"enabled": false` и повторите шаги 2 и 3.

| Ключ | По умолчанию | Что делает |
|---|---|---|
| `enabled` | `false` | включает строку |
| `min_edit_interval_ms` | `2000` (меньше нельзя) | самый короткий промежуток между правками |
| `ttl_ms` | `600000` | строка без единого события дольше этого времени удаляется |
| `typing` | `true` | пока идёт работа, Telegram показывает под именем бота «печатает…»: от принятого сообщения до конца хода; молчит, пока сессия ждёт человека, и гаснет через `ttl_ms` без событий |
| `sticker` | нет | полный путь к файлу стикера `.tgs`, `.webp` или `.webm`. Показывается над фразой, когда значки недоступны, см. [ниже](#стикер-вместо-значка) |
| `topics` | `[]` | Ordered list of up to 32 [task topics](#task-topics) |
| `topic_hold_ms` | `2500` | How long the selected topic must stay active before switching stickers (0–60,000 ms) |
| `topic_min_gap_ms` | `8000` | Minimum time between sticker replacements (0–600,000 ms) |
| `states.<состояние>.phrase` | см. пример | фраза: одна строка, до 64 знаков |
| `states.<состояние>.custom_emoji_id` | нет | номер custom emoji, цифры **в кавычках**. Нет номера – фраза без значка |
| `states.<состояние>.fallback` | см. пример | обычный эмодзи, к которому Telegram привязывает значок: ровно один, без текста, пробелов и переносов строки |

## Что показывает

| Состояние | Когда |
|---|---|
| `thinking` | вопрос пришёл, агент думает или занят шагом, для которого нет своей фразы |
| `reading` | `Read`, `Grep`, `Glob` |
| `searching` | `WebSearch`, `WebFetch` |
| `editing` | `Edit`, `MultiEdit`, `Write`, `NotebookEdit` |
| `command` | `Bash` |
| `writing` | агент вызвал инструмент ответа. Если включён ещё и показ фраз «Хода работы» (`live_progress` и `--live-sentences`) – то и когда он показывает текст |

- Claude Code events and `show_topic` select the phrase. A timer can apply an already selected sticker once its hold and gap expire.
- В строку попадает только фраза из настроек. Команды, пути, имена файлов, адреса и аргументы туда не попадают никогда.
- The hooks for `Read`, `Grep` and `Glob` send the tool name and event identifiers. The `Read` start also sends the file extension. Paths, queries and file contents stay in the session.
- Шаги помощников (subagent) фразу не меняют.
- Правка уходит только при смене состояния и не чаще раза в 2 секунды, побеждает последнее состояние. При долгой работе промежуток растёт: за час непрерывной смены шагов выходит около 200 правок. На 429 строка молчит столько, сколько просит Telegram.
- Ответы строку не ждут: её вызовы не встают в очередь ответов.

## Когда исчезает

- Telegram принял первую часть ответа: `reply` (текст или файл), `edit_message`, виджет, компонент, запасной ответ Stop-хука. Остальные части и файлы строку не держат, даже если зависли или не ушли;
- ход закончился без ответа, сессия закрыта;
- `/stop`, `/compact` (в чате или в терминале), состояние `stopped` или `error` инструмента `status`. Автоматическое сжатие посреди хода строку не убирает: работа продолжается;
- вопрос не удалось передать агенту;
- дольше `ttl_ms` нет ни одного события;
- плагин перезапущен.

Первый же ответ убирает строку до следующего вопроса. Если агент написал «беру в работу» и продолжил, дальше строки нет.

### Чья строка

Строка стоит, пока есть вопрос владельца без ответа. Поставить её может только новый вопрос.

- Два вопроса подряд дают одну строку. Начавшийся ход забирает все вопросы, что ждали.
- Ответ закрывает вопросы, которые были заданы до его отправки. Вопрос, пришедший позже, свою строку сохраняет.
- Запасной ответ Stop-хука и конец хода закрывают только вопросы, которые этот ход забрал. Вопрос, пришедший посреди хода, ждёт своего.
- Запоздавшее событие прошлого хода (в том числе `/compact` из терминала), повтор уже доставленного ответа и поздняя ошибка старого альбома чужую строку не трогают.
- Ход, который владелец не начинал (задача по расписанию), строки не открывает.

### Как удаляется

Плагин повторяет удаление с растущими паузами (2, 4, 8 секунд и так до 10 минут), пока Telegram не подтвердит его или не ответит, что сообщения уже нет. Номер сообщения и номер бота до этого лежат в `live-phrase.json` в папке состояния (права `0600`). После перезапуска плагин продолжает удаление, даже если функцию уже выключили. Строку другого бота из той же папки он не трогает, а с токеном не того бота, что в настройках, не удаляет ничего.

Файл пишет только процесс, который держит бота (`bot.pid`). Со включённой строкой он отпускает бота при выходе, следующий запуск ждёт его до 5 секунд.

### Чего плагин не может

- **Ответ Telegram на первую отправку потерялся.** Если связь оборвалась после отправки, строка могла встать в чат, но её номера плагин не знает, а искать свои сообщения бот не умеет. Удалить такую строку может только человек. Второй строки плагин не ставит, а в журнал пишет одно предупреждение: `Telegram did not confirm the line`.
- **То же со стикером.** Если связь оборвалась во время его отправки (или плагин остановили ровно в этот момент), он мог остаться в чате, и убрать его может только человек. При обрыве связи в журнале будет `live phrase sticker failed`.
- **Строке больше 48 часов.** Telegram не даёт боту удалять такие старые сообщения. Это возможно, только если плагин был выключен или без связи двое суток. В журнале тоже будет одно предупреждение.

## Значок и Telegram Premium

Бот может отправлять custom emoji, только если у владельца бота есть Telegram Premium. Если Telegram отказал или принял сообщение, но убрал значок, плагин сразу показывает фразу без значка и обычного эмодзи не оставляет. До следующего запуска значки больше не пробует. Купили Premium – перезапустите плагин.

## Стикер вместо значка

Без Premium вместо маленького значка можно показывать анимированный стикер вашего персонажа. Он стоит отдельным тихим сообщением над фразой.

1. Положите файл стикера на тот компьютер, где работает агент. Подходят `.tgs` (анимированный, не больше 64 КБ), `.webp` (не больше 512 КБ) и `.webm` (не больше 256 КБ). Это должен быть сам файл, а не ссылка (symlink) на него.
2. Добавьте в раздел `live_phrase` полный путь к нему (начинается с `/`):

```json
{
  "live_phrase": {
    "enabled": true,
    "sticker": "/полный/путь/character.tgs",
    "states": {
      "thinking": { "custom_emoji_id": "<номер значка>" }
    }
  }
}
```

3. Перезапустите сессию агента.

Как это работает:

- Стикер появляется, только когда Telegram отказал в значке или убрал его. Значит, хотя бы у одного состояния должен быть `custom_emoji_id`: без него плагин значки не пробует и об отсутствии Premium не узнаёт. Лучше задать значок для `thinking`: с него начинается каждая строка. С Premium стикера нет.
- **Самая первая строка после запуска остаётся без стикера**, если Telegram принял её, но убрал значок: фраза уже в чате, а стикер встал бы под неё. Со следующего вопроса стикер есть. Если же Telegram отказал сразу, стикер есть уже в первой строке.
- The sticker is deleted with its phrase, including after a restart. If the opening phrase fails to send or a later edit finds it gone, the sticker is deleted. A 429 postpones the send.
- **Не у каждой строки есть стикер.** Он уступает место ответам: строка открывается без него, если в этот момент или только что в чат уходил ответ агента, либо предыдущий стикер был меньше `min_edit_interval_ms` назад (обычно это 2 секунды, при долгой работе промежуток растёт). Десять вопросов подряд не дадут десять стикеров.
- Each configured sticker file is checked at startup. After a successful upload, the plugin reuses that file’s Telegram `file_id` until the next restart. Restart after replacing a file.
- Фраза ждёт стикер не дольше 3 секунд. Если он не успел, строка идёт без него, а опоздавший стикер удаляется.
- A sticker send failure disables that file until the next restart. A 429 pauses sending for Telegram’s retry interval. A new line can then open without the sticker, and a replacement retries while the previous pair stays visible.
- Неподходящий файл (путь не полный, файла нет, это папка или ссылка, другой тип, файл больше предела, внутри не стикер этого типа) – одно предупреждение в журнале при запуске: `live phrase sticker is not used`. Фраза работает как обычно.

## Task topics

Set an ordered list under `live_phrase.topics`. Rerun the hook installer and restart the agent after changing it.

```json
{
  "live_phrase": {
    "enabled": true,
    "topics": [
      { "name": "search", "phrase": "Searching the web", "tools": ["Web*"], "sticker": "/path/to/search.tgs" },
      { "name": "sheets", "phrase": "Working on a spreadsheet", "files": ["xlsx", "ods"], "sticker": "/path/to/sheets.webp" },
      { "name": "mail", "phrase": "Working on email", "tools": ["*__send_email"], "sticker": "/path/to/mail.webp" },
      { "name": "code", "phrase": "Building the project", "commands": ["make", "cargo"], "sticker": "/path/to/code.webm" }
    ]
  }
}
```

- A topic needs a unique `name` and a one-line `phrase` of up to 64 characters. Each invalid entry is skipped with a warning. Only the first 32 entries are considered.
- Rules within an entry are alternatives. `tools` matches exact tool names, prefixes with a final `*`, or suffixes with an initial `*`. `files` matches the final extension of `Read`, `Edit`, `Write` and `NotebookEdit`, ignoring case and an optional leading dot. `commands` matches the first program word of a `Bash` call after leading assignments, `cd … &&` and a `sudo` wrapper. Shell expressions are never expanded.
- The first matching entry applies to the newest running tool. When the tools finish, the last topic stays until another tool starts or the turn ends. When a tool finishes, any earlier tool that has been running for over 10 minutes is treated as finished too. An unmatched tool uses the six built-in states and the top-level sticker. Topic tracking subscribes to all tool starts, successes and failures so an unmatched or failed tool can update the selection.
- An omitted or unusable topic `sticker` falls back to the top-level file if available. A topic can set `icon` to a custom emoji ID as a quoted string and `fallback` to a single ordinary emoji. With Premium, topic changes edit the text and icon in place. Configure an icon on an active state or topic so the plugin can detect when Telegram strips custom emoji.
- Sticker replacement waits for the hold and gap shown above and stops after 12 changes per turn. Each invalid delay uses its default. Text can still update. The plugin sends the new sticker, sends the new phrase silently, and then deletes the old messages. The state file tracks the known IDs of both pairs until cleanup is confirmed.
- The agent can call `show_topic` with `chat_id` and `name` while the active turn owns an unanswered question. The selection clears when that turn has no unanswered questions, a tool matches a different topic, or the turn ends. An unknown name returns the available names. An entry without matching rules can be selected manually.

## Какая настройка главнее

По умолчанию `live_phrase.with_steps` выключен.

| Настройка | Что происходит при включённой живой строке |
|---|---|
| `status` | пузырь статуса не появляется |
| `live_progress` | по умолчанию живая строка заменяет «Ход работы». При `with_steps: true` и включённом `live_progress` фраза становится последней строкой списка |
| `progress` | карточка шагов не появляется; `watcher` («Агент занят») берёт занятость из неё и тоже молчит |
| `task_mirror` | список задач не появляется |
| `tmux_mirror` | при отдельной живой строке зеркало включается вручную через `/mirror on`. При совместном показе действуют правила `live_progress.with_mirror` |

Закреплённая карточка контекста остаётся: это не ход работы. В других чатах эти настройки действуют как раньше.

## Живая строка со списком шагов

```json
{
  "live_phrase": { "enabled": true, "with_steps": true },
  "live_progress": { "enabled": true }
}
```

Повторно запустите установщик хуков и перезапустите сессию. В multichat для личного чата владельца нужны `streaming: progress` и `live_progress: true` в политике чатов.

До первого шага видна только фраза со значком, если он настроен. Затем в том же сообщении появляются шаги, а внизу видна фраза вроде «🔎 Ищу в интернете · 3 шага · 2 мин». Последняя фраза попадает в ближайшее обновление шагов. Если шаги не обновились, фраза меняется отдельно, когда с последней правки сообщения прошло хотя бы 10 секунд и позволяют общие лимиты [«Хода работы»](live-progress.md). При замене стикера по теме Telegram ставит новый стикер ниже старого сообщения, поэтому плагин переносит текст под стикер вместе с накопленными шагами. В чате остаётся один текст открытого хода.

После подтверждённой доставки ответа или события Stop стикер исчезает, а сообщение сворачивается по порогам `fold_min_steps` и `fold_min_sec`. Ход без шагов удаляется. `/live off` скрывает текущее сообщение, стикер и индикатор набора. Если Telegram ограничил частоту удаления, плагин повторяет удаление после указанной Telegram паузы и в пределах общих лимитов. `/live on` возвращает показ с накопленными шагами, если ход ещё продолжается.

## Где работает

Только в личном чате владельца: того, кого называет `owner_chat_ids`, а без этого ключа – единственного пользователя из `allowed_user_ids`. Если разрешённых несколько и владелец не назван, строки нет ни у кого. В режиме multichat чату владельца нужно `streaming: progress`.
