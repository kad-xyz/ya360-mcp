/** Яндекс Вики: публичное API (https://yandex.ru/support/wiki/ru/api-ref/). Вход и организация — те же, что у Трекера. */

import { z } from 'zod';
import { defineTool, truncate } from './util.mjs';

/** Транслитерация, которой Вики строит адреса страниц из заголовков. */
const TRANSLIT = {
  а: 'a', б: 'b', в: 'v', г: 'g', д: 'd', е: 'e', ё: 'e', ж: 'zh', з: 'z', и: 'i', й: 'jj', к: 'k', л: 'l', м: 'm',
  н: 'n', о: 'o', п: 'p', р: 'r', с: 's', т: 't', у: 'u', ф: 'f', х: 'x', ц: 'c', ч: 'ch', ш: 'sh', щ: 'shh',
  ъ: '', ы: 'y', ь: '', э: 'eh', ю: 'ju', я: 'ja',
};

/** Последняя часть адреса из заголовка: латиница, цифры, точки и дефисы, не длиннее 50 символов. */
export function slugSegment(title) {
  return [...String(title ?? '').toLowerCase()]
    .map((c) => TRANSLIT[c] ?? c)
    .join('')
    .replace(/[^a-z0-9.-]+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 50)
    .replace(/-+$/, '');
}

/** Страница из того, что дал человек: ссылка на Вики, адрес (homepage/…) или числовой id. */
export function parsePageRef(page, ui) {
  const s = String(page ?? '').trim();
  if (/^\d+$/.test(s)) return { id: Number(s) };
  let path = s;
  if (/^https?:\/\//i.test(s)) {
    const u = new URL(s);
    const host = new URL(ui).host;
    if (u.host !== host) throw new Error(`ссылка ${u.host} не ведёт на Вики (${host})`);
    path = decodeURIComponent(u.pathname);
  }
  const slug = path.replace(/[?#].*$/, '').replace(/^\/+|\/+$/g, '');
  if (!slug) throw new Error('не задана страница: нужна ссылка, адрес (homepage/…) или id');
  return { slug };
}

/** На сколько уровней slug глубже parent. */
export const childDepth = (parent, slug) => slug.slice(parent.length + 1).split('/').length;

function describeError(status, method, path, data, text) {
  const message = data?.debug_message || [data?.message].flat().filter(Boolean).join('; ') || String(text).slice(0, 500);
  const details = data?.error_code === 'VALIDATION_ERROR' && data.details ? ` ${JSON.stringify(data.details)}` : '';
  const hint =
    status === 404 ? ' — страница не найдена или нет доступа'
      : status === 401 || status === 403 ? ' — проверь вход и организацию (yandex_status)'
        : '';
  return `Вики ответила ${status} на ${method} ${path}: ${data?.error_code ? `${data.error_code} — ` : ''}${message}${details}${hint}`;
}

/** Запросы к API Вики: путь только от корня API — токен не уходит на другие адреса. */
export function wikiClient({ api, authorization, orgHeaders, fetch: send = fetch }) {
  return async function request(method, path, body) {
    if (!path.startsWith('/')) throw new Error(`отказ: путь ${path} не от корня API Вики`);
    const headers = { Authorization: await authorization(), ...orgHeaders };
    if (body !== undefined) headers['Content-Type'] = 'application/json';
    const res = await send(`${api}${path}`, { method, headers, body: body === undefined ? undefined : JSON.stringify(body) });
    const text = await res.text();
    let data = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    if (!res.ok) throw new Error(describeError(res.status, method, path, data, text));
    return data;
  };
}
