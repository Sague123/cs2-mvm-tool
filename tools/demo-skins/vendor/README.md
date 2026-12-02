# vendor

Копия крейтов `parser` и `csgoproto` из [LaihoE/demoparser](https://github.com/LaihoE/demoparser)
(лицензия MIT, `LICENSE-demoparser`).

## Изменения относительно оригинала

- Удалены `build.rs` обоих крейтов (они клонировали GameTracking-CS2 при сборке) и генератор
  `csgoproto/src/main.rs`, `csgoproto/src/parser.rs`. Используются уже сгенерированные
  `protobuf.rs` и `maps.rs`.
- Удалены тесты (`e2e_test.rs`, тестовая демка) и `src/bin`.
- Добавлен `parser/src/second_pass/skin_sites.rs` — запись позиций значений атрибутов предметов.
- Хуки записи (помечены комментарием `cs2-mvm-tool`):
  - `second_pass/parser_settings.rs` — поле `skin_recorder`;
  - `second_pass/entities.rs` — позиция бита до/после декодирования поля, сброс при создании сущности;
  - `second_pass/parser.rs` — смещение кадра, номер PacketEntities, разбор сущностей каждого full packet
    в режиме записи.

Когда `skin_recorder` = `None`, парсер работает как оригинал.
