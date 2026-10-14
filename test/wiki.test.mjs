/** Вики: разбор адресов страниц, адрес из заголовка, клиент API и инструменты на поддельном fetch. */

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parsePageRef, slugSegment, childDepth, wikiClient } from '../src/wiki.mjs';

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
});
