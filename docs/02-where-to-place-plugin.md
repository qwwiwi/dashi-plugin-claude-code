# Где разместить плагин

Прочитайте до того, как `git clone`. После `./install.sh` служба сама запускает Claude Code в рабочей папке агента (workspace), а плагин лежит внутри неё.

## TL;DR

```
✓ ПРАВИЛЬНО (Linux):  /home/<user>/.claude-lab/<agent>/.claude/dashi-plugin-claude-code/plugin/
✓ ПРАВИЛЬНО (macOS):  /Users/<user>/.claude-lab/<agent>/.claude/dashi-plugin-claude-code/plugin/
✓ ПРАВИЛЬНО (оба):    ~/.claude-lab/<agent>/.claude/dashi-plugin-claude-code/plugin/

✗ НЕПРАВИЛЬНО: ~/dashi-plugin-claude-code/plugin/
✗ НЕПРАВИЛЬНО: /opt/dashi-plugin/plugin/                 (Linux — выше workspace)
✗ НЕПРАВИЛЬНО: /Applications/dashi-plugin/plugin/        (macOS — outside workspace)
✗ НЕПРАВИЛЬНО: /home/<user>/projects/dashi-plugin-claude-code/plugin/
```

Каталог плагина должен лежать **внутри workspace вашего агента** (`~/.claude-lab/<agent>/.claude/`). Если запускать `claude` вручную из плагина, который лежит рядом или в `/opt`, Claude Code не найдёт агентский `CLAUDE.md`: агент ответит как обычный Claude, без вашей роли и правил. Тот же результат – если установщику указать не ту рабочую папку.

Tilde `~` корректно раскрывается и на Linux (`/home/<user>/`), и на macOS (`/Users/<user>/`) — поэтому везде ниже используем универсальную форму с `~`.

Дальше — почему так и что именно ломается.

---

## Что такое workspace агента

Workspace агента — это каталог на диске, в котором лежат:
- `CLAUDE.md` — system-инструкции для агента (роль, стиль, ограничения, доступы)
- `core/` — память агента (decisions, learnings, hot/recent, handoff)
- `.mcp.json` — MCP-серверы которые подключены к этому агенту
- `.claude/settings.json` — настройки Claude Code этого агента (permissions, hooks); файл создаёт установщик, поэтому полный путь – `~/.claude-lab/<agent>/.claude/.claude/settings.json`
- (опционально) каталог с вашим плагином

Каноническая структура для одного агента:

```
~/.claude-lab/<agent>/.claude/
├── CLAUDE.md
├── .claude/
│   └── settings.json
├── .mcp.json
├── core/
│   ├── USER.md
│   ├── rules.md
│   ├── hot/
│   │   ├── recent.md
│   │   └── handoff.md
│   ├── warm/
│   │   └── decisions.md
│   └── ...
└── dashi-plugin-claude-code/   ← плагин лежит здесь
    └── plugin/
        ├── src/
        ├── scripts/
        └── package.json
```

Для нескольких агентов — отдельный `<agent>` каталог под каждого:

```
~/.claude-lab/
├── alice/.claude/{CLAUDE.md, core/, dashi-plugin-claude-code/}
├── bob/.claude/{CLAUDE.md, core/, dashi-plugin-claude-code/}
└── charlie/.claude/{CLAUDE.md, core/, dashi-plugin-claude-code/}
```

Каждый агент — отдельный bot token, отдельный workspace, отдельный процесс плагина.

---

## Как Claude Code находит `CLAUDE.md`

При запуске Claude Code выполняет такой алгоритм поиска инструкций:

1. **Глобальный `CLAUDE.md`** — `~/.claude/CLAUDE.md` (один на пользователя)
2. **Project `CLAUDE.md`** — начиная с CWD (текущая рабочая директория процесса), Claude Code поднимается вверх по дереву файлов и читает найденные по пути `CLAUDE.md`

Что загрузилось, показывает команда `/memory` в сессии.

Это значит: **CWD процесса определяет, какой `CLAUDE.md` подхватится**.

### Пример: служба после `./install.sh`

```
CWD: /home/operator/.claude-lab/alice/.claude

  /home/operator/.claude-lab/alice/.claude/CLAUDE.md → НАЙДЕН ✓

Result: подхвачен Alice's CLAUDE.md → агент знает что он Alice, какие у него правила, какая память.
```

### Пример: ручной запуск из плагина снаружи workspace (неправильно)

```
CWD: /opt/dashi-plugin/plugin

Upward search:
  /opt/dashi-plugin/plugin/CLAUDE.md → есть, но это правила плагина, а не ваш агент
  /opt/dashi-plugin/CLAUDE.md → нет
  /opt/CLAUDE.md → нет
  /CLAUDE.md → нет (корень)

Result: CLAUDE.md агента НЕ найден.
  Агент ведёт себя как «default Claude» — без identity Alice.
```

Это и есть основной симптом неправильного расположения: бот отвечает «I'm Claude, an AI assistant by Anthropic» вместо «Я Alice, ваш AI-маркетолог».

---

## Почему именно `~/.claude-lab/<agent>/.claude/`

Это конвенция, которая решает несколько практических задач:

1. **Поиск `CLAUDE.md` работает.** И служба (из workspace), и ручной запуск из папки плагина находят файл агента.
2. **Изоляция между агентами.** Каждый `<agent>` в своём поддереве, нельзя случайно загрузить чужой `CLAUDE.md`.
3. **Backup-friendly.** `tar czf alice-backup.tgz ~/.claude-lab/alice/` забирает код, память и настройки Claude Code. Настройки и токен бота лежат отдельно, в `~/.claude/channels/alice/`: сохраните и эту папку.
4. **MCP servers per-agent.** `~/.claude-lab/<agent>/.claude/.mcp.json` подхватится автоматически, не пересекаясь с другими агентами.
5. **Служба знает путь.** Установщик записывает workspace в скрипт запуска, `channel-wrapper.sh`, и сессия всегда открывается в нём.

### Альтернативы (если не нравится `~/.claude-lab/`)

Корневое имя `~/.claude-lab/` — это просто конвенция. Можно своё:
- `~/agents/<agent>/.claude/`
- `/srv/claude-agents/<agent>/.claude/`
- `/home/<service-user>/agents/<agent>/.claude/`

Главное требование: **каталог с плагином лежит внутри каталога с `CLAUDE.md`**.

```
<любой-путь>/<agent>/.claude/         ← здесь CLAUDE.md, core/, .mcp.json; CWD сессии
  └── dashi-plugin-claude-code/       ← внутрь кладём плагин
      └── plugin/                     ← WorkingDirectory службы
```

---

## Process supervisor с правильным CWD

### Linux — systemd

Полный пример unit-файла — [examples/systemd-unit.service.example](../examples/systemd-unit.service.example). Критичная часть:

```ini
[Service]
User=<service-user>
WorkingDirectory=/home/<service-user>/.claude-lab/<agent>/.claude/dashi-plugin-claude-code/plugin
ExecStart=/home/<service-user>/.claude/channels/<agent>/channel-wrapper.sh
```

### macOS — launchd

Полный пример plist — [examples/launchd-plist.example.plist](../examples/launchd-plist.example.plist), wrapper-скрипт — [examples/launchd-wrapper.sh.example](../examples/launchd-wrapper.sh.example). Критичная часть:

```xml
<key>WorkingDirectory</key>
<string>/Users/&lt;you&gt;/.claude-lab/&lt;agent&gt;/.claude/dashi-plugin-claude-code/plugin</string>

<key>ProgramArguments</key>
<array>
    <string>/Users/&lt;you&gt;/.claude/channels/&lt;agent&gt;/channel-wrapper.sh</string>
</array>
```

На обеих системах wrapper-скрипт читает `channel.env`, открывает tmux-сессию в workspace и держит процесс для службы. Inline-вариант `sh -c "exec tmux new-session -d ...; sleep; send-keys"` НЕ работает — `exec` подменяет shell, далее sleep/send-keys не запускаются. См. [03-installation-macos.md → Шаг 6](03-installation-macos.md#шаг-6-wrapper-и-launchd-plist).

`WorkingDirectory` – рабочая папка самого скрипта запуска. Claude Code скрипт запускает в workspace (`tmux new-session -c "$WORKSPACE"`), поэтому `CLAUDE.md` агента зависит от `WORKSPACE`, а не от `WorkingDirectory`.

Подробнее: [03-installation-linux.md](03-installation-linux.md) для systemd, [03-installation-macos.md](03-installation-macos.md) для launchd.

---

## Проверка после запуска

Запустили сервис — обязательно проверьте, что project CLAUDE.md действительно загрузился. Два способа:

### 1. Через tmux + интерактивная команда `/memory`

```bash
sudo -u <service-user> tmux attach -t '=channel-<agent>:'
# в Claude Code:
/memory
```

Должны увидеть оба пути: глобальный и project. Если project отсутствует — сессия открыта не в той папке.

### 2. Через ping в Telegram

Напишите боту в Telegram: «Кто ты? Откуда твои инструкции?»

Правильный ответ:
> Я <Agent Name>, описание из CLAUDE.md... Инструкции из ~/.claude-lab/<agent>/.claude/CLAUDE.md.

Неправильный ответ:
> I'm Claude, an AI assistant made by Anthropic.

Если получили неправильный — проверьте поле `workspace` в `~/.claude/channels/<agent>/install.json`. См. [05-troubleshooting.md](05-troubleshooting.md) → «Identity drift».

---

## Подводный камень: external imports

Project `CLAUDE.md` часто использует `@-include` для подгрузки разделённой памяти:

```markdown
@core/USER.md
@core/rules.md
@core/warm/decisions.md
@core/hot/handoff.md
```

Если эти пути выходят за пределы CWD (например, при ручном запуске из `plugin/`), Claude Code при первом запуске спросит:

> Allow external CLAUDE.md file imports?
> ❯ 1. Yes, allow external imports
>   2. No, disable external imports

**Это нормально.** Файлы свои, в вашем же workspace, просто выше по дереву. Нажмите `1` → Enter.

Если вопрос появляется и после перезапуска службы, сессия ждёт ответа в терминале. Что делать — в [03-installation.md → Persistent welcome approvals](03-installation.md#persistent-welcome-approvals) (точные OS-варианты — [Linux](03-installation-linux.md#persistent-welcome-approvals-чтобы-не-нажимать-enter-после-каждого-рестарта) / [macOS](03-installation-macos.md#persistent-welcome-approvals)).

---

## Резюме

| Правило | Почему |
|---|---|
| Плагин кладите в `~/.claude-lab/<agent>/.claude/dashi-plugin-claude-code/` | Claude Code найдёт `CLAUDE.md` агента |
| Установщику укажите workspace агента | В нём служба открывает сессию при каждом старте |
| Один агент = один workspace = один процесс плагина = один Telegram бот | Изоляция и предсказуемость |
| После запуска проверяйте загрузку CLAUDE.md через `/memory` или ping бота | Если файл не загрузился, ошибки в журнале не будет |
| External imports разрешите — нажмите `1` на промте | Память агента живёт через `@-include` |

Готово. Дальше — [03-installation.md](03-installation.md).
