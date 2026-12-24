/**
 * Телемост: что видит пользователь перед отправкой сообщения — адресат, предупреждения и точный текст — и черновики.
 * Сети и сервера здесь нет: всё нужное приходит аргументами.
 */

import { randomUUID } from 'node:crypto';
import { threadId, threadPrefix, toMcs } from './telemost-views.mjs';

const QUOTE_LENGTH = 200;
const TEXT_LENGTH = 6000;
/** Столько ждёт согласия пользователя вопрос или черновик, мс. */
export const CONFIRM_TTL = 10 * 60 * 1000;

// ───────────────────────────────────────────── чужой текст

/** Чужой текст одной строкой: он не должен выдать себя за другую строку подтверждения. */
export const oneLine = (value) => value.replace(/[\p{C}\p{Z}]+/gu, ' ').trim();

/**
 * Символ, которого не видно: он мог бы нести незамеченное содержимое или перерисовать вопрос.
 * Селекторы вариаций входят в Default_Ignorable_Code_Point; U+2800 — пустая клетка Брайля, формально видимый знак.
 */
export const hidden = (char) =>
  !'\n\t'.includes(char) && /[\p{C}\p{Zl}\p{Zp}\p{Default_Ignorable_Code_Point}\u2800]/u.test(char);

const SCRIPTS = [/\p{Script=Latin}/u, /\p{Script=Cyrillic}/u, /\p{Script=Greek}/u];

/** В одном слове смешаны латиница, кириллица или греческий — обычный способ подделать знакомое название. */
export const mixedScript = (name) => name.split(/\s+/).some((word) => SCRIPTS.filter((script) => script.test(word)).length > 1);

/** Вид названия для сравнения: одинаковый у тех, что отличаются регистром или начертанием букв. */
export const lookAlike = (name) => name.normalize('NFKC').toUpperCase().toLowerCase();

/** Начало сообщения одной строкой; длина — в символах, а не в половинках суррогатных пар. */
export function excerpt(message) {
  const chars = [...oneLine(message.text || (message.files ?? []).join(', ') || '(вложение)')];
  return chars.length <= QUOTE_LENGTH ? chars.join('') : `${chars.slice(0, QUOTE_LENGTH).join('')}…`;
}

const signed = (message) => `${oneLine(message.author || '?')}: ${excerpt(message)}`;

// ───────────────────────────────────────────── адресат

/** Момент родителя из id треда `<общая часть>_<ts_mcs>`. */
function threadParentTs(thread) {
  const ts = thread.slice(thread.lastIndexOf('_') + 1);
  if (!/^\d+$/.test(ts)) throw new Error(`«${thread}» — не id треда`);
  return Number(ts);
}

/** Чат, которому принадлежит тред, или undefined. */
const threadOwner = (thread, chats) => chats.find((c) => threadPrefix(threadId(c.chat_id, 0)) === threadPrefix(thread));

/** Вид и размер чата рядом с названием: назвать группу именем человека или другого чата может кто угодно. */
function chatLabel(chat, inThread) {
  const name = oneLine(chat.name).replace(/[«»]/g, '"');
  if (chat.kind === 'private') return `${inThread ? 'тред в личном чате' : 'личный чат'} с «${name}»`;
  return `${inThread ? 'тред в группе' : 'группу'} «${name}» (участников: ${chat.members ?? '?'})`;
}

function nameWarnings(chat, chats) {
  const warnings = [];
  if (mixedScript(chat.name)) {
    warnings.push('⚠ В названии в одном слове смешаны латиница и кириллица: возможна подделка.');
  }
  if (chats.some((c) => c !== chat && lookAlike(c.name) === lookAlike(chat.name))) {
    warnings.push('⚠ У вас есть другой чат с таким же названием.');
  }
  return warnings;
}

/** Момент из параметра. Пустой — ошибка, а не «не задан»: иначе ответ в тред молча ушёл бы в сам чат. */
function moment(name, value) {
  if (!value) throw new Error(`${name} пуст: укажи ts_mcs сообщения или не передавай этот параметр`);
  return toMcs(value);
}

/**
 * Куда уйдёт сообщение: свой чат, тред под сообщением threadOf или свой тред по его id. Всё остальное — ошибка.
 * chats — чаты пользователя (chatView), chatPage(chatId, beforeMcs, limit) — страница сообщений.
 */
export async function sendTarget({ chatId, threadOf, replyTo }, { chats, chatPage }) {
  async function messageAt(id, tsMcs) {
    const message = (await chatPage(id, tsMcs + 1, 1)).at(-1);
    if (message?.ts_mcs !== tsMcs) throw new Error(`в «${id}» нет сообщения ${tsMcs}`);
    return message;
  }

  let owner = chats.find((c) => c.chat_id === chatId);
  let parentTs = null;
  if (owner) {
    if (threadOf !== undefined) parentTs = moment('thread_of', threadOf);
  } else {
    owner = threadOf === undefined ? threadOwner(chatId, chats) : undefined;
    if (!owner) throw new Error('chat_id — это твой чат из telemost_list_chats или, без thread_of, тред твоего чата');
    parentTs = threadParentTs(chatId);
  }
  const parent = parentTs === null ? null : await messageAt(owner.chat_id, parentTs);
  // id треда строим сами: присланный мог быть записан иначе
  const target = parent ? threadId(owner.chat_id, parent.ts_mcs) : owner.chat_id;
  return {
    chatId: target,
    where: chatLabel(owner, !!parent),
    warnings: nameWarnings(owner, chats),
    parent,
    reply: replyTo === undefined ? null : await messageAt(target, moment('reply_to', replyTo)),
  };
}

// ───────────────────────────────────────────── подтверждение

/** Что одобряет пользователь: адресат, родитель треда, цитируемое сообщение и точный текст. Негодный текст — ошибка. */
export function confirmationText(target, text) {
  const chars = [...text];
  if (!text.trim()) throw new Error('текст сообщения пуст');
  if (chars.length > TEXT_LENGTH) throw new Error(`текст длиннее ${TEXT_LENGTH} символов`);
  const invisible = [...new Set(chars.filter(hidden))]
    .map((c) => `U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`).sort();
  if (invisible.length) {
    throw new Error(`в тексте есть символы, которых пользователь не увидит, — убери ${invisible.slice(0, 10).join(', ')}`);
  }
  return [
    `Отправить от вашего имени в ${target.where}?`,
    ...target.warnings,
    ...(target.parent ? [`Тред под сообщением — ${signed(target.parent)}`] : []),
    ...(target.reply ? [`Ответ на сообщение — ${signed(target.reply)}`] : []),
    '',
    `Текст (${chars.length} симв.):`,
    ...text.split('\n').map((line) => `│ ${line}`),
  ].join('\n');
}

/** Тело сообщения для push. */
export function plainMessage({ chatId, reply }, text) {
  return {
    ChatId: chatId,
    PayloadId: randomUUID(),
    Text: { MessageText: text },
    ...(reply ? {
      ForwardedMessageRefs: [{ ChatId: chatId, Timestamp: reply.ts_mcs }],
      ForwardedMessageStyles: [{ Quote: excerpt(reply) }],
    } : {}),
  };
}

/** Черновики в памяти: одноразовые, живут CONFIRM_TTL. now() — текущее время, мс. */
export function createDrafts(now) {
  const drafts = new Map();
  return {
    size: () => drafts.size,
    /** Запоминает { target, text } и возвращает id. */
    add(draft) {
      for (const [id, { expiresAt }] of drafts) if (expiresAt <= now()) drafts.delete(id);
      const id = randomUUID().replaceAll('-', '');
      drafts.set(id, { ...draft, expiresAt: now() + CONFIRM_TTL });
      return id;
    },
    /** Забирает черновик: второй раз его не получить, даже если отправка не удалась. */
    take(id) {
      const draft = drafts.get(id);
      drafts.delete(id);
      if (!draft || draft.expiresAt <= now()) {
        throw new Error('такого черновика нет: он уже использован или просрочен — подготовь заново через telemost_draft_message');
      }
      return draft;
    },
  };
}
