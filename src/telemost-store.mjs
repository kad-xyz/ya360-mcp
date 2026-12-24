/** Телемост: копия загруженных сообщений с поиском по началу слов. Живёт только в памяти процесса, на диск не пишется. */

/**
 * Слова строки в нижнем регистре, перед каждым — пробел: « v1 25 релизы». Поэтому поиск подстроки « рел» находит
 * начало слова, а знаки препинания в тексте и запросе не мешают. NFC — у имён файлов с macOS буквы бывают разложены.
 */
const words = (text) => (String(text).normalize('NFC').toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).map((w) => ` ${w}`).join('');

export function createStore() {
  const chats = new Map(); // chat_id → Map(ts_mcs → { chatName, view, index })

  return {
    /** Заменяет копию чата начиная с sinceMcs: удалённое в Телемосте пропадает и здесь. */
    replace(chatId, sinceMcs, chatName, messages) {
      const kept = chats.get(chatId);
      for (const ts of [...(kept?.keys() ?? [])]) if (ts >= sinceMcs) kept.delete(ts);
      for (const view of messages) {
        if (!view.chat_id) continue;
        const fields = [view.text, view.author, ...(view.files ?? []), ...(view.quotes ?? []), ...(view.forwarded ?? [])];
        // перевод строки между полями: составное слово запроса (v1.2) не совпадёт на стыке двух полей
        const index = fields.filter(Boolean).map(words).join('\n');
        if (!chats.has(view.chat_id)) chats.set(view.chat_id, new Map());
        chats.get(view.chat_id).set(view.ts_mcs, { chatName, view, index });
      }
    },

    /** Сообщения, где нашлись все слова запроса, новые сверху; chat — имя чата. */
    search(query, chatId, limit) {
      const wanted = query.split(/\s+/).map(words).filter(Boolean);
      if (!wanted.length) return [];
      const scope = chatId ? [chats.get(chatId)].filter(Boolean) : [...chats.values()];
      return scope
        .flatMap((messages) => [...messages.values()])
        .filter(({ index }) => wanted.every((word) => index.includes(word)))
        .sort((a, b) => b.view.ts_mcs - a.view.ts_mcs)
        .slice(0, limit)
        .map(({ chatName, view }) => ({ chat: chatName, ...view }));
    },

    /** Сколько сообщений и чатов загружено и время самого старого. */
    stats() {
      const loaded = [...chats.values()].filter((messages) => messages.size);
      const oldest = loaded.reduce((min, messages) => [...messages.keys()].reduce((a, b) => Math.min(a, b), min), Infinity);
      return {
        messages: loaded.reduce((sum, messages) => sum + messages.size, 0),
        chats: loaded.length,
        oldest_ts_mcs: loaded.length ? oldest : null,
      };
    },
  };
}
