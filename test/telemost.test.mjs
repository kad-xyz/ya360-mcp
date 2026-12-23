/** Телемост: представления сообщений, чатов и людей, кадры протокола и клиент на поддельных fetch и сокете. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { encodeFrame, decodeFrame, browserId, sessionUid, createTelemost } from '../src/telemost-client.mjs';
import { iso, toMcs, compact, threadId, messageView, chatView, userView } from '../src/telemost-views.mjs';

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
  pings = 0;
  closed = false;

  constructor(url, options, { answers, greeting, pong }) {
    super();
    Object.assign(this, { url, headers: options.headers, answers, answersPing: pong });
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

  ping() {
    this.pings++;
    if (this.answersPing) setImmediate(() => this.emit('pong'));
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

function setup({ answers = {}, greeting = ['{"operation":"ping"}', SUBSCRIBED], cookie = () => COOKIE, fetch, timeouts, pong = true } = {}) {
  const sockets = [];
  const connect = (url, options) => {
    const socket = new FakeSocket(url, options, { answers: { whoami: () => WHOAMI, ...answers }, greeting, pong });
    sockets.push(socket);
    return socket;
  };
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

test('телемост: пинг без ответа закрывает соединение, отправка не повторяется', async () => {
  const { telemost, sockets } = setup({ pong: false, timeouts: { ping: 10, pong: 10 } });
  await telemost.me();
  await assert.rejects(telemost.push(PLAIN), /могло уйти/);
  assert.equal(sockets[0].pings, 1);
  assert.equal(sockets[0].closed, true);
  sockets[0].answersPing = true;
  assert.deepEqual(await telemost.fanout('whoami', {}), WHOAMI);
  assert.equal(sockets.length, 2);
  assert.equal(pushes(sockets[1]).length, 0);
});

test('телемост: пинг с ответом держит соединение, после закрытия пингов нет', async () => {
  const { telemost, sockets } = setup({ timeouts: { ping: 5, pong: 200 } });
  await telemost.me();
  for (let i = 0; i < 100 && sockets[0].pings < 3; i++) await sleep(5);
  assert.ok(sockets[0].pings >= 3);
  await telemost.fanout('whoami', {});
  assert.equal(sockets.length, 1);
  sockets[0].emit('close', 1006);
  const { pings } = sockets[0];
  await sleep(30);
  assert.equal(sockets[0].pings, pings);
});
