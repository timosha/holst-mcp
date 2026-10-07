#!/usr/bin/env node
// Holst MCP server: read & write to Holst.so boards via a persistent Chromium profile.
// On first use, Chromium opens visibly so the user can log in; the profile keeps the session.

import { createRequire } from 'node:module';

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';

import {
  listBoards,
  getBoardContent,
  getBoardSummary,
  searchBoardText,
  addSticker,
  addObjects,
  addShape,
  addSimpleText,
  addArrow,
  addFrame,
  addStamp,
  updateText,
  deleteObject,
  moveObject,
  setColor,
  resizeObject,
  whoAmI,
  flushBoard,
} from './holst.js';

const require = createRequire(import.meta.url);
const pkg = require('../package.json');

const server = new Server(
  { name: pkg.name, version: pkg.version },
  { capabilities: { tools: {} } }
);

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
      'Полный сырой Yjs-дамп доски: все объекты (стикеры, секции, стрелки, тексты) с координатами, и все документы (тексты). Возвращает { meta, content: { documents, objects, ... } }.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string', description: 'UUID доски (из URL board/{id})' },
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
    name: 'holst_add_sticker',
    description:
      'Добавить стикер на доску. Изменения отправляются на сервер сразу, но НЕ ждут подтверждения синхронизации — для гарантии вызови holst_flush_board после серии записей. По умолчанию 192×192 в координатах x,y. Требуется чтобы пользователь имел права на запись (admin/editor). ' +
      'Если parentId не указан, объект автоматически привязывается к фрейму, содержащему его центр (наименьший содержащий; при равной площади — с большим zIndex).',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        text: { type: 'string', description: 'Текст стикера' },
        x: { type: 'number', description: 'X-координата на холсте' },
        y: { type: 'number', description: 'Y-координата на холсте' },
        width: { type: 'number', default: 192 },
        height: { type: 'number', default: 192 },
        parentId: {
          type: 'string',
          description: 'Parent frame id: объект будет принадлежать этому фрейму и двигаться вместе с ним. Если не указан — авто-привязка к содержащему центр фрейму.',
        },
      },
      required: ['boardId', 'text', 'x', 'y'],
      additionalProperties: false,
    },
  },
  {
    name: 'holst_add_objects',
    description:
      'Массовое создание объектов (стикеры, фигуры, текст, стрелки, фреймы, штампы) за один round-trip. ~10-20x быстрее, чем вызывать add_sticker / add_shape / и т.п. N раз. Используй для bulk-создания. Изменения отправляются сразу, но НЕ ждут подтверждения синхронизации — вызови holst_flush_board после серии записей. ' +
      'Стрелки: x/y не обязательны (position {0,0}, геометрия живёт в концах). Концы стрелки: { ref: <индекс items> } — ссылка на элемент этой же партии, { objectId } — авто-якорь на границе объекта (середина стороны, обращённой ко второму концу), { x, y } — свободная точка. ' +
      'Пример партии: [{ "type": "shape", "x": 0, "y": 0, "text": "A" }, { "type": "shape", "x": 400, "y": 0, "text": "B" }, { "type": "arrow", "extraFields": { "start": { "ref": 0 }, "end": { "ref": 1 } } }]. ' +
      'simple-text без явных width/height — якорь по центру + предупреждение. Несуществующий objectId в конце стрелки — не ошибка: якорь {0.5,0.5} + предупреждение (warnings) в ответе. ' +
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
                  '{ shapeType: "round-rect", fillColor: { color: "blue6" }, strokeColor: { color: "gray12" }, strokeWidth: 2, fixedSize: true } для shape; ' +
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
      'Изменить текст существующего объекта (стикер, секция-заголовок, простой текст). objectId берётся из get_board_content.',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        objectId: { type: 'string' },
        text: { type: 'string' },
      },
      required: ['boardId', 'objectId', 'text'],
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
    name: 'holst_add_shape',
    description:
      'Добавить shape (фигуру) с текстовым лейблом — используется для секций-заголовков. По умолчанию белый прямоугольник с серой рамкой 240×48. Для других цветов: yellow6, blue6, green6, red6, orange8, gray12 и т.п. ' +
      'Если parentId не указан, объект автоматически привязывается к фрейму, содержащему его центр (наименьший содержащий).',
    inputSchema: {
      type: 'object',
      properties: {
        boardId: { type: 'string' },
        text: { type: 'string', description: 'Текст внутри фигуры' },
        x: { type: 'number' },
        y: { type: 'number' },
        width: { type: 'number', default: 240 },
        height: { type: 'number', default: 48 },
        shapeType: { type: 'string', default: 'square', description: 'square, circle, round-rect, rhombus, triangle' },
        fillColor: { type: 'string', default: 'white6' },
        strokeColor: { type: 'string', default: 'gray12' },
        strokeWidth: { type: 'number', default: 2 },
        fixedSize: { type: 'boolean', default: true },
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
        text: { type: 'string' },
        x: { type: 'number' },
        y: { type: 'number' },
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
      'Write-инструменты (add_sticker, add_shape, add_simple_text, update_text, ' +
      'add_frame, add_stamp, move_object, resize_object, set_color, delete_object) ' +
      'возвращаются сразу после отправки мутаций и НЕ ждут подтверждения синхронизации. ' +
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
];

server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  try {
    let result;
    switch (name) {
      case 'holst_whoami':
        result = await whoAmI();
        break;
      case 'holst_list_boards':
        result = await listBoards();
        break;
      case 'holst_get_board_content':
        result = await getBoardContent(args.boardId);
        break;
      case 'holst_get_board_summary':
        result = await getBoardSummary(args.boardId);
        break;
      case 'holst_search_text':
        result = await searchBoardText(args.boardId, args.query);
        break;
      case 'holst_add_sticker':
        result = await addSticker(args.boardId, args);
        break;
      case 'holst_add_objects':
        result = await addObjects(args.boardId, args.items);
        break;
      case 'holst_update_text':
        result = await updateText(args.boardId, args.objectId, args.text);
        break;
      case 'holst_delete_object':
        result = await deleteObject(args.boardId, args.objectId);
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
      default:
        throw new Error('Unknown tool: ' + name);
    }
    // For summary, return text directly. For everything else — JSON.
    if (name === 'holst_get_board_summary' && result?.summary) {
      return {
        content: [{ type: 'text', text: result.summary }],
      };
    }
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
    };
  } catch (e) {
    return {
      isError: true,
      content: [{ type: 'text', text: `Error: ${e.message}` }],
    };
  }
});

const transport = new StdioServerTransport();
await server.connect(transport);
console.error('[holst-mcp] connected via stdio');
