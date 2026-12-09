---
name: funnel-dates
description: Where the stream / webinar date is written in our funnels (ChatPlace @dashiaibot automations, practicum landings, practicum bot, offers, AgentOS site) – the checklist to walk through every time the date of a stream changes, so no old date is left. Use when the prince says «поменяли дату эфира», «перенесли эфир», «проверь даты в воронках / рассылках», «не осталось ли старых дат», or before announcing a new stream.
---

# Stream dates in funnels – where to change them

Prince 2026-12-09 (msgs 129462, 129467): «в скилле воронок ChatPlace и воронок отрази, в каких местах стоят старые даты… чтобы править правильно, не забывать… никаких скриптов делать не надо». Dates stay hand-written; this file is the map. Walk the whole list on every date change, then search again for the old date.

## How to change
1. Read the new date from the prince (day, time МСК, one day or several – «эфир» vs «эфиры»).
2. Go through every place below; fix the wording, not only the digits (singular/plural, weekday, «за день / за час» reminders).
3. Search for the old date again (ChatPlace scan, `git grep` in the repos, `curl` of the live pages). Zero hits = done.
4. Back up ChatPlace texts before editing (JSON with message id + old text in `artifacts/chatplace-dates-backup-<date>.json`).
5. Update this file if a new place appeared.

## 1. ChatPlace – @dashiaibot (bot id `01a1ee26-3b87-708d-ac80-bfc89415979e`)
Access: ChatPlace MCP `https://mcp.chatplace.io/mcp`, key `secrets/chatplace.env` (`CHATPLACE_TGBOT_API_KEY`), header `User-Agent` required (Cloudflare 403 without it). Tools: `automations_list(botId)`, `automations_get_detail(automationId)`, `automations_messages_update(messageId, text)`, `mailings_list`.
Dates found 09.12 (all were «8 и 9 декабря в 15:00 МСК», changed to «14 декабря»):
- «ПОТОК 8–9.12 – регистрация (potok_site)» `01a23347-998c-7129-83f3-edfaa81c6901` – «Вы записаны на эфир…», «Вы в списке. Ждём вас на эфире…», «ЗАПИСЕЙ НЕ БУДЕТ – Эфир … идёт только вживую». The automation NAME still says 8–9.12 (not visible to people).
- Keyword automations, each has case posts (Алымжан, Варенцов) ending with «эфир … в 15:00 МСК»: «ВЕЧЕР», «ВЫХОДНЫЕ», «ПАНЕЛЬ», «БИЗНЕС», «СИСТЕМА», «СПИСОК», «ЛИСТ», «АГЕНТ», «КЛОД».
- «ЭФИР» – recording message with the practicum offer («живой эфир <дата> в 15:00 МСК»).
- «БИЗНЕС», «ПАНЕЛЬ» – «Уроки в записи… живой эфир – <дата>».
- Reminders «за день / за час / на старте» and the stream link – planned mailings (`mailings_list`, status planned/ready) – check they exist for the new date.
- Disabled/paused automations (September streams, «ПРЕВЬЮ рассылки эфир 26.11») keep old dates – leave them.

## 2. Practicum landings – repo `agentos-main`, `praktikum/site/`
Served as praktikum.edgelab.space, praktikum2 (Daniil), praktikum3 (Ilya) – same files.
- `index.html`: meta description + og:description, the stream day card (`day-card` «<дата> · 15:00 МСК · Zoom»), tier list «Прямой эфир <дата>», FAQ «Когда прямой эфир?», two countdown timers (`data-countdown` – target time in the script/attribute).
- `spasibo.html` – «<дата> в 15:00 МСК – прямой эфир».
- `potok/index.html` – «ссылка на эфир <дата>».
- `oferta/index.html` and `oferta-kz/index.html` п. 4.11.13 «Подарочный доступ… зарегистрировавшемуся на онлайн-эфиры Практикума 8 и 9 декабря 2026» – legal text, change only with the prince.
- Deploy: `praktikum/deploy.sh` (Timeweb + DO mirror), see the repo README.

## 3. Practicum bot @praktikum_agentos_bot – repo `agentos-main`, `server/src/praktikum/`
- `stream.ts` – `dates: "…"`.
- `bot/texts.ts` – `STREAM_CHANNEL_LINE` («Эфиры … в 15:00 МСК проходят в закрытом канале»).
- Deploy: prk-api / prk-bot on DO (`/srv/prk/prod/...`), see the repo README and skill deploy-pipeline.

## 4. AgentOS site – repo `agentos-potok3`, `site/app/`
- `business-offer.tsx` FAQ «Когда старт?» (course start `START_DATE` + mention of practicum streams).
- `business/landing.tsx` – note under the invoice payment («Набор идёт и на эфирах…»).
- `business-page.test.mjs` asserts those strings – update together.
- Deploy: DO `/var/www/agentos-space` (memory `agentos-site-moved-to-do-20261208`).

## 5. Also check
- Channel «AI-агенты с Даши» / «Записки AI-энтузиаста» pinned posts – the prince posts himself; give him the text.
- Email letters (Resend) of the practicum and the stream – search `agentos-main` for «декабр».
- Dashi Stats / CRM never hold user-facing dates.
