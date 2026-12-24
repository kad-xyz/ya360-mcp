/**
 * Телемост: клиент закрытого API веб-версии (telemost.360.yandex.ru). Вход — cookie браузерной сессии Яндекса.
 * Два канала:
 * - HTTP `POST messenger.360.yandex.ru/api/`: поле формы request = {"method", "params"};
 * - WebSocket push.yandex.ru: whoami, history, push. Кадр — msgpack `1, [service, reqId, method]`,
 *   12 байт заголовка и JSON.
 * Протокол восстановлен по веб-клиенту 211.3.0, Яндекс может изменить его без предупреждения.
 */

import { randomInt, randomUUID } from 'node:crypto';
import WebSocket from 'ws';

const ORIGIN = 'https://telemost.360.yandex.ru';
const API_URL = 'https://messenger.360.yandex.ru/api/';
const XIVA_URL = 'wss://push.yandex.ru/v2/subscribe/websocket';
const XIVA_SERVICE = 'messenger-prod:version5*common+version5*main';
const USER_AGENT =
  'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 ' +
  '(KHTML, like Gecko) Chrome/140.0.0.0 Safari/537.36';
const ORIGIN_SERVICE_ID = 27;
const API_HEADERS = {
  'X-Application-Id': 'Yamb-web',
  'X-Origin-Service-ID': String(ORIGIN_SERVICE_ID),
  'X-Version': '5',
  Origin: ORIGIN,
  Referer: `${ORIGIN}/`,
  'User-Agent': USER_AGENT,
};
/** Поля конверта push — как их шлёт веб-клиент 212.6.0. */
const PUSH_USER_AGENT = 'telemost-web/212.6.0';
const PUSH_STATUSES = {
  0: 'UNCOMMITTED', 1: 'FULLY_COMMITTED', 2: 'UNIPROXY_COMMITTED', 3: 'FAILED', 4: 'NO_SUCH_CHAT', 5: 'NOT_LEADING',
  6: 'FOREIGN_PARTITION', 7: 'SENDER_NOT_IN_CHAT', 8: 'DUPLICATE', 9: 'POSTPROC_COMMITTED', 10: 'KIKIMR_WRITE_FAILED',
  11: 'MESSAGE_NOT_FOUND', 12: 'DEQUEUED_AFTER_ERROR', 13: 'BAD_REQUEST', 14: 'FILESHARE_FAILED',
  15: 'NO_PERMISSION', 16: 'CONFLICT', 17: 'NO_SUCH_USER', 18: 'THROTTLED',
};
/** Отправленное возвращается как FULLY_COMMITTED; повтор того же PayloadId — DUPLICATE, второго сообщения нет. */
const PUSH_COMMITTED = [1, 8];

const COOKIE_HINT = 'возможно, вход устарел: обнови cookie в YANDEX_TELEMOST_COOKIE или YANDEX_TELEMOST_COOKIE_FILE';

// ───────────────────────────────────────────── кадры

const DATA = 1;
const PROXY_STATUS = 2;
/** Веб-клиент пишет 5 в первый байт этого заголовка, остальные пустые. */
const PAYLOAD_HEADER = Buffer.from([5, ...Array(11).fill(0)]);

function packUint(n) {
  if (n < 0x80) return Buffer.from([n]);
  if (n < 0x100) return Buffer.from([0xcc, n]);
  const wide = n >= 0x10000;
  const buf = Buffer.alloc(wide ? 5 : 3);
  buf[0] = wide ? 0xce : 0xcd;
  buf.writeUIntBE(n, 1, wide ? 4 : 2);
  return buf;
}

/** Кадр запроса. Имена методов короче 32 байт — хватает fixstr. */
export function encodeFrame(reqId, method, body) {
  const name = Buffer.from(method);
  return Buffer.concat([
    Buffer.from([DATA, 0x93, 0]), packUint(reqId), Buffer.from([0xa0 | name.length]), name,
    PAYLOAD_HEADER, Buffer.from(JSON.stringify(body)),
  ]);
}

/** Одно значение msgpack: [значение, позиция после него]. Только то, что бывает в заголовках: числа, строки, массивы, nil, bool. */
function unpack(buf, pos) {
  const b = buf.readUInt8(pos);
  const at = pos + 1;
  const str = (length, start) => [buf.toString('utf8', start, start + length), start + length];
  const array = (length, start) => {
    const items = [];
    let next = start;
    while (items.length < length) {
      const [item, end] = unpack(buf, next);
      items.push(item);
      next = end;
    }
    return [items, next];
  };
  if (b < 0x80) return [b, at];
  if (b >= 0xe0) return [b - 0x100, at];
  if (b >= 0x90 && b < 0xa0) return array(b & 0x0f, at);
  if (b >= 0xa0 && b < 0xc0) return str(b & 0x1f, at);
  switch (b) {
    case 0xc0: return [null, at];
    case 0xc2: return [false, at];
    case 0xc3: return [true, at];
    case 0xcc: return [buf.readUInt8(at), at + 1];
    case 0xcd: return [buf.readUInt16BE(at), at + 2];
    case 0xce: return [buf.readUInt32BE(at), at + 4];
    case 0xcf: return [Number(buf.readBigUInt64BE(at)), at + 8];
    case 0xd0: return [buf.readInt8(at), at + 1];
    case 0xd1: return [buf.readInt16BE(at), at + 2];
    case 0xd2: return [buf.readInt32BE(at), at + 4];
    case 0xd3: return [Number(buf.readBigInt64BE(at)), at + 8];
    case 0xd9: return str(buf.readUInt8(at), at + 1);
    case 0xda: return str(buf.readUInt16BE(at), at + 2);
    case 0xdc: return array(buf.readUInt16BE(at), at + 2);
    default: throw new Error(`неизвестный тип msgpack 0x${b.toString(16)}`);
  }
}

/** Кадр ответа: данные вызова или статус прокси. */
export function decodeFrame(buffer) {
  try {
    const [kind, start] = unpack(buffer, 0);
    const [header, end] = unpack(buffer, start);
    if (kind === DATA) {
      return { kind: 'data', reqId: header[1], payload: JSON.parse(buffer.toString('utf8', end + PAYLOAD_HEADER.length)) };
    }
    if (kind === PROXY_STATUS) return { kind: 'status', reqId: header[0], code: header[1] };
    throw new Error(`неизвестный вид ${kind}`);
  } catch (err) {
    throw new Error(`не разобрать кадр Телемоста: ${err.message}`);
  }
}

// ───────────────────────────────────────────── cookie

/** Значение yandexuid: веб-клиент шлёт его как YandexUid, без него сервер не принимает отправку. */
export function browserId(cookie) {
  const m = /(?:^|;\s*)yandexuid=(\d+)/.exec(cookie);
  if (!m) throw new Error('в cookie Телемоста нет yandexuid — скопируй заголовок Cookie целиком (YANDEX_TELEMOST_COOKIE)');
  return m[1];
}

/** uid аккаунта: Session_id перечисляет вошедших как `|<uid>.`, первый — основной. */
export function sessionUid(cookie) {
  const m = /(?:^|;\s*)Session_id=[^;]*?\|(\d+)\./.exec(cookie);
  if (!m) throw new Error('в cookie Телемоста нет подходящего Session_id — скопируй заголовок Cookie целиком (YANDEX_TELEMOST_COOKIE)');
  return Number(m[1]);
}

/** Чужой текст для сообщения об ошибке: значения cookie вырезаны, длина ограничена. */
function redact(text, cookie) {
  const values = cookie.split(';').map((part) => part.slice(part.indexOf('=') + 1).trim()).filter((v) => v.length >= 6);
  return values.reduce((s, value) => s.replaceAll(value, '***'), String(text)).slice(0, 500);
}

// ───────────────────────────────────────────── соединение

const ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';

function xivaUrl(uid) {
  const session = Array.from({ length: 19 }, () => ALPHABET[randomInt(ALPHABET.length)]).join('');
  return `${XIVA_URL}?${new URLSearchParams({ service: XIVA_SERVICE, session, client: 'web_main', user: uid })}`;
}

function openSocket(url, options) {
  const socket = new WebSocket(url, options);
  // простаивающее соединение не должно держать процесс, когда клиент MCP уже отключился
  socket.on('upgrade', (res) => res.socket.unref());
  return socket;
}

/** Запрос ушёл, но ответа не будет: для отправки сообщения это не то же самое, что отказ. */
const unanswered = (message) => Object.assign(new Error(message), { unanswered: true });

/** Один WebSocket: ready — подтверждение подписки с её id, call — запрос с ответом по reqId, drop — оборвать самим. */
function openXiva({ cookie, connect, timeouts }) {
  const pending = new Map();
  let lastId = 0;
  let alive = true;
  let subscribed = false;
  let timer = null; // ожидание подписки, затем контроль тишины
  let refuse;
  const socket = connect(xivaUrl(sessionUid(cookie)), {
    headers: { Cookie: cookie, Origin: ORIGIN, 'User-Agent': USER_AGENT },
  });

  /** Соединению больше нельзя верить: ждущие вызовы отклоняются, следующий вызов откроет новое. */
  function fail(message) {
    if (!alive) return;
    alive = false;
    clearTimeout(timer);
    refuse(new Error(message));
    for (const { method, reject } of [...pending.values()]) reject(unanswered(`${method}: соединение с Телемостом оборвалось`));
    // не close(): мёртвая связь не ответит на прощание
    socket.terminate();
  }

  /**
   * Любой кадр сервера отодвигает срок: он сам шлёт {"operation":"ping"} раз в минуту, а на пинги WebSocket не отвечает.
   * Тишина дольше timeouts.idle — связь мертва (сон ноутбука, смена сети).
   */
  function watch() {
    clearTimeout(timer);
    if (alive) timer = setTimeout(() => fail('Телемост замолчал'), timeouts.idle).unref();
  }

  function call(method, body) {
    return new Promise((resolve, reject) => {
      if (!alive) throw new Error(`${method}: соединение с Телемостом закрыто`);
      const reqId = ++lastId;
      const settle = (done) => (value) => {
        clearTimeout(waiting);
        pending.delete(reqId);
        done(value);
      };
      const entry = { method, resolve: settle(resolve), reject: settle(reject) };
      const waiting = setTimeout(() => {
        entry.reject(unanswered(`${method}: Телемост не ответил вовремя`));
        fail('Телемост не ответил вовремя');
      }, timeouts.call);
      pending.set(reqId, entry);
      try {
        socket.send(encodeFrame(reqId, method, { RequestId: randomUUID(), ...body }));
      } catch (err) {
        entry.reject(new Error(`${method}: запрос не ушёл: ${redact(err.message, cookie)}`));
      }
    });
  }

  function receive(data) {
    let frame;
    try {
      frame = decodeFrame(data);
    } catch {
      return; // незнакомый кадр: чей он, неизвестно — вызов дождётся своего ответа или таймаута
    }
    const entry = pending.get(frame.reqId);
    if (!entry) return;
    if (frame.kind === 'data') entry.resolve(frame.payload);
    else entry.reject(new Error(`${entry.method}: прокси Телемоста вернул код ${frame.code}`));
  }

  const ready = new Promise((resolve, reject) => {
    refuse = reject;
    timer = setTimeout(() => fail('Телемост не подтвердил подписку вовремя'), timeouts.subscribe);

    socket.on('message', (data, isBinary) => {
      if (subscribed) watch();
      if (isBinary) return receive(data);
      let event;
      try {
        event = JSON.parse(data.toString());
      } catch {
        return;
      }
      if (event?.operation === 'subscribed') {
        subscribed = true;
        watch();
        resolve(event['subscription-id']);
      } else if (event?.operation === 'xivaws-error') {
        fail(`Телемост отказал в подключении: ${redact(data, cookie)} — ${COOKIE_HINT}`);
      }
    });
    socket.on('error', (err) => {
      const hint = /\b(401|403)\b/.test(err.message) ? ` — ${COOKIE_HINT}` : '';
      fail(`ошибка соединения с Телемостом: ${redact(err.message, cookie)}${hint}`);
    });
    socket.on('close', () => fail('соединение с Телемостом закрыто'));
  });
  return { ready, call, drop: fail, isAlive: () => alive };
}

// ───────────────────────────────────────────── клиент

/**
 * Клиент Телемоста: HTTP-запросы и сокет, который открывается при первой надобности и заново после обрыва.
 * cookie() вызывается перед каждым обращением: сменился — прежнее соединение рвётся и вход выполняется заново,
 * не читается — соединение рвётся, а вызов завершается ошибкой.
 * fetch, connect и timeouts (мс) подменяются в тестах.
 */
export function createTelemost({ cookie: readCookie, fetch: send = globalThis.fetch, connect = openSocket, timeouts }) {
  const limits = { subscribe: 10_000, call: 30_000, idle: 150_000, ...timeouts };
  let link = null; // { cookie, socket, ready } — последнее соединение, в том числе ещё открывается или уже оборвано
  let identity = null; // { cookie, me } — последний удачный вход и его cookie

  /** Cookie на сейчас. Соединение, открытое с другим, рвётся: старый вход не должен работать после замены. */
  async function currentCookie() {
    let cookie;
    try {
      cookie = await readCookie();
    } catch (err) {
      link?.socket.drop('cookie Телемоста больше не доступен');
      throw err;
    }
    if (link && link.cookie !== cookie) link.socket.drop('cookie Телемоста сменился — повтори вызов');
    return cookie;
  }

  async function api(method, params) {
    let cookie = await currentCookie();
    let me = identity?.me;
    // вход уже был, но с другим cookie: uid и организацию для заголовков узнаём заново
    if (identity && identity.cookie !== cookie) ({ cookie, me } = await session());
    const headers = { ...API_HEADERS, 'X-Request-Id': randomUUID(), 'X-Request-Attempt': '0', Cookie: cookie };
    if (me) {
      headers['X-Uid'] = String(me.uid);
      headers['X-Ya-Organization-Id'] = String(me.organization_id);
    }
    const body = new FormData();
    body.append('request', JSON.stringify({ method, params }));
    let res;
    let text;
    try {
      // без перехода по перенаправлениям: устаревший вход ведёт на страницу паспорта
      res = await send(API_URL, { method: 'POST', headers, body, redirect: 'manual', signal: AbortSignal.timeout(limits.call) });
      text = await res.text();
    } catch (err) {
      // текст ошибки fetch не показываем: о негодном заголовке она пишет вместе с его значением
      throw new Error(`${method}: нет ответа от Телемоста (${err.cause?.code ?? err.name})`);
    }
    if (!res.ok) {
      const expired = [401, 403].includes(res.status) || (res.status >= 300 && res.status < 400);
      throw new Error(`${method}: Телемост ответил ${res.status}${expired ? ` — ${COOKIE_HINT}` : ''}`);
    }
    let answer = null;
    try {
      answer = JSON.parse(text);
    } catch {
      // не JSON — ошибка ниже
    }
    if (answer?.status !== 'ok') throw new Error(`${method}: Телемост вернул ошибку: ${redact(text, cookie)} — ${COOKIE_HINT}`);
    return answer.data ?? {};
  }

  async function login(cookie, socket) {
    try {
      const subscriptionId = await socket.ready;
      const { UserInfo: info } = await socket.call('whoami', {});
      if (!info) throw new Error('whoami: в ответе Телемоста нет UserInfo');
      if (!info.Uid) throw new Error(`whoami: в ответе Телемоста нет uid — ${COOKIE_HINT}`);
      const organization = info.OrganizationInfos?.[0];
      const me = {
        uid: info.Uid,
        guid: info.Guid,
        name: info.DisplayName,
        email: info.Email,
        organization_id: organization?.OrganizationId ?? 0,
        organization: organization?.OrganizationName,
      };
      identity = { cookie, me };
      return { cookie, me, subscriptionId, call: socket.call };
    } catch (err) {
      socket.drop('вход в Телемост не удался');
      throw err;
    }
  }

  /** Живое соединение с нынешним cookie; одновременные вызовы ждут одного и того же входа. */
  async function session() {
    const cookie = await currentCookie();
    if (!link?.socket.isAlive()) {
      const socket = openXiva({ cookie, connect, timeouts: limits });
      link = { cookie, socket, ready: login(cookie, socket) };
    }
    return link.ready;
  }

  return {
    api,

    /** Ошибка, если с нынешним cookie отправить нельзя. Для проверки до того, как спрашивать пользователя. */
    async assertCanPush() {
      browserId(await currentCookie());
    },

    fanout: async (method, body) => (await session()).call(method, body),

    /**
     * Отправляет одно ClientMessage.Plain. Никогда не повторяет сама: повтор мог бы отправить сообщение дважды.
     * signal — отмена вызова: проверяется после подключения, перед самой отправкой.
     * uid — от чьего имени согласовано сообщение: если cookie сменили на чужой, оно не уйдёт.
     */
    async push(plain, { signal, uid } = {}) {
      const opened = await session();
      if (signal?.aborted) throw new Error('вызов отменён — сообщение не отправлено');
      if (uid !== undefined && opened.me.uid !== uid) {
        throw new Error('сообщение не отправлено: вход в Телемост сменился на другой аккаунт — подготовь сообщение заново');
      }
      if (!opened.subscriptionId) throw new Error('Телемост не прислал id подписки — отправить сообщение нельзя');
      const body = {
        ClientTransportId: { XivaSubscriptionId: opened.subscriptionId },
        UserAgent: PUSH_USER_AGENT,
        ClientMessage: { Plain: plain, LogData: { YandexUid: browserId(opened.cookie) } },
        Meta: { Origin: ORIGIN_SERVICE_ID },
        ClientSupportedFeatures: 0,
      };
      let result;
      try {
        result = await opened.call('push', body);
      } catch (err) {
        if (!err.unanswered) throw err;
        throw new Error('Телемост не ответил на отправку: сообщение могло уйти — перечитай чат перед повтором');
      }
      if (!PUSH_COMMITTED.includes(result.Status)) {
        throw new Error(`сообщение не отправлено: ${PUSH_STATUSES[result.Status] ?? result.Status}`);
      }
      return result;
    },

    /** Кто вошёл: { uid, guid, name, email, organization_id, organization }. */
    async me() {
      return (await session()).me;
    },
  };
}
