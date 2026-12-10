'use strict';

/*
 * Telegram bot: current and upcoming utility outages in Sovetsky district,
 * Novosibirsk. Uses the public ArcGIS REST layer from map.novo-sibirsk.ru.
 * Requires Node.js 18+ (tested with the built-in fetch available in Node 24).
 * No third-party npm dependencies.
 */

const fs = require('node:fs/promises');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = __dirname;
const ENV_FILE = path.join(ROOT, '.env');
const DEFAULT_LAYER_URL = 'https://map.novo-sibirsk.ru/elitegis/rest/services/maps/disconnections/MapServer/101';
const TIME_ZONE = 'Asia/Novosibirsk';

loadEnvFile();
const STATE_FILE = process.env.STATE_FILE
  ? path.resolve(ROOT, process.env.STATE_FILE)
  : path.join(ROOT, 'state.json');

const CONFIG = {
  botToken: process.env.TELEGRAM_BOT_TOKEN || '',
  chatId: process.env.TELEGRAM_CHAT_ID || '',
  layerUrl: (process.env.MAP_LAYER_URL || DEFAULT_LAYER_URL).replace(/\/$/, ''),
  district: process.env.DISTRICT_NAME || 'Советский район',
  pollMinutes: positiveNumber(process.env.POLL_INTERVAL_MINUTES, 5),
  pageSize: positiveNumber(process.env.PAGE_SIZE, 500),
  initialMode: (process.env.INITIAL_SNAPSHOT_MODE || 'send').toLowerCase(),
  timezone: process.env.TIME_ZONE || TIME_ZONE,
  requestTimeoutMs: positiveNumber(process.env.REQUEST_TIMEOUT_MS, 25000),
};

const CURRENT_CATEGORY = 2;
const FUTURE_CATEGORY = 3;
const REFRESH_CALLBACK = 'refresh_outages';
const REFRESH_KEYBOARD = {
  inline_keyboard: [[{ text: '🔄 Проверить отключения сейчас', callback_data: REFRESH_CALLBACK }]],
};
const REQUIRED_FIELDS = [
  'address', 'geocoded_address', 'district_name', 'system_id', 'type_id',
  'start_date', 'end_date', 'description', 'time_category'
];

function loadEnvFile() {
  try {
    const text = require('node:fs').readFileSync(ENV_FILE, 'utf8');
    for (const rawLine of text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      const index = line.indexOf('=');
      if (index < 1) continue;
      const key = line.slice(0, index).trim();
      let value = line.slice(index + 1).trim();
      if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = value;
    }
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}

function positiveNumber(value, fallback) {
  const number = Number(value);
  return Number.isFinite(number) && number > 0 ? number : fallback;
}

function log(...args) {
  const stamp = new Intl.DateTimeFormat('ru-RU', {
    timeZone: CONFIG.timezone,
    dateStyle: 'short',
    timeStyle: 'medium',
  }).format(new Date());
  console.log(`[${stamp}]`, ...args);
}

function escapeHtml(value) {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function normalizeText(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function sha256(value) {
  return crypto.createHash('sha256').update(String(value)).digest('hex');
}

function makeUrl(base, params) {
  const url = new URL(base);
  for (const [key, value] of Object.entries(params)) {
    if (value !== undefined && value !== null) url.searchParams.set(key, String(value));
  }
  return url;
}

async function getJson(url, label = 'запрос к карте') {
  let response;
  try {
    response = await fetch(url, {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
      signal: AbortSignal.timeout(CONFIG.requestTimeoutMs),
    });
  } catch (error) {
    const detail = error.cause?.code || error.cause?.message || error.message;
    throw new Error(`${label}: не удалось подключиться к серверу карты (${detail}). Проверьте интернет-соединение и доступность map.novo-sibirsk.ru.`);
  }

  if (!response.ok) {
    throw new Error(`${label}: HTTP ${response.status} ${response.statusText}`);
  }

  const data = await response.json();
  if (data.error) {
    const details = Array.isArray(data.error.details) ? data.error.details.join('; ') : '';
    throw new Error(`${label}: ${data.error.message || 'ошибка ArcGIS'}${details ? ` (${details})` : ''}`);
  }
  return data;
}

async function queryLayer(params) {
  const url = makeUrl(`${CONFIG.layerUrl}/query`, { f: 'json', ...params });
  return getJson(url, 'чтение слоя отключений');
}

async function getLayerData() {
  const metadata = await getJson(makeUrl(CONFIG.layerUrl, { f: 'pjson' }), 'получение описания слоя');
  const fields = Array.isArray(metadata.fields) ? metadata.fields : [];
  const available = new Set(fields.map(field => field.name));
  const missing = REQUIRED_FIELDS.filter(name => !available.has(name));
  if (missing.length) {
    throw new Error(`В слое не найдены обязательные поля: ${missing.join(', ')}. Проверьте адрес слоя карты.`);
  }

  const objectIdField = metadata.objectIdField || metadata.objectIdFieldName ||
    (fields.find(field => field.type === 'esriFieldTypeOID') || {}).name;
  if (!objectIdField) throw new Error('В описании слоя не найдено поле идентификатора объекта (ObjectID).');

  const where = `district_name = '${CONFIG.district.replace(/'/g, "''")}' AND time_category IN (${CURRENT_CATEGORY},${FUTURE_CATEGORY}) AND type_id IS NOT NULL`;
  const countResult = await queryLayer({
    where,
    returnCountOnly: 'true',
    returnGeometry: 'false',
  });
  const expectedCount = Number(countResult.count || 0);

  if (expectedCount === 0) {
    return { metadata, features: [], expectedCount, where };
  }

  // First try ArcGIS' ID-only response. If it is complete, fetch those IDs in
  // small batches. Otherwise fall back to keyset pagination by ObjectID.
  const idResult = await queryLayer({
    where,
    returnIdsOnly: 'true',
    returnGeometry: 'false',
  });
  const ids = Array.isArray(idResult.objectIds) ? idResult.objectIds : [];
  const outFields = [objectIdField, ...REQUIRED_FIELDS].filter((name, index, list) => list.indexOf(name) === index).join(',');
  const features = [];

  if (ids.length === expectedCount) {
    for (let index = 0; index < ids.length; index += 200) {
      const batch = ids.slice(index, index + 200);
      const result = await queryLayer({
        objectIds: batch.join(','),
        outFields,
        returnGeometry: 'false',
      });
      features.push(...(result.features || []));
      log(`Загружено объектов: ${features.length}/${expectedCount}`);
    }
  } else {
    log(`ID-only вернул ${ids.length} ID из ${expectedCount}; включаю постраничную загрузку.`);
    let lastId = null;
    const pageSize = Math.min(CONFIG.pageSize, Number(metadata.maxRecordCount) || CONFIG.pageSize);
    let guard = 0;

    while (features.length < expectedCount) {
      const pageWhere = lastId === null ? where : `${where} AND ${objectIdField} > ${Number(lastId)}`;
      const result = await queryLayer({
        where: pageWhere,
        outFields,
        returnGeometry: 'false',
        orderByFields: `${objectIdField} ASC`,
        resultRecordCount: pageSize,
      });
      const page = result.features || [];
      if (!page.length) break;

      const pageIds = page.map(feature => feature.attributes?.[objectIdField]).filter(value => value !== undefined && value !== null);
      if (pageIds.length !== page.length) {
        throw new Error(`Не удалось прочитать идентификаторы всех записей в порции (получено ${page.length}, ID ${pageIds.length}).`);
      }
      const nextLastId = Math.max(...pageIds.map(Number));
      if (!Number.isFinite(nextLastId) || (lastId !== null && nextLastId <= Number(lastId))) {
        throw new Error('Постраничная загрузка не продвигается по ObjectID; остановка, чтобы не обработать неполные данные.');
      }

      features.push(...page);
      lastId = nextLastId;
      log(`Загружено объектов: ${features.length}/${expectedCount}`);

      guard += 1;
      if (guard > 1000) throw new Error('Слишком много страниц данных; остановка по защитному лимиту.');
      if (page.length < pageSize) break;
    }
  }

  if (features.length !== expectedCount) {
    throw new Error(`Неполная выгрузка: сервер сообщил ${expectedCount} объектов, но получено ${features.length}. Состояние бота не будет обновлено.`);
  }

  return { metadata, features, expectedCount, where };
}

function getDomainName(metadata, fieldName, value) {
  const field = (metadata.fields || []).find(item => item.name === fieldName);
  const values = field?.domain?.codedValues;
  if (!Array.isArray(values)) return '';
  const match = values.find(item => String(item.code) === String(value));
  return match ? String(match.name) : '';
}

function parseDate(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number' || /^\d{10,13}$/.test(String(value))) {
    const number = Number(value);
    return number < 100000000000 ? number * 1000 : number;
  }

  const text = String(value).trim();
  const match = text.match(/^(\d{1,2})\.(\d{1,2})\.(\d{4})(?:[,\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (match) {
    // Map display timestamps use Novosibirsk local time (UTC+7).
    return Date.UTC(
      Number(match[3]), Number(match[2]) - 1, Number(match[1]),
      Number(match[4] || 0) - 7, Number(match[5] || 0), Number(match[6] || 0)
    );
  }

  const parsed = Date.parse(text);
  return Number.isNaN(parsed) ? null : parsed;
}

function formatDate(timestamp) {
  if (timestamp === null || timestamp === undefined) return 'дата не указана';
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: CONFIG.timezone,
    day: 'numeric', month: 'long', year: 'numeric',
  }).format(new Date(timestamp));
}

function formatTime(timestamp) {
  if (timestamp === null || timestamp === undefined) return 'время не указано';
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: CONFIG.timezone,
    hour: '2-digit', minute: '2-digit', hour12: false,
  }).format(new Date(timestamp));
}

function sameLocalDay(a, b) {
  if (a === null || b === null) return false;
  return formatDate(a) === formatDate(b);
}

function formatPeriod(start, end) {
  if (start === null && end === null) return 'не указан';
  if (start !== null && end !== null && sameLocalDay(start, end)) {
    return `${formatDate(start)}, с ${formatTime(start)} до ${formatTime(end)}`;
  }
  if (start !== null && end !== null) {
    return `${formatDate(start)} в ${formatTime(start)} — ${formatDate(end)} в ${formatTime(end)}`;
  }
  if (start !== null) return `с ${formatDate(start)} в ${formatTime(start)}`;
  return `до ${formatDate(end)} в ${formatTime(end)}`;
}

function serviceInGenitive(systemName) {
  const value = normalizeText(systemName).toLowerCase();
  const known = new Map([
    ['электроснабжение', 'электроэнергии'],
    ['холодное водоснабжение', 'холодного водоснабжения'],
    ['горячее водоснабжение', 'горячего водоснабжения'],
    ['водоснабжение', 'водоснабжения'],
    ['теплоснабжение', 'отопления'],
    ['газоснабжение', 'газоснабжения'],
    ['водоотведение', 'водоотведения'],
  ]);
  return known.get(value) || (value ? value.toLowerCase() : 'коммунальной услуги');
}

function cleanAddress(value) {
  return normalizeText(value).replace(/\s*\(Советский район\)\s*$/i, '').trim();
}

// Собирает адреса одной улицы в одну строку:
// «Ученых улица, 3, 5, 7». Если адрес не удаётся разобрать,
// он остаётся отдельной строкой, чтобы не потерять исходные данные.
function formatAddressLines(addresses) {
  const streets = new Map();
  const unparsed = [];

  for (const address of addresses) {
    const comma = address.lastIndexOf(',');
    if (comma < 1 || comma === address.length - 1) {
      unparsed.push(address);
      continue;
    }

    const street = address.slice(0, comma).trim();
    const house = address.slice(comma + 1).trim();
    if (!street || !house) {
      unparsed.push(address);
      continue;
    }

    if (!streets.has(street)) streets.set(street, new Set());
    streets.get(street).add(house);
  }

  const lines = [...streets.entries()]
    .sort(([a], [b]) => a.localeCompare(b, 'ru'))
    .map(([street, houses]) => `• ${street}, ${[...houses].sort((a, b) => a.localeCompare(b, 'ru', { numeric: true })).join(', ')}`);

  unparsed.sort((a, b) => a.localeCompare(b, 'ru'));
  lines.push(...unparsed.map(address => `• ${address}`));
  return lines;
}

function makeEvents(metadata, features) {
  const groups = new Map();
  const now = Date.now();

  for (const feature of features) {
    const attributes = feature.attributes || {};
    const startMs = parseDate(attributes.start_date);
    const endMs = parseDate(attributes.end_date);
    const category = Number(attributes.time_category);
    const currentByTime = startMs !== null && endMs !== null && startMs <= now && endMs >= now;
    const status = category === CURRENT_CATEGORY || currentByTime ? 'current' : 'future';

    const systemId = attributes.system_id ?? '';
    const typeId = attributes.type_id ?? '';
    const systemName = getDomainName(metadata, 'system_id', systemId) || String(systemId || 'Коммунальная услуга');
    const typeName = getDomainName(metadata, 'type_id', typeId) || String(typeId || 'Отключение');
    const description = normalizeText(attributes.description);
    const address = cleanAddress(attributes.address || attributes.geocoded_address || '');

    // There is no separate incident/group ID in the public layer's table.
    // Same service, type, start moment and reason are treated as one event.
    const stableKey = sha256([
      String(systemId), String(typeId), String(startMs ?? ''), description.toLocaleLowerCase('ru-RU')
    ].join('|'));

    if (!groups.has(stableKey)) {
      groups.set(stableKey, {
        id: stableKey,
        systemId,
        typeId,
        systemName,
        typeName,
        description,
        startMs,
        endMs,
        status,
        categories: new Set(),
        addresses: new Set(),
        recordCount: 0,
      });
    }

    const group = groups.get(stableKey);
    group.recordCount += 1;
    if (address) group.addresses.add(address);
    if (category) group.categories.add(category);
    if (group.endMs === null || (endMs !== null && endMs > group.endMs)) group.endMs = endMs;
    if (status === 'current') group.status = 'current';
  }

  return [...groups.values()].map(group => {
    const event = {
      ...group,
      categories: [...group.categories].sort((a, b) => a - b),
      addresses: [...group.addresses].sort((a, b) => a.localeCompare(b, 'ru')),
    };
    const digestPayload = {
      typeId: event.typeId,
      systemId: event.systemId,
      startMs: event.startMs,
      endMs: event.endMs,
      status: event.status,
      description: event.description,
      categories: event.categories,
      addresses: event.addresses,
    };
    event.digest = sha256(JSON.stringify(digestPayload));
    return event;
  }).sort((a, b) => (a.startMs || 0) - (b.startMs || 0));
}

function buildTitle(event, isUpdate) {
  const service = serviceInGenitive(event.systemName);
  let title;
  if (event.status === 'current') {
    const kind = /аварийн/i.test(event.typeName) ? 'аварийное отключение' : 'отключение';
    title = `В Советском районе действует ${kind} ${service}`;
  } else {
    const date = event.startMs !== null ? formatDate(event.startMs) : 'в ближайшее время';
    if (/аварийн/i.test(event.typeName)) {
      title = `В Советском районе ожидается ${date} аварийное отключение ${service}`;
    } else {
      title = `В Советском районе ${date} запланировано отключение ${service}`;
    }
  }
  return isUpdate ? `Обновление: ${title.charAt(0).toLowerCase()}${title.slice(1)}` : title;
}

function buildIntro(event, isUpdate) {
  const title = buildTitle(event, isUpdate);
  const reason = event.description || 'Причина в карточке отключения не указана.';
  const shortenedReason = reason.length > 1300 ? reason.slice(0, 1297) + '...' : reason;
  const restoration = event.endMs !== null
    ? `${formatDate(event.endMs)} в ${formatTime(event.endMs)}`
    : 'срок не указан на карте';
  const period = formatPeriod(event.startMs, event.endMs);

  const lines = [
    `<b>${escapeHtml(title)}</b>`,
    '',
    `<b>Причина:</b> ${escapeHtml(shortenedReason)}`,
    `<b>Тип:</b> ${escapeHtml(event.typeName)}`,
    `<b>Период отключения:</b> ${escapeHtml(period)}`,
    `<b>Планируемое восстановление:</b> ${escapeHtml(restoration)}`,
    `<b>Затронуто адресов:</b> ${event.addresses.length}`,
  ];
  return lines.join('\n');
}

function splitEventMessages(event, isUpdate) {
  const maxLength = 3600; // safely below Telegram's 4096-character message limit
  const intro = buildIntro(event, isUpdate);
  const addressLines = event.addresses.length
    ? formatAddressLines(event.addresses).map(line => escapeHtml(line))
    : ['Адреса в данных карты не указаны.'];

  const chunks = [];
  let current = [];
  let currentLength = 0;
  let chunkIndex = 0;

  for (const line of addressLines) {
    const heading = `<b>Адреса (${chunkIndex + 1}):</b>`;
    const prefixLength = chunkIndex === 0
      ? intro.length + 2 + heading.length + 1
      : heading.length + 1;
    const available = maxLength - prefixLength;
    const lineLength = line.length + 2;

    if (current.length && currentLength + lineLength > available) {
      chunks.push(current);
      chunkIndex += 1;
      current = [];
      currentLength = 0;
    }

    const newHeading = `<b>Адреса (${chunkIndex + 1}):</b>`;
    const newPrefixLength = chunkIndex === 0
      ? intro.length + 2 + newHeading.length + 1
      : newHeading.length + 1;
    if (line.length + newPrefixLength > maxLength) {
      throw new Error(`Один адрес слишком длинный для сообщения Telegram: ${line.slice(0, 100)}`);
    }

    current.push(line);
    currentLength += lineLength;
  }
  if (current.length) chunks.push(current);

  const total = chunks.length;
  return chunks.map((chunk, index) => {
    const heading = `<b>Адреса (${index + 1}/${total}):</b>`;
    const prefix = index === 0 ? `${intro}\n\n${heading}` : heading;
    const message = `${prefix}\n${chunk.join('\n\n')}`;
    if (message.length > maxLength) {
      throw new Error(`Сообщение для события ${event.id} превышает безопасный лимит Telegram (${message.length} символов).`);
    }
    return message;
  });
}
async function telegramRequest(method, payload = {}) {
  if (!CONFIG.botToken) throw new Error('Не указан TELEGRAM_BOT_TOKEN в файле .env.');
  const url = `https://api.telegram.org/bot${CONFIG.botToken}/${method}`;
  let response;
  try {
    response = await fetch(url, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal: AbortSignal.timeout(CONFIG.requestTimeoutMs),
    });
  } catch (error) {
    const detail = error.cause?.code || error.cause?.message || error.message;
    throw new Error(`Не удалось подключиться к Telegram (${detail}).`);
  }
  const data = await response.json();
  if (!response.ok || !data.ok) {
    throw new Error(`Telegram ${method}: ${data.description || response.statusText || 'ошибка API'}`);
  }
  return data.result;
}

async function sendEvent(event, isUpdate) {
  if (!CONFIG.chatId) throw new Error('Не указан TELEGRAM_CHAT_ID в файле .env. Сначала выполните node bot.js --get-chat-id.');
  const messages = splitEventMessages(event, isUpdate);
  for (let index = 0; index < messages.length; index += 1) {
    await telegramRequest('sendMessage', {
      chat_id: CONFIG.chatId,
      text: messages[index],
      parse_mode: 'HTML',
      disable_web_page_preview: true,
      // Кнопка добавляется к первой части уведомления о событии.
      ...(index === 0 ? { reply_markup: REFRESH_KEYBOARD } : {}),
    });
    // Small delay reduces the risk of Telegram rate limits on large address lists.
    await new Promise(resolve => setTimeout(resolve, 350));
  }
}

function formatCheckedAt(date = new Date()) {
  return new Intl.DateTimeFormat('ru-RU', {
    timeZone: CONFIG.timezone,
    dateStyle: 'long',
    timeStyle: 'short',
  }).format(date);
}

async function sendCurrentSnapshot(chatId) {
  log('Получен запрос на принудительное обновление отключений.');
  const { metadata, features, expectedCount } = await getLayerData();
  const events = makeEvents(metadata, features);
  const current = events.filter(event => event.status === 'current');
  const future = events.filter(event => event.status === 'future');

  const header = [
    `<b>Актуальные отключения — ${escapeHtml(CONFIG.district)}</b>`,
    `Обновлено: ${escapeHtml(formatCheckedAt())}`,
    '',
    `<b>Действующие:</b> ${current.length}`,
    `<b>Предстоящие:</b> ${future.length}`,
    `<b>Адресных записей на карте:</b> ${expectedCount}`,
  ].join('\n');

  await telegramRequest('sendMessage', {
    chat_id: chatId,
    text: header,
    parse_mode: 'HTML',
    disable_web_page_preview: true,
    reply_markup: REFRESH_KEYBOARD,
  });

  if (!events.length) {
    await telegramRequest('sendMessage', {
      chat_id: chatId,
      text: 'На карте сейчас нет текущих или будущих отключений по выбранному району.',
      reply_markup: REFRESH_KEYBOARD,
    });
    log('Принудительная проверка завершена: отключений не найдено.');
    return;
  }

  for (const event of events) {
    const messages = splitEventMessages(event, false);
    for (const message of messages) {
      await telegramRequest('sendMessage', {
        chat_id: chatId,
        text: message,
        parse_mode: 'HTML',
        disable_web_page_preview: true,
      });
      await new Promise(resolve => setTimeout(resolve, 250));
    }
  }

  log(`Принудительная проверка завершена: текущих ${current.length}, будущих ${future.length}.`);
}

async function handleTelegramUpdate(update) {
  const callback = update.callback_query;
  if (callback && callback.data === REFRESH_CALLBACK) {
    const chatId = callback.message?.chat?.id;
    await telegramRequest('answerCallbackQuery', {
      callback_query_id: callback.id,
      text: 'Запрашиваю актуальные данные карты…',
    });
    if (chatId === undefined || String(chatId) !== String(CONFIG.chatId)) {
      log('Нажатие кнопки из чата, отличного от настроенного TELEGRAM_CHAT_ID, проигнорировано.');
      return;
    }
    try {
      await sendCurrentSnapshot(chatId);
    } catch (error) {
      log('ОШИБКА принудительной проверки:', error.message);
      await telegramRequest('sendMessage', {
        chat_id: chatId,
        text: `Не удалось получить актуальные отключения: ${error.message}`,
        reply_markup: REFRESH_KEYBOARD,
      });
    }
    return;
  }

  const message = update.message;
  const text = String(message?.text || '').trim().toLowerCase();
  if (message?.chat && (text === '/now' || text.startsWith('/now@') || text === '/start' || text.startsWith('/start@'))) {
    if (String(message.chat.id) !== String(CONFIG.chatId)) return;
    try {
      await sendCurrentSnapshot(message.chat.id);
    } catch (error) {
      log('ОШИБКА принудительной проверки:', error.message);
      await telegramRequest('sendMessage', {
        chat_id: message.chat.id,
        text: `Не удалось получить актуальные отключения: ${error.message}`,
        reply_markup: REFRESH_KEYBOARD,
      });
    }
  }
}

async function pollTelegramUpdates() {
  let offset = 0;
  log('Включено ожидание нажатий кнопки в Telegram.');

  while (true) {
    try {
      const updates = await telegramRequest('getUpdates', {
        offset,
        timeout: 20,
        allowed_updates: ['message', 'callback_query'],
      });
      for (const update of updates) {
        offset = Math.max(offset, Number(update.update_id) + 1);
        try {
          await handleTelegramUpdate(update);
        } catch (error) {
          log('Ошибка обработки команды Telegram:', error.message);
          console.error(error);
        }
      }
    } catch (error) {
      log('Ошибка получения команд Telegram:', error.message);
      await new Promise(resolve => setTimeout(resolve, 3000));
    }
  }
}

async function loadState() {
  try {
    const parsed = JSON.parse(await fs.readFile(STATE_FILE, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || !parsed.events) throw new Error('Неверная структура state.json');
    return parsed;
  } catch (error) {
    if (error.code === 'ENOENT') return { version: 1, initialized: false, events: {} };
    throw error;
  }
}

async function saveState(state) {
  const temporary = `${STATE_FILE}.tmp`;
  await fs.writeFile(temporary, JSON.stringify(state, null, 2), 'utf8');
  await fs.rename(temporary, STATE_FILE);
}

function pruneState(state) {
  const cutoff = Date.now() - 60 * 24 * 60 * 60 * 1000;
  for (const [id, saved] of Object.entries(state.events)) {
    const end = saved.event?.endMs;
    if (Number.isFinite(end) && end < cutoff) delete state.events[id];
  }
}

async function runCheckOnly() {
  const { metadata, features, expectedCount } = await getLayerData();
  const events = makeEvents(metadata, features);
  log(`В выборке: ${expectedCount} адресных объектов; сгруппировано в ${events.length} событий.`);
  console.table(events.map(event => ({
    статус: event.status === 'current' ? 'Текущее' : 'Будущее',
    начало: event.startMs ? `${formatDate(event.startMs)} ${formatTime(event.startMs)}` : '',
    окончание: event.endMs ? `${formatDate(event.endMs)} ${formatTime(event.endMs)}` : '',
    тип: event.typeName,
    услуга: event.systemName,
    адресов: event.addresses.length,
    причина: event.description.slice(0, 90),
  })));
  return { expectedCount, events };
}

async function pollOnce() {
  log(`Проверяю карту: ${CONFIG.district}.`);
  const { metadata, features, expectedCount } = await getLayerData();
  const events = makeEvents(metadata, features);
  log(`Сервер вернул ${expectedCount} адресных объектов; сформировано ${events.length} групп отключений.`);

  const state = await loadState();
  const firstRun = !state.initialized;
  let sentCount = 0;

  for (const event of events) {
    const previous = state.events[event.id];
    const isNew = !previous;
    const changed = previous && previous.digest !== event.digest;
    if (!isNew && !changed) continue;

    if (firstRun && CONFIG.initialMode === 'baseline') {
      state.events[event.id] = { digest: event.digest, event, savedAt: new Date().toISOString() };
      continue;
    }

    const isUpdate = !isNew;
    log(`${isNew ? 'Новое отключение' : 'Изменение отключения'}: ${event.systemName}; адресов: ${event.addresses.length}; ${event.description || 'без описания'}`);
    await sendEvent(event, isUpdate);
    state.events[event.id] = { digest: event.digest, event, savedAt: new Date().toISOString() };
    pruneState(state);
    await saveState(state);
    sentCount += 1;
  }

  state.initialized = true;
  state.lastSuccessfulPoll = new Date().toISOString();
  state.lastObjectCount = expectedCount;
  state.lastEventCount = events.length;
  pruneState(state);
  await saveState(state);

  if (firstRun && CONFIG.initialMode === 'baseline') {
    log('Первый снимок сохранён без отправки старых записей. Новые изменения будут приходить в Telegram.');
  } else if (sentCount === 0) {
    log('Новых изменений нет. Уведомления не отправлялись.');
  } else {
    log(`Отправлено уведомлений о событиях: ${sentCount}.`);
  }
}

async function showChatIds() {
  if (!CONFIG.botToken) throw new Error('Сначала впишите TELEGRAM_BOT_TOKEN в файл .env.');
  const result = await telegramRequest('getUpdates', { allowed_updates: ['message'], timeout: 0 });
  const chats = new Map();
  for (const update of result) {
    const message = update.message || update.edited_message;
    if (!message?.chat) continue;
    const chat = message.chat;
    const label = [chat.title, [chat.first_name, chat.last_name].filter(Boolean).join(' '), chat.username ? `@${chat.username}` : '']
      .filter(Boolean).join(' · ');
    chats.set(String(chat.id), label || 'Telegram chat');
  }

  if (!chats.size) {
    console.log('Пока нет сообщений боту. Откройте Telegram, найдите своего бота, нажмите Start или отправьте /start, затем повторите команду.');
    return;
  }
  console.log('\nНайденные чаты. Скопируйте нужный ID в TELEGRAM_CHAT_ID в файле .env:\n');
  for (const [id, label] of chats) console.log(`${id}   ${label}`);
  console.log('\nПосле этого запустите: npm start\n');
}

async function main() {
  const argument = process.argv[2];
  if (argument === '--get-chat-id') {
    await showChatIds();
    return;
  }
  if (argument === '--check') {
    await runCheckOnly();
    return;
  }
  if (argument === '--once') {
    await pollOnce();
    return;
  }

  if (!CONFIG.botToken) throw new Error('Не указан TELEGRAM_BOT_TOKEN в файле .env. Скопируйте .env.example в .env и заполните настройки.');
  if (!CONFIG.chatId) throw new Error('Не указан TELEGRAM_CHAT_ID в файле .env. Выполните node bot.js --get-chat-id.');
  if (!['send', 'baseline'].includes(CONFIG.initialMode)) {
    throw new Error('INITIAL_SNAPSHOT_MODE должен быть send или baseline.');
  }

  log(`Бот запущен. Проверка карты каждые ${CONFIG.pollMinutes} мин.; район: ${CONFIG.district}.`);
  let busy = false;

  const safePoll = async () => {
    if (busy) {
      log('Предыдущая проверка ещё выполняется; этот цикл пропускаю.');
      return;
    }
    busy = true;
    try {
      await pollOnce();
    } catch (error) {
      log('ОШИБКА проверки:', error.message);
      console.error(error);
    } finally {
      busy = false;
    }
  };

  await safePoll();
  setInterval(safePoll, CONFIG.pollMinutes * 60 * 1000);
  // Отдельный цикл принимает нажатия inline-кнопки, не мешая проверке карты.
  pollTelegramUpdates().catch(error => {
    log('Критическая ошибка обработчика Telegram:', error.message);
    console.error(error);
  });

  process.on('SIGINT', () => {
    log('Получен сигнал остановки.');
    process.exit(0);
  });
}

main().catch(error => {
  console.error('\nБот завершился с ошибкой:', error.message);
  process.exitCode = 1;
});
