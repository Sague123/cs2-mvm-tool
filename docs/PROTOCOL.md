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
| `hello` | `bridge`, `demoPath`, `demoPathResolved`, `gameDir`, `native` | после подключения и по запросу `hello`; `native` — ответ `version` нативного моста SourceMVM_adv или `null` (обычный HLAE) |
| `state` | `playing`, `paused`, `tick`, `time` | при изменении тика (не чаще ~30/с), паузы, и раз в секунду |
| `gameEvent` | `name`, `tick`, `data` | игровые события из списка ниже |
| `pong` | `t` | ответ на `ping` |
| `primed` | `ok`, `tick` | «догонка» (`seekPrimed`) завершена |
| `cameraKey` | `tick` (дробный), `view: {x, y, z, pitch, yaw, roll, fov}` | ключ камеры (кнопка в UI или `mvm_cam_key`) |
| `cameraState` | `enabled` | камеру переключили командой `mvm_cam_toggle` |
| `renderProgress` | `index`, `total`, `name`, `phase` (`seek`/`seeking`/`approach`/`recording`), `tick` | ход очереди рендера |
| `renderDone` | `ok`, `recorded`, `error` | очередь рендера завершена / остановлена |
| `nativeResult` | `reqId`, `call`, `result` | ответ на `native` |
| `view` | `user`, `out`: `{x, y, z, rX, rY, rZ, fov}` | ~10/с: вид игры до (`user`) и после (`out`) камеры и эффектов |
| `error` | `message` | ошибка разбора команды |

Пересылаемые события: `player_death`, `round_start`, `round_freeze_end`, `round_end`,
`round_officially_ended`, `bomb_planted`, `bomb_defused`, `bomb_exploded`, `begin_new_match`.

`player_death.data` дополняется полями `attacker_info`, `victim_info`, `assister_info`:
`{ userId, name, steamId (строка), team (2 = T, 3 = CT) }` или `null`.

## Сервер → UI

| type | Поля | Когда |
|---|---|---|
| `snapshot` | `hlaeConnected`, `hello`, `state`, `events`, `timeline`, `demoTool` | при подключении UI, загрузке таймлайна, `clearEvents` |
| `timelineLoading` | `path` (null — закончено с ошибкой) | идёт разбор файла демки |
| `skins` | `path`, `items` | ответ на `skinsList` |
| `kits` | `kits: [{id, name}]` | ответ на `kits` |
| `skinsPatched` | `output`, `values_changed`, `frames_changed`, `values_skipped` | ответ на `skinsPatch` |
| `error` | `message`, `context` | ошибка команды сервера |
| `hlae` | `connected` | игра подключилась / отключилась |
| `hello` | `hello`, `events` | новое `hello` от игры (при смене демки события сбрасываются) |

Сервер убирает дубли событий (ключ: `name + tick + data`) — при перемотке назад игра присылает их повторно.

`timeline.source`: `live` — события собираются из игры; `file` — разобраны из файла демки
(`demo-tool events`). В режиме `file` живые события из игры не сохраняются — в файле уже всё есть.
Таймлайн из файла строится автоматически по `hello.demoPathResolved`, если файл доступен серверу.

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
| `config` | `clearDeathmsgOnRoundStart` | настройки моста (очищать киллфид на `round_start`) |
| `camera` | `cmd: 'set'`, `keys`, `enabled`, `holdEnds`, `lookAt?` | ключи камеры; мост считает вид каждый кадр (`camera-eval.js`); `lookAt: {steamId, part: 'eyes'\|'body', offsetZ, smooth}` — наводить pitch/yaw на игрока |
| `camera` | `cmd: 'captureKey'` | прислать `cameraKey` для текущего вида |
| `camera` | `cmd: 'drawPath'`, `enabled`, `step` | нарисовать путь через основной `mirv_campath` (заменяет его ключи) |
| `render` | `cmd: 'start'`, `items: [{name, from, in, out, camera, fast, pov}]`, `settings: {recordName, fps, preset, wav}` | очередь рендера: для каждого — перемотка на `from` (×8, если `fast`), `spec_player "<pov>"` (если задан), `record take <name>` + `record start` на `in`, `record end` на `out` |
| `render` | `cmd: 'cancel'` | остановить очередь (`record end`, если идёт запись) |
| `effects` | `shake: {enabled, onGame, amp, freq, ampKeys, freqKeys}`, `speed: {enabled, keys}`, `dolly: {enabled}` | эффекты камеры: шейк (сумма синусов, фаза по частоте — `camera-eval.js`), `demo_timescale` по дорожке (не во время перемотки / догонки), долли-зум (FOV по расстоянию до цели look-at); `keys: [{t, v, interp}]` |
| `native` | `reqId`, `call`, `args` | вызов нативного моста движка: `mirv.mvmCall(call, JSON.stringify(args))` (сборка SourceMVM_adv, вызовы `version`, `list`, `cmd {line}`, `state {part}`), ответ `nativeResult` |
| `seekPrimed` | `fromTick`, `toTick`, `speed`, `pause` | «догонка»: `mirv_deathmsg clear`, перемотка на `fromTick`, проигрывание ×8 до `toTick`, затем скорость `speed` и пауза |

Выполняет сам сервер:

| type | Поля | Действие |
|---|---|---|
| `clearEvents` | — | очистить собранные события |
| `loadDemo` | `path` | разобрать файл демки (`demo-tool events`) |
| `skinsList` | `path` | скины демки (`demo-tool skins --json`) |
| `kits` | — | все paint kit (`demo-tool kits --json`) |
| `skinsPatch` | `path`, `rules`, `output?` | записать демку с новыми скинами (`demo-tool patch`) |
| `projectLoad` | `path` (демка) | ответ `project` {`path`, `file`, `data`} — проект `<демка>.mvm.json` |
| `projectSave` | `path`, `data` | сохранить проект рядом с демкой |

## Ключ камеры

`{ id, t, x, y, z, pitch, yaw, roll, fov, interp, tan }` — `t` в тиках (дробный), углы в градусах
(pitch = rX, yaw = rY, roll = rZ в HLAE), `interp` — как идти к следующему ключу (`bezier` | `linear` | `hold`),
`tan[канал] = { mode: 'auto' | 'flat' | 'linear' | 'user', in, out }` — наклоны в единицах за тик.
Время камеры — `mirv.getDemoTime() × 64` (плавное, с интерполяцией между тиками).

## Свободная камера

Панель шлёт обычные `exec`: `mirv_input camera` / `mirv_input end`, `mirv_input position x y z`,
`mirv_input angles pitch roll yaw`, `mirv_input fov f`, `mirv_input cfg <параметр> <значение>`
(`kForwardSpeed`…, `mForwardSpeed`…, `stepFactor`, `msens`, `kPitchPositiveSpeed`…, `kFovPositiveSpeed`…,
`rotLocalSpace`, `smooth enabled|halfTimeVec|halfTimeAng|halfTimeFov`). Текущий вид — из сообщений `view`.
