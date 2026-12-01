# holst-mcp

**Русская версия** | [English version](README.md)

> Форк [Niversdack/holst-mcp](https://github.com/Niversdack/holst-mcp).

MCP-сервер для работы с досками Holst.so через Claude Code или любого другого MCP-клиента.

У Holst нет публичного API, поэтому интеграция работает через живую браузерную сессию пользователя: MCP сам запускает persistent Chromium через Playwright, открывает веб-версию Holst, читает Bearer-токен из `localStorage` и выполняет операции в контексте страницы.

По умолчанию используется `https://app.holst.so`. Для внутреннего стенда можно задать `HOLST_BASE_URL=https://holst.domain.com`.

## Что умеет

### Чтение
| Тулза | Описание |
|---|---|
| `holst_whoami` | Проверка соединения и авторизации. Возвращает залогиненного пользователя. |
| `holst_list_boards` | Список всех досок и папок во всех workspace'ах. |
| `holst_get_board_content` | Полный Yjs-дамп доски: все объекты + все документы (по умолчанию вырезаются delete-audit store и осиротевшие документы). Режимы экономии: `positionsOnly` (~ −41% байт) и фильтр по `bbox` (см. ниже). |
| `holst_get_board_summary` | Структурированный markdown: стикеры сгруппированы по ближайшему shape-заголовку. |
| `holst_search_text` | Текстовый поиск по всем объектам доски. |
| `holst_measure_text` | Реальное измерение текста через canvas-рендерер приложения: ширина/высота/межстрочный интервал для многострочного текста до создания объектов (см. ниже). |
| `holst_screenshot` | Скриншот холста доски как MCP image content: вся доска или область `bbox` (см. ниже). |
| `holst_doctor` | Диагностика: config (env + политика), профиль Chromium (SingletonLock), контекст браузера / пул страниц, авторизация, нативный write-путь, достижимость `/gapi`; с `boardId` — ещё и готовность доски (yDoc share + число объектов). Возвращает `verdict` и `recommendation` с фиксом. |
| `holst_reference` | Справочник в markdown: палитра цветов, типы объектов, лимиты, тайминги, env-переменные, шрифты, workflow-подсказки. Не требует сессии. |

> **Note:** Создание досок не поддерживается через MCP. Создайте доску вручную в интерфейсе Holst, затем используйте `holst_list_boards` чтобы получить её ID.

> **Resources:** сервер раздаёт MCP-ресурс `holst://docs/usage` — «Holst usage manual» (`text/markdown`): нарративное руководство по модели подключения (persistent Chromium + Bearer-токен), read/write-инструментам, sync-семантике, слоям, скриншотам, удалению и env-переменным политики. Lookup-таблицы (палитра, лимиты, тайминги, шрифты) отдаёт тулза `holst_reference`.

### Создание объектов
| Тулза | Тип | Описание |
|---|---|---|
| `holst_add_objects` | любой | **Массовое создание** N объектов за один round-trip. ~10-20x быстрее, чем N отдельных вызовов. Рекомендуется для bulk-операций. |
| `holst_add_sticker` | sticker | Жёлтый стикер 192x192. Поддерживает стилизованные `runs` (см. ниже) |
| `holst_add_shape` | shape | Фигура с текстом: square, ellipse, roundedRectangle, basic-star и т.п. Поддерживает стилизованные `runs` и `borderRadius` (см. ниже) |
| `holst_add_simple_text` | simple-text | Простой текстовый лейбл без фона. Поддерживает стилизованные `runs` (см. ниже) |
| `holst_add_arrow` | arrow | Стрелка между точками или объектами. К фрейму привязывается автоматически только если оба конца в одном фрейме. Опциональный лейбл: `text` / `textPosition` / `textColor` / `fontSize` / `textRotated` / `labelSide` (см. ниже) |
| `holst_add_frame` | frame | Большой контейнер с подписью, садится под контент. Объекты с `parentId` = id фрейма принадлежат ему и двигаются вместе с ним |
| `holst_add_stamp` | stamp | Эмодзи / штамп 60x60 |

> **Bulk-создание:** для размещения 5+ объектов вызови `holst_add_objects` один раз
> вместо N отдельных `add_*`-тулз — это ~10-20x быстрее (один `evaluate`, один проход
> `setDocumentText`, один `flushNow`). Стрелки могут жить в той же партии: укажи конец
> стрелки ссылкой на другой элемент `{ "ref": <индекс> }` (или на существующий объект
> `{ "objectId": ... }`) — якоря автоматически встанут на границу объекта.

> **Фреймы:** `add_sticker`, `add_shape`, `add_simple_text`, `add_arrow`, `add_stamp`
> и каждый элемент `add_objects` принимают опциональный `parentId` — id существующего
> фрейма (или `{ "ref": <индекс> }` — ссылка на более ранний элемент той же партии).
> Объект попадёт во фрейм и будет двигаться вместе с ним при перетаскивании.
> Если `parentId` не указан, объект привязывается геометрически: к наименьшему фрейму,
> содержащему его центр (стрелки — только если оба конца в одном фрейме; сами фреймы
> никогда не привязываются). В `add_objects` фреймы из более ранних элементов партии
> уже считаются кандидатами.

> **Лейблы стрелок:** `add_arrow` принимает опциональный лейбл — `text` (`\n` = перенос
> строки, ≤500 символов), `textPosition` 0..1 вдоль стрелки (по умолчанию 0.5),
> `textColor` (имя цвета палитры, напр. `gray10`), `fontSize`, `textRotated`, `labelSide`
> (`on` — на линии, по умолчанию; `left` / `right` — сбоку относительно направления
> стрелки start→end; требует `text`; если подпись встала зеркально для вашего направления
> стрелки — возьмите противоположное значение). Elbow-стрелки
> дополнительно принимают `elbowMidwayControls`: массив из ≤100 точек `{ x, y }`, где ровно
> одна координата не-null, с учётом corridor-ограничений elbow. Лейблы работают и в
> bulk-payload `add_objects`: положи `text` (плюс `textPosition` / `textColor` / `fontSize` /
> `textRotated` / `labelSide`) в `extraFields` элемента-стрелки — применяется пост-патчем,
> элемент ответа содержит `label: { text, position }`. (`runs` в bulk недоступны.)

> **Стилизованные runs:** `add_sticker`, `add_shape`, `add_simple_text` и `update_text`
> принимают опциональный массив `runs` — `[{ "text": "...", "color": "#RRGGBB", "bold": true,
> "italic": true, "underline": true, "strikethrough": true }]` (все атрибуты кроме `text`
> опциональны) — стилизованные фрагменты пишутся напрямую в Slate-документ, поэтому цвета
> выживают (в отличие от HTML-пути). `runs` взаимоисключаем с `text`. `add_shape` также
> принимает `borderRadius` (0..min(width, height)/2, клампится; максимум даёт капсулу).

### Редактирование
| Тулза | Описание |
|---|---|
| `holst_update_text` | Перезаписать текст в стикере / shape / simple-text. Поддерживает стилизованные `runs` (см. выше) |
| `holst_move_object` | Переместить объект. Перемещение фрейма также сдвигает вложенные в него объекты (на тот же вектор). При перемещении обычного объекта работает авто-перепривязка: попадание во фрейм привязывает объект к наименьшему содержащему фрейму, выход за границы родителя отвязывает (`reparented: { from, to }` в ответе, когда привязка изменилась) |
| `holst_resize_object` | Изменить размер для shape/sticker |
| `holst_set_color` | Установить fillColor / strokeColor |
| `holst_set_z_order` | Управление слоями: `front`/`back` среди соседей или абсолютный `zIndex` (см. ниже) |
| `holst_delete_object` | Удалить объект |
| `holst_delete_objects` | Массовое удаление: до 200 id за вызов, отчёт по каждому id (см. ниже) |
| `holst_flush_board` | Дождаться синхронизации pending-записей с сервером (см. ниже) |

> **`holst_set_z_order`:** передай ровно одно из двух: `placement` (`front` | `back`) или
> абсолютный `zIndex` (−10 000 000..10 000 000). `front`/`back` относительны соседей
> (siblings) того же родителя — дети фрейма сравниваются только внутри своего фрейма.
> Возвращает `previousZIndex` / `zIndex`.

> **Границы координат:** все геометрические входы write-тулз — `x`/`y` объектов
> (`add_sticker`, `add_shape`, `add_simple_text`, `add_frame`, `add_stamp`,
> `add_objects`, `move_object`), свободные точки концов стрелок и значения коридоров
> `elbowMidwayControls` (`add_arrow`, стрелки внутри `add_objects`) — должны быть
> конечными числами в диапазоне −10 000 000..10 000 000 (включительно); переданный
> `relativePoint` должен быть в 0..1. Валидация Node-side и fail-fast: отклонённый
> вызов вообще не открывает сессию доски. `resize_object` width/height остаются
> без границ.

> **`holst_delete_objects`:** до 200 id за вызов, обрабатываются порциями по 10 за
> round-trip. В ответе отчёт по каждому id: `deleted` | `alreadyGone` | `failed`.
> **Стрелки не удаляются каскадом:** если объект-конец стрелки умирает через эту тулзу,
> стрелка остаётся на доске — передай её id тем же вызовом.

> **Нативная запись и пул страниц:** `add_sticker`, `add_shape`, `add_simple_text`,
> `add_frame`, `add_stamp` создают объекты через собственный `objectsService`
> приложения, а патчи `resize_object` / `set_color` / `set_z_order` идут сначала
> нативно с direct-Y fallback — записанные поля попадают в модель приложения
> (`ds.getState`), поэтому модель canvas обновляется и перерисовывается. Страницы
> досок пулятся по доске (`HOLST_POOL_SIZE`, `HOLST_POOL_TTL_MS`) — возврат на
> недавно открытую доску почти мгновенный.

Write-тулзы отправляют мутации сразу, но **не ждут подтверждения синхронизации**. Пять из них —
`add_sticker`, `add_shape`, `add_simple_text`, `update_text`, `add_objects` — вызывают `flushNow()`
(flush throttled updates + force WS sync, без poll) перед возвратом: их мутации уходят в сторону
сервера, но sync не подтверждён. Остальные девять (`add_arrow`, `add_frame`, `add_stamp`,
`move_object`, `resize_object`, `set_color`, `set_z_order`, `delete_object`, `delete_objects`)
возвращаются без какого-либо flush — throttled-обновления лежат локально, пока их что-то не
вытолкнет. Ни один write-инструмент не ждёт подтверждения от сервера; для этих девяти вызов
`holst_flush_board` после серии вызовов **обязателен**, иначе throttled-обновления могут не уйти
на сервер вовсе.

После серии write-вызовов клиент должен вызвать `holst_flush_board` один раз, чтобы гарантировать,
что изменения дошли до сервера перед чтением (`get_board_content`, `get_board_summary`,
`search_text`) или завершением сессии.

Yjs в фоне мерджит concurrent-редактирование на других подключённых клиентах.

## Требования

- macOS / Linux / Windows
- Node.js >= 20
- Playwright Chromium: `npx playwright install chromium`
- Пользователь должен один раз залогиниться в открывшемся Chromium-профиле

## Установка

```bash
cd ~/Developer/holst-mcp
npm install
npx playwright install chromium
chmod +x bin/open-holst-browser.sh
```

Зарегистрировать в MCP-клиенте:

```json
{
  "mcpServers": {
    "holst": {
      "command": "node",
      "args": ["/Users/user/Developer/holst-mcp/src/server.js"],
      "env": {
        "HOLST_BASE_URL": "https://holst.сustom.com",
        "HOLST_BROWSER_USER_DATA_DIR": "/Users/user/.holst-mcp/chromium-profile"
      }
    }
  }
}
```

## Настройки

| Переменная | По умолчанию | Описание |
|---|---|---|
| `HOLST_BASE_URL` | `https://app.holst.so` | Базовый URL веб-приложения Holst. |
| `HOLST_BROWSER_USER_DATA_DIR` | `/tmp/holst-mcp-browser-profile` | Persistent-профиль Chromium, где сохраняются cookies/localStorage/SSO. |
| `HOLST_BROWSER_TIMEOUT_MS` | `180000` | Таймаут ожидания логина и загрузки доски. |
| `HOLST_BROWSER_EXECUTABLE_PATH` | не задан | Опциональный путь к Chrome/Chromium/Yandex Browser. |
| `HOLST_BROWSER_USER_AGENT` | берётся из bundled Chromium | Переопределить User-Agent браузера. По умолчанию каждый запуск (видимое окно логина и headless-работа) представляет одинаковый Chrome-UA, чтобы сервер продолжал узнавать устройство, на котором логинились. |
| `HOLST_LOG_FILE` | `~/.holst-mcp/server.log` | Файл журнала сервера в дополнение к stderr. `off`/`0`/`false`/`no` отключает файл. |
| `HOLST_POOL_SIZE` | `2` | Страницы досок пулятся по доске в одном контексте браузера (LRU, idle TTL). |
| `HOLST_POOL_TTL_MS` | `120000` | Idle-TTL страницы доски в пуле до выселения. |
| `HOLST_GAPI_CACHE_TTL_MS` | `60000` | TTL Node-кэша для GET-чтений `/gapi/*` (`whoami`, `list_boards`). |
| `HOLST_READ_ONLY` | не задан | `1`/`true` отключает все write-инструменты — сервер становится read-only. |
| `HOLST_RW_BOARD_IDS` | не задан | Разрешённый к записи список досок (UUID через запятую); если задан, запись на другие доски запрещена. |
| `HOLST_RO_BOARD_IDS` | не задан | Список read-only досок (UUID через запятую); без RW задают всю область записи. |
| `HOLST_MAX_DUMP_BYTES` | `2000000` | Максимальный размер JSON-ответа `holst_get_board_content` в байтах, сверх — отказ. |

Семантика политики: fail-closed, RO побеждает. `HOLST_READ_ONLY` запрещает запись глобально; доска из `HOLST_RO_BOARD_IDS` запрещена, даже если есть и в `HOLST_RW_BOARD_IDS`; если задан только RO-список, запись вне него тоже запрещена. Запреты и мусор в переменных — громкие ошибки инструмента, без тихих фолбэков.

Профиль браузера лучше хранить вне репозитория, с доступом только для текущего пользователя.

## Логин и диагностика

Первый вызов любой тулзы откроет видимое окно Chromium. В нём нужно пройти обычный логин/SSO в Holst. После этого сессия сохраняется в `HOLST_BROWSER_USER_DATA_DIR`, и последующие вызовы переиспользуют её.

Для ручного открытия того же профиля:

```bash
HOLST_BROWSER_USER_DATA_DIR=/Users/user/.holst-mcp/chromium-profile \
bin/open-holst-browser.sh
```

## Как это работает технически

### Архитектура

```text
Claude Code
    | (stdio)
    v
holst-mcp server (Node.js)
    | (Playwright)
    v
Persistent Chromium profile
    | (HTTPS + WSS, авторизованная сессия)
    v
Holst web app / gapi / Yjs sync
```

MCP-сервер работает через сессию реального пользователя: токен, права и workspace'ы ровно такие же, как в открытом веб-интерфейсе.

### Чтение доски

1. MCP запускает Chromium с `launchPersistentContext`.
2. Открывает `${HOLST_BASE_URL}/board/{boardId}`.
3. Ждёт `window.ds.yPersistence.yDoc.share`.
4. Выполняет в контексте страницы:
   ```js
   window.ds.yPersistence.yDoc.toJSON()
   ```

### Запись на доску

Holst использует Yjs CRDT (`window.Yjs` экспортирован глобально). Модель данных:

- `yDoc.getMap('objects')` — Y.Map, ключ = UUID объекта, значение = Y.Map с полями `type`, `position`, `documentId`, `width`, `height` и т.п.
- `yDoc.getMap('documents')` — Y.Map, ключ = documentId, значение = Y.Text.

Чтобы добавить стикер:

```js
const yObjects = yDoc.getMap('objects');
const yDocs = yDoc.getMap('documents');

const stickerMap = new Yjs.Map();
stickerMap.set('type', 'sticker');
stickerMap.set('documentId', newDocId);
stickerMap.set('position', { x, y });

const yText = new Yjs.Text();
yText.insert(0, 'текст стикера');

yDoc.transact(() => {
  yDocs.set(newDocId, yText);
  yObjects.set(newId, stickerMap);
});
```

Yjs автоматически синкает изменения через WebSocket-провайдер Holst и мерджит concurrent-редактирование.

#### Sync-семантика (Option B)

Write-тулзы не ждут подтверждения синхронизации — это даёт ~8× ускорение на bulk-записях
(27 объектов → ~4s вместо 30–40s). Внутри `src/holst.js` синхронизация разрезана на две функции:

- `flushNow(session)` — flush throttled updates + `forceSync()`, без poll. Вызывается write-тулзами
  `add_sticker`, `add_shape`, `add_simple_text`, `update_text`, `add_objects` перед возвратом — без
  ожидания ack от сервера. Остальные write-тулзы (`add_arrow`, `add_frame`, `add_stamp`, `move_object`,
  `resize_object`, `set_color`, `set_z_order`, `delete_object`, `delete_objects`)
  не вызывают `flushNow` — для них flush выполняется только при явном вызове `holst_flush_board`.
- `awaitSynced(session)` — poll `hasUnsyncedChanges$` пока не `false` (или 5s timeout).
- `flushBoard(boardId)` — экспортируемая обёртка: `getBoardSession` → `flushNow` → `awaitSynced` → release.
  Это то, что вызывает MCP-тулза `holst_flush_board`.
- `waitForYjsSync(session)` — back-compat обёртка (`flushNow` + `awaitSynced`), оставлена для внутренних
  вызывающих, которым нужно старое поведение "записал и дождался".

**Контракт для MCP-клиента:** после серии write-вызовов вызови `holst_flush_board` один раз перед
чтением (`holst_get_board_content` и т.п.) или завершением работы. Без этого чтение может вернуть
нелокальные данные (локальный Yjs уже имеет изменения, но сервер ещё не подтвердил sync).
`holst_flush_board` безопасно вызывать, даже если нет pending-изменений — вернётся быстро с
`{ ok: true, synced: true, boardId }`.

### Авторизация

Holst использует Bearer-токен в `Authorization` header. Токен лежит в `localStorage['social-auth-store'].token`. MCP не хранит пароль и не принимает токен через env: он выполняет запросы `/gapi/*` внутри страницы, где localStorage уже доступен.

Сессия переживает перезапуски сервера (cookies + localStorage в persistent-профиле). Сервер проверяет сессию по-настоящему при каждом запуске браузера: найденный токен сверяется с `/gapi/csrf_token` (`isAnonymous`), так что отклонённый сервером токен больше не считается логином. Holst привязывает логин к устройству, вычисленному из User-Agent, поэтому каждый запуск — и видимое окно логина, и headless-работа — представляет одинаковый Chrome-UA, собранный из bundled Chromium (`HOLST_BROWSER_USER_AGENT` переопределяет); иначе headless Chromium отправлял бы `HeadlessChrome/…`, и сервер отклонял сессию через ~24 часа.

Если тулза получает серверный 401, сервер пишет в журнал `[auth] server rejected the session` (см. `HOLST_LOG_FILE`), уничтожает контекст браузера, чистит кэши и повторяет вызов ровно один раз — свежий launch-проб обнаружит анонимную сессию и автоматически снова откроет окно логина. Если повтор тоже падает, ошибка возвращается клиенту как обычно.

## Тулзы — детали

### `holst_get_board_content`
```json
{ "boardId": "12345678-1234-1234-1234-123456789abc" }
```

Возвращает:

```json
{
  "meta": { "id": "...", "name": "Пример доски", "workspace_id": "..." },
  "content": {
    "documents": { "aaaaaaaa-...": "ЦЕННОСТИ" },
    "objects": { "bbbbbbbb-...": { "type": "shape", "position": {} } }
  }
}
```

По умолчанию дамп подрезается: удаляется `delete-events-metaStore`
(delete-audit store) и осиротевшие документы (на которые не ссылается ни один
объект). `includeDeleteEvents: true` возвращает полный сырой дамп.

Режимы экономии токенов (все комбинируются):

- `positionsOnly: true` — объекты в форме `{ id, type, position, width,
  height, parentId, zIndex }`, `documents` пуст (~ −41% байт на реальной
  доске). Стрелки получают bounding box своих концов (их `position` — ловушка
  `{0,0}`), так что каждый объект остаётся локализуемым прямоугольной
  математикой.
- `bbox {x1, y1, x2, y2}` — оставить только объекты, пересекающие область;
  стрелки матчатся, если хотя бы один конец внутри; дети фрейма автоматически
  не добавляются — расширьте bbox. Осиротевшие документы перевырезаются после
  фильтра.
- `includeDeleteEvents: true` — отключить подрезки по умолчанию (полный
  сырой дамп).

```json
{ "boardId": "...", "positionsOnly": true, "bbox": { "x1": 0, "y1": 0, "x2": 1200, "y2": 800 } }
```

### `holst_measure_text`
```json
{
  "boardId": "...",
  "text": "первая строка\nвторая строка",
  "fontSize": 24,
  "fontFamily": "Inter",
  "bold": false,
  "italic": false,
  "letterSpacing": 0
}
```

Измеряет текст реальным canvas-рендерером приложения ДО создания объектов — используй,
чтобы подбирать размеры стикеров / shape / simple-text вместо угадывания. Обязательны
только `boardId`, `text` и `fontSize`. `fontFamily` сравнивается без учёта регистра и
разделителей (напр. `Inter`); неизвестный шрифт падает с ошибкой, в которой перечислены
доступные. `letterSpacing` — в px.

Возвращает:

```json
{
  "widthPx": 240,
  "heightPx": 68,
  "lineHeightPx": 34,
  "lineWidths": [180, 240]
}
```

Работает на read-only досках. Шрифты, заданные в живом приложении: `VideoJS`, `Inter`,
`NotoSerif`, `OpenSans`, `Roboto`, `SourceCodePro`, `NotoEmoji`, `EmojiMart` — `Inter`
безопасный дефолт.

### `holst_screenshot`
```json
{
  "boardId": "...",
  "bbox": { "x1": 0, "y1": 0, "x2": 1200, "y2": 800 },
  "format": "jpeg",
  "quality": 85,
  "fresh": true
}
```

Делает скриншот холста доски и возвращает его как MCP image content. `bbox`
`{x1, y1, x2, y2}` опционален — без него снимается вся доска; область вписывается в кадр
(камера автоматически возвращается после снимка, флаг `restored` в meta ответа).
`format` — `jpeg` | `png` (по умолчанию `jpeg`), `quality` 1..100 (по умолчанию 85).
Работает даже на пустых досках.

Передай `fresh: true`, чтобы принудительно перезагрузить доску с сервера перед снимком —
нужно после `move_object` / `resize_object` / `set_z_order`, потому что canvas не
перерисовывает direct-записи. Для клиентов без поддержки изображений `withBase64: true`
вернёт text-only ответ с base64.

### `holst_add_sticker`
```json
{
  "boardId": "...",
  "text": "новый стикер",
  "x": 100,
  "y": 200,
  "width": 192,
  "height": 192,
  "parentId": "<id фрейма, опционально>"
}
```

Возвращает `{ ok: true, id, documentId, parentId }`.

Опциональный `parentId` — id существующего фрейма: стикер попадёт в этот фрейм
и будет двигаться вместе с ним при перетаскивании. Если не указан — стикер
автоматически привяжется к наименьшему фрейму, содержащему его центр
(вне фреймов останется верхнеуровневым); в ответе возвращается фактический
`parentId`.

### `holst_add_objects`
Массовое создание объектов за один round-trip. ~10-20x быстрее, чем N отдельных
`add_*`-вызовов: один `evaluate` создаёт все объекты, один проход `setDocumentText`
расставляет тексты, один `flushNow` отправляет мутации.

```json
{
  "boardId": "...",
  "items": [
    { "type": "simple-text", "x": 10000, "y": 8900, "text": "Agile Sprint Board" },
    { "type": "frame", "x": 9900, "y": 9000, "width": 2400, "height": 1600,
      "extraFields": { "labelText": "Sprint Board", "fillColor": { "color": "white3" } } },
    { "type": "shape", "x": 10000, "y": 9100, "width": 360, "height": 56,
      "text": "📋 BACKLOG",
      "extraFields": { "shapeType": "roundedRectangle", "fillColor": { "color": "gray6" },
                       "strokeColor": { "color": "gray12" }, "strokeWidth": 2, "fixedSize": true } },
    { "type": "sticker", "x": 10500, "y": 9200, "text": "задача 1" }
  ]
}
```

Каждый элемент `items`:
- `type` (обяз.) — `sticker` | `shape` | `simple-text` | `arrow` | `frame` | `stamp`
- `x`, `y` (обяз.) — абсолютные координаты на холсте
- `width`, `height` (опц., по умолч. 192) — размер
- `text` (опц.) — текст для text-bearing объектов (sticker/shape/simple-text)
- `parentId` (опц.) — родительский фрейм: id фрейма (строка) или `{ "ref": <индекс в items> }` —
  ссылка на более ранний элемент той же партии (напр. созданный выше фрейм). Объект
  принадлежит фрейму и двигается вместе с ним. Если не указан — авто-привязка к наименьшему
  фрейму, содержащему центр объекта: кандидаты — фреймы доски плюс фреймы из более ранних
  элементов партии; сами фреймы никогда не привязываются; стрелки — только если оба конца
  в одном фрейме. Созданные элементы возвращают фактический `parentId` в ответе.
- `extraFields` (опц.) — тип-специфичные поля: `shapeType`, `fillColor`, `strokeColor`,
  `strokeWidth`, `fixedSize` для shape; `labelText`, `fillColor` для frame; `arrowType`,
  `start`, `end` для arrow и т.п.
  - `shapeType` — enum `HolstShapeKind` клиента Holst: `square`, `roundedRectangle`,
    `ellipse`, `triangle`, `diamond`, `basic-speech-bubble`, `basic-star`, `basic-cross`,
    `basic-cloud`, `basic-hexagon`, `flowchart-*`, `bpmn-*`, … Legacy-имена
    (`round-rect`, `circle`, `rhombus`, `rect`) авто-маппятся. Неизвестные kind'ы
    записываются, но рисуются квадратом-фолбэком — в `warnings` будет запись.
  - `fixedSize` ОБЯЗАТЕЛЕН по схеме валидации клиента при загрузке доски — shape без него
    молча выбрасывается из render-модели при перезагрузке страницы. `add_objects`
    подставляет `true` автоматически и всегда назначает `documentId` (для shape И
    simple-text, даже без текста), поэтому объекты, созданные этим инструментом,
    переживают перезагрузку.
  - цвета нормализуются к формату приложения `{ color, opacity }` (`opacity: 1`
    добавляется при отсутствии; принимается и строковая форма `"blue6"`;
    `{ color: null, opacity: 1 }` — прозрачный, как пишет само приложение).
  - явный `borderRadius` действует только на `square` (капсула, max `min(w,h)/2`) —
    клиент ИГНОРИРУЕТ радиусы у `roundedRectangle`, поэтому элемент с
    `shapeType: "roundedRectangle"` + `borderRadius` нормализуется к `square`
    (в `warnings` будет запись) — как делает сам клиент при создании.
- Сложные типы Holst (`table`, `table-cell`, `image`, `link`, `drawing`, `group`)
  ОТКЛОНЯЮТСЯ с понятной ошибкой: живой клиент хранит ячейки таблицы внутри объекта
  таблицы, что расходится с его import-путём — вслепую писать таблицы небезопасно.
  Создавайте таблицы через UI Holst.

Возвращает:

```json
{
  "ok": true,
  "count": 4,
  "created": [
    { "index": 0, "id": "<uuid>", "docId": null, "text": null },
    { "index": 1, "id": "<uuid>", "docId": null, "text": null },
    { "index": 2, "id": "<uuid>", "docId": "<uuid>", "text": "📋 BACKLOG" },
    { "index": 3, "id": "<uuid>", "docId": "<uuid>", "text": "задача 1" }
  ]
}
```

**Стрелки со ссылками на объекты:** конец стрелки автоматически встанет на границу объекта —
передай только `objectId`, и якорь окажется на середине стороны, обращённой ко второму концу
(в точности как при рисовании вручную в UI). Линий из центра в центр не бывает: центр
используется только при явном `relativePoint: { "x": 0.5, "y": 0.5 }`. Для стрелок `x`/`y`
не обязательны — `position` остаётся `{0,0}`, геометрия живёт в концах.

В `add_objects` конец стрелки может ссылаться на объект из этой же партии через
`{ "ref": <индекс в items> }` — второй вызов не нужен:

```json
{
  "boardId": "...",
  "items": [
    { "type": "shape", "x": 0, "y": 0, "text": "A" },
    { "type": "shape", "x": 400, "y": 0, "text": "B" },
    { "type": "arrow", "extraFields": { "start": { "ref": 0 }, "end": { "ref": 1 } } }
  ]
}
```

Для ссылки на уже существующий объект используй `{ "objectId": "<id из get_board_content>" }`.
Явный якорь: `{ "objectId": "...", "relativePoint": { "x": 1, "y": 0.5 } }` — середина правой
стороны (`{0,0}` — левый-верхний угол, `{1,1}` — правый-нижний; `{0.5,0.5}` — явно центр).
Концы можно свободно смешивать (прикреплённый + свободный `{x,y}`). Несуществующий `objectId`
не ошибка: якорь упадёт в центр с предупреждением в ответе (`warnings`). То же самое
относится к `holst_add_arrow`.

**Sync-семантика:** мутации отправляются через `flushNow`, но НЕ ждут подтверждения
синхронизации. После серии `add_objects`-вызовов вызови `holst_flush_board` один раз
перед чтением доски. Для очень больших батчей (сотни объектов) разбивай на порции
по ~50 элементов, чтобы не раздувать payload evaluate.

### `holst_update_text`
```json
{ "boardId": "...", "objectId": "...", "text": "новый текст" }
```

Меняет текст в существующем объекте через `singleDocumentStore.createFromString()` (создаёт новый
Y.Text из строки и заменяет старый документ), не пересоздаёт сам объект.

### `holst_flush_board`
```json
{ "boardId": "..." }
```

Дожидается синхронизации всех pending-записей с сервером. Возвращает:

```json
{ "ok": true, "synced": true, "boardId": "..." }
```

`synced: false` означает, что 5-секундный таймаут истёк до подтверждения синхронизации. Вызывай
после серии write-тулз (`add_sticker`, `add_shape`, `update_text` и т.п.) перед чтением доски
или завершением сессии. Безопасно вызывать без pending-изменений.

## Подводные камни

- **Write-тулзы не ждут sync (с Option B).** `add_sticker`, `add_shape`, `add_simple_text`, `update_text`, `add_objects` возвращаются после `flushNow` (мутации отправлены, без подтверждения). Остальные девять (`add_arrow`, `add_frame`, `add_stamp`, `move_object`, `resize_object`, `set_color`, `set_z_order`, `delete_object`, `delete_objects`) не вызывают даже `flushNow` — throttled-обновления уйдут только при явном `holst_flush_board`. Ни один write-инструмент не ждёт подтверждения от сервера. После серии write-вызовов вызови `holst_flush_board` один раз перед чтением или завершением. Чтение сразу после write без flush может вернуть stale-данные (если был `reloadFromServer`).
- **Схема Holst может измениться.** Если изменятся share-ключи (`documents`, `objects`), Yjs-типы или window-глобалы (`window.ds`, `window.Yjs`), нужно править `src/holst.js`.
- **Bearer-токен ротируется при логауте.** Если пользователь разлогинился, MCP откроет Chromium и попросит снова войти.
- **Один профиль Chromium нельзя открыть параллельно.** MCP сериализует доступ к `HOLST_BROWSER_USER_DATA_DIR`, чтобы не ловить `SingletonLock`.
- **Concurrent-редактирование не блокируется.** Yjs мерджит изменения, но если объект только что удалён человеком и MCP пытается его обновить, будет ошибка `object not found`.

## Troubleshooting

| Симптом | Причина | Что делать |
|---|---|---|
| `Playwright is not installed` | Не установлены npm-зависимости | `npm install` |
| `Chromium is not installed for Playwright` | Не скачан браузер Playwright | `npx playwright install chromium` |
| `no token in localStorage` | Пользователь не залогинен | Войти в открывшемся Chromium и повторить тулзу |
| `Holst API 401` | Сессия протухла или сервер отклонил устройство | Сервер сам повторяет вызов один раз и снова открывает окно логина; если не помогло — открыть профиль и войти заново |
| `session rejected by server` (в журнале) | `/gapi/csrf_token` считает сессию анонимной | То же, что выше — один логин в открывшемся окне чинит |
| Куда пишутся события сервера | stderr сам по себе не сохраняется | `HOLST_LOG_FILE` (по умолчанию `~/.holst-mcp/server.log`; отключается `off`) — запуски, окно логина, отклонения сессии |
| `did not expose window.ds.yPersistence.yDoc.share` | Доска не загрузилась, нет доступа или неверный URL | Проверить `HOLST_BASE_URL`, доступ к доске и повторить |
| `JS exception: TypeError: e.toJSON is not a function` | Записали plain object вместо Y.Map | Проверить совместимость схемы в `src/holst.js` |

## Разработка

Smoke-тест локально:

```bash
cd ~/Developer/holst-mcp
HOLST_BROWSER_USER_DATA_DIR=/Users/user/.holst-mcp/chromium-profile \
node -e "import('./src/holst.js').then(m => m.whoAmI()).then(console.log)"
```

Структура:

```text
src/
├── config.js       # env-конфиг Holst URL и Chromium profile
├── cdp.js          # Playwright browser adapter с прежней import boundary
├── server.js       # MCP-сервер (stdio)
└── holst.js        # Holst-специфика (yDoc, gapi, тулзы)
bin/
└── open-holst-browser.sh  # Открывает persistent Chromium profile
```

## Агентский skill

В [`skills/holst-mcp/`](skills/holst-mcp/) лежит готовый
[opencode](https://opencode.ai)-skill — он учит кодинг-агентов правильно
работать с этим сервером (дисциплина flush, bulk-записи, стрелки в одной партии через
`{ref}`-концы, диагностика ошибок).

Установка:

```bash
cp -r skills/holst-mcp ~/.config/opencode/skills/
```

## Благодарности

- Основано на [Niversdack/holst-mcp](https://github.com/Niversdack/holst-mcp) — проект начинался как его форк.
- Часть идей взята из другого форка — [Erliz/holst-mcp](https://github.com/Erliz/holst-mcp).

## Лицензия

MIT.
