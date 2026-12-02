# Протокол сообщений

Все сообщения — JSON-объекты с полем `type`, текстовые WebSocket-фреймы.

Адреса сервера (`app/server.js`, по умолчанию `127.0.0.1:31337`):

| Путь | Кто подключается | Проверка |
|---|---|---|
| `/mirv?hlae=1` | `hlae/bridge.js` в игре | нет заголовка `Origin` (браузер не может притвориться игрой) |
| `/ui` | интерфейс | `Origin` = `http://127.0.0.1:PORT` или `http://localhost:PORT` |

Одновременно может быть одно подключение игры: новое заменяет старое.

## Игра → сервер → UI

| type | Поля | Когда |
|---|---|---|
| `hello` | `bridge`, `demoPath`, `demoPathResolved`, `gameDir` | после подключения и по запросу `hello` |
| `state` | `playing`, `paused`, `tick`, `time` | при изменении тика (не чаще ~30/с), паузы, и раз в секунду |
| `gameEvent` | `name`, `tick`, `data` | игровые события из списка ниже |
| `pong` | `t` | ответ на `ping` |
| `error` | `message` | ошибка разбора команды |

Пересылаемые события: `player_death`, `round_start`, `round_freeze_end`, `round_end`,
`round_officially_ended`, `bomb_planted`, `bomb_defused`, `bomb_exploded`, `begin_new_match`.

`player_death.data` дополняется полями `attacker_info`, `victim_info`, `assister_info`:
`{ userId, name, steamId (строка), team (2 = T, 3 = CT) }` или `null`.

## Сервер → UI

| type | Поля | Когда |
|---|---|---|
| `snapshot` | `hlaeConnected`, `hello`, `state`, `events` | при подключении UI и после `clearEvents` |
| `hlae` | `connected` | игра подключилась / отключилась |
| `hello` | `hello`, `events` | новое `hello` от игры (при смене демки события сбрасываются) |

Сервер убирает дубли событий (ключ: `name + tick + data`) — при перемотке назад игра присылает их повторно.

## UI → сервер → игра

| type | Поля | Действие в игре |
|---|---|---|
| `seek` | `tick` | `mirv_skip tick to <tick>` |
| `skip` | `ticks` (может быть < 0) | `mirv_skip tick <ticks>` |
| `pause` / `resume` / `togglePause` | — | `demo_pause` / `demo_resume` / `demo_togglepause` |
| `timescale` | `value` (0.01–16) | `demo_timescale <value>` |
| `exec` | `cmd` | любая консольная команда |
| `ping` | `t` | ответ `pong` |
| `hello` | — | повторно прислать `hello` |

Только для сервера: `clearEvents` — очистить собранные события.
