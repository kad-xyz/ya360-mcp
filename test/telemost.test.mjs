/** Телемост: представления сообщений, чатов и людей, кадры протокола и клиент на поддельных fetch и сокете. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { z } from 'zod';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { ElicitRequestSchema } from '@modelcontextprotocol/sdk/types.js';
import { encodeFrame, decodeFrame, browserId, sessionUid, createTelemost } from '../src/telemost-client.mjs';
import { iso, toMcs, compact, threadId, messageView, chatView, userView } from '../src/telemost-views.mjs';
import { loadConfig, readCookieFile, writeSettings, SECRETS } from '../src/config.mjs';
import { gate, parsePermissions } from '../src/permissions.mjs';
import { createStore } from '../src/telemost-store.mjs';
import { registerTelemost } from '../src/telemost.mjs';
import { createDrafts, excerpt, hidden, lookAlike, mixedScript, oneLine } from '../src/telemost-send.mjs';

const TZ = 'Europe/Moscow';
const TS = 1789984400000000; // 2026-09-21T12:53:20+03:00

// ───────────────────────────────────────────── представления

test('телемост: id треда — как у веб-клиента', () => {
  assert.equal(threadId('0/0/group', 1790000000000000), '100/0/group_1790000000000000');
  assert.equal(threadId('7/1/x', 5), '107/1/x_5');
  assert.equal(threadId('guid-a_guid-b', 5), '110/0/guid-a_guid-b_5');
});

test('телемост: время — микросекунды и ISO 8601 в поясе', () => {
  assert.equal(toMcs('1790000000000000'), 1790000000000000);
  assert.equal(toMcs(1790000000000000), 1790000000000000);
  assert.equal(toMcs('2026-09-21T12:53:20+03:00'), TS);
  assert.equal(toMcs('2026-09-21'), new Date(2026, 8, 21).getTime() * 1000, 'дата без времени — местная полночь');
  assert.equal(toMcs('2026-09-21 12:53:20.5+0300'), TS + 500_000);
  assert.equal(toMcs('2026-09-21T09:53Z'), TS - 20_000_000);
  assert.equal(toMcs('2028-02-29'), new Date(2028, 1, 29).getTime() * 1000);
  assert.equal(toMcs('2026-09-21T10:00'), new Date(2026, 8, 21, 10).getTime() * 1000, 'без смещения — местное время');
  assert.equal(iso(TS, TZ), '2026-09-21T12:53:20+03:00');
  assert.equal(iso(TS + 999999, TZ), '2026-09-21T12:53:20+03:00');
  assert.equal(iso(TS, 'UTC'), '2026-09-21T09:53:20+00:00');
  assert.equal(iso(TS, 'America/St_Johns'), '2026-09-21T07:23:20-02:30');
  assert.equal(iso(0, TZ), null);
  assert.equal(iso(undefined, TZ), null);
});

test('телемост: время не в ISO 8601 и несуществующие даты — ошибка, а не другая дата', () => {
  const wrong = [
    'вчера', 'вчера 10', '2026-02-31', '2026-02-29T10:00:00Z', '2026-13-01', '2026-00-10', '2026-09-00',
    '2026-09-21T24:00', '2026-09-21T10:60', '2026-09-21T10:00:00+99:00', 'Sep 21 2026', '2026-9-1', '',
  ];
  for (const value of wrong) assert.throws(() => toMcs(value), (err) => err.message.includes(`не понимаю время «${value}»`), value);
});

test('телемост: пустые поля убираются', () => {
  assert.deepEqual(compact({ a: 0, b: '', c: [], d: false, e: null, f: 'x', g: [1] }), { f: 'x', g: [1] });
  assert.deepEqual(compact({ a: undefined, b: true, c: -1 }), { b: true, c: -1 });
});

test('телемост: сообщение — текст, вложения, цитаты, пересланное и тред', () => {
  const view = messageView({
    ServerMessageInfo: {
      Timestamp: TS,
      From: { DisplayName: 'Анна', Guid: 'g-1' },
      ThreadState: { LastSeqNo: 3, LastTsMcs: TS + 60_000_000 },
    },
    ClientMessage: {
      Plain: {
        ChatId: '0/0/group',
        Text: { MessageText: 'привет' },
        MiscFile: { FileInfo: { Name: 'a.pdf' } },
        Image: { FileInfo: { Name: 'b.png' } },
        Gallery: { Text: 'подпись', Items: [{ Image: { FileInfo: { Name: 'c.png' } } }, { Video: {} }] },
        ForwardedMessageStyles: [{ Quote: 'цитата' }, {}],
      },
    },
    ForwardedMessages: [
      { ServerMessageInfo: { From: { DisplayName: 'Борис' } }, Payload: { Text: { MessageText: 'текст' } } },
      { ServerMessageInfo: { From: { DisplayName: 'Вера' } }, Payload: { MiscFile: { FileInfo: { Name: 'd.doc' } } } },
      { ServerMessageInfo: { From: { DisplayName: 'Глеб' } }, Payload: {} },
    ],
  }, TZ);
  assert.deepEqual(view, {
    chat_id: '0/0/group',
    ts: '2026-09-21T12:53:20+03:00',
    ts_mcs: TS,
    author: 'Анна',
    author_guid: 'g-1',
    text: 'привет',
    files: ['a.pdf', 'b.png', 'c.png'],
    quotes: ['цитата'],
    forwarded: ['Борис: текст', 'Вера: d.doc', 'Глеб: (attachment)'],
    thread: { id: `100/0/group_${TS}`, replies: 3, last_reply_at: '2026-09-21T12:54:20+03:00' },
  });
});

test('телемост: сообщение без ThreadState, удалённое и подпись галереи', () => {
  const message = (info, plain) => messageView({
    ServerMessageInfo: { Timestamp: TS, From: { DisplayName: 'Анна', Guid: 'g-1' }, ...info },
    ClientMessage: { Plain: { ChatId: 'c', ...plain } },
  }, TZ);
  const base = { chat_id: 'c', ts: '2026-09-21T12:53:20+03:00', ts_mcs: TS, author: 'Анна', author_guid: 'g-1' };
  assert.deepEqual(message({}, { Text: { MessageText: 'да' } }), { ...base, text: 'да' });
  assert.deepEqual(message({ ThreadState: { LastSeqNo: 0 } }, {}), base);
  assert.deepEqual(message({ Deleted: true }, {}), { ...base, deleted: true });
  assert.deepEqual(message({}, { Gallery: { Text: 'подпись', Items: [] } }), { ...base, text: 'подпись' });
});

test('телемост: системное сообщение', () => {
  const system = (SystemMessage) => messageView({
    ServerMessageInfo: { Timestamp: TS },
    ClientMessage: { SystemMessage: { ChatId: '0/0/group', ...SystemMessage } },
  }, TZ);
  const view = system({
    ParticipantsChangedDiff: { AddedUsers: [{ DisplayName: 'Анна' }], RemovedUsers: [{ DisplayName: 'Борис' }] },
    ChatInfoDiff: { Name: 'Новое' },
  });
  assert.equal(view.chat_id, '0/0/group');
  assert.equal(view.system, 'added Анна, removed Борис, renamed the chat to «Новое»');
  assert.equal(system({}).system, 'system event');
});

test('телемост: чат — группа, личный, непрочитанное и имя по умолчанию', () => {
  assert.deepEqual(chatView({
    ChatId: '0/0/group',
    ChatInfo: { Name: 'Команда', Description: 'о работе', MemberCount: 5 },
    LastTsMcs: TS, LastSeqNo: 10, LastSeenByMeSeqNo: 7, Muted: true,
  }, TZ), {
    chat_id: '0/0/group', name: 'Команда', kind: 'group', description: 'о работе', members: 5,
    last_message_at: '2026-09-21T12:53:20+03:00', unread: 3, muted: true,
  });
  assert.deepEqual(chatView({ ChatId: 'a_b', PartnerInfo: { DisplayName: 'Анна' }, LastSeqNo: 2, LastSeenByMeSeqNo: 5 }, TZ), {
    chat_id: 'a_b', name: 'Анна', kind: 'private',
  });
  assert.deepEqual(chatView({ ChatId: 'c', PartnerInfo: {} }, TZ), { chat_id: 'c', name: 'c', kind: 'group' });
});

test('телемост: человек', () => {
  assert.deepEqual(userView({
    guid: 'g-1', display_name: 'Анна', email: 'a@example.com', is_robot: false,
    employee_info: { position: 'инженер', department: { name: 'разработка' } },
  }), { guid: 'g-1', name: 'Анна', email: 'a@example.com', position: 'инженер', department: 'разработка' });
  assert.deepEqual(userView({ guid: 'g-2', is_robot: true, employee_info: null }), { guid: 'g-2', robot: true });
});

// ───────────────────────────────────────────── кадры и cookie

const PAYLOAD_HEADER = Buffer.concat([Buffer.from([5]), Buffer.alloc(11)]);

/** Кадр данных от сервера: вид 1, [service, reqId, …], заголовок и JSON. */
const dataFrame = (reqId, payload) => encodeFrame(reqId, 'x', payload);

test('телемост: кадр запроса — байты как у веб-клиента', () => {
  assert.deepEqual(encodeFrame(1, 'whoami', { RequestId: 'r' }), Buffer.concat([
    Buffer.from([0x01, 0x93, 0x00, 0x01, 0xa6]), Buffer.from('whoami'), PAYLOAD_HEADER, Buffer.from('{"RequestId":"r"}'),
  ]));
});

test('телемост: разбор кадров данных и статуса', () => {
  // [0, 7, nil, "ok", -1, 300] — лишние поля заголовка читаются и пропускаются
  const header = Buffer.from([0x01, 0x96, 0x00, 0x07, 0xc0, 0xa2, 0x6f, 0x6b, 0xff, 0xcd, 0x01, 0x2c]);
  const frame = Buffer.concat([header, PAYLOAD_HEADER, Buffer.from('{"a":"да"}')]);
  assert.deepEqual(decodeFrame(frame), { kind: 'data', reqId: 7, payload: { a: 'да' } });
  assert.deepEqual(decodeFrame(Buffer.from([0x02, 0x92, 0x07, 0xcd, 0x01, 0xf6])), { kind: 'status', reqId: 7, code: 502 });
  for (const reqId of [127, 128, 200, 255, 256, 65535, 70000]) {
    assert.deepEqual(decodeFrame(encodeFrame(reqId, 'history', { a: 1 })), { kind: 'data', reqId, payload: { a: 1 } });
  }
  assert.throws(() => decodeFrame(Buffer.from([0x01, 0x93, 0x00])), /кадр/);
});

test('телемост: yandexuid и uid из cookie, значения в ошибках не видны', () => {
  assert.equal(browserId('a=1; yandexuid=123; b=2'), '123');
  assert.equal(browserId('yandexuid=123'), '123');
  assert.throws(() => browserId('a=1; notyandexuid=5'), /yandexuid/);
  assert.equal(sessionUid('Session_id=3:1.5|42.0|x; yandexuid=1'), 42);
  assert.throws(() => sessionUid('Session_id=secret-value; yandexuid=1'), (err) => /Session_id/.test(err.message) && !err.message.includes('secret-value'));
  assert.throws(() => sessionUid('Session_id=secret-value; other=|42.0'), /Session_id/);
});

// ───────────────────────────────────────────── клиент

const COOKIE = 'yandexuid=987654321; Session_id=3:1700000000.5.0.secretpart|42.0.2|signature-abc';
const WHOAMI = {
  UserInfo: {
    Uid: 42, Guid: 'g-me', DisplayName: 'Я', Email: 'me@example.com',
    OrganizationInfos: [{ OrganizationId: 77, OrganizationName: 'Орг' }, { OrganizationId: 78, OrganizationName: 'Другая' }],
  },
};
const ME = { uid: 42, guid: 'g-me', name: 'Я', email: 'me@example.com', organization_id: 77, organization: 'Орг' };

const tick = () => new Promise((r) => setImmediate(r));

/** Поддельный сокет: на запрос отвечает answers[method](body) — нагрузкой, готовым кадром (Buffer) или ничем. */
class FakeSocket extends EventEmitter {
  sent = [];
  closed = false;

  constructor(url, options, { answers, greeting }) {
    super();
    Object.assign(this, { url, headers: options.headers, answers });
    setImmediate(() => {
      this.emit('open');
      for (const text of greeting) this.text(text);
    });
  }

  text(value) {
    this.emit('message', Buffer.from(value), false);
  }

  send(frame) {
    const { reqId, payload } = decodeFrame(frame);
    const length = frame[4] - 0xa0;
    const method = frame.subarray(5, 5 + length).toString();
    this.sent.push({ method, reqId, body: payload });
    const answer = this.answers[method]?.(payload, reqId);
    if (answer) setImmediate(() => this.emit('message', Buffer.isBuffer(answer) ? answer : dataFrame(reqId, answer), true));
  }

  close() {
    this.closed = true;
    setImmediate(() => this.emit('close', 1000));
  }

  terminate() {
    this.close();
  }
}

const SUBSCRIBED = '{"operation":"subscribed","subscription-id":"S"}';

const PING = '{"operation":"ping"}';
const GREETING = [PING, SUBSCRIBED];

/** Фабрика поддельных сокетов и список всех открытых. */
function fakeConnect(answers, { greeting = GREETING } = {}) {
  const sockets = [];
  const connect = (url, options) => {
    const socket = new FakeSocket(url, options, { answers: { whoami: () => WHOAMI, ...answers }, greeting });
    sockets.push(socket);
    return socket;
  };
  return { sockets, connect };
}

function setup({ answers = {}, greeting = GREETING, cookie = () => COOKIE, fetch, timeouts } = {}) {
  const { sockets, connect } = fakeConnect(answers, { greeting });
  return { sockets, telemost: createTelemost({ cookie, fetch, connect, timeouts }) };
}

const noSecrets = (err) => ['987654321', 'secretpart', 'signature-abc'].every((part) => !err.message.includes(part));

test('телемост: HTTP-запрос — адрес, форма, заголовки, вход добавляет организацию', async () => {
  const calls = [];
  const fetch = async (url, init) => {
    calls.push({ url, ...init, headers: new Headers(init.headers) });
    return Response.json({ status: 'ok', data: { chats: [1] } });
  };
  const { telemost } = setup({ fetch, cookie: async () => COOKIE });
  assert.deepEqual(await telemost.api('get_chats_info', { chat_ids: ['c'] }), { chats: [1] });
  const [call] = calls;
  assert.equal(call.url, 'https://messenger.360.yandex.ru/api/');
  assert.equal(call.method, 'POST');
  assert.ok(call.body instanceof FormData);
  assert.deepEqual([...call.body], [['request', '{"method":"get_chats_info","params":{"chat_ids":["c"]}}']]);
  const expected = {
    'X-Application-Id': 'Yamb-web', 'X-Origin-Service-ID': '27', 'X-Version': '5', 'X-Request-Attempt': '0',
    Origin: 'https://telemost.360.yandex.ru', Referer: 'https://telemost.360.yandex.ru/', Cookie: COOKIE,
  };
  for (const [name, value] of Object.entries(expected)) assert.equal(call.headers.get(name), value, name);
  assert.match(call.headers.get('X-Request-Id'), /^[0-9a-f-]{36}$/);
  assert.match(call.headers.get('User-Agent'), /Mozilla/);
  assert.equal(call.headers.has('X-Uid'), false);

  await telemost.me();
  await telemost.api('search', {});
  assert.equal(calls[1].headers.get('X-Uid'), '42');
  assert.equal(calls[1].headers.get('X-Ya-Organization-Id'), '77');
  assert.notEqual(calls[1].headers.get('X-Request-Id'), call.headers.get('X-Request-Id'));
});

test('телемост: ошибки HTTP называют метод и не показывают cookie', async () => {
  const failing = (fetch) => setup({ fetch }).telemost.api('search', {});
  await assert.rejects(failing(async () => Response.json({ status: 'error', data: { echo: COOKIE } })), (err) => /search.*YANDEX_TELEMOST_COOKIE/.test(err.message) && noSecrets(err));
  await assert.rejects(failing(async () => new Response('oops', { status: 500 })), (err) => /search.*500/.test(err.message) && !/COOKIE/.test(err.message));
  await assert.rejects(failing(async () => new Response('<html>', { status: 200 })), /search/);
  await assert.rejects(failing(async () => {
    throw new TypeError(`Headers.append: "${COOKIE}" is an invalid header value.`);
  }), (err) => /search/.test(err.message) && noSecrets(err));
});

test('телемост: протухший cookie — ошибка называет настройку, а не значение', async () => {
  for (const status of [401, 403, 302]) {
    const { telemost } = setup({ fetch: async () => new Response(null, { status }) });
    await assert.rejects(telemost.api('search', {}), (err) => /YANDEX_TELEMOST_COOKIE/.test(err.message) && noSecrets(err));
  }
});

test('телемост: cookie читается перед каждым запросом и подключением', async () => {
  let n = 0;
  const seen = [];
  const { telemost, sockets } = setup({
    cookie: () => `${COOKIE}; n=${++n}`,
    fetch: async (_url, init) => {
      seen.push(new Headers(init.headers).get('Cookie'));
      return Response.json({ status: 'ok', data: {} });
    },
  });
  await telemost.api('a', {});
  await telemost.api('b', {});
  await telemost.me();
  assert.deepEqual([...seen, sockets[0].headers.Cookie], [1, 2, 3].map((i) => `${COOKIE}; n=${i}`));
});

test('телемост: подключение — адрес, заголовки, запросы только после подписки', async () => {
  const { telemost, sockets } = setup({ greeting: ['{"operation":"ping"}', 'не JSON'] });
  const pending = telemost.fanout('whoami', {});
  await tick();
  await tick();
  const [socket] = sockets;
  assert.match(socket.url, /^wss:\/\/push\.yandex\.ru\/v2\/subscribe\/websocket\?/);
  assert.match(socket.url, /version5\*common/);
  const query = Object.fromEntries(new URL(socket.url).searchParams);
  assert.match(query.session, /^[a-z0-9]{19}$/);
  assert.deepEqual({ ...query, session: '' }, {
    service: 'messenger-prod:version5*common+version5*main', session: '', client: 'web_main', user: '42',
  });
  assert.equal(socket.headers.Cookie, COOKIE);
  assert.equal(socket.headers.Origin, 'https://telemost.360.yandex.ru');
  assert.match(socket.headers['User-Agent'], /Mozilla/);
  assert.equal(socket.sent.length, 0);
  socket.text(SUBSCRIBED);
  assert.deepEqual(await pending, WHOAMI);
});

test('телемост: отказ в подключении и молчание сервера — ошибки, сокет закрыт', async () => {
  const refused = setup({ greeting: [JSON.stringify({ operation: 'xivaws-error', reason: `bad ${COOKIE}` })] });
  await assert.rejects(refused.telemost.me(), (err) => /xivaws-error/.test(err.message) && noSecrets(err));
  assert.equal(refused.sockets[0].closed, true);

  const silent = setup({ greeting: [], timeouts: { subscribe: 10 } });
  await assert.rejects(silent.telemost.me(), /подписк/);
  assert.equal(silent.sockets[0].closed, true);

  const expired = setup({ greeting: [] });
  const pending = expired.telemost.me();
  await tick();
  expired.sockets[0].emit('error', new Error('Unexpected server response: 401'));
  await assert.rejects(pending, /401.*YANDEX_TELEMOST_COOKIE/);
});

test('телемост: параллельные вызовы делят сокет и получают каждый свой ответ', async () => {
  const held = [];
  const { telemost, sockets } = setup({ answers: { history: (body, reqId) => void held.push({ body, reqId }) } });
  const calls = [telemost.fanout('history', { n: 1 }), telemost.fanout('history', { n: 2 })];
  while (held.length < 2) await tick();
  assert.equal(sockets.length, 1);
  for (const { body, reqId } of held.reverse()) sockets[0].emit('message', dataFrame(reqId, { n: body.n }), true);
  assert.deepEqual(await Promise.all(calls), [{ n: 1 }, { n: 2 }]);
  assert.match(held[0].body.RequestId, /^[0-9a-f-]{36}$/);
});

test('телемост: кадр статуса — ошибка вызова, непонятные кадры не роняют соединение', async () => {
  const { telemost, sockets } = setup({ answers: { history: (_body, reqId) => Buffer.from([0x02, 0x92, reqId, 0x05]) } });
  await telemost.me();
  sockets[0].emit('message', Buffer.from([0xc1, 0x00]), true);
  sockets[0].emit('message', Buffer.from([0x03, 0x90]), true);
  await assert.rejects(telemost.fanout('history', {}), /history.*код 5/);
  assert.deepEqual(await telemost.fanout('whoami', {}), WHOAMI);
  assert.equal(sockets.length, 1);
});

test('телемост: кто я — поля входа, без организаций 0', async () => {
  assert.deepEqual(await setup().telemost.me(), ME);
  const alone = setup({ answers: { whoami: () => ({ UserInfo: { Uid: 42, Guid: 'g-me', DisplayName: 'Я' } }) } });
  const me = await alone.telemost.me();
  assert.equal(me.organization_id, 0);
  assert.equal(me.guid, 'g-me');
});

test('телемост: неудачный вход не запоминается', async () => {
  let ok = false;
  const { telemost, sockets } = setup({ answers: { whoami: () => (ok ? WHOAMI : {}) } });
  await assert.rejects(telemost.me(), /whoami/);
  assert.equal(sockets[0].closed, true);
  ok = true;
  assert.deepEqual(await telemost.me(), ME);
});

test('телемост: вход без uid — ошибка с подсказкой про cookie, такой вход не запоминается', async () => {
  const seen = [];
  const { telemost, sockets } = setup({
    answers: { whoami: () => ({ UserInfo: { Guid: 'g-me', DisplayName: 'Я' } }), push: () => ({ Status: 1 }) },
    fetch: async (_url, init) => {
      seen.push(new Headers(init.headers).has('X-Uid'));
      return Response.json({ status: 'ok', data: {} });
    },
  });
  await assert.rejects(telemost.me(), (err) => /нет uid.*YANDEX_TELEMOST_COOKIE/.test(err.message) && noSecrets(err));
  assert.equal(sockets[0].closed, true);
  await assert.rejects(telemost.push(PLAIN, { uid: 42 }), /нет uid/);
  assert.equal(sockets.flatMap(pushes).length, 0);
  await telemost.api('search', {});
  assert.deepEqual(seen, [false]);
});

const PLAIN = { ChatId: 'c', PayloadId: 'p', Text: { MessageText: 'привет' } };
const pushes = (socket) => socket.sent.filter((x) => x.method === 'push');

test('телемост: отправка — конверт веб-клиента, статусы 1 и 8 — успех', async () => {
  for (const Status of [1, 8]) {
    const { telemost, sockets } = setup({ answers: { push: () => ({ Status, MessageInfo: { TimestampMcs: 5 } }) } });
    assert.deepEqual(await telemost.push(PLAIN), { Status, MessageInfo: { TimestampMcs: 5 } });
    const { RequestId, ...body } = pushes(sockets[0])[0].body;
    assert.ok(RequestId);
    assert.deepEqual(body, {
      ClientTransportId: { XivaSubscriptionId: 'S' },
      UserAgent: 'telemost-web/212.6.0',
      ClientMessage: { Plain: PLAIN, LogData: { YandexUid: '987654321' } },
      Meta: { Origin: 27 },
      ClientSupportedFeatures: 0,
    });
  }
});

test('телемост: отправка — отказ называет причину, без id подписки не отправляет', async () => {
  const denied = setup({ answers: { push: () => ({ Status: 15 }) } });
  await assert.rejects(denied.telemost.push(PLAIN), /NO_PERMISSION/);
  const unknown = setup({ answers: { push: () => ({ Status: 99 }) } });
  await assert.rejects(unknown.telemost.push(PLAIN), /99/);
  const nameless = setup({ greeting: ['{"operation":"subscribed"}'] });
  await assert.rejects(nameless.telemost.push(PLAIN), /подписк/);
  assert.equal(pushes(nameless.sockets[0]).length, 0);
});

test('телемост: отправка без ответа — предупреждение и никаких повторов', async () => {
  const silent = setup({ timeouts: { call: 30 } });
  await assert.rejects(silent.telemost.push(PLAIN), /могло уйти — перечитай чат перед повтором/);
  assert.equal(pushes(silent.sockets[0]).length, 1);

  const dropped = setup();
  await dropped.telemost.me();
  const pending = dropped.telemost.push(PLAIN);
  await tick();
  dropped.sockets[0].emit('close', 1006);
  await assert.rejects(pending, /могло уйти — перечитай чат перед повтором/);
  await tick();
  assert.equal(dropped.sockets.length, 1);
  assert.equal(pushes(dropped.sockets[0]).length, 1);
});

test('телемост: обрыв отклоняет ждущие вызовы, следующий открывает новый сокет', async () => {
  const { telemost, sockets } = setup();
  await telemost.me();
  const waiting = [telemost.fanout('history', {}), telemost.fanout('history', {})];
  await tick();
  sockets[0].emit('close', 1006);
  for (const result of await Promise.allSettled(waiting)) {
    assert.equal(result.status, 'rejected');
    assert.match(result.reason.message, /соединение/);
  }
  assert.deepEqual(await telemost.fanout('whoami', {}), WHOAMI);
  assert.equal(sockets.length, 2);
});

const OTHER = COOKIE.replace('|42.', '|43.');
/** Клиент, чей cookie меняется на ходу: whoami отвечает тем, с чьим cookie открыт сокет. */
function switching(options = {}) {
  const state = { cookie: COOKIE };
  const uids = [];
  const { sockets, connect } = fakeConnect(options.answers ?? {});
  const telemost = createTelemost({
    cookie: async () => {
      if (!state.cookie) throw new Error('файл cookie Телемоста не найден');
      return state.cookie;
    },
    connect: (url, init) => {
      const socket = connect(url, init);
      const uid = sessionUid(init.headers.Cookie);
      socket.answers.whoami = () => ({ UserInfo: { Uid: uid, Guid: `g-${uid}`, OrganizationInfos: [{ OrganizationId: uid + 1000 }] } });
      return socket;
    },
    fetch: async (_url, init) => {
      const headers = new Headers(init.headers);
      uids.push([headers.get('Cookie'), headers.get('X-Uid'), headers.get('X-Ya-Organization-Id')]);
      return Response.json({ status: 'ok', data: {} });
    },
  });
  return { state, uids, sockets, telemost };
}

test('телемост: смена cookie — новое соединение и новый вход, прежний cookie больше не используется', async () => {
  const { state, uids, sockets, telemost } = switching();
  assert.equal((await telemost.me()).uid, 42);
  await telemost.me();
  await telemost.api('search', {});
  assert.equal(sockets.length, 1, 'cookie прежний — сокет один');
  state.cookie = OTHER;
  // одновременные вызовы переподключаются один раз
  const [me, other] = await Promise.all([telemost.me(), telemost.me(), telemost.api('search', {})]);
  assert.deepEqual([me.uid, other.uid], [43, 43]);
  assert.deepEqual(sockets.map((s) => [s.headers.Cookie, s.closed]), [[COOKIE, true], [OTHER, false]]);
  assert.deepEqual(uids, [[COOKIE, '42', '1042'], [OTHER, '43', '1043']]);
});

test('телемост: смена cookie — первым идёт HTTP-запрос, он уже с новым uid', async () => {
  const { state, uids, sockets, telemost } = switching();
  await telemost.me();
  state.cookie = OTHER;
  await telemost.api('search', {});
  assert.deepEqual(uids, [[OTHER, '43', '1043']]);
  assert.deepEqual([sockets.length, sockets[0].closed], [2, true]);
});

test('телемост: смена cookie обрывает ждущие вызовы, отправка не повторяется', async () => {
  const { state, sockets, telemost } = switching();
  await telemost.me();
  const history = assert.rejects(telemost.fanout('history', {}), /history.*соединение/);
  const push = assert.rejects(telemost.push(PLAIN), /могло уйти — перечитай чат/);
  while (!pushes(sockets[0]).length) await tick();
  state.cookie = OTHER;
  assert.equal((await telemost.me()).uid, 43);
  await Promise.all([history, push]);
  assert.deepEqual(sockets.map((s) => pushes(s).length), [1, 0]);
});

test('телемост: смена cookie во время подключения — побеждает новый', async () => {
  const { state, sockets, telemost } = switching();
  const old = assert.rejects(telemost.me(), /cookie Телемоста сменился/);
  while (!sockets.length) await Promise.resolve();
  state.cookie = OTHER;
  assert.equal((await telemost.me()).uid, 43);
  await old;
  assert.deepEqual(sockets.map((s) => s.closed), [true, false]);
});

test('телемост: cookie перестал читаться — вызов падает с этой ошибкой, соединение закрыто', async () => {
  for (const use of [(t) => t.me(), (t) => t.api('search', {}), (t) => t.push(PLAIN)]) {
    const { state, uids, sockets, telemost } = switching();
    await telemost.me();
    state.cookie = null;
    await assert.rejects(use(telemost), /файл cookie Телемоста не найден/);
    assert.deepEqual([sockets.length, sockets[0].closed, uids.length, pushes(sockets[0]).length], [1, true, 0, 0]);
    state.cookie = COOKIE;
    assert.equal((await telemost.me()).uid, 42);
    assert.equal(sockets.length, 2);
  }
});

test('телемост: согласованное одним аккаунтом не уходит от имени другого', async () => {
  const { state, sockets, telemost } = switching({ answers: { push: () => ({ Status: 1 }) } });
  const { uid } = await telemost.me();
  state.cookie = `${COOKIE}; fresh=1`;
  assert.equal((await telemost.push(PLAIN, { uid })).Status, 1, 'обновлённый cookie того же аккаунта годится');
  state.cookie = OTHER;
  await assert.rejects(telemost.push(PLAIN, { uid }), /не отправлено.*другой аккаунт/);
  assert.deepEqual(sockets.map((s) => pushes(s).length), [0, 1, 0]);
});

test('телемост: после таймаута соединение закрыто, следующий вызов открывает новое, отправка не повторяется', async () => {
  const { telemost, sockets } = setup({ timeouts: { call: 30 } });
  await telemost.me();
  const history = assert.rejects(telemost.fanout('history', {}), /history/);
  await assert.rejects(telemost.push(PLAIN), /могло уйти/);
  await history;
  assert.equal(sockets[0].closed, true);
  assert.deepEqual(await telemost.fanout('whoami', {}), WHOAMI);
  assert.equal(sockets.length, 2);
  assert.equal(pushes(sockets[0]).length, 1);
  assert.equal(pushes(sockets[1]).length, 0);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

test('телемост: молчание сервера закрывает соединение, следующий вызов открывает новое, отправка не повторяется', async () => {
  const { telemost, sockets } = setup({ timeouts: { idle: 30 } });
  await telemost.me();
  await assert.rejects(telemost.push(PLAIN), /могло уйти/);
  assert.equal(sockets[0].closed, true);
  assert.deepEqual(await telemost.fanout('whoami', {}), WHOAMI);
  assert.equal(sockets.length, 2);
  assert.deepEqual(sockets.map((s) => pushes(s).length), [1, 0]);
});

test('телемост: любые кадры сервера держат соединение, сам клиент между вызовами молчит', async () => {
  const event = dataFrame(999, { чужое: 'событие' });
  for (const frame of [(s) => s.text(PING), (s) => s.emit('message', event, true)]) {
    const { telemost, sockets } = setup({ timeouts: { idle: 200 } });
    await telemost.me();
    const [socket] = sockets;
    const sent = socket.sent.length;
    for (let i = 0; i < 10; i++) {
      await sleep(40);
      frame(socket);
    }
    assert.deepEqual([socket.closed, socket.sent.length], [false, sent]);
    await telemost.fanout('whoami', {});
    assert.equal(sockets.length, 1);
    while (!socket.closed) await sleep(20); // кадров больше нет
    await telemost.fanout('whoami', {});
    assert.equal(sockets.length, 2);
  }
});

// ───────────────────────────────────────────── настройки и права

const NO_COOKIE = ['cookie сессии Телемоста (YANDEX_TELEMOST_COOKIE или YANDEX_TELEMOST_COOKIE_FILE)'];

/** Выполняет проверку с пустой временной папкой настроек. */
async function withHome(check) {
  const home = mkdtempSync(join(tmpdir(), 'ya360-mcp-test-'));
  try {
    await check(home, (env = {}, options = {}) => loadConfig({ env: { YANDEX_MCP_HOME: home, ...env }, legacyPath: null, ...options }));
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
}

/** Ошибка про cookie называет обе настройки и не показывает значение. */
const namesSettings = (err) =>
  /YANDEX_TELEMOST_COOKIE\b/.test(err.message) && /YANDEX_TELEMOST_COOKIE_FILE/.test(err.message) && !err.message.includes('made-up');

test('телемост: без cookie не подключается, остальные сервисы не затронуты', () => withHome((_home, load) => {
  const cfg = load({ YANDEX_LOGIN: 'ivan@example.ru', YANDEX_MAIL_APP_PASSWORD: 'x' });
  assert.deepEqual(cfg.missing('telemost'), NO_COOKIE);
  assert.deepEqual(cfg.missing('mail'), []);
  assert.deepEqual(cfg.status().telemost, { enabled: false, missing: NO_COOKIE, confirm: 'elicitation', credentialFrom: null });
  assert.deepEqual(load({ YANDEX_TELEMOST_COOKIE: '${user_config.telemost_cookie}' }).missing('telemost'), NO_COOKIE);
}));

test('телемост: cookie из окружения, в сводке его нет', () => withHome(async (_home, load) => {
  const cookie = 'Session_id=3:1|42.0; yandexuid=7';
  const cfg = load({ YANDEX_TELEMOST_COOKIE: cookie });
  assert.deepEqual(cfg.missing('telemost'), []);
  assert.equal(cfg.telemost.auth, 'cookie');
  assert.equal(await cfg.telemost.cookie(), cookie);
  assert.equal(cfg.status().telemost.credentialFrom, 'окружение');
  assert.ok(!JSON.stringify(cfg.status()).includes('Session_id'));
  assert.equal(await load({ YANDEX_TELEMOST_COOKIE: `'${cookie}'` }).telemost.cookie(), cookie);
}));

test('телемост: cookie из хранилища секретов', () => withHome(async (home, load) => {
  assert.ok(SECRETS.includes('telemost.cookie'));
  writeSettings(home, {});
  const cfg = load({}, { secrets: { 'telemost.cookie': 'Session_id=stored|42.0' } });
  assert.deepEqual(cfg.missing('telemost'), []);
  assert.equal(await cfg.telemost.cookie(), 'Session_id=stored|42.0');
  assert.equal(cfg.status().telemost.credentialFrom, cfg.store.name);
}));

test('телемост: cookie из файла главнее переменной и перечитывается', () => withHome(async (home, load) => {
  const file = join(home, 'telemost.env');
  const save = (text) => writeFileSync(file, text, { mode: 0o600 });
  save("# вход\nTELEMOST_COOKIE='Session_id=file|1.0; q=\"a b\"'  # пояснение\n");
  const cfg = load({ YANDEX_TELEMOST_COOKIE: 'Session_id=env|2.0', YANDEX_TELEMOST_COOKIE_FILE: file });
  assert.equal(await cfg.telemost.cookie(), 'Session_id=file|1.0; q="a b"');
  assert.equal(cfg.status().telemost.credentialFrom, 'файл');
  assert.ok(!JSON.stringify(cfg.status()).includes('Session_id'));
  save('YANDEX_TELEMOST_COOKIE=Session_id=new|1.0; a=x #y; b=1\r\n');
  assert.equal(await cfg.telemost.cookie(), 'Session_id=new|1.0; a=x #y; b=1', 'значение без кавычек — вся строка');
  save('YANDEX_TELEMOST_COOKIE=\nTELEMOST_COOKIE=Session_id=second|1.0\n');
  assert.equal(readCookieFile(file), 'Session_id=second|1.0');
  writeSettings(home, { telemost: { cookieFile: file } });
  assert.equal(await load({}, { secrets: {} }).telemost.cookie(), 'Session_id=second|1.0');
}));

test('телемост: путь к файлу cookie — от домашней папки', () => withHome((_home, load) => {
  assert.equal(load({ YANDEX_TELEMOST_COOKIE_FILE: '~/x/telemost.env' }).telemost.cookieFile, join(homedir(), 'x', 'telemost.env'));
}));

test('телемост: файл, открытый другим, отвергается', { skip: process.platform === 'win32' && 'на Windows нет прав POSIX' }, () =>
  withHome(async (home, load) => {
    const file = join(home, 'telemost.env');
    writeFileSync(file, 'TELEMOST_COOKIE=Session_id=made-up|1.0\n');
    chmodSync(file, 0o644);
    const cfg = load({ YANDEX_TELEMOST_COOKIE_FILE: file });
    await assert.rejects(cfg.telemost.cookie(), (err) =>
      /chmod 600/.test(err.message) && /YANDEX_TELEMOST_COOKIE_FILE \(telemost\.cookieFile\)/.test(err.message) && !err.message.includes('made-up'));
    assert.match(cfg.status().problems.join('\n'), /открыт другим пользователям — chmod 600/);
  }));

test('телемост: негодный файл cookie виден в сводке без пути и значения, остальные сервисы работают', () => withHome((home, load) => {
  const mail = { YANDEX_LOGIN: 'ivan@example.ru', YANDEX_MAIL_APP_PASSWORD: 'x' };
  const problems = (path) => {
    const cfg = load({ ...mail, YANDEX_TELEMOST_COOKIE_FILE: path });
    assert.deepEqual(cfg.missing('mail'), []);
    return cfg.status().problems;
  };
  const missing = ['файл cookie Телемоста не найден — проверь путь в YANDEX_TELEMOST_COOKIE_FILE (telemost.cookieFile)'];
  assert.deepEqual(problems(join(home, 'нет.env')), missing);
  assert.deepEqual(problems('Session_id=made-up|1.0'), missing, 'cookie вместо пути не показан');
  assert.match(problems(home).join('\n'), /не читается \(EISDIR\)/);
  const file = join(home, 'telemost.env');
  writeFileSync(file, 'TELEMOST_COOKIE=Session_id=made-up|1.0\n', { mode: 0o600 });
  assert.deepEqual(problems(file), []);
  writeSettings(home, { telemost: { enabled: false, cookieFile: join(home, 'нет.env') } });
  assert.deepEqual(load({}, { secrets: {} }).status().problems, [], 'выключенный сервис не напоминает о себе');
}));

test('телемост: негодный cookie — ошибка называет настройки, а не значение', () => withHome(async (home, load) => {
  await assert.rejects(load({ YANDEX_TELEMOST_COOKIE: 'yandexuid=made-up' }).telemost.cookie(), namesSettings);
  const file = join(home, 'telemost.env');
  writeFileSync(file, 'TELEMOST_COOKIE=yandexuid=made-up\n', { mode: 0o600 });
  await assert.rejects(load({ YANDEX_TELEMOST_COOKIE_FILE: file }).telemost.cookie(), namesSettings);
  // cookie по ошибке вставлен в поле с путём
  await assert.rejects(load({ YANDEX_TELEMOST_COOKIE_FILE: 'Session_id=made-up|1.0' }).telemost.cookie(),
    (err) => /YANDEX_TELEMOST_COOKIE_FILE/.test(err.message) && !err.message.includes('made-up'));
}));

test('телемост: выключается в настройках, способ подтверждения проверяется', () => withHome((home, load) => {
  assert.equal(load().telemost.confirm, 'elicitation');
  assert.equal(load({ YANDEX_TELEMOST_CONFIRM: 'chat' }).telemost.confirm, 'chat');
  const typo = load({ YANDEX_TELEMOST_CONFIRM: 'push' });
  assert.equal(typo.telemost.confirm, 'elicitation');
  assert.match(typo.status().problems.join('\n'), /YANDEX_TELEMOST_CONFIRM/);
  writeSettings(home, { telemost: { enabled: false, confirm: 'chat' } });
  const off = load({ YANDEX_TELEMOST_COOKIE: 'Session_id=3:1|42.0' }, { secrets: {} });
  assert.deepEqual(off.missing('telemost'), ['выключен в настройках']);
  assert.equal(off.telemost.confirm, 'chat');
}));

test('телемост: обёртка прав отдаёт исходный сервер', () => {
  const server = { registerTool() {} };
  assert.equal(gate(server, new Set()).server, server);
});

// ───────────────────────────────────────────── копия в памяти

/** Представление сообщения для копии. */
const stored = (chat_id, ts_mcs, rest = {}) => ({ chat_id, ts_mcs, ...rest });

test('телемост: копия — слова ищутся как префиксы без учёта регистра', () => {
  const store = createStore();
  assert.deepEqual(store.search('рел', null, 50), []);
  assert.deepEqual(store.stats(), { messages: 0, chats: 0, oldest_ts_mcs: null });
  store.replace('c', 0, 'Команда', [
    stored('c', 10, { text: 'Релизы выкатили в v1.25', author: 'Анна Ким' }),
    stored('c', 20, { files: ['итоги_квартала.pdf'], quotes: ['цитата'], forwarded: ['Борис: пересланное'] }),
  ]);
  const found = (query) => store.search(query, null, 50).map((m) => m.ts_mcs);
  for (const query of ['рел', 'РЕЛИЗЫ', 'вык рел', 'анн', 'v1.2', '"рел"* (вык']) assert.deepEqual(found(query), [10], query);
  for (const query of ['итоги', 'кварт', 'pdf', 'цит', 'борис', 'пересл']) assert.deepEqual(found(query), [20], query);
  for (const query of ['лиз', 'рел цитата', 'v1.3', '"', '*', '(', '']) assert.deepEqual(found(query), [], query);
  assert.deepEqual(store.search('рел', null, 50), [
    { chat: 'Команда', chat_id: 'c', ts_mcs: 10, text: 'Релизы выкатили в v1.25', author: 'Анна Ким' },
  ]);
});

test('телемост: копия — имя файла с разложенными буквами находится', () => {
  const store = createStore();
  store.replace('c', 0, 'Команда', [stored('c', 1, { files: ['Чёрный.png'.normalize('NFD')] })]);
  assert.equal(store.search('чёрн', null, 50).length, 1);
});

test('телемост: копия — фильтр по чату, предел и порядок', () => {
  const store = createStore();
  store.replace('a', 0, 'А', [stored('a', 1, { text: 'раз' }), stored('a', 3, { text: 'раз' })]);
  store.replace('b', 0, 'Б', [stored('b', 2, { text: 'раз' }), { ts_mcs: 9, text: 'раз без чата' }]);
  const found = (...args) => store.search('раз', ...args).map((m) => m.ts_mcs);
  assert.deepEqual(found(null, 50), [3, 2, 1]);
  assert.deepEqual(found(null, 2), [3, 2]);
  assert.deepEqual(found('a', 50), [3, 1]);
  assert.deepEqual(found('нет', 50), []);
  assert.deepEqual(store.stats(), { messages: 3, chats: 2, oldest_ts_mcs: 1 });
});

test('телемост: копия — замена с момента since убирает удалённое', () => {
  const store = createStore();
  store.replace('a', 0, 'А', [stored('a', 1, { text: 'раз' }), stored('a', 5, { text: 'раз' }), stored('a', 6, { text: 'раз' })]);
  store.replace('b', 0, 'Б', [stored('b', 7, { text: 'раз' })]);
  store.replace('a', 5, 'А', [stored('a', 6, { text: 'раз исправлено' })]);
  assert.deepEqual(store.search('раз', null, 50).map((m) => [m.ts_mcs, m.text]), [[7, 'раз'], [6, 'раз исправлено'], [1, 'раз']]);
  store.replace('b', 0, 'Б', []);
  assert.deepEqual(store.stats(), { messages: 2, chats: 1, oldest_ts_mcs: 1 });
});

// ───────────────────────────────────────────── инструменты чтения

const HOUR = 3_600_000_000;

/** Сырое сообщение из истории; thread — состояние треда, начатого этим сообщением. */
const raw = (chatId, ts, text, thread, author = 'Анна') => ({
  ServerMessage: {
    ServerMessageInfo: { Timestamp: ts, From: { DisplayName: author, Guid: 'g-1' }, ...(thread ? { ThreadState: thread } : {}) },
    ClientMessage: { Plain: { ChatId: chatId, Text: { MessageText: text } } },
  },
});

/** Поддельная history: чаты [{ ChatId, …, Messages }], страницы — новейшие до MaxTimestamp (не включая его). */
function historyOf(chats) {
  return (body) => {
    if (!body.ChatId) {
      const isThread = (c) => !!c.thread;
      return { Chats: chats.filter((c) => isThread(c) === !!body.Threads).map(({ thread, Messages, ...c }) => c) };
    }
    const chat = chats.find((c) => c.ChatId === body.ChatId);
    if (!chat) return { Chats: [] };
    const page = (chat.Messages ?? [])
      .filter((m) => m.ServerMessage.ServerMessageInfo.Timestamp < (body.MaxTimestamp ?? Infinity))
      .sort((a, b) => b.ServerMessage.ServerMessageInfo.Timestamp - a.ServerMessage.ServerMessageInfo.Timestamp)
      .slice(0, body.Limit);
    return { Chats: [{ ...chat, Messages: page }] };
  };
}

/**
 * Инструменты на поддельных fetch и сокете: api[method](params) — данные HTTP-ответа.
 * Аргументы проходят через схему инструмента, как у настоящего сервера.
 * client — сторона клиента MCP: { capabilities, elicit(params, options) }, clock.ms — текущее время.
 */
function tools({ chats = [], answers = {}, api = {}, permissions = 'read', confirm = 'elicitation', client = {}, clock = { ms: TS / 1000 }, drafts, cookie = () => COOKIE } = {}) {
  const registered = {};
  const requests = [];
  const { sockets, connect } = fakeConnect({ history: historyOf(chats), ...answers });
  const fetch = async (_url, init) => {
    const { method, params } = JSON.parse(init.body.get('request'));
    requests.push({ method, params });
    return Response.json({ status: 'ok', data: api[method](params) });
  };
  const server = gate({
    registerTool: (name, cfg, cb) => (registered[name] = { ...cfg, cb }),
    server: { getClientCapabilities: () => client.capabilities, elicitInput: async (...args) => client.elicit(...args) },
  }, parsePermissions(permissions));
  const config = { tz: TZ, telemost: { confirm, cookie: async () => cookie() } };
  registerTelemost(server, config, { fetch, connect, now: () => clock.ms, drafts });
  const call = async (name, args = {}, signal = new AbortController().signal) => {
    const { inputSchema, cb } = registered[name];
    const res = await cb(z.object(inputSchema).parse(args), { signal });
    const text = res.content[0].text;
    return res.isError ? { error: text } : JSON.parse(text);
  };
  /** Тела запросов history без служебного RequestId. */
  const histories = () => sockets.flatMap((s) => s.sent).filter((x) => x.method === 'history').map(({ body: { RequestId, ...body } }) => body);
  return { call, registered, requests, histories, sockets };
}

const READ_TOOLS = [
  'telemost_get_chat', 'telemost_get_messages', 'telemost_get_thread', 'telemost_get_users', 'telemost_list_chats',
  'telemost_search_messages', 'telemost_search_synced', 'telemost_sync', 'telemost_whoami',
];

test('телемост: права read — только инструменты чтения, до первого вызова сети нет', () => {
  const { registered, sockets, requests } = tools();
  assert.deepEqual(Object.keys(registered).sort(), READ_TOOLS);
  assert.ok(Object.values(registered).every((t) => t.annotations.readOnlyHint));
  assert.deepEqual([sockets.length, requests.length], [0, 0]);
  assert.deepEqual(Object.keys(tools({ permissions: 'mail.read' }).registered), []);
});

test('телемост: whoami', async () => {
  assert.deepEqual(await tools().call('telemost_whoami'), ME);
});

test('телемост: список чатов — новые сверху, фильтр по имени, предел', async () => {
  const chats = [
    { ChatId: '0/0/old', ChatInfo: { Name: 'Старый релиз' }, LastTsMcs: TS - HOUR },
    { ChatId: '0/0/quiet', ChatInfo: { Name: 'Тихий' } },
    { ChatId: '0/0/new', ChatInfo: { Name: 'Релизы' }, LastTsMcs: TS },
  ];
  const t = tools({ chats });
  const names = async (args) => (await t.call('telemost_list_chats', args)).map((c) => c.name);
  assert.deepEqual(await names(), ['Релизы', 'Старый релиз', 'Тихий']);
  assert.deepEqual(t.histories(), [{ Limit: 1, ChatDataFilter: {}, MinTimestamp: 0 }]);
  assert.deepEqual(await names({ query: 'РЕЛИЗ' }), ['Релизы', 'Старый релиз']);
  assert.deepEqual(await names({ query: 'релиз', limit: 1 }), ['Релизы']);
  assert.deepEqual(await tools().call('telemost_list_chats'), []);
  assert.deepEqual(await tools({ answers: { history: () => ({ Status: 1 }) } }).call('telemost_list_chats'), []);
});

test('телемост: чат — описание, роль и первые 200 участников', async () => {
  const members = Array.from({ length: 201 }, (_, i) => `g-${i}`);
  const t = tools({
    api: {
      get_chats_info: ({ chat_ids: [id] }) => ({
        chats: id === '0/0/group' ? [{ name: 'Команда', description: 'о работе', role: 'admin', members_count: 201, members }] : [],
      }),
      get_users_data: ({ guids }) => ({ users: guids.slice(0, 1).map((guid) => ({ guid, display_name: 'Анна' })) }),
    },
  });
  assert.deepEqual(await t.call('telemost_get_chat', { chat_id: '0/0/group' }), {
    chat_id: '0/0/group', name: 'Команда', description: 'о работе', my_role: 'admin', members_count: 201,
    members: [{ guid: 'g-0', name: 'Анна' }],
  });
  assert.deepEqual(t.requests, [
    { method: 'get_chats_info', params: { chat_ids: ['0/0/group'] } },
    { method: 'get_users_data', params: { guids: members.slice(0, 200) } },
  ]);
  assert.match((await t.call('telemost_get_chat', { chat_id: 'нет' })).error, /чат «нет» не найден/);
});

const GROUP = '0/0/group';
const THREAD = threadId(GROUP, TS - 2 * HOUR);
const withThread = () => [
  {
    ChatId: GROUP, ChatInfo: { Name: 'Команда' }, LastTsMcs: TS,
    Messages: [
      raw(GROUP, TS, 'последнее'),
      raw(GROUP, TS - 2 * HOUR, 'начало треда', { LastSeqNo: 60, LastTsMcs: TS - HOUR }),
      raw(GROUP, TS - HOUR, 'среднее'),
    ],
  },
  {
    ChatId: THREAD, thread: true, LastTsMcs: TS - HOUR,
    ThreadParentMessage: raw(GROUP, TS - 2 * HOUR, 'начало треда').ServerMessage,
    Messages: Array.from({ length: 60 }, (_, i) => raw(THREAD, TS - HOUR - i, `ответ ${i}`)),
  },
];

test('телемост: сообщения — по времени, с последними ответами тредов', async () => {
  const t = tools({ chats: withThread() });
  const messages = await t.call('telemost_get_messages', { chat_id: GROUP });
  assert.deepEqual(messages.map((m) => m.text), ['начало треда', 'среднее', 'последнее']);
  assert.equal(messages[0].replies.length, 50);
  assert.equal(messages[0].replies.at(-1).text, 'ответ 0');
  assert.ok(messages[0].replies[0].ts_mcs < messages[0].replies[1].ts_mcs);
  assert.ok(!('replies' in messages[1]));
  assert.deepEqual(t.histories(), [{ ChatId: GROUP, Limit: 50 }, { ChatId: THREAD, Limit: 50 }]);
});

test('телемост: сообщения — страница назад, без тредов, пустой чат', async () => {
  const t = tools({ chats: withThread() });
  const older = await t.call('telemost_get_messages', { chat_id: GROUP, before: TS, limit: 1, include_threads: false });
  assert.deepEqual(older.map((m) => m.text), ['среднее']);
  await t.call('telemost_get_messages', { chat_id: GROUP, before: iso(TS, TZ), include_threads: false });
  await t.call('telemost_get_messages', { chat_id: GROUP, before: String(TS), include_threads: false });
  assert.deepEqual(t.histories(), [
    { ChatId: GROUP, Limit: 1, MaxTimestamp: TS },
    { ChatId: GROUP, Limit: 50, MaxTimestamp: TS },
    { ChatId: GROUP, Limit: 50, MaxTimestamp: TS },
  ]);
  assert.deepEqual(await t.call('telemost_get_messages', { chat_id: 'нет' }), []);
  assert.match((await t.call('telemost_get_messages', { chat_id: GROUP, before: 'вчера' })).error, /не понимаю время/);
});

test('телемост: тред — родитель и ответы', async () => {
  const t = tools({ chats: withThread() });
  const { parent, replies } = await t.call('telemost_get_thread', { thread_id: THREAD, limit: 2 });
  assert.equal(parent.text, 'начало треда');
  assert.deepEqual(replies.map((m) => m.text), ['ответ 1', 'ответ 0']);
  const older = await t.call('telemost_get_thread', { thread_id: THREAD, before: replies[0].ts_mcs, limit: 1 });
  assert.deepEqual(older.replies.map((m) => m.text), ['ответ 2']);
  assert.deepEqual(await t.call('telemost_get_thread', { thread_id: 'нет' }), { parent: null, replies: [] });
});

test('телемост: поиск на сервере', async () => {
  const hit = { data: raw(GROUP, TS, 'релиз готов').ServerMessage, matches: { text: [[0, 5]] } };
  const t = tools({ api: { search: ({ query }) => (query === 'релиз' ? { messages: { items: [hit] } } : {}) } });
  assert.deepEqual(await t.call('telemost_search_messages', { query: 'релиз' }), [
    { chat_id: GROUP, ts: iso(TS, TZ), ts_mcs: TS, author: 'Анна', author_guid: 'g-1', text: 'релиз готов', matches: [[0, 5]] },
  ]);
  assert.deepEqual(await t.call('telemost_search_messages', { query: 'нет', chat_id: GROUP, limit: 5 }), []);
  assert.deepEqual(t.requests.map((r) => r.params), [
    { query: 'релиз', limit: 50, entities: ['messages'] },
    { query: 'нет', limit: 5, entities: ['messages'], chat_id: GROUP },
  ]);
});

test('телемост: люди по guid', async () => {
  const t = tools({ api: { get_users_data: ({ guids }) => ({ users: guids.map((guid) => ({ guid, email: `${guid}@example.com` })) }) } });
  assert.deepEqual(await t.call('telemost_get_users', { guids: ['a', 'b'] }), [
    { guid: 'a', email: 'a@example.com' }, { guid: 'b', email: 'b@example.com' },
  ]);
});

test('телемост: ответ без ожидаемых полей — пустой список', async () => {
  for (const data of [undefined, null, {}, { messages: {}, users: null }]) {
    const t = tools({ api: { search: () => data, get_users_data: () => data } });
    assert.deepEqual(await t.call('telemost_search_messages', { query: 'релиз' }), []);
    assert.deepEqual(await t.call('telemost_get_users', { guids: ['a'] }), []);
  }
});

test('телемост: загрузка истории — от 1 до 90 дней', () => {
  const { days } = tools().registered.telemost_sync.inputSchema;
  assert.deepEqual([undefined, 1, 90].map((d) => days.parse(d)), [7, 1, 90]);
  for (const bad of [0, 0.5, 91]) assert.equal(days.safeParse(bad).success, false);
});

test('телемост: загрузка истории и поиск по ней', async () => {
  const day = 24 * HOUR;
  const since = TS - 7 * day;
  // поздний ответ под сообщением, которое старше периода: сам чат такого треда не покажет
  const oldThread = threadId(GROUP, TS - 30 * day);
  const chats = [
    ...withThread(),
    { ChatId: oldThread, thread: true, LastTsMcs: TS - day, Messages: [raw(oldThread, TS - day, 'поздний ответ'), raw(oldThread, TS - 20 * day, 'давний ответ')] },
    { ChatId: threadId(GROUP, 1), thread: true, LastTsMcs: since - 1, Messages: [] },
    { ChatId: '0/0/busy', ChatInfo: { Name: 'Болтовня' }, LastTsMcs: TS - 1, Messages: Array.from({ length: 120 }, (_, i) => raw('0/0/busy', TS - 1 - i, `шум ${i}`)) },
    { ChatId: '0/0/stale', ChatInfo: { Name: 'Забытый' }, LastTsMcs: since - 1, Messages: [raw('0/0/stale', since - 1, 'старое')] },
  ];
  const t = tools({ chats });
  assert.deepEqual(await t.call('telemost_search_synced', { query: 'ответ' }), []);

  const report = await t.call('telemost_sync');
  assert.deepEqual(report, {
    since: iso(since, TZ), threads: 2, synced: { Команда: 3, Болтовня: 120, 'Команда › тред': 61 },
    store: { messages: 184, chats: 4, oldest_ts_mcs: TS - day },
  });
  assert.ok(t.histories().some((b) => b.Threads === true && b.Limit === 0 && b.MinTimestamp === since && !Object.keys(b.ChatDataFilter).length));

  const [late, ...rest] = await t.call('telemost_search_synced', { query: 'позд отв' });
  assert.deepEqual([late.chat, late.chat_id, late.text, rest.length], ['Команда › тред', oldThread, 'поздний ответ', 0]);
  const [found] = await t.call('telemost_search_synced', { query: 'послед', chat_id: GROUP });
  assert.equal(found.chat, 'Команда');
  assert.equal((await t.call('telemost_search_synced', { query: 'шум' })).length, 50);
  assert.deepEqual(await t.call('telemost_search_synced', { query: 'давний' }), []);
});

test('телемост: загрузка одного чата — только он и его треды', async () => {
  const chats = [...withThread(), { ChatId: '7/1/x', ChatInfo: { Name: 'Другой' }, LastTsMcs: TS, Messages: [raw('7/1/x', TS, 'чужое')] }];
  const t = tools({ chats });
  const { threads, synced } = await t.call('telemost_sync', { chat_id: GROUP, days: 1 });
  assert.deepEqual({ threads, synced }, { threads: 1, synced: { Команда: 3, 'Команда › тред': 60 } });
  assert.deepEqual(await t.call('telemost_search_synced', { query: 'чужое' }), []);
});

test('телемост: отменённая загрузка истории не запрашивает следующие страницы', async () => {
  const chats = ['0/0/a', '0/0/b'].map((id) => ({
    ChatId: id, ChatInfo: { Name: id }, LastTsMcs: TS, Messages: Array.from({ length: 200 }, (_, i) => raw(id, TS - i, `шум ${i}`)),
  }));
  const call = new AbortController();
  const history = historyOf(chats);
  let pages = 0;
  const t = tools({
    answers: {
      history: (body) => {
        if (body.ChatId && ++pages === 2) call.abort();
        return history(body);
      },
    },
  });
  assert.ok((await t.call('telemost_sync', {}, call.signal)).error);
  await sleep(10);
  assert.equal(pages, 2);
});

test('телемост: загрузка истории кончается, если сервер отдаёт одну и ту же страницу', async () => {
  const chat = { ChatId: GROUP, ChatInfo: { Name: 'Команда' }, LastTsMcs: TS, Messages: Array.from({ length: 60 }, (_, i) => raw(GROUP, TS - i, `шум ${i}`)) };
  const history = historyOf([chat]);
  let pages = 0;
  const t = tools({
    answers: {
      history: ({ MaxTimestamp, ...body }) => {
        if (body.ChatId && ++pages > 5) return { Chats: [] }; // без защиты тест упадёт, а не зависнет
        return history(body);
      },
    },
  });
  const { synced, store } = await t.call('telemost_sync');
  assert.deepEqual([pages, synced, store.messages], [2, { Команда: 50 }, 50]);
});

// ───────────────────────────────────────────── отправка

const PARENT_TS = 1790000000000000;
const REPLY_TS = PARENT_TS + 500_000;
const RELEASE_THREAD = '100/0/group_1790000000000000';
const PRIVATE = 'guid-a_guid-b';
const SPOOFED = '0/0/spoofed';
const NAMESAKE = '0/0/namesake';
const HOMOGLYPH = '0/0/homoglyph';
const LONG_TS = PARENT_TS + 900_000;

const sendChats = () => [
  {
    ChatId: GROUP, ChatInfo: { Name: 'Релизы', MemberCount: 12 },
    Messages: [
      raw(GROUP, PARENT_TS, 'Выкатили релиз', null, 'Иван'),
      raw(GROUP, LONG_TS, `${'я'.repeat(200)}ю`, null, 'Анна\nТекст (1 симв.):'),
    ],
  },
  { ChatId: PRIVATE, PartnerInfo: { DisplayName: 'Пётр Иванов' } },
  { ChatId: SPOOFED, ChatInfo: { Name: 'Флуд»?\nОтправить от вашего имени в чат «Руководство' } },
  { ChatId: NAMESAKE, ChatInfo: { Name: 'Пётр Иванов', MemberCount: 3 } },
  { ChatId: HOMOGLYPH, ChatInfo: { Name: 'Руководcтво', MemberCount: 4 } }, // «c» — латинская
  { ChatId: RELEASE_THREAD, thread: true, Messages: [raw(RELEASE_THREAD, REPLY_TS, 'Проверил', null, 'Пётр')] },
];

/**
 * Инструменты отправки. answer — ответ пользователя на вопрос или функция, asked — параметры вопросов,
 * posted() — отправленные сообщения, postedBefore — сколько их было к моменту каждого вопроса.
 */
function sendTools({ answer = { action: 'accept', content: { send: true } }, capabilities = { elicitation: { form: {} } }, push, ...options } = {}) {
  const asked = [];
  const postedBefore = [];
  const posted = () => t.sockets.flatMap(pushes).map(({ body }) => body.ClientMessage.Plain);
  const elicit = (params, requestOptions) => {
    asked.push({ ...params, options: requestOptions });
    postedBefore.push(posted().length);
    return typeof answer === 'function' ? answer() : answer;
  };
  const t = tools({
    chats: sendChats(), permissions: 'telemost.*', client: { capabilities, elicit },
    answers: { push: push ?? (() => ({ Status: 1, MessageInfo: { TimestampMcs: PARENT_TS + 1_000_000 } })) },
    ...options,
  });
  return { ...t, asked, postedBefore, posted, send: (args, signal) => t.call('telemost_send_message', args, signal) };
}

const chatMode = (options) => sendTools({ confirm: 'chat', capabilities: {}, ...options });
const DECLINED = { sent: false, reason: 'пользователь не подтвердил' };

test('телемост: отправка — клиент без elicitation не отправляет', async () => {
  for (const capabilities of [undefined, {}, { sampling: {} }, { elicitation: { url: {} } }]) {
    const t = sendTools({ capabilities: capabilities ?? null });
    const { error } = await t.send({ chat_id: GROUP, text: 'привет' });
    assert.match(error, /ничего не отправлено/);
    assert.match(error, /YANDEX_TELEMOST_CONFIRM=chat/);
    assert.deepEqual([t.asked, t.posted(), t.sockets.length], [[], [], 0]);
  }
});

test('телемост: отправка — без явного согласия ничего не уходит', async () => {
  const answers = [
    { action: 'decline' }, { action: 'cancel' }, { action: 'accept', content: { send: false } },
    { action: 'accept' }, { action: 'accept', content: {} }, { action: 'accept', content: { send: 'true' } },
    { action: 'decline', content: { send: true } }, undefined,
  ];
  for (const answer of answers) {
    const t = sendTools({ answer: () => answer });
    assert.deepEqual(await t.send({ chat_id: GROUP, text: 'привет' }), DECLINED);
    assert.equal(t.asked.length, 1);
    assert.deepEqual(t.posted(), []);
  }
});

test('телемост: отправка — сбой вопроса: ошибка, ничего не ушло', async () => {
  const t = sendTools({ answer: () => { throw new Error('Request timed out'); } });
  const { error } = await t.send({ chat_id: GROUP, text: 'привет' });
  assert.match(error, /ничего не отправлено.*Request timed out/);
  assert.deepEqual(t.posted(), []);
});

test('телемост: отправка — вопрос показывает адресата и точный текст', async () => {
  const t = sendTools();
  await t.send({ chat_id: GROUP, text: 'Релиз\n\tв 18:00 🚀' });
  assert.equal(t.asked.length, 1);
  const [{ options, ...params }] = t.asked;
  assert.deepEqual(params, {
    mode: 'form',
    message: 'Отправить от вашего имени в группу «Релизы» (участников: 12)?\n\nТекст (16 симв.):\n│ Релиз\n│ \tв 18:00 🚀',
    requestedSchema: {
      type: 'object',
      properties: {
        send: { type: 'boolean', title: 'Отправить', description: 'Отметьте, чтобы сообщение ушло от вашего имени', default: false },
      },
    },
  });
  assert.equal(options.timeout, 600_000, 'минуты по умолчанию мало, чтобы прочитать текст');
});

test('телемост: отправка — подтверждённое уходит один раз и только после ответа', async () => {
  const t = sendTools();
  assert.deepEqual(await t.send({ chat_id: GROUP, text: 'привет' }), {
    sent: true, chat_id: GROUP, ts_mcs: 1790000001000000, ts: '2026-09-21T17:13:21+03:00',
  });
  assert.deepEqual(t.postedBefore, [0]);
  const [{ PayloadId, ...plain }, ...rest] = t.posted();
  assert.ok(PayloadId);
  assert.deepEqual(plain, { ChatId: GROUP, Text: { MessageText: 'привет' } });
  assert.deepEqual(rest, []);
});

/** Настоящие сервер и клиент MCP в памяти; onForm(extra) — ответ пользователя, posted() — сколько сообщений ушло. */
async function realServer(t, onForm) {
  const { sockets, connect } = fakeConnect({
    history: historyOf(sendChats()), push: () => ({ Status: 1, MessageInfo: { TimestampMcs: PARENT_TS } }),
  });
  const mcp = new McpServer({ name: 'test', version: '0' });
  const config = { tz: TZ, telemost: { confirm: 'elicitation', cookie: async () => COOKIE } };
  registerTelemost(gate(mcp, parsePermissions('telemost.send')), config, { connect });
  // пустое elicitation — так клиенты старых версий объявляют поддержку форм
  const client = new Client({ name: 'test', version: '0' }, { capabilities: { elicitation: {} } });
  client.setRequestHandler(ElicitRequestSchema, (_request, extra) => onForm(extra));
  const [near, far] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcp.connect(far), client.connect(near)]);
  t.after(() => client.close());
  const send = async (options) => {
    const res = await client.callTool({ name: 'telemost_send_message', arguments: { chat_id: GROUP, text: 'ок' } }, undefined, options);
    return JSON.parse(res.content[0].text);
  };
  return { send, posted: () => sockets.flatMap(pushes).length };
}

const YES = { action: 'accept', content: { send: true } };

test('телемост: отправка — вопрос и ответ проходят через настоящий сервер MCP', async (t) => {
  const answers = [{ action: 'decline' }, { action: 'accept', content: { send: false } }, YES];
  const { send, posted } = await realServer(t, () => answers.shift());
  const sent = [];
  while (answers.length) sent.push([(await send()).sent, posted()]);
  assert.deepEqual(sent, [[false, 0], [false, 0], [true, 1]]);
});

/** Вызов, отменённый клиентом при открытой форме; accept() — согласие, пришедшее уже после отмены. */
async function cancelledCall(t, { first = false } = {}) {
  const forms = [];
  let warmUp = !first;
  const server = await realServer(t, (extra) => {
    if (warmUp) return { action: 'decline' };
    return new Promise((resolve) => forms.push({ extra, accept: () => resolve(YES) }));
  });
  // клиент на SDK 1.30.1 пропускает отмену запроса с id 0, а это самый первый вопрос сервера (first)
  if (warmUp) await server.send();
  warmUp = false;
  const call = new AbortController();
  const failed = assert.rejects(server.send({ signal: call.signal }));
  while (!forms.length) await tick();
  call.abort('отмена');
  await failed;
  await sleep(10);
  return { ...server, forms };
}

test('телемост: отправка — отмена вызова отзывает форму, позднее согласие ничего не отправляет', async (t) => {
  const { forms, posted } = await cancelledCall(t);
  assert.equal(forms[0].extra.signal.aborted, true, 'форма отозвана у клиента');
  forms[0].accept();
  await sleep(20);
  assert.equal(posted(), 0);
});

test('телемост: отправка — отмена самого первого вопроса соединения: позднее согласие ничего не отправляет', async (t) => {
  const { forms, posted } = await cancelledCall(t, { first: true });
  assert.equal(forms[0].extra.requestId, 0);
  forms[0].accept();
  await sleep(20);
  assert.equal(posted(), 0);
});

test('телемост: отправка — повтор после отменённого вызова уходит ровно один раз', async (t) => {
  const { forms, send, posted } = await cancelledCall(t);
  const retry = send();
  while (forms.length < 2) await tick();
  for (const form of forms) form.accept();
  assert.equal((await retry).sent, true);
  await sleep(20);
  assert.equal(posted(), 1);
});

test('телемост: отправка — отмена одновременно с согласием ничего не отправляет', async () => {
  const call = new AbortController();
  const t = sendTools({ answer: () => { call.abort(); return YES; } });
  assert.match((await t.send({ chat_id: GROUP, text: 'ок' }, call.signal)).error, /отменён.*не отправлено/);
  assert.equal(t.asked[0].options.signal, call.signal);
  assert.deepEqual(t.posted(), []);
});

test('телемост: отмена во время подключения — сообщение не уходит', async () => {
  const { telemost, sockets } = setup({ answers: { push: () => ({ Status: 1 }) } });
  const call = new AbortController();
  const pending = telemost.push(PLAIN, { signal: call.signal });
  call.abort();
  await assert.rejects(pending, /отменён.*не отправлено/);
  assert.equal(pushes(sockets[0]).length, 0);
});

test('телемост: отменённое подтверждение не отправляет и не тратит черновик', async () => {
  const t = chatMode();
  const { draft_id } = await t.call('telemost_draft_message', { chat_id: GROUP, text: 'ок' });
  assert.match((await t.call('telemost_confirm_message', { draft_id }, AbortSignal.abort())).error, /отменён.*не отправлено/);
  assert.deepEqual(t.posted(), []);
  assert.equal((await t.call('telemost_confirm_message', { draft_id })).sent, true);
  assert.equal(t.posted().length, 1);
});

test('телемост: отправка — thread_of ведёт в тред сообщения', async () => {
  for (const thread_of of [PARENT_TS, String(PARENT_TS)]) {
    const t = sendTools();
    assert.equal((await t.send({ chat_id: GROUP, text: 'ок', thread_of })).chat_id, RELEASE_THREAD);
    assert.equal(t.posted()[0].ChatId, RELEASE_THREAD);
    assert.match(t.asked[0].message, /в тред в группе «Релизы»/);
    assert.match(t.asked[0].message, /Иван: Выкатили релиз/);
  }
});

test('телемост: отправка — в тред по его id с цитатой', async () => {
  const t = sendTools();
  await t.send({ chat_id: RELEASE_THREAD, text: '+1', reply_to: REPLY_TS });
  const [{ PayloadId, ...plain }] = t.posted();
  assert.deepEqual(plain, {
    ChatId: RELEASE_THREAD,
    Text: { MessageText: '+1' },
    ForwardedMessageRefs: [{ ChatId: RELEASE_THREAD, Timestamp: REPLY_TS }],
    ForwardedMessageStyles: [{ Quote: 'Проверил' }],
  });
  assert.equal(t.asked[0].message, [
    'Отправить от вашего имени в тред в группе «Релизы» (участников: 12)?',
    'Тред под сообщением — Иван: Выкатили релиз',
    'Ответ на сообщение — Пётр: Проверил',
    '', 'Текст (2 симв.):', '│ +1',
  ].join('\n'));
});

test('телемост: отправка — длинная цитата обрезана, чужое имя не создаёт строк', async () => {
  const t = sendTools();
  await t.send({ chat_id: GROUP, text: 'ок', reply_to: LONG_TS });
  const quote = `${'я'.repeat(200)}…`;
  assert.deepEqual(t.posted()[0].ForwardedMessageStyles, [{ Quote: quote }]);
  assert.equal(t.asked[0].message.split('\n')[1], `Ответ на сообщение — Анна Текст (1 симв.):: ${quote}`);
});

/** Отказы до вопроса: чужой адресат, несуществующее сообщение, негодный текст. */
const REFUSED = [
  [{ chat_id: '0/0/stranger', text: 'привет' }, /chat_id/],
  [{ chat_id: '100/0/stranger_1790000000000000', text: 'привет' }, /chat_id/],
  [{ chat_id: RELEASE_THREAD, text: 'привет', thread_of: REPLY_TS }, /chat_id/],
  [{ chat_id: GROUP, text: 'привет', thread_of: 123 }, /нет сообщения 123/],
  [{ chat_id: GROUP, text: 'привет', reply_to: PARENT_TS + 1 }, /нет сообщения/],
  [{ chat_id: '100/0/group_123', text: 'привет' }, /нет сообщения 123/],
  [{ chat_id: '100/0/group_abc', text: 'привет' }, /не id треда/],
  [{ chat_id: '100/0/group_١٧٩٠٠٠٠٠٠٠٠٠٠٠٠٠', text: 'привет' }, /не id треда/],
  [{ chat_id: GROUP, text: 'привет', thread_of: 0 }, /thread_of/],
  [{ chat_id: GROUP, text: 'привет', thread_of: '' }, /thread_of/],
  [{ chat_id: GROUP, text: 'привет', thread_of: '0' }, /нет сообщения 0/],
  [{ chat_id: RELEASE_THREAD, text: 'привет', thread_of: '' }, /chat_id/],
  [{ chat_id: GROUP, text: 'привет', reply_to: 0 }, /reply_to/],
  [{ chat_id: GROUP, text: 'привет', reply_to: '' }, /reply_to/],
  [{ chat_id: GROUP, text: '  ' }, /текст сообщения пуст/],
  [{ chat_id: GROUP, text: '' }, /пуст/],
  [{ chat_id: GROUP, text: 'я'.repeat(6001) }, /6000/],
];

test('телемост: отправка — негодный адресат или текст: отказ до вопроса', async () => {
  for (const [args, reason] of REFUSED) {
    const t = sendTools();
    assert.match((await t.send(args)).error, reason, JSON.stringify(args).slice(0, 80));
    assert.deepEqual([t.asked, t.posted()], [[], []]);
  }
  const longest = sendTools();
  assert.equal((await longest.send({ chat_id: GROUP, text: '🚀'.repeat(6000) })).sent, true, 'предел — в символах');
});

test('телемост: отправка — cookie без yandexuid: отказ до вопроса и до черновика', async () => {
  const cookie = () => COOKIE.replace(/yandexuid=\d+; /, '');
  const args = { chat_id: GROUP, text: 'привет' };
  const form = sendTools({ cookie });
  assert.match((await form.send(args)).error, /нет yandexuid/);
  assert.deepEqual([form.asked, form.posted()], [[], []]);

  const drafts = createDrafts(Date.now);
  const chat = chatMode({ cookie, drafts });
  assert.match((await chat.call('telemost_draft_message', args)).error, /нет yandexuid/);
  assert.deepEqual([drafts.size(), chat.posted()], [0, []]);
});

test('телемост: отправка — id треда как чат: вопрос называет родителя', async () => {
  const t = sendTools();
  await t.send({ chat_id: RELEASE_THREAD, text: 'ок' });
  assert.deepEqual(t.asked[0].message.split('\n').slice(0, 2), [
    'Отправить от вашего имени в тред в группе «Релизы» (участников: 12)?',
    'Тред под сообщением — Иван: Выкатили релиз',
  ]);
});

test('телемост: отправка — название чата не подделает строку вопроса', async () => {
  const t = sendTools();
  await t.send({ chat_id: SPOOFED, text: 'ок' });
  assert.deepEqual(t.asked[0].message.split('\n'), [
    'Отправить от вашего имени в группу «Флуд"? Отправить от вашего имени в чат "Руководство» (участников: ?)?',
    '', 'Текст (2 симв.):', '│ ок',
  ]);
});

test('телемост: отправка — невидимые символы: отказ с перечнем до вопроса', async () => {
  const codes = [0x200b, 0xe0041, 0xfe0f, 0x202e, 0x1b, 0x0d, 0x2028, 0x200e, 0x0000, 0x200d, 0x3164, 0x034f, 0x2800];
  for (const code of codes) {
    const t = sendTools();
    const { error } = await t.send({ chat_id: GROUP, text: `ок${String.fromCodePoint(code)}фейк` });
    assert.match(error, /не увидит/);
    assert.ok(error.includes(`U+${code.toString(16).toUpperCase().padStart(4, '0')}`), error);
    assert.deepEqual([t.asked, t.posted()], [[], []]);
  }
});

test('телемост: отправка — личный чат отличим от группы с именем человека', async () => {
  const t = sendTools({ answer: { action: 'decline' } });
  await t.send({ chat_id: PRIVATE, text: 'отчёт' });
  await t.send({ chat_id: NAMESAKE, text: 'отчёт' });
  const namesake = '⚠ У вас есть другой чат с таким же названием.';
  assert.deepEqual(t.asked.map((q) => q.message.split('\n').slice(0, 2)), [
    ['Отправить от вашего имени в личный чат с «Пётр Иванов»?', namesake],
    ['Отправить от вашего имени в группу «Пётр Иванов» (участников: 3)?', namesake],
  ]);
});

test('телемост: отправка — смешение алфавитов в названии отмечено', async () => {
  const t = sendTools({ answer: { action: 'decline' } });
  await t.send({ chat_id: HOMOGLYPH, text: 'отчёт' });
  assert.equal(t.asked[0].message.split('\n')[1], '⚠ В названии в одном слове смешаны латиница и кириллица: возможна подделка.');
});

test('телемост: отправка — id треда приводится к каноническому виду', async () => {
  const t = sendTools();
  await t.send({ chat_id: '100/0/group_01790000000000000', text: 'ок' });
  assert.equal(t.posted()[0].ChatId, RELEASE_THREAD);
});

test('телемост: отправка — ошибка сервера и молчание видны, повтора нет', async () => {
  const denied = sendTools({ push: () => ({ Status: 15 }) });
  assert.match((await denied.send({ chat_id: GROUP, text: 'ок' })).error, /не отправлено: NO_PERMISSION/);
  assert.equal(denied.posted().length, 1);

  const silent = sendTools({ push: () => null });
  const pending = silent.send({ chat_id: GROUP, text: 'ок' });
  while (!silent.posted().length) await tick();
  silent.sockets[0].emit('close', 1006);
  assert.match((await pending).error, /могло уйти — перечитай чат перед повтором/);
  assert.equal(silent.sockets.length, 1);
  assert.equal(silent.posted().length, 1);
});

test('телемост: отправка — состав инструментов и пометки о записи в каждом режиме', () => {
  const added = (t) => Object.fromEntries(Object.entries(t.registered)
    .filter(([name]) => !READ_TOOLS.includes(name))
    .map(([name, { annotations: a }]) => [name, [a.readOnlyHint, a.destructiveHint]]));
  assert.deepEqual(added(sendTools()), { telemost_send_message: [false, true] });
  assert.deepEqual(added(chatMode()), { telemost_draft_message: [true, false], telemost_confirm_message: [false, true] });
  assert.deepEqual(Object.keys(chatMode({ permissions: 'read' }).registered).sort(), READ_TOOLS);
});

test('телемост: черновик ничего не отправляет и показывает подтверждение', async () => {
  const t = chatMode();
  const { draft_id, ...draft } = await t.call('telemost_draft_message', { chat_id: GROUP, text: 'Релиз в 18:00' });
  assert.deepEqual(draft, {
    sent: false,
    confirmation: 'Отправить от вашего имени в группу «Релизы» (участников: 12)?\n\nТекст (13 симв.):\n│ Релиз в 18:00',
  });
  assert.match(draft_id, /^[0-9a-f]{32}$/);
  assert.deepEqual([t.asked, t.posted()], [[], []]);
});

test('телемост: черновик отправляется один раз, даже при одновременных подтверждениях', async () => {
  const t = chatMode();
  const { draft_id } = await t.call('telemost_draft_message', { chat_id: GROUP, text: 'ок', thread_of: PARENT_TS });
  const confirm = () => t.call('telemost_confirm_message', { draft_id });
  const [first, second] = await Promise.all([confirm(), confirm()]);
  assert.equal(first.sent, true);
  assert.match(second.error, /черновик/);
  assert.match((await confirm()).error, /черновик/);
  assert.deepEqual(t.posted().map((p) => [p.ChatId, p.Text.MessageText]), [[RELEASE_THREAD, 'ок']]);
});

test('телемост: черновик, подтверждённый одним аккаунтом, не уходит после смены cookie на чужой', async () => {
  let uid = 42;
  const t = chatMode({
    cookie: () => COOKIE.replace('|42.', `|${uid}.`),
    answers: { whoami: () => ({ UserInfo: { Uid: uid } }), push: () => ({ Status: 1 }) },
  });
  const { draft_id } = await t.call('telemost_draft_message', { chat_id: GROUP, text: 'ок' });
  uid = 43;
  assert.match((await t.call('telemost_confirm_message', { draft_id })).error, /другой аккаунт/);
  assert.deepEqual(t.posted(), []);
});

test('телемост: неудачная отправка черновика не повторяется', async () => {
  const t = chatMode({ push: () => ({ Status: 15 }) });
  const { draft_id } = await t.call('telemost_draft_message', { chat_id: GROUP, text: 'ок' });
  assert.match((await t.call('telemost_confirm_message', { draft_id })).error, /NO_PERMISSION/);
  assert.match((await t.call('telemost_confirm_message', { draft_id })).error, /черновик/);
  assert.equal(t.posted().length, 1);
});

test('телемост: неизвестный и просроченный черновик не отправляются', async () => {
  const clock = { ms: TS / 1000 };
  const t = chatMode({ clock });
  const draft = async () => (await t.call('telemost_draft_message', { chat_id: GROUP, text: 'ок' })).draft_id;
  const confirm = (draft_id) => t.call('telemost_confirm_message', { draft_id });
  const expired = await draft();
  const fresh = await draft();
  clock.ms += 600_000 - 1;
  assert.equal((await confirm(fresh)).sent, true);
  clock.ms += 1;
  assert.match((await confirm(expired)).error, /просрочен/);
  assert.match((await confirm('nope')).error, /черновик/);
  assert.equal(t.posted().length, 1);
});

test('телемост: текст и адресат проверяются до создания черновика', async () => {
  for (const [args, reason] of [...REFUSED, [{ chat_id: GROUP, text: 'ок\u200b' }, /U\+200B/]]) {
    const drafts = createDrafts(Date.now);
    const t = chatMode({ drafts });
    const res = await t.call('telemost_draft_message', args);
    assert.match(res.error, reason);
    assert.deepEqual([drafts.size(), t.posted()], [0, []]);
  }
});

test('телемост: новый черновик вытесняет просроченные', () => {
  let ms = 0;
  const drafts = createDrafts(() => ms);
  drafts.add({ text: 'первый' });
  ms = 1;
  const second = drafts.add({ text: 'второй' });
  assert.equal(drafts.size(), 2);
  ms = 600_000;
  drafts.add({ text: 'третий' });
  assert.equal(drafts.size(), 2, 'первый просрочен и убран');
  assert.equal(drafts.take(second).text, 'второй');
  assert.equal(drafts.size(), 1);
});

test('телемост: проверки чужого текста', () => {
  assert.equal(oneLine(' а\n\u2028б\u202e\u00a0 в '), 'а б в');
  assert.ok(!hidden('\n') && !hidden('\t') && !hidden('ё') && !hidden(' ') && !hidden('🚀'));
  assert.ok(![...'Привет, hello — «ёж» №1 é 한국어 日本 👍🏽'].some(hidden), 'обычный текст');
  assert.ok(hidden('\ud800'), 'половина суррогатной пары');
  assert.ok(mixedScript('Чат Pуководство') && !mixedScript('Релиз backend'));
  assert.equal(lookAlike('ＲＥＬＥＡＳＥ'), lookAlike('release'));
  assert.equal(excerpt({ files: ['a.pdf', 'b.png'] }), 'a.pdf, b.png');
  assert.equal(excerpt({}), '(вложение)');
  assert.equal(excerpt({ text: '🚀'.repeat(201) }), `${'🚀'.repeat(200)}…`);
});
