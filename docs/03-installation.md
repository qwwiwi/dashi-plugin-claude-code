# Установка (production)

Этот документ — точка входа. Выберите свою операционную систему — каждая имеет свой supervisor (systemd vs launchd), свои пути (`/home/<user>/` vs `/Users/<user>/`), свои conventions.

| OS | Supervisor | Документ |
|---|---|---|
| Linux (Ubuntu / Debian / RHEL) | **systemd** | [03-installation-linux.md](03-installation-linux.md) |
| macOS (Mac mini, MacBook, iMac) | **launchd** | [03-installation-macos.md](03-installation-macos.md) |

## В чём принципиальная разница

Быстрый путь на обеих OS – `./install.sh` ([README](../README.ru.md#быстрый-старт)). Он кладёт `channel.env`, `config.json` и скрипт запуска в `~/.claude/channels/<agent>/`.

Архитектура плагина одинакова на обоих OS — Bun runtime + Claude Code session + Telegram polling работают идентично. Разница только в **обвязке вокруг**:

| Аспект | Linux | macOS |
|---|---|---|
| **Process supervisor** | systemd (`.service` unit) | launchd (`.plist` agent/daemon) |
| **Команда управления** | `systemctl start/stop/restart` | `launchctl bootstrap/bootout/kickstart` |
| **Файл сервиса лежит** | `/etc/systemd/system/channel-<agent>.service` | `~/Library/LaunchAgents/com.dashi-plugin.channel-<agent>.plist` |
| **Service user** | Отдельный непривилегированный (`useradd agentctl`) | Запускается под вашим основным GUI user (single-user конвенция macOS) |
| **Workspace path** | `/home/<user>/.claude-lab/<agent>/.claude/` | `/Users/<user>/.claude-lab/<agent>/.claude/` |
| **Файл с секретами** | `<state-dir>/channel.env` (права 600) | то же |
| **Передача env в процесс** | скрипт запуска `channel-wrapper.sh` читает `channel.env` | то же |
| **Логи** | `journalctl -u channel-<agent>` | `<state-dir>/channel.out.log` и `channel.err.log` |
| **Auto-start при boot** | `systemctl enable channel-<agent>` | `RunAtLoad=true` в plist + `launchctl bootstrap` |
| **Установка Bun** | `curl -fsSL https://bun.sh/install | bash` | `brew install oven-sh/bun/bun` **или** тот же curl |
| **Установка tmux** | `sudo apt install tmux` | `brew install tmux` |
| **Auto-start при boot после релогина** | Работает без login | Запускается при login GUI user (если plist в `~/Library/LaunchAgents/`). Для запуска до login — `/Library/LaunchDaemons/` (root) |

## Что общее для обоих OS

- Bun 1.3.9+ и Claude Code 2.1.80+ (установщик останавливается ниже 2.1.0)
- Workspace структура — `~/.claude-lab/<agent>/.claude/dashi-plugin-claude-code/plugin/`
- Claude Code работает в workspace; `WorkingDirectory` службы – `plugin/` (см. [02-where-to-place-plugin.md](02-where-to-place-plugin.md))
- Вопросы Claude Code при первом запуске одинаковы (см. ниже [Persistent welcome approvals](#persistent-welcome-approvals))
- Telegram bot setup (`@BotFather`) — идентичен
- Hooks integration (`install-hooks.sh`) — работает на обоих
- Telegram output formatting — единый pipeline (см. ниже [Telegram output formatting](#telegram-output-formatting))
- Smoke test через ping бота — одинаков
- Troubleshooting ([05-troubleshooting.md](05-troubleshooting.md)) — большинство сценариев OS-agnostic

---

## Persistent welcome approvals

Предупреждение `--dangerously-load-development-channels` после каждого запуска подтверждает сам скрипт запуска ([как именно](07-startup-screen-confirm.md)). На остальные вопросы (доверие к папке, внешние файлы, режим без подтверждений) ответьте один раз в tmux. Если после рестарта вопрос вернулся, посмотрите, какие ключи Claude Code записал в `~/.claude/settings.json`; имена зависят от версии, например:

```json
{
  "hasTrustDialogAccepted": true,
  "dangerouslyLoadDevelopmentChannelsAccepted": true,
  "externalImportsAccepted": true
}
```

Полные пошаговые инструкции — в OS-specific документах:

- Linux / systemd → [03-installation-linux.md#persistent-welcome-approvals](03-installation-linux.md#persistent-welcome-approvals-чтобы-не-нажимать-enter-после-каждого-рестарта)
- macOS / launchd → [03-installation-macos.md#persistent-welcome-approvals](03-installation-macos.md#persistent-welcome-approvals)

> Не отправляйте `Enter` по таймеру: он может попасть в другой диалог. О зависшем стартовом экране предупредит `scripts/check-startup-screen.sh`, см. [07-startup-screen-confirm.md](07-startup-screen-confirm.md).

---

## Telegram output formatting

Когда агент отвечает в Telegram через MCP-tool `reply` (или legacy `chat` reply), плагин прогоняет текст через единый pipeline вне зависимости от OS:

1. **`format='html'` по умолчанию** (PR #22). Markdown в ответе агента (`**bold**`, `*italic*`, `` `code` ``, ` ```fenced``` `, `[text](url)`, таблицы, `# heading`) автоматически конвертируется в Telegram-совместимый HTML-подмножество и режется на чанки по 4000 символов. Голые `<`, `>`, `&` в обычном тексте безопасны — escape-ятся перед отправкой. На parse-error чанк пересылается plain text — ответ всё равно доедет
2. **Redactor pipeline (safe-telegram-api → `redactSecrets`)** — перед отправкой текст прогоняется через паттерн-редактор: Telegram bot tokens (`<digits>:<base64>`), provider API keys (`sk-…`, `gsk_…`, `sk-proj-…`, `ghp_…`, `re_…`, `xoxb-…`), Firebase JSON-поля (`private_key`, `private_key_id`, `client_email`), `Authorization: Bearer …`, IP-адреса, секретные пути и generic ≥24-char токены заменяются на `[REDACTED]`. Pipeline **идемпотентный** — повторный прогон не разрушает уже редактированные строки
3. **Override:** установите `format: 'text'` в reply-tool — markdown-конверсия и парсинг HTML обходятся; текст уходит как есть (но через тот же redactor). `format: 'markdownv2'` оставляет markdown raw — caller отвечает за escape по правилам Telegram MarkdownV2

Это значит: если агент случайно сматерится bot-token в ответ — он не доедет до Telegram «как есть». Это **не** оправдание печатать секреты в ответы (всегда возможны false-negative на нестандартных шейпах), но даёт нижнюю границу безопасности.

Конфигурация поведения — стандартными ENV-переменными `TELEGRAM_*` (см. [examples/channel.env.example](../examples/channel.env.example)). Сам redactor — в `plugin/src/safety/redact.ts`, тесты — `plugin/src/safety/__tests__/redact.test.ts`.

## Какой выбрать для production

**Linux (VPS / dedicated server):**
- Если у вас агент должен работать 24/7 без вашего присутствия
- Если несколько агентов на одной машине под разными service-users
- Если нужна полная изоляция (cgroups, ProtectSystem, NoNewPrivileges)
- Hetzner / Timeweb / DigitalOcean / etc.

**macOS (Mac mini / iMac):**
- Если агенты живут рядом с вашим dev-окружением
- Если бюджет на отдельный VPS не оправдан
- Mac mini как «домашний сервер» — типичный сценарий

Оба варианта prod-ready. У одного автора могут спокойно сосуществовать несколько агентов на Mac mini + несколько на Linux VPS — наш пилот именно так и устроен.

---

## Где лежат логи и state

Плагин разнесён по трём слоям — supervisor (systemd/launchd), plugin state и tmux pane. Каждый слой имеет свои файлы.

| Слой | Linux (systemd) | macOS (launchd) |
|---|---|---|
| **Supervisor stderr/stdout** | `journalctl -u channel-<agent>` (или `journalctl -u dashi-channel-<agent>` если такой alias) | `<state-dir>/channel.out.log` + `channel.err.log` |
| **Plugin state dir** (`TELEGRAM_STATE_DIR`, от `install.sh` – `~/.claude/channels/<agent>/`) | `bot.pid`, `allowlist.json`, `update-offset`, `dead-letter/`, `logs/permissions.jsonl` | то же |
| **Tmux pane history** | `tmux capture-pane -p -t channel-<agent>` (под service-user) | `tmux capture-pane -p -t channel-<agent>` |
| **Workspace memory** (если включены memory hooks) | `<workspace>/core/hot/recent.md` + `<workspace>/../logs/verbose-YYYY-MM-DD.jsonl` | то же |

`TELEGRAM_STATE_DIR` определяется в `channel.env`, установщик записывает его сам. Если не задан — плагин берёт `~/.claude/channels/dashi-telegram-canary/`, общую для всех агентов пользователя: при ручной установке **задавайте явно**.

Канонические таблицы и команды просмотра — в OS-specific документах:

- Linux → [03-installation-linux.md#логи-и-state-канонические-пути](03-installation-linux.md#логи-и-state-канонические-пути)
- macOS → [03-installation-macos.md#логи-и-state-канонические-пути](03-installation-macos.md#логи-и-state-канонические-пути)

---

После выбора OS → возвращайтесь сюда → переходите к specifics:

- [03-installation-linux.md](03-installation-linux.md) — Linux / systemd
- [03-installation-macos.md](03-installation-macos.md) — macOS / launchd
