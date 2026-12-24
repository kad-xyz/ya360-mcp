# Privacy policy

**English** · [Русский](#политика-конфиденциальности)

Effective: 24 December 2026. Applies to ya360-mcp — the MCP server, the Claude plugin `ya360`, the Claude Desktop
extension and the `ya360-mcp` command-line tool. ya360-mcp is an unofficial open-source project, not affiliated with
or endorsed by Yandex LLC.

## Summary

- ya360-mcp runs **on your computer**. The developer runs no servers for it and receives **none** of your data or tokens.
- It connects **only to Yandex**, with your own account, and only when Claude calls one of its tools
  (the Telemost connection, if you set it up, then stays open between calls — [details](#telemost-sign-in-with-a-browser-cookie)).
- There is **no telemetry**: no analytics, usage statistics or crash reports.

## What it accesses

When you ask Claude to, ya360-mcp reads or changes data in your Yandex account:

- **Yandex Tracker** — issues, comments, links, attachments, time tracking, boards and sprints, users of your organization;
- **Yandex Mail** — folders, messages and attachments; drafts and sending;
- **Yandex Calendar** — calendars and events;
- **Yandex Wiki** — pages: reading, search, editing;
- **Yandex Telemost** (only if you provide a cookie) — chats, their members, messages and threads; sending messages.

What each tool may do is limited by permission groups (read-only by default). Tool results are passed to the Claude app
you use; there they are handled under [Anthropic's privacy policy](https://www.anthropic.com/legal/privacy).

## Where data is sent

Directly from your computer to Yandex, over TLS:

| Host | Purpose |
|---|---|
| `oauth.yandex.ru` | sign-in with Yandex ID and token exchange |
| `login.yandex.ru` | your login name and address after sign-in |
| `api.tracker.yandex.net` | Tracker API |
| `api.wiki.yandex.net` | Wiki API |
| `imap.yandex.ru:993`, `smtp.yandex.ru:465` | reading and sending mail |
| `caldav.yandex.ru` | Calendar (CalDAV) |
| `messenger.360.yandex.ru`, `push.yandex.ru` | Telemost chats — only if you provide a cookie |

Yandex processes these requests under its own terms and privacy policy. Nothing is sent anywhere else.

Sign-in uses the project's shared OAuth app "ya360-mcp" on oauth.yandex.ru. The token is issued to your computer only:
the app has no client secret, and the developer can't see or use your token.

## Telemost: sign-in with a browser cookie

Telemost chats are off until you set them up, and they work differently from the other services:

- **Sign-in is the cookie of your Yandex browser session.** It is not a token limited to certain scopes: whoever has it can
  act in your whole Yandex account. The server sends it only to the two Telemost hosts above, never logs it and never shows
  it — `yandex_status` says only whether it is set and where it comes from.
- **The API is unofficial.** It was reconstructed by observing the Telemost web client; Yandex may change or block it
  without notice.
- **Chat content is never written to disk.** The copy loaded by `telemost_sync` for search, and drafts awaiting your
  confirmation, live in the memory of the server process and disappear when it exits.
- The connection to `push.yandex.ru` opens on the first Telemost call and stays open while the server process
  runs. Between calls the server sends nothing over it. It is a subscription: Yandex sends service pings and notifications
  about chat activity over it, and the server ignores them and does not store them.
- Sending needs the `telemost.send` permission group and your consent to the exact text and destination of each message.
  By default (`elicitation` mode) the client application asks you in a form, and the server sends only after you tick the box.
  In `chat` mode the server relies on Claude to show you the draft and get your "yes", and can't verify that it did.

## What is stored on your computer

- **Settings** — `config.json` in the settings folder (Windows `%APPDATA%\ya360-mcp`, macOS
  `~/Library/Application Support/ya360-mcp`, Linux `~/.config/ya360-mcp`): login, organization ID, time zone,
  permissions. No passwords or tokens.
- **Secrets** — OAuth tokens and app passwords: in the Claude plugin/extension fields (Claude keeps them in secure
  storage), or in your OS store — Windows DPAPI (`secrets.json`, encrypted for your user account), macOS Keychain,
  Linux Secret Service.
- **Telemost cookie** — only where you put it yourself: the Claude plugin field (Claude keeps it in secure storage), the
  `YANDEX_TELEMOST_COOKIE` environment variable or a file. The server only reads it and never saves it anywhere.
- **Attachments** you ask to save — in the download folder (by default the `ya360-mcp` folder in the system temp
  directory).

While you sign in, a local web server listens on `127.0.0.1:51734` to receive the sign-in code, and stops afterwards.

## Retention and deletion

ya360-mcp keeps nothing beyond the files above. To remove everything:

1. run `ya360-mcp logout` (removes stored passwords and tokens) or clear the plugin/extension fields;
2. delete the settings folder and the download folder;
3. revoke access at [id.yandex.ru](https://id.yandex.ru/) → Security → Data access ("ya360-mcp");
4. if you used Telemost: delete the cookie file, if any, and sign out of that browser session in Yandex ID — deleting the
   cookie from your computer alone doesn't end the session.

## Children

ya360-mcp is a work tool and is not intended for people under 18.

## Changes and contact

Changes to this policy are published in this file; its history is in the repository.
Questions — [GitHub Issues](https://github.com/cyxar4uk/ya360-mcp/issues); security problems — privately, see
[SECURITY.md](SECURITY.md).

---

# Политика конфиденциальности

Действует с 24 декабря 2026 г. Относится к ya360-mcp — MCP-серверу, плагину Claude `ya360`, расширению Claude Desktop
и консольной программе `ya360-mcp`. Это неофициальный проект с открытым кодом, не связанный с ООО «Яндекс».

- ya360-mcp работает **на вашем компьютере**. У разработчика нет серверов для него, ваши данные и токены к нему
  **не попадают**.
- Соединения — **только с Яндексом** (адреса — в таблице выше), от вашего имени и только когда Claude вызывает инструмент
  (соединение с Телемостом, если он подключён, остаётся открытым и между вызовами — см. ниже).
- **Телеметрии нет**: ни аналитики, ни статистики, ни отчётов об ошибках.
- Что доступно: задачи, комментарии, вложения, учёт времени и спринты Трекера; письма и вложения Почты; события
  Календаря; страницы Вики; если задан cookie — чаты Телемоста, их участники и сообщения. Что можно делать — ограничено группами прав (по умолчанию только чтение). Результаты инструментов уходят
  в приложение Claude, где действует [политика Anthropic](https://www.anthropic.com/legal/privacy).
- Вход — через общее приложение «ya360-mcp» на oauth.yandex.ru; токен выдаётся только вашему компьютеру, секрета
  у приложения нет, разработчик ваш токен не видит.
- **Телемост — по cookie браузерной сессии**, и только если вы сами его задали. Это доступ ко всему аккаунту Яндекса,
  а не токен с ограниченными правами. Cookie уходит только на `messenger.360.yandex.ru` и `push.yandex.ru`, не пишется
  в логи и не показывается: `yandex_status` сообщает лишь, задан ли он и откуда взят. API веб-клиента неофициальный,
  восстановлен по наблюдению за веб-клиентом; Яндекс может изменить или закрыть его без предупреждения.
- **Переписка на диск не пишется:** копия, загруженная `telemost_sync` для поиска, и черновики, ждущие подтверждения, живут
  в памяти процесса до остановки сервера. Соединение с `push.yandex.ru` открывается при первом обращении к Телемосту
  и остаётся открытым, пока работает процесс сервера. Между вызовами сервер ничего по нему не отправляет. Это подписка:
  Яндекс присылает по нему служебные пинги и уведомления о событиях в чатах, а сервер их игнорирует и не сохраняет.
- **Отправка в Телемост** требует группы `telemost.send` и вашего согласия с точным текстом и адресатом каждого сообщения.
  По умолчанию (режим `elicitation`) вас спрашивает форма приложения-клиента, и сервер отправляет, только если вы поставили
  отметку. В режиме `chat` сервер полагается на то, что Claude покажет черновик и получит ваше «да», — проверить это он не может.
- Что хранится у вас: `config.json` в папке настроек (без паролей и токенов); токены и пароли — в полях плагина или
  расширения (их хранит Claude) либо в хранилище ОС; cookie Телемоста — только там, куда вы его вписали сами: в поле плагина,
  переменной `YANDEX_TELEMOST_COOKIE` или файле, сервер его лишь читает; сохранённые по вашей просьбе вложения — в папке загрузок.
  Во время входа на `127.0.0.1:51734` ненадолго запускается локальный сервер для кода входа.
- Как удалить всё: `ya360-mcp logout`, удалить папку настроек и папку загрузок, отозвать доступ в id.yandex.ru →
  Безопасность → Доступ к данным. Если подключали Телемост — удалить файл с cookie и выйти из этой браузерной сессии
  в Яндекс ID: само удаление cookie с компьютера сессию не завершает.
- Не предназначено для лиц младше 18 лет.
- Вопросы — [GitHub Issues](https://github.com/cyxar4uk/ya360-mcp/issues), уязвимости — [SECURITY.md](SECURITY.md).
