/** Телемост: сырые ответы веб-API → короткие объекты для модели. Пустые поля убираются. */

const formats = new Map();

/** Микросекунды → ISO 8601 с секундами и смещением пояса tz: 2026-09-21T12:53:20+03:00. */
export function iso(tsMcs, tz) {
  if (!tsMcs) return null;
  let fmt = formats.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat('en-US', {
      timeZone: tz, hourCycle: 'h23', timeZoneName: 'longOffset',
      year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formats.set(tz, fmt);
  }
  const p = Object.fromEntries(fmt.formatToParts(new Date(Math.floor(tsMcs / 1000))).map((x) => [x.type, x.value]));
  // longOffset — «GMT+03:00», а для нулевого смещения просто «GMT»
  const offset = p.timeZoneName.replace('GMT', '') || '+00:00';
  return `${p.year}-${p.month}-${p.day}T${p.hour}:${p.minute}:${p.second}${offset}`;
}

const ISO_RE = /^(\d{4})-(\d{2})-(\d{2})(?:[T ]([01]\d|2[0-3]):([0-5]\d)(?::([0-5]\d(?:\.\d+)?))?(Z|[+-]\d{2}:?\d{2})?)?$/;

/** Точный ts_mcs (число или строка цифр — курсор страницы без потерь) или время ISO 8601 → микросекунды. */
export function toMcs(value) {
  if (typeof value === 'number' || /^\d+$/.test(value)) return Number(value);
  // Date.parse понимает и «вчера 10», и 31 февраля — поэтому форму и день месяца проверяем сами
  const [, y, mo, d, h = '00', mi = '00', s = '00', offset = ''] = ISO_RE.exec(value) ?? [];
  const realDay = y && new Date(Date.UTC(+y, +mo - 1, +d)).toISOString().startsWith(`${y}-${mo}-${d}`);
  // без смещения время местное, в том числе у даты без времени
  const ms = realDay ? Date.parse(`${y}-${mo}-${d}T${h}:${mi}:${s}${offset.replace(/(\d{2})(\d{2})$/, '$1:$2')}`) : NaN;
  if (Number.isNaN(ms)) throw new Error(`не понимаю время «${value}»: нужен ts_mcs или ISO 8601, например 2026-09-28T10:00:00+03:00`);
  return ms * 1000;
}

const isEmpty = (v) => v === null || v === undefined || v === '' || v === false || v === 0 || (Array.isArray(v) && !v.length);

/** Убирает поля с null, undefined, '', [], false и 0. */
export const compact = (obj) => Object.fromEntries(Object.entries(obj).filter(([, v]) => !isEmpty(v)));

/** id чата-треда, как его строит веб-клиент: группа N/Y/Z → 1NN/Y/Z_<ts>, личный чат → 110/0/<чат>_<ts>. */
export function threadId(chatId, tsMcs) {
  const slash = chatId.indexOf('/');
  const chat = slash < 0 ? `110/0/${chatId}` : `1${chatId.slice(0, slash).padStart(2, '0')}${chatId.slice(slash)}`;
  return `${chat}_${tsMcs}`;
}

/** Общая часть id всех тредов чата: id треда — `<общая часть>_<ts_mcs родителя>`. */
export const threadPrefix = (thread) => thread.replace(/_[^_]*$/, '');

function fileNames(plain) {
  const gallery = (plain.Gallery?.Items ?? []).map((item) => item.Image);
  return [plain.MiscFile, plain.Image, ...gallery].filter(Boolean).map((x) => x.FileInfo.Name);
}

// пустой объект в ответе значит то же, что отсутствие поля
const filled = (obj) => !!obj && Object.keys(obj).length > 0;

function systemText(system) {
  if (!filled(system)) return null;
  const diff = system.ParticipantsChangedDiff ?? {};
  const name = system.ChatInfoDiff?.Name;
  const parts = [
    ...(diff.AddedUsers ?? []).map((u) => `added ${u.DisplayName}`),
    ...(diff.RemovedUsers ?? []).map((u) => `removed ${u.DisplayName}`),
    ...(name ? [`renamed the chat to «${name}»`] : []),
  ];
  return parts.join(', ') || 'system event';
}

function forwardedText({ ServerMessageInfo: info, Payload: payload }) {
  return `${info.From?.DisplayName ?? '?'}: ${payload.Text?.MessageText || fileNames(payload).join(', ') || '(attachment)'}`;
}

/** Сообщение: ServerMessage из истории или data из находки поиска. */
export function messageView(serverMessage, tz) {
  const info = serverMessage.ServerMessageInfo;
  const client = serverMessage.ClientMessage ?? {};
  const plain = client.Plain ?? {};
  const chatId = plain.ChatId || client.SystemMessage?.ChatId;
  const thread = info.ThreadState;
  return compact({
    chat_id: chatId,
    ts: iso(info.Timestamp, tz),
    ts_mcs: info.Timestamp,
    author: info.From?.DisplayName,
    author_guid: info.From?.Guid,
    text: plain.Text?.MessageText || plain.Gallery?.Text,
    files: fileNames(plain),
    quotes: (plain.ForwardedMessageStyles ?? []).map((s) => s.Quote).filter(Boolean),
    forwarded: (serverMessage.ForwardedMessages ?? []).map(forwardedText),
    system: systemText(client.SystemMessage),
    thread: thread?.LastSeqNo
      ? { id: threadId(chatId, info.Timestamp), replies: thread.LastSeqNo, last_reply_at: iso(thread.LastTsMcs, tz) }
      : null,
    deleted: info.Deleted,
  });
}

export function chatView(chat, tz) {
  const info = chat.ChatInfo ?? {};
  const partner = chat.PartnerInfo;
  return compact({
    chat_id: chat.ChatId,
    name: info.Name || partner?.DisplayName || chat.ChatId,
    kind: filled(partner) ? 'private' : 'group',
    description: info.Description,
    members: info.MemberCount,
    last_message_at: iso(chat.LastTsMcs, tz),
    unread: Math.max((chat.LastSeqNo ?? 0) - (chat.LastSeenByMeSeqNo ?? 0), 0),
    muted: chat.Muted,
  });
}

export function userView(user) {
  const employee = user.employee_info ?? {};
  return compact({
    guid: user.guid,
    name: user.display_name,
    email: user.email,
    position: employee.position,
    department: employee.department?.name,
    robot: user.is_robot,
  });
}
