// Holst MCP reference material (RU): lookup tables for holst_reference and the
// narrative usage manual served as the holst://docs/usage MCP resource.
// Pure module — no browser session, no network, safe to call any time.

// Palette names actually used in this codebase (server.js schema defaults,
// holst.js write-path defaults, tests). Not a canonical dictionary — the full
// vocabulary lives in the Holst app.
const PALETTE_NAMES = [
  'white3',
  'white6',
  'gray6',
  'gray10',
  'gray12',
  'blue6',
  'green6',
  'red6',
  'yellow6',
  'orange8',
];

const OBJECT_TYPES = [
  {
    type: 'sticker',
    tools: 'holst_add_sticker, holst_add_objects',
    note: '192×192 по умолчанию, текст в отдельном документе; поддерживает runs',
  },
  {
    type: 'shape',
    tools: 'holst_add_shape, holst_add_objects',
    note: 'shapeType — enum HolstShapeKind клиента: базовые square, roundedRectangle, ellipse, triangle, diamond, basic-speech-bubble, rightParallelogram, leftParallelogram, basic-star, basic-arrow-right/left/left-right, basic-pentagon, basic-hexagon, basic-octagon, basic-trapezoid, invertedTriangle, basic-cross, basic-cloud + 25 flowchart-* + 18 bpmn-* (процесс, шлюзы, события и т.п.). Legacy-имена round-rect/circle/rhombus/rect авто-маппятся; неизвестный kind рисуется квадратом (warning). fixedSize обязателен для рендера (подставляется автоматически). Явный borderRadius действует только на square (на roundedRectangle клиент его игнорирует — авто-нормализация к square). Прозрачный цвет — {color:null, opacity:1}',
  },
  {
    type: 'simple-text',
    tools: 'holst_add_simple_text, holst_add_objects',
    note: 'лейбл без фона, размер по содержимому; без явных width/height — якорь по центру',
  },
  {
    type: 'arrow',
    tools: 'holst_add_arrow, holst_add_objects',
    note: 'elbow / straight / curved; якоря автоматически на границе объектов; подпись до 500 символов',
  },
  {
    type: 'frame',
    tools: 'holst_add_frame, holst_add_objects',
    note: 'контейнер 800×600 по умолчанию, садится ПОД контент; labelText лежит в самом объекте',
  },
  {
    type: 'stamp',
    tools: 'holst_add_stamp, holst_add_objects',
    note: '60×60, эмодзи/короткий текст (data.text), без отдельного документа',
  },
];

// Full env table (src/config.js + src/policy.js), shared by reference and usage doc.
const ENV_ROWS = [
  ['HOLST_BASE_URL', 'https://app.holst.so', 'Базовый URL веб-приложения Holst (http/https).'],
  [
    'HOLST_BROWSER_USER_DATA_DIR',
    '<tmpdir>/holst-mcp-browser-profile',
    'Persistent-профиль Chromium: cookies/localStorage/SSO сохраняются между вызовами.',
  ],
  ['HOLST_BROWSER_TIMEOUT_MS', '180000', 'Таймаут загрузки страницы/доски и переходов.'],
  [
    'HOLST_BROWSER_LOGIN_WAIT_MS',
    '150000',
    'Сколько ждать логина в видимом окне (login dance).',
  ],
  [
    'HOLST_BROWSER_EXECUTABLE_PATH',
    'не задан',
    'Опциональный путь к Chrome/Chromium вместо браузера Playwright.',
  ],
  [
    'HOLST_BROWSER_HEADLESS',
    'true',
    'Фоновый режим; false/0 оставляет окно видимым на всю сессию (отладка).',
  ],
  [
    'HOLST_BROWSER_USER_AGENT',
    'не задан (UA bundled Chromium)',
    'Переопределить User-Agent браузера. По умолчанию headed и headless запуски представляют одинаковый Chrome-UA (сессия Holst привязана к устройству из UA).',
  ],
  [
    'HOLST_LOG_FILE',
    '~/.holst-mcp/server.log',
    'Файл журнала сервера в дополнение к stderr; off/0/false/no отключает запись в файл.',
  ],
  [
    'HOLST_POOL_SIZE',
    '2',
    'Сколько страниц досок пулится в одном контексте браузера (LRU).',
  ],
  [
    'HOLST_POOL_TTL_MS',
    '120000',
    'Idle-TTL страницы доски в пуле до выселения.',
  ],
  [
    'HOLST_GAPI_CACHE_TTL_MS',
    '60000',
    'TTL кэша GET-чтений /gapi/* (whoami, list_boards); сбрасывается при смене токена.',
  ],
  ['HOLST_READ_ONLY', 'не задан', '1/true — все write-инструменты отключены (read-only сервер).'],
  [
    'HOLST_RW_BOARD_IDS',
    'не задан',
    'Список досок, разрешённых к записи (UUID через запятую); если задан — запись на другие доски запрещена.',
  ],
  [
    'HOLST_RO_BOARD_IDS',
    'не задан',
    'Список read-only досок; побеждает RW. Без RW задаёт всю область записи.',
  ],
  [
    'HOLST_MAX_DUMP_BYTES',
    '2000000',
    'Максимальный размер JSON-ответа holst_get_board_content в байтах.',
  ],
];

const FONTS = [
  'VideoJS',
  'Inter',
  'NotoSerif',
  'OpenSans',
  'Roboto',
  'SourceCodePro',
  'NotoEmoji',
  'EmojiMart',
];

function buildEnvTable() {
  const rows = ENV_ROWS.map(([name, def, desc]) => `| \`${name}\` | \`${def}\` | ${desc} |`);
  return ['| Переменная | По умолчанию | Описание |', '|---|---|---|', ...rows].join('\n');
}

function buildLimitsSection() {
  return [
    '## Лимиты',
    '',
    '- `holst_delete_objects`: ≤ 200 id за вызов (внутри — порции по 10); стрелки на удаляемые объекты не каскадятся — передай их id тем же вызовом.',
    '- Подпись стрелки (`holst_add_arrow`, аргумент `text`): ≤ 500 символов, `\\n` = перенос строки.',
    '- `runs`: 1..50 элементов, ≤ 2000 символов суммарно; взаимоисключаемы с `text`.',
    '- `fontSize` (подпись стрелки): 1..200; `holst_measure_text` допускает 1..1000.',
    '- `letterSpacing`: −10..100 px.',
    '- `zIndex` (`holst_set_z_order`): −10 000 000 .. 10 000 000; либо `placement` `front`/`back` среди сиблингов.',
    '- `holst_add_objects.items`: minItems 1, без жёсткого максимума — рекомендуются партии по ~50 элементов.',
    '- Подписи стрелок доступны в bulk-payload add_objects: extraFields.text + textPosition/textColor/fontSize/textRotated/labelSide (ответ содержит label); runs в bulk недоступны',
  ].join('\n');
}

function buildTimingsSection() {
  return [
    '## Тайминги',
    '',
    '| Операция | Значение |',
    '|---|---|',
    '| `holst_flush_board` (ожидание sync) | ≤ 5 c; `synced: false` — не успело |',
    '| Нативная запись (converge-poll до direct-Y fallback) | ≤ 1500 мс |',
    '| Пул страниц досок (idle TTL) | 120 c по умолчанию (`HOLST_POOL_TTL_MS`) |',
    '| Ожидание логина в видимом окне | 150 c (`HOLST_BROWSER_LOGIN_WAIT_MS`) |',
    '| Скриншот: пауза-сеттл после подгонки камеры | ~1.4 c |',
  ].join('\n');
}

/**
 * Lookup-table справочник (RU). Возвращается инструментом holst_reference
 * как markdown-строка.
 */
export function buildReference() {
  const palette = PALETTE_NAMES.map((n) => `\`${n}\``).join(', ');
  const typeRows = OBJECT_TYPES.map(
    (t) => `| ${t.type} | ${t.tools} | ${t.note} |`
  ).join('\n');
  return [
    '# Holst MCP — справочник',
    '',
    'Нестрогий справочник по инструментам Holst MCP: палитра, типы, лимиты, тайминги, env-переменные, шрифты, workflow-подсказки. Нарративное руководство — ресурс `holst://docs/usage`.',
    '',
    '## Цвета (палитра)',
    '',
    `Имена палитры для \`fillColor\` / \`strokeColor\` (\`holst_set_color\`, \`holst_add_shape\`, \`holst_add_frame\`, \`extraFields\` в \`add_objects\`). Нестрогий список — имена из практики кодовой базы; полный словарь зависит от приложения Holst.`,
    '',
    palette,
    '',
    'Передаются строкой (`"fillColor": "blue6"`) или объектом (`{ "color": "blue6" }` в extraFields). Формат имени: `{семейство}{номер оттенка}`.',
    '',
    '## Типы объектов',
    '',
    '| Тип | Создание | Примечание |',
    '|---|---|---|',
    typeRows,
    '',
    buildLimitsSection(),
    '',
    buildTimingsSection(),
    '',
    '## Env-переменные',
    '',
    buildEnvTable(),
    '',
    'Семантика политики: fail-closed, RO побеждает RW; мусор в переменных — громкая ошибка, без тихих фолбэков.',
    '',
    '## Шрифты',
    '',
    `${FONTS.map((f) => `\`${f}\``).join(', ')}. \`Inter\` — безопасный дефолт. Актуально на момент релиза — проверяйте через \`holst_measure_text\` (неизвестный шрифт вернёт ошибку со списком доступных).`,
    '',
    '## Workflow-подсказки',
    '',
    '- **Диаграммы:** собирай одной партией `holst_add_objects` — фигуры и стрелки вместе; концы стрелок ссылками на элементы партии (`{ "ref": <индекс> }`) или на существующие объекты (`{ "objectId": ... }`); после партии — один `holst_flush_board`.',
    '- **`holst_set_z_order`:** `front`/`back` относительны СИБЛИНГОВ того же родителя — дети фрейма сравниваются только внутри своего фрейма; перекрытия между фреймами — абсолютным `zIndex`.',
    '- **Подписи и стили:** подписи стрелок — `text`/`textPosition`/`textColor`/`fontSize`/`textRotated`/`labelSide` в `holst_add_arrow` И в элементах bulk `add_objects` (extraFields или верхнеуровневый `text` у стрелки; пишутся после создания, ответ содержит `label:{text,position}`); стилизованный текст — `runs` в `add_sticker` / `add_shape` / `add_simple_text` / `update_text` (в bulk `add_objects` `runs` не поддерживаются).',
    '- **Скриншоты:** после `move_object` / `resize_object` / `set_z_order` передавай `fresh: true` — канва не перерисовывает прямые записи.',
    '- **Удаление:** `holst_delete_objects` не каскадит стрелки — передай id стрелок удаляемых объектов тем же вызовом.',
    '- **Sync:** write-тулзы не ждут подтверждения сервера; после серии записей вызови `holst_flush_board` один раз перед чтением доски.',
  ].join('\n');
}

/**
 * Нарративное руководство по использованию (RU). Раздаётся как MCP-ресурс
 * holst://docs/usage (text/markdown). Совместные таблицы (env, тайминги)
 * переиспользуют те же данные, что и buildReference.
 */
export function buildUsageDoc() {
  return [
    '# Holst MCP — руководство по использованию',
    '',
    'Ресурс `holst://docs/usage`. Краткие lookup-таблицы (палитра, лимиты, тайминги, env, шрифты) — инструментом `holst_reference`.',
    '',
    '## Модель подключения',
    '',
    '- MCP не использует публичный API Holst: он работает через живую браузерную сессию пользователя.',
    '- Запускается persistent Chromium через Playwright (`launchPersistentContext`); профиль — `HOLST_BROWSER_USER_DATA_DIR`, там хранятся cookies/localStorage/SSO.',
    '- Первый вызов может открыть видимое окно логина (ожидание до `HOLST_BROWSER_LOGIN_WAIT_MS`); после логина окно закрывается само, сервер возвращается в headless.',
    '- Bearer-токен читается из `localStorage[\'social-auth-store\'].token` прямо в странице; все запросы `/gapi/*` выполняются внутри неё.',
    '- Страницы досок пулятся в одном контексте браузера (`HOLST_POOL_SIZE`, `HOLST_POOL_TTL_MS`) — возврат на недавно открытую доску почти мгновенный.',
    '- Диагностика всего этого — инструмент `holst_doctor` (опционально с `boardId`).',
    '',
    '## Чтение',
    '',
    '- `holst_whoami` — проверка соединения и авторизации.',
    '- `holst_list_boards` — доски и папки по всем workspace.',
    '- `holst_get_board_content` — сырой Yjs-дамп: по умолчанию вырезаются delete-audit store и осиротевшие документы. Экономия токенов: `positionsOnly` (~ −41% байт), фильтр `bbox` (стрелки матчатся по endpoints; дети фрейма автоматически не добавляются). Ответ обрезается лимитом `HOLST_MAX_DUMP_BYTES`.',
    '- `holst_get_board_summary` — структурированный markdown: стикеры сгруппированы по ближайшим shape-заголовкам.',
    '- `holst_search_text` — поиск подстроки по всем объектам доски.',
    '- `holst_measure_text` — реальное измерение текста canvas-рендером приложения до создания объектов.',
    '- `holst_screenshot` — скриншот холста как image content; вся доска или `bbox`; работает на пустых досках.',
    '',
    '## Запись',
    '',
    '- Создание: `holst_add_sticker`, `holst_add_shape`, `holst_add_simple_text`, `holst_add_arrow`, `holst_add_frame`, `holst_add_stamp` и bulk `holst_add_objects` (~10-20× быстрее N отдельных вызовов).',
    '- Записи идут через нативный `objectsService` приложения (поле попадает в модель, канва перерисовывается) с direct-Y fallback — direct-Y остаётся гарантией.',
    '- `parentId`: объект привязывается к фрейму и двигается вместе с ним. Без явного `parentId` — авто-привязка к наименьшему фрейму, содержащему центр (стрелки — только если оба конца в одном фрейме; сами фреймы не привязываются).',
    '- В `add_objects` ссылка на элемент той же партии: `{ "ref": <индекс items> }` (для parentId и концов стрелок). Несуществующий `objectId` в конце стрелки — не ошибка: якорь {0.5,0.5} + `warnings` в ответе.',
    '- `shapeType` — enum `HolstShapeKind` клиента (см. справочник типов выше): базовые имена + `flowchart-*` + `bpmn-*`; legacy-имена `round-rect`/`circle`/`rhombus` авто-маппятся, неизвестные рисуются квадратом (warning). Явный `borderRadius` действует только на `square`.',
    '- Сложные типы Holst (таблицы `table`, `image`, `link`, `drawing`, `group`) в `add_objects` НЕ поддерживаются — громкая ошибка с подсказкой.',
    '- Редактирование: `holst_update_text`, `holst_move_object` (с авто-перепривязкой по фреймам, `reparented` в ответе), `holst_resize_object`, `holst_set_color`, `holst_set_z_order`.',
    '',
    '## Текст и runs',
    '',
    '- Простая форма — `text`; стилизованная — `runs` (массив фрагментов с color `#RRGGBB`, bold, italic, underline, strikethrough). Взаимоисключаемы.',
    '- `runs` пишутся напрямую в Slate-документ, поэтому цвета выживают (в отличие от HTML-пути).',
    '- Подписи стрелок — `text`/`textColor`/`fontSize` (+`textPosition`/`textRotated`/`labelSide`) у `holst_add_arrow` и в bulk `add_objects` (пишутся пост-патчем, в ответе `label:{text,position}`); `runs` в bulk `add_objects` не поддерживаются.',
    '',
    '## Слои',
    '',
    '- `holst_set_z_order`: ровно один из аргументов — `placement` (`front`/`back`) или абсолютный `zIndex`.',
    '- `front`/`back` относительны сиблингов того же родителя: объекты внутри фрейма сравниваются только с детьми этого фрейма. Перекрытия между фреймами — только абсолютным `zIndex`.',
    '- Канва перерисовывает слои не мгновенно: после `set_z_order` скриншот делай с `fresh: true`.',
    '',
    '## Фреймы и авто-привязка',
    '',
    '- `parentId` (строка — id фрейма, или `{ "ref": <индекс items> }` в `add_objects`) привязывает объект к фрейму: он двигается вместе с ним при перетаскивании.',
    '- Без явного `parentId` работает геометрическая авто-привязка: к наименьшему фрейму, содержащему ЦЕНТР объекта; при равной площади побеждает больший zIndex.',
    '- Фреймы сами никогда не привязываются; стрелки привязываются только когда ОБА конца в одном фрейме.',
    '- `move_object` перепривязывает на лету: центр вошёл во фрейм — привязка, центр вышел из родителя — отвязка (`reparented: { from, to }` в ответе). Перемещение фрейма сдвигает детей тем же вектором, дети не перепривязываются.',
    '- Создание идёт через нативный `objectsService`, а патчи `resize_object` / `set_color` / `set_z_order` — нативно с direct-Y fallback: поля попадают в модель приложения, канва перерисовывается.',
    '',
    '## Массовое создание и стрелки',
    '',
    '- `holst_add_objects` — один round-trip на партию: один `evaluate` создаёт все объекты, один проход расставляет тексты, один `flushNow`. ~10-20× быстрее N отдельных вызовов.',
    '- Концы стрелок: `{ "ref": <индекс> }` — элемент этой же партии, `{ "objectId": ... }` — авто-якорь на границе существующего объекта (середина стороны, обращённой ко второму концу), `{ x, y }` — свободная точка. Концы можно смешивать.',
    '- Несуществующий `objectId` в конце стрелки — не ошибка: якорь {0.5,0.5} + `warnings` в ответе.',
    '- Для сотен объектов режь партию на куски по ~50 — не раздувай payload evaluate.',
    '',
    '## Скриншоты',
    '',
    '- `holst_screenshot`: `bbox` вписывает область в кадр (камера возвращается обратно), `format` jpeg|png, `quality` 1..100.',
    '- `fresh: true` — перечитать доску с сервера перед снимком; нужно после `move_object` / `resize_object` / `set_z_order`, т.к. канва не перерисовывает прямые записи.',
    '- Для клиентов без изображений — `withBase64: true` (base64 в тексте).',
    '',
    '## Удаление',
    '',
    '- `holst_delete_object` — один объект; документы удаляемых объектов удаляются вместе с ними.',
    '- `holst_delete_objects` — до 200 id за вызов, отчёт по каждому: `deleted` / `alreadyGone` / `failed`.',
    '- Стрелки НЕ удаляются каскадом: при удалении объекта-конца стрелка остаётся на доске — передай её id в том же вызове.',
    '',
    '## Sync-семантика',
    '',
    '- Write-тулзы отправляют мутации сразу, но не ждут подтверждения синхронизации (Option B).',
    '- После серии записей вызови `holst_flush_board` один раз перед чтением (`get_board_content`, `get_board_summary`, `search_text`) или завершением сессии; безопасно вызывать без pending-изменений.',
    '- Таймаут flush — 5 c; `synced: false` означает, что подтверждение не пришло вовремя.',
    '',
    '## Политика доступа',
    '',
    'Политика fail-closed: `HOLST_READ_ONLY` запрещает запись глобально; доска из `HOLST_RO_BOARD_IDS` запрещена, даже если есть и в `HOLST_RW_BOARD_IDS`; если задан только RO-список, запись вне него тоже запрещена. Записи вне UUID-формата — громкие ошибки.',
    '',
    buildEnvTable(),
    '',
    '## Диагностика',
    '',
    '- `holst_doctor` — проверки: config (env + политика), профиль (папка + SingletonLock), контекст браузера и пул страниц, авторизация (токен), нативный write-путь (`objectsService`), достижимость `/gapi`; с `boardId` — ещё и готовность доски (yDoc share + число объектов). Возвращает `verdict` (`healthy`/`degraded`) и `recommendation` — конкретный фикс первой упавшей проверки.',
    '- Этот ресурс (`holst://docs/usage`) и `holst_reference` не требуют сессии и безопасны при деградировавшем браузере.',
  ].join('\n');
}
