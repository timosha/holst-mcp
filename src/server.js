#!/usr/bin/env node
// Holst MCP server: read & write to Holst.so boards via a persistent Chromium profile.
// On first use, Chromium opens visibly so the user can log in; the profile keeps the session.

import { createRequire } from 'node:module';
import { realpathSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  ListResourcesRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import { buildReference, buildUsageDoc } from './reference.js';
import { withAuthRetry } from './logic.js';
import { browserManager } from './cdp.js';
import { log } from './log.js';
import {
  isAuthError,
  getLastAuthOkAt,
  resetGapiCache,
  listBoards,
  getBoardContent,
  getBoardSummary,
  searchBoardText,
  measureText,
  addSticker,
  addObjects,
  addShape,
  addSimpleText,
  addArrow,
  addFrame,
  addStamp,
  updateText,
  deleteObject,
  deleteObjects,
  moveObject,
  setColor,
  resizeObject,
  setZOrder,
  whoAmI,
  flushBoard,
  screenshotBoard,
  doctor,
} from './holst.js';
import {
  classifyTool,
  checkWriteAllowed,
  getPolicy,
  limitDump,
  sanitizeError,
} from './policy.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');

const TOOLS = [
  {
    name: 'holst_whoami',
    description:
      'Возвращает информацию о текущем залогиненном пользователе Holst. Используй для проверки, что MCP подключен и авторизация работает.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'holst_list_boards',
    description:
      'Список всех досок и папок, доступных пользователю. Возвращает: пользователь, recent boards, и для каждого workspace — дерево досок/папок.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'holst_get_board_content',
    description:
      'Полный сырой Yjs-дамп доски: все объекты (стикеры, секции, стрелки, тексты) с координатами, и все документы (тексты). Возвращает { meta, content: { documents, objects, ... } }. ' +
      'По умолчанию из дампа вырезаются delete-audit store и осиротевшие документы (без ссылающихся объектов) — полный сырой дамп: includeDeleteEvents: true. ' +
      'Режимы экономии токенов: positionsOnly — только координаты и типы, без текстов и документов (~ −41% байт); bbox — фильтр объектов по пересечению прямоугольника (стрелки — по endpoints; дети фрейма автоматически не добавляются).',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: 'UUID доски (из URL board/{id})' },
        positionsOnly: {
          type: 'boolean',
          default: false,
          description: 'только координаты и типы — без текстов и документов (~ −41% байт)',
        },
        bbox: {
          type: 'object',
          properties: {
            x1: { type: 'number' },
            y1: { type: 'number' },
            x2: { type: 'number' },
            y2: { type: 'number' },
          },
          required: ['x1', 'y1', 'x2', 'y2'],
          additionalProperties: false,
          description: 'фильтр объектов по пересечению прямоугольника; стрелки — по endpoints',
        },
        includeDeleteEvents: {
          type: 'boolean',
          default: false,
          description: 'включить delete-audit store и осиротевшие документы (полный сырой дамп)',
        },
      },
      required: ['boardId'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_get_board_summary',
    description:
      'Структурированный markdown-дамп: стикеры сгруппированы по ближайшему shape-заголовку (секции). Удобно для чтения и работы с доской.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
      },
      required: ['boardId'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_search_text',
    description:
      'Поиск по тексту всех объектов доски (стикеры, секции, простой текст). Возвращает массив совпадений с ID, типом, координатами и сниппетом.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        query: { type: 'string', description: 'Подстрока для поиска (case-insensitive)' },
      },
      required: ['boardId', 'query'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_screenshot',
    description:
      'Скриншот канвы доски как изображение. bbox {x1,y1,x2,y2} — вписать область в кадр (камера вернётся обратно). format jpeg|png (по умолчанию jpeg, quality 1..100). fresh: true — перечитать доску с сервера перед снимком (нужно после move/resize/set_z_order, т.к. канва не перерисовывает прямые записи). Работает и на пустых досках.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        bbox: {
          type: 'object',
          properties: {
            x1: { type: 'number' },
            y1: { type: 'number' },
            x2: { type: 'number' },
            y2: { type: 'number' },
          },
          required: ['x1', 'y1', 'x2', 'y2'],
          additionalProperties: false,
        },
        format: { type: 'string', enum: ['jpeg', 'png'], default: 'jpeg' },
        quality: { type: 'number', minimum: 1, maximum: 100, default: 85 },
        fresh: { type: 'boolean', default: false },
        withBase64: {
          type: 'boolean',
          default: false,
          description: 'вернуть base64 в тексте вместо image-контента — для клиентов без поддержки изображений',
        },
      },
      required: ['boardId'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_measure_text',
    description:
      'Измеряет реальный размер текста через canvas-рендер приложения до создания объекта. Работает на досках только для чтения. Возвращает widthPx/heightPx/lineHeightPx и построчные ширины.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        text: { type: 'string' },
        fontSize: { type: 'number', default: 16 },
        fontFamily: { type: 'string', description: 'например Arial, Inter — совпадение без учёта регистра и разделителей' },
        bold: { type: 'boolean', default: false },
        italic: { type: 'boolean', default: false },
        letterSpacing: { type: 'number', description: 'px, от -10 до 100' },
      },
      required: ['boardId', 'text', 'fontSize', 'fontFamily'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_add_sticker',
    description:
      'Добавить стикер на доску. Изменения отправляются на сервер сразу, но НЕ ждут подтверждения синхронизации — для гарантии вызови holst_flush_board после серии записей. По умолчанию 192×192 в координатах x,y. Требуется чтобы пользователь имел права на запись (admin/editor). ' +
      'Если parentId не указан, объект автоматически привязывается к фрейму, содержащему его центр (наименьший содержащий; при равной площади — с большим zIndex).',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        text: { type: 'string', description: 'Текст стикера (или runs)' },
        runs: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              color: { type: 'string', description: '#RRGGBB' },
              bold: { type: 'boolean' },
              italic: { type: 'boolean' },
              underline: { type: 'boolean' },
              strikethrough: { type: 'boolean' },
            },
            required: ['text'],
            additionalProperties: false,
          },
          description: 'стилизованные фрагменты текста; пишутся напрямую в Slate-документ (цвета выживают, в отличие от HTML-пути). Взаимоисключающ с text.',
        },
        x: { type: 'number', description: 'X-координата на холсте' },
        y: { type: 'number', description: 'Y-координата на холсте' },
        width: { type: 'number', default: 192 },
        height: { type: 'number', default: 192 },
        parentId: {
          type: 'string',
          description: 'Parent frame id: объект будет принадлежать этому фрейму и двигаться вместе с ним. Если не указан — авто-привязка к содержащему центр фрейму.',
        },
      },
      required: ['boardId', 'x', 'y'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_add_objects',
    description:
      'Массовое создание объектов (стикеры, фигуры, текст, стрелки, фреймы, штампы) за один round-trip. ~10-20x быстрее, чем вызывать add_sticker / add_shape / и т.п. N раз. Используй для bulk-создания. Изменения отправляются сразу, но НЕ ждут подтверждения синхронизации — вызови holst_flush_board после серии записей. ' +
      'Стрелки: x/y обязательны, как у всех элементов (type/x/y требует схема). Концы стрелки: { ref: <индекс items> } — ссылка на элемент этой же партии, { objectId } — авто-якорь на границе объекта (середина стороны, обращённой ко второму концу), { x, y } — свободная точка. ' +
      'Подписи стрелок: extraFields.text (или верхнеуровневый text у стрелки) + textPosition/textColor/fontSize/textRotated/labelSide — пишутся отдельным патчем после создания; элемент ответа содержит label:{text,position}. ' +
      'Пример партии: [{ "type": "shape", "x": 0, "y": 0, "text": "A" }, { "type": "shape", "x": 400, "y": 0, "text": "B" }, { "type": "arrow", "extraFields": { "start": { "ref": 0 }, "end": { "ref": 1 } } }]. ' +
      'simple-text без явных width/height — якорь по центру + предупреждение. Несуществующий objectId в конце стрелки — не ошибка: якорь {0.5,0.5} + предупреждение (warnings) в ответе. ' +
      'Таблицы (table) и другие сложные типы Holst НЕ поддерживаются — будет громкая ошибка. ' +
      'Если parentId не указан, объект автоматически привязывается к фрейму, содержащему его центр (наименьший содержащий; кандидаты — фреймы доски и фреймы из более ранних элементов этой же партии). Фреймы сами никогда не привязываются; стрелки — только если оба конца в одном фрейме.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: {
          type: 'string',
          description: 'ID доски (UUID).',
        },
        items: {
          type: 'array',
          description: 'Массив объектов для создания.',
          minItems: 1,
          items: {
            type: 'object',
            properties: {
              type: {
                type: 'string',
                enum: ['sticker', 'shape', 'simple-text', 'arrow', 'frame', 'stamp'],
                description: 'Тип объекта.',
              },
              x: { type: 'number', description: 'Абсолютная X-координата на холсте.' },
              y: { type: 'number', description: 'Абсолютная Y-координата на холсте.' },
              width: { type: 'number', description: 'Ширина в px.' },
              height: { type: 'number', description: 'Высота в px.' },
              text: {
                type: 'string',
                description: 'Текст (для sticker/shape/simple-text). Опусти для arrow/frame/stamp.',
              },
              parentId: {
                oneOf: [
                  { type: 'string' },
                  {
                    type: 'object',
                    properties: { ref: { type: 'integer', description: 'Индекс элемента этой же партии' } },
                    required: ['ref'],
                    additionalProperties: false,
                  },
                ],
                description:
                  'Parent frame id: объект будет принадлежать фрейму и двигаться вместе с ним. ' +
                  'Форматы: строка (UUID существующего фрейма) или { ref: <индекс items> } — id объекта, ' +
                  'созданного из более раннего элемента этой же партии (напр. фрейма). ' +
                  'Если не указан — авто-привязка по геометрии (наименьший фрейм, содержащий центр; стрелки — оба конца в одном фрейме).',
              },
              extraFields: {
                type: 'object',
                description:
                  'Тип-специфичные поля. Примеры: ' +
                  '{ shapeType: "roundedRectangle", fillColor: { color: "blue6" }, strokeColor: { color: "gray12" }, strokeWidth: 2, fixedSize: true } для shape ' +
                  '(ВАЖНО: fixedSize и documentId обязательны для рендера shape — fixedSize подставляется автоматически, legacy-имена round-rect/circle/rhombus авто-маппятся в roundedRectangle/ellipse/diamond; ' +
                  'неизвестный kind → warning в warnings, рисуется квадратом; явный borderRadius на roundedRectangle нормализуется к square — только square применяет радиус); ' +
                  '{ labelText: "Sprint 1", fillColor: { color: "white3" } } для frame; ' +
                  '{ arrowType: "straight", strokeColor: { color: "gray10" }, start: {...}, end: {...} } для arrow.',
                additionalProperties: true,
              },
            },
            required: ['type', 'x', 'y'],
            additionalProperties: false,
          },
        },
      },
      required: ['boardId', 'items'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_update_text',
    description:
      'Изменить текст существующего объекта (стикер, секция-заголовок, простой текст). objectId берётся из get_board_content. Передай text или runs (взаимоисключающе).',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        objectId: { type: 'string' },
        text: { type: 'string' },
        runs: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              color: { type: 'string', description: '#RRGGBB' },
              bold: { type: 'boolean' },
              italic: { type: 'boolean' },
              underline: { type: 'boolean' },
              strikethrough: { type: 'boolean' },
            },
            required: ['text'],
            additionalProperties: false,
          },
          description: 'стилизованные фрагменты текста; пишутся напрямую в Slate-документ (цвета выживают, в отличие от HTML-пути). Взаимоисключающ с text.',
        },
      },
      required: ['boardId', 'objectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_delete_object',
    description: 'Удалить объект с доски (стикер, секцию, текст, стрелку). Также удаляет связанный документ.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        objectId: { type: 'string' },
      },
      required: ['boardId', 'objectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_delete_objects',
    description:
      'Массовое удаление объектов (до 200 за вызов). Документы удаляемых объектов удаляются вместе с ними. Возвращает per-id отчёт: deleted / alreadyGone / failed. Рекомендуется вместо цикла holst_delete_object. Примечание: стрелки, ссылающиеся на удаляемые объекты, НЕ удаляются автоматически — передайте их id в том же вызове. alreadyGone означает, что объекта уже нет на доске.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        ids: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 200,
          description: 'ID объектов (стикеры/shape/text/arrow/frame/stamp)',
        },
      },
      required: ['boardId', 'ids'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_add_shape',
    description:
      'Добавить shape (фигуру) с текстовым лейблом — используется для секций-заголовков. По умолчанию белый прямоугольник с серой рамкой 240×48. Для других цветов: yellow6, blue6, green6, red6, orange8, gray12 и т.п. ' +
      'shapeType — enum HolstShapeKind клиента (см. описание параметра); неизвестные имена рисуются квадратом (в ответе shapeTypeWarning). ' +
      'Явный borderRadius на roundedRectangle нормализуется к square (клиент игнорирует радиусы у roundedRectangle) — в ответе borderRadiusNormalizedToSquare. ' +
      'Если parentId не указан, объект автоматически привязывается к фрейму, содержащему его центр (наименьший содержащий).',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        text: { type: 'string', description: 'Текст внутри фигуры (или runs)' },
        runs: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              color: { type: 'string', description: '#RRGGBB' },
              bold: { type: 'boolean' },
              italic: { type: 'boolean' },
              underline: { type: 'boolean' },
              strikethrough: { type: 'boolean' },
            },
            required: ['text'],
            additionalProperties: false,
          },
          description: 'стилизованные фрагменты текста; пишутся напрямую в Slate-документ (цвета выживают, в отличие от HTML-пути). Взаимоисключающ с text.',
        },
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number', default: 240 },
        height: { type: 'number', default: 48 },
        shapeType: {
          type: 'string',
          default: 'square',
          description:
            'square, roundedRectangle, ellipse, triangle, diamond, basic-speech-bubble, basic-star, basic-cross, basic-cloud, basic-hexagon, … (полный список — enum HolstShapeKind клиента). Legacy-имена circle/round-rect/rhombus/rect авто-маппятся.',
        },
        fillColor: { type: 'string', default: 'white6' },
        strokeColor: { type: 'string', default: 'gray12' },
        strokeWidth: { type: 'number', default: 2 },
        fixedSize: { type: 'boolean', default: true },
        borderRadius: { type: 'number', minimum: 0, description: 'скругление углов, max min(width,height)/2 (капсула)' },
        parentId: {
          type: 'string',
          description: 'Parent frame id: объект будет принадлежать этому фрейму и двигаться вместе с ним.',
        },
      },
      required: ['boardId', 'x', 'y'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_add_simple_text',
    description:
      'Добавить простой текстовый лейбл (без фона). Размер автоматический по содержимому. ' +
      'Если parentId не указан, объект автоматически привязывается к фрейму, содержащему его центр (наименьший содержащий).',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        text: { type: 'string', description: 'Текст (или runs)' },
        runs: {
          type: 'array',
          minItems: 1,
          maxItems: 50,
          items: {
            type: 'object',
            properties: {
              text: { type: 'string' },
              color: { type: 'string', description: '#RRGGBB' },
              bold: { type: 'boolean' },
              italic: { type: 'boolean' },
              underline: { type: 'boolean' },
              strikethrough: { type: 'boolean' },
            },
            required: ['text'],
            additionalProperties: false,
          },
          description: 'стилизованные фрагменты текста; пишутся напрямую в Slate-документ (цвета выживают, в отличие от HTML-пути). Взаимоисключающ с text.',
        },
        x: { type: 'number' },
        y: { type: 'number' },
        parentId: {
          type: 'string',
          description: 'Parent frame id: объект будет принадлежать этому фрейму и двигаться вместе с ним.',
        },
      },
      required: ['boardId', 'x', 'y'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_add_arrow',
    description:
      'Добавить стрелку между двумя точками или объектами. Рекомендуемый формат — передай только objectId концов: ' +
      'якоря автоматически встанут на границы фигур (середина стороны, обращённой ко второму объекту) — как при рисовании вручную. ' +
      'Форматы концов: 1) { objectId } — авто-якорь на границе; ' +
      '2) { objectId, relativePoint: { x: 0..1, y: 0..1 } } — явная точка в границах объекта ' +
      '({0,0} — левый-верхний угол, {1,1} — правый-нижний; {x:1,y:0.5} — правый край, {x:0,y:0.5} — левый, ' +
      '{x:0.5,y:1} — низ, {x:0.5,y:0} — верх; {0.5,0.5} — явно центр); ' +
      '3) { x, y } — свободная точка. Концы можно смешивать. ' +
      'Пример: { "start": { "objectId": "uuid-фигуры-A" }, "end": { "objectId": "uuid-фигуры-B" } }. ' +
      'Несуществующий objectId → якорь {0.5,0.5} + предупреждение в ответе (warnings), не ошибка. ' +
       'Подпись: text (до 500 символов, \\n = новая строка; Slate-документ создаётся автоматически), ' +
       'textPosition (0..1 вдоль стрелки), textColor (имя цвета подписи, напр. gray10), fontSize, textRotated, ' +
       'labelSide (on — на линии по умолчанию; left/right — сбоку относительно направления стрелки start→end). ' +
      'elbowMidwayControls — массив коридоров локтя: { x } — вертикальный коридор, { y } — горизонтальный ' +
      '(ровно одно из x/y на элемент, до 100 шт.), только для arrowType elbow. ' +
      'Если parentId не указан, стрелка автоматически привязывается к фрейму только если ОБА конца привязаны к объектам одного фрейма; иначе стрелка остаётся верхнеуровневой.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        start: {
          type: 'object',
          description: '{ objectId } | { objectId, relativePoint: {x, y} } | { x, y } — см. описание инструмента',
        },
        end: {
          type: 'object',
          description: '{ objectId } | { objectId, relativePoint: {x, y} } | { x, y } — см. описание инструмента',
        },
        arrowType: {
          type: 'string',
          default: 'elbow',
          description: 'elbow, straight, curved',
        },
        strokeColor: { type: 'string', default: 'gray10' },
        text: { type: 'string', maxLength: 500, description: 'подпись на стрелке (Slate-документ создаётся автоматически); \\n = новая строка' },
        textPosition: { type: 'number', minimum: 0, maximum: 1, default: 0.5, description: 'позиция подписи вдоль стрелки' },
        textColor: { type: 'string', description: 'имя цвета подписи, напр. gray10' },
        fontSize: { type: 'number', minimum: 1, maximum: 200 },
        textRotated: { type: 'boolean', default: false },
        labelSide: {
          type: 'string',
          enum: ['on', 'left', 'right'],
          default: 'on',
          description: 'положение подписи: on — на линии (по умолчанию), left/right — сбоку относительно направления стрелки start→end',
        },
        elbowMidwayControls: {
          type: 'array',
          maxItems: 100,
          items: {
            type: 'object',
            properties: {
              x: { type: ['number', 'null'] },
              y: { type: ['number', 'null'] },
            },
            additionalProperties: false,
            description: 'ровно одно из x/y — вертикальный/горизонтальный коридор локтя',
          },
          description: 'только для arrowType elbow',
        },
        parentId: {
          type: 'string',
          description: 'Parent frame id: объект будет принадлежать этому фрейму и двигаться вместе с ним.',
        },
      },
      required: ['boardId', 'start', 'end'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_move_object',
    description:
      'Переместить объект на новые координаты. Работает для любого типа. ' +
      'Перемещение фрейма также сдвигает все вложенные в него объекты (parentId = id фрейма) на тот же вектор — дети фрейма сами никогда не перепривязываются. ' +
      'Для обычных объектов (не фреймов и не стрелок) при перемещении выполняется авто-перепривязка: если новый центр попал во фрейм — объект привязывается к наименьшему содержащему фрейму, ' +
      'если центр вышел за границы текущего родителя-фрейма — отвязывается (parentId = null); движение внутри родителя ничего не меняет. ' +
      'В ответе поле reparented: { from, to } — только когда привязка изменилась.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        objectId: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
      },
      required: ['boardId', 'objectId', 'x', 'y'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_resize_object',
    description: 'Изменить размер объекта (для shape, sticker). Передавай width/height/оба.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        objectId: { type: 'string' },
        width: { type: 'number' },
        height: { type: 'number' },
      },
      required: ['boardId', 'objectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_set_z_order',
    description:
      'Управляет слоем объекта (z-order). Ровно один из аргументов: placement "front"/"back" ' +
      '(относительно СИБЛИНГОВ того же родителя — объекты внутри фрейма сравниваются только ' +
      'с детьми этого фрейма) или абсолютный zIndex от -10000000 до 10000000. ' +
      'Используйте после создания объектов, когда нужно перекрытие.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        objectId: { type: 'string' },
        placement: { type: 'string', enum: ['front', 'back'], description: 'перед/посреди сиблингов того же parent' },
        zIndex: { type: 'number', minimum: -10000000, maximum: 10000000, description: 'абсолютное значение слоя' },
      },
      required: ['boardId', 'objectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_add_frame',
    description:
      'Добавить фрейм — большой контейнер с подписью. Используется для группировки содержимого. labelText лежит в самом объекте, без отдельного документа. По умолчанию 800×600, садится ПОД остальные объекты (zIndex отрицательный) чтобы не закрывать контент.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        labelText: { type: 'string', default: 'Frame', description: 'Подпись фрейма' },
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number', default: 800 },
        height: { type: 'number', default: 600 },
        fillColor: { type: 'string', default: 'white3' },
      },
      required: ['boardId', 'x', 'y'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_add_stamp',
    description:
      'Добавить штамп / эмодзи на доску. По умолчанию 60×60. Поле text — любой эмодзи или короткий текст ("❤️", "🔥", "👍", "🐈" и т.п.). ' +
      'Если parentId не указан, объект автоматически привязывается к фрейму, содержащему его центр (наименьший содержащий).',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        text: { type: 'string', description: 'Эмодзи или короткий текст' },
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number', default: 60 },
        height: { type: 'number', default: 60 },
        stampType: { type: 'string', default: 'textStamp' },
        parentId: {
          type: 'string',
          description: 'Parent frame id: объект будет принадлежать этому фрейму и двигаться вместе с ним.',
        },
      },
      required: ['boardId', 'text', 'x', 'y'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_set_color',
    description:
      'Установить fillColor и/или strokeColor. Цвета — palette-имена (yellow6, blue6, green6, red6, orange8, gray12, white6 и т.п.).',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        objectId: { type: 'string' },
        fillColor: { type: 'string' },
        strokeColor: { type: 'string' },
      },
      required: ['boardId', 'objectId'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_flush_board',
    description:
      'Дождаться синхронизации всех pending-записей на доске с сервером. ' +
      'Ни один write-инструмент не ждёт подтверждения синхронизации: add_sticker, add_shape, add_simple_text, update_text, add_objects отправляют мутации перед возвратом; add_arrow, add_frame, add_stamp, delete_object, delete_objects, move_object, resize_object, set_color, set_z_order держат изменения локально до явного flush. ' +
      'После серии write-вызовов вызови holst_flush_board ОДИН раз, чтобы ' +
      'гарантировать, что все изменения дошли до сервера перед чтением (get_board_content, ' +
      'get_board_summary, search_text) или завершением сессии. Безопасно вызывать, ' +
      'даже если нет pending-изменений (вернётся быстро). Возвращает { ok, synced, boardId }. ' +
      'Таймаут — 5 секунд; если synced=false, синхронизация не завершилась вовремя.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: 'UUID доски для flush' },
      },
      required: ['boardId'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_doctor',
    description:
      'Диагностика Holst MCP. Проверки: config (HOLST_* env + политика), профиль Chromium (папка + SingletonLock), ' +
      'контекст браузера и пул страниц, авторизация (token в localStorage), нативный write-путь (objectsService), ' +
      'достижимость /gapi; с boardId — ещё и готовность доски (yDoc share + число объектов). ' +
      'Никогда не бросает: возвращает { ok, checks: [{ name, pass, detail }], verdict: healthy|degraded, recommendation }.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: {
          type: 'string',
          description: 'UUID доски (опционально) — добавить к диагностике проверку готовности доски',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'holst_reference',
    description:
      'Справочник Holst MCP в markdown: палитра цветов, типы объектов, лимиты, тайминги, env-переменные, шрифты, ' +
      'workflow-подсказки. Не требует сессии. Нарративное руководство — ресурс holst://docs/usage.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
];

const USAGE_RESOURCE_URI = 'holst://docs/usage';

const RESOURCES = [
  {
    uri: USAGE_RESOURCE_URI,
    name: 'Holst usage manual',
    description:
      'Руководство по использованию Holst MCP: подключение, чтение и запись, sync-семантика, слои, скриншоты, политика доступа.',
    mimeType: 'text/markdown',
  },
];

async function listTools() {
  return { tools: TOOLS };
}

async function callToolImpl(req) {
  const { name, arguments: args = {} } = req.params;
  try {
    if (classifyTool(name) === 'write') {
      const verdict = checkWriteAllowed(getPolicy(), args?.boardId);
      if (!verdict.allowed) {
        throw new Error(verdict.reason);
      }
    }
    let result;
    switch (name) {
      case 'holst_whoami':
        result = await whoAmI();
        break;
      case 'holst_list_boards':
        result = await listBoards();
        break;
      case 'holst_get_board_content':
        result = limitDump(
          await getBoardContent(args.boardId, {
            positionsOnly: args.positionsOnly,
            bbox: args.bbox,
            includeDeleteEvents: args.includeDeleteEvents,
          }),
          { maxBytes: getPolicy().maxDumpBytes }
        );
        break;
      case 'holst_get_board_summary':
        result = await getBoardSummary(args.boardId);
        break;
      case 'holst_search_text':
        result = await searchBoardText(args.boardId, args.query);
        break;
      case 'holst_screenshot':
        result = await screenshotBoard(args.boardId, {
          bbox: args.bbox,
          format: args.format,
          quality: args.quality,
          fresh: args.fresh,
        });
        break;
      case 'holst_measure_text':
        result = await measureText(args.boardId, args);
        break;
      case 'holst_add_sticker':
        result = await addSticker(args.boardId, args);
        break;
      case 'holst_add_objects':
        result = await addObjects(args.boardId, args.items);
        break;
      case 'holst_update_text':
        result = await updateText(args.boardId, args.objectId, { text: args.text, runs: args.runs });
        break;
      case 'holst_delete_object':
        result = await deleteObject(args.boardId, args.objectId);
        break;
      case 'holst_delete_objects':
        result = await deleteObjects(args.boardId, args.ids);
        break;
      case 'holst_add_shape':
        result = await addShape(args.boardId, args);
        break;
      case 'holst_add_simple_text':
        result = await addSimpleText(args.boardId, args);
        break;
      case 'holst_add_arrow':
        result = await addArrow(args.boardId, args);
        break;
      case 'holst_move_object':
        result = await moveObject(args.boardId, args.objectId, { x: args.x, y: args.y });
        break;
      case 'holst_resize_object':
        result = await resizeObject(args.boardId, args.objectId, { width: args.width, height: args.height });
        break;
      case 'holst_set_z_order':
        result = await setZOrder(args.boardId, args.objectId, { placement: args.placement, zIndex: args.zIndex });
        break;
      case 'holst_set_color':
        result = await setColor(args.boardId, args.objectId, { fillColor: args.fillColor, strokeColor: args.strokeColor });
        break;
      case 'holst_add_frame':
        result = await addFrame(args.boardId, args);
        break;
      case 'holst_add_stamp':
        result = await addStamp(args.boardId, args);
        break;
      case 'holst_flush_board':
        result = await flushBoard(args.boardId);
        break;
      case 'holst_doctor':
        result = await doctor(args.boardId);
        break;
      case 'holst_reference':
        result = buildReference();
        break;
      default:
        throw new Error('Unknown tool: ' + name);
    }
    // For summary, return text directly. For everything else — JSON.
    if (name === 'holst_get_board_summary' && result?.summary) {
      return {
        content: [{ type: 'text', text: result.summary }],
      };
    }
    if (name === 'holst_reference' && typeof result === 'string') {
      return {
        content: [{ type: 'text', text: result }],
      };
    }
    if (name === 'holst_screenshot' && result && result.__image) {
      const { __image, ...meta } = result;
      if (args.withBase64) {
        return {
          content: [{ type: 'text', text: JSON.stringify({ ...meta, base64: __image.data }, null, 2) }],
        };
      }
      return {
        content: [
          { type: 'image', data: __image.data, mimeType: __image.mimeType },
          { type: 'text', text: JSON.stringify(meta, null, 2) },
        ],
      };
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  } catch (e) {
    // Auth failures are handled one level up (single retry with a fresh
    // session probe); everything else is surfaced to the client here.
    if (isAuthError(e)) throw e;
    return {
      isError: true,
      content: [{ type: 'text', text: `Error: ${sanitizeError(e)}` }],
    };
  }
}

/** Safe body rendering for the auth log: strings clipped, objects JSONed. */
function serializeErrorBody(body) {
  if (typeof body === 'string') return body.slice(0, 300);
  try {
    return JSON.stringify(body)?.slice(0, 300) ?? '[unserializable body]';
  } catch {
    return '[unserializable body]';
  }
}

/**
 * CallTool dispatcher with ONE automatic recovery from a server-side session
 * rejection: on HolstAuthError — log it, destroy the browser context, clear
 * the gapi cache, then retry once; the retry re-enters getSession →
 * _launchAuthenticated → the real probe (login window when the server says
 * anonymous). A second failure (and every non-auth error) surfaces to the
 * client exactly like any other tool error.
 */
async function callTool(req) {
  try {
    return await withAuthRetry(() => callToolImpl(req), {
      isAuthError,
      onAuthFailure: async (error) => {
        const lastOk = getLastAuthOkAt();
        log('[auth] server rejected the session', {
          status: error.status,
          body: error.body != null ? serializeErrorBody(error.body) : undefined,
          hoursSinceLastOk: lastOk
            ? Number(((Date.now() - lastOk) / 3_600_000).toFixed(2))
            : null,
        });
        await browserManager.invalidateAuth();
        resetGapiCache();
      },
    });
  } catch (e) {
    return {
      isError: true,
      content: [{ type: 'text', text: `Error: ${sanitizeError(e)}` }],
    };
  }
}

async function listResources() {
  return { resources: RESOURCES };
}

async function readResource(req) {
  const uri = req.params?.uri;
  if (uri === USAGE_RESOURCE_URI) {
    return { contents: [{ uri, mimeType: 'text/markdown', text: buildUsageDoc() }] };
  }
  throw new Error('Unknown resource: ' + uri);
}

/**
 * Build the MCP server (capabilities + handlers) WITHOUT attaching a
 * transport, so unit tests can import and introspect it.
 */
export function createServer() {
  const server = new Server(
    { name: pkg.name, version: pkg.version },
    { capabilities: { tools: {}, resources: {} } }
  );
  server.setRequestHandler(ListToolsRequestSchema, listTools);
  server.setRequestHandler(CallToolRequestSchema, callTool);
  server.setRequestHandler(ListResourcesRequestSchema, listResources);
  server.setRequestHandler(ReadResourceRequestSchema, readResource);
  return server;
}

// Attach the stdio transport only when this module IS the process entry
// (node src/server.js, incl. via npm bin symlink) — never on import.
function isDirectRun() {
  const arg = process.argv[1];
  if (!arg) return false;
  try {
    return realpathSync(arg) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return true; // unusual launcher — keep the historical attach behavior
  }
}

if (isDirectRun()) {
  const transport = new StdioServerTransport();
  await createServer().connect(transport);
  console.error('[holst-mcp] connected via stdio');
}
