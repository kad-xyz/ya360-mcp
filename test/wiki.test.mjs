/** Вики: разбор адресов страниц, адрес из заголовка, клиент API и инструменты на поддельном fetch. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePageRef, slugSegment, childDepth, wikiClient, registerWiki } from '../src/wiki.mjs';

const UI = 'https://wiki.yandex.ru';

test('вики: страница — ссылка, адрес или id', () => {
  assert.deepEqual(parsePageRef('49233761', UI), { id: 49233761 });
  assert.deepEqual(parsePageRef('https://wiki.yandex.ru/homepage/dlja-sotrudnikov/', UI), { slug: 'homepage/dlja-sotrudnikov' });
  assert.deepEqual(parsePageRef('https://wiki.yandex.ru/homepage/x?utm_referrer=a#h', UI), { slug: 'homepage/x' });
  assert.deepEqual(parsePageRef('/homepage/x/#h', UI), { slug: 'homepage/x' });
  assert.throws(() => parsePageRef('https://evil.example/homepage', UI), /не ведёт на Вики/);
  assert.throws(() => parsePageRef('  ', UI), /не задана страница/);
});

test('вики: адрес из заголовка — как у самой Вики', () => {
  assert.equal(slugSegment('Общая документация'), 'obshhaja-dokumentacija');
  assert.equal(slugSegment('Шахматные клубы'), 'shaxmatnye-kluby');
  assert.equal(slugSegment('Финальные материалы под v0.1'), 'finalnye-materialy-pod-v0.1');
  assert.equal(
    slugSegment('US: Как пользователь я могу получить информацию о турнире'),
    'us-kak-polzovatel-ja-mogu-poluchit-informaciju-o-t',
  );
  assert.equal(slugSegment('!!!'), '');
});

test('вики: глубина вложенности по адресу', () => {
  assert.equal(childDepth('homepage', 'homepage/a'), 1);
  assert.equal(childDepth('homepage', 'homepage/a/b/c'), 3);
});

test('вики: ошибки API читаемые, поля проверки видны', async () => {
  const fetch = async () =>
    new Response(JSON.stringify({ error_code: 'VALIDATION_ERROR', debug_message: 'bad', details: { body: { title: ['too long'] } } }), { status: 400 });
  const request = wikiClient({ api: 'https://api.wiki.yandex.net/v1', authorization: async () => 'OAuth t', orgHeaders: { 'X-Org-Id': '1' }, fetch });
  await assert.rejects(request('POST', '/pages', {}), /400.*VALIDATION_ERROR.*too long/);
  await assert.rejects(request('GET', 'pages'), /путь/);
  const empty = wikiClient({
    api: 'https://api.wiki.yandex.net/v1', authorization: async () => 'OAuth t', orgHeaders: {},
    fetch: async () => new Response('{"error_code": "NOT_FOUND", "debug_message": "", "message": null}', { status: 404 }),
  });
  await assert.rejects(empty('GET', '/pages/1'), (err) => err.message === 'Вики ответила 404 на GET /pages/1: NOT_FOUND — страница не найдена или нет доступа');
});

/** Поддельный сервер собирает обработчики, поддельный fetch отвечает по маршрутам и пишет журнал. */
function harness(routes) {
  const calls = [];
  const tools = {};
  const server = { registerTool: (name, _cfg, cb) => (tools[name] = cb) };
  const fetch = async (url, init) => {
    const u = new URL(url);
    const key = `${init.method} ${u.pathname}`;
    calls.push({ key, query: Object.fromEntries(u.searchParams), body: init.body ? JSON.parse(init.body) : undefined });
    const r = routes[key];
    if (!r) return new Response('{"error_code":"NOT_FOUND"}', { status: 404 });
    return new Response(JSON.stringify(typeof r === 'function' ? r(u) : r), { status: 200 });
  };
  const config = {
    wiki: { api: 'https://api.wiki.yandex.net/v1', ui: UI },
    tracker: { orgId: '1', authorization: async () => 'OAuth t' },
  };
  registerWiki(server, config, { fetch });
  const call = async (name, args) => {
    const res = await tools[name](args);
    const text = res.content[0].text;
    return res.isError ? { error: text } : JSON.parse(text);
  };
  return { call, calls };
}

const PAGE = { id: 7, slug: 'homepage/doc', title: 'Док', page_type: 'wysiwyg', attributes: { modified_at: '2026-10-14T10:00:00.000Z' }, content: '# Текст' };

test('вики: перезапись — отказ, если страницу изменили после чтения', async () => {
  const h = harness({ 'GET /v1/pages': PAGE, 'POST /v1/pages/7': PAGE });
  const r = await h.call('wiki_update_page', { page: 'homepage/doc', content: 'новое', expected_modified_at: '2026-10-14T09:00:00.000Z', silent: false });
  assert.match(r.error, /изменена после чтения/);
  assert.ok(!h.calls.some((c) => c.key === 'POST /v1/pages/7'));
});

test('вики: перезапись при совпадении времени — с allow_merge=false', async () => {
  const h = harness({ 'GET /v1/pages': PAGE, 'POST /v1/pages/7': PAGE });
  const r = await h.call('wiki_update_page', { page: 'homepage/doc', content: 'новое', expected_modified_at: '2026-10-14T10:00:00Z', silent: true });
  assert.equal(r.id, 7);
  const post = h.calls.find((c) => c.key === 'POST /v1/pages/7');
  assert.equal(post.query.allow_merge, 'false');
  assert.equal(post.query.is_silent, 'true');
  assert.deepEqual(post.body, { content: 'новое' });
});

test('вики: смена только заголовка — без expected_modified_at', async () => {
  const h = harness({ 'GET /v1/pages': PAGE, 'POST /v1/pages/7': PAGE });
  const r = await h.call('wiki_update_page', { page: 'homepage/doc', title: 'Новый', silent: false });
  assert.equal(r.id, 7);
  const bad = await h.call('wiki_update_page', { page: 'homepage/doc', content: 'x', silent: false });
  assert.match(bad.error, /expected_modified_at/);
});

test('вики: новая страница — адрес из заголовка под родителем; пустой адрес — ошибка', async () => {
  const h = harness({ 'POST /v1/pages': { id: 9, slug: 'homepage/doc/novaja-stranica', title: 'Новая страница', page_type: 'page' } });
  const r = await h.call('wiki_create_page', { parent: 'https://wiki.yandex.ru/homepage/doc/', title: 'Новая страница', content: 'x', silent: false });
  assert.equal(r.url, 'https://wiki.yandex.ru/homepage/doc/novaja-stranica/');
  assert.equal(h.calls[0].body.slug, 'homepage/doc/novaja-stranica');
  const bad = await h.call('wiki_create_page', { parent: 'homepage/doc', title: '!!!', content: '', silent: false });
  assert.match(bad.error, /slug/);
});

test('вики: список — фильтр по глубине', async () => {
  const h = harness({
    'GET /v1/pages/descendants': { results: [{ id: 1, slug: 'homepage/doc/a' }, { id: 2, slug: 'homepage/doc/a/b' }], next_cursor: null },
  });
  const r = await h.call('wiki_list_pages', { page: 'homepage/doc', depth: 1, limit: 50 });
  assert.deepEqual(r.pages.map((p) => p.slug), ['homepage/doc/a']);
  const all = await h.call('wiki_list_pages', { page: 'homepage/doc', depth: 0, limit: 50 });
  assert.equal(all.pages.length, 2);
});

test('вики: дописывание — отдельным абзацем, остальной текст не меняется', async () => {
  const h = harness({ 'GET /v1/pages': { ...PAGE, content: '# Текст\n\nАбзац.\n' }, 'POST /v1/pages/7': PAGE });
  await h.call('wiki_append_to_page', { page: 'homepage/doc', content: 'Новое.', location: 'bottom', silent: false });
  const bottom = h.calls.find((c) => c.key === 'POST /v1/pages/7');
  assert.equal(bottom.body.content, '# Текст\n\nАбзац.\n\nНовое.');
  assert.equal(bottom.query.allow_merge, 'false');
  await h.call('wiki_append_to_page', { page: 'homepage/doc', content: '> Важно', location: 'top', silent: false });
  assert.equal(h.calls.filter((c) => c.key === 'POST /v1/pages/7')[1].body.content, '> Важно\n\n# Текст\n\nАбзац.\n');
});

test('вики: при 429 — одна повторная попытка после паузы, потом понятная ошибка', async () => {
  let n = 0;
  const waits = [];
  const fetch = async () => (++n === 1 ? new Response('', { status: 429, headers: { 'Retry-After': '1' } }) : new Response('{"id":1}', { status: 200 }));
  const request = wikiClient({ api: 'https://api.wiki.yandex.net/v1', authorization: async () => 'OAuth t', orgHeaders: {}, fetch, sleep: async (ms) => waits.push(ms) });
  assert.deepEqual(await request('GET', '/pages/1'), { id: 1 });
  assert.deepEqual(waits, [1000]);
  const busy = wikiClient({ api: 'https://api.wiki.yandex.net/v1', authorization: async () => 'OAuth t', orgHeaders: {}, fetch: async () => new Response('', { status: 429 }), sleep: async () => {} });
  await assert.rejects(busy('GET', '/pages/1'), /429.*слишком много запросов/);
});

test('вики: текст страниц-таблиц не переписывается', async () => {
  const h = harness({ 'GET /v1/pages': { ...PAGE, page_type: 'grid', content: null }, 'POST /v1/pages/7': PAGE });
  const a = await h.call('wiki_append_to_page', { page: 'homepage/doc', content: 'x', location: 'bottom', silent: false });
  assert.match(a.error, /grid/);
  const u = await h.call('wiki_update_page', { page: 'homepage/doc', content: 'x', expected_modified_at: PAGE.attributes.modified_at, silent: false });
  assert.match(u.error, /grid/);
  assert.ok(!h.calls.some((c) => c.key === 'POST /v1/pages/7'));
  assert.equal((await h.call('wiki_update_page', { page: 'homepage/doc', title: 'Новый', silent: false })).id, 7, 'заголовок таблицы менять можно');
});
