/**
 * Настройки сервера. Откуда берутся значения, по старшинству:
 *   1. переменные окружения (так передают настройки плагин Claude Code и расширение Claude Desktop);
 *   2. config.json в папке настроек пользователя + секреты в хранилище ОС (так настраивает `ya360-mcp setup`);
 *   3. прежний .env рядом с кодом и файл формата .env.tracker (YANDEX_TRACKER_ENV_FILE) — для совместимости.
 * Значения секретов наружу не выдаются никогда: status() показывает только, есть ли они и откуда.
 */

import { accessSync, constants, readFileSync, existsSync, mkdirSync, writeFileSync, renameSync, statSync } from 'node:fs';
import { dirname, resolve, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tmpdir, homedir } from 'node:os';
import { parsePermissions } from './permissions.mjs';
import { secretStore } from './secrets.mjs';
import { refreshTokens, SHARED_CLIENT_ID } from './oauth.mjs';

export const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DAY = 24 * 3600 * 1000;

/** Имена секретов в хранилище; полный ключ — `<аккаунт>:<имя>`. */
export const SECRETS = ['tracker.token', 'mail.password', 'calendar.password', 'oauth.clientSecret', 'oauth.tokens', 'telemost.cookie'];

export function loadEnvFile(path) {
  if (!path || !existsSync(path)) return null;
  const out = {};
  for (const raw of readFileSync(path, 'utf8').replace(/^﻿/, '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq === -1) continue;
    const key = line.slice(0, eq).trim();
    let val = line.slice(eq + 1).trim();
    const quote = val[0] === '"' || val[0] === "'" ? val[0] : null;
    const close = quote ? val.indexOf(quote, 1) : -1;
    // в кавычках — всё до закрывающей кавычки, хвост («  # пояснение») отбрасываем
    if (close > 0) val = val.slice(1, close);
    // без кавычек комментарий — «#» в начале или после пробела: «KEY=v  # x», «KEY=  # x»; «pa#ss» — значение
    else val = val.replace(/(^|\s+)#.*$/, '');
    out[key] = val;
  }
  return out;
}

const COOKIE_FILE = 'YANDEX_TELEMOST_COOKIE_FILE (telemost.cookieFile)';
const unreadable = (code) =>
  code === 'ENOENT'
    ? `файл cookie Телемоста не найден — проверь путь в ${COOKIE_FILE}`
    : `файл cookie Телемоста не читается (${code}) — проверь ${COOKIE_FILE}`;

/**
 * Что не так с файлом cookie; null — его можно читать. Само содержимое не читается.
 * Пути в тексте нет: в поле пути по ошибке могли вставить сам cookie.
 */
function cookieFileProblem(path) {
  try {
    const stat = statSync(path);
    if (stat.isDirectory()) return unreadable('EISDIR');
    if (process.platform !== 'win32' && stat.mode & 0o077) {
      return `файл cookie Телемоста из ${COOKIE_FILE} открыт другим пользователям — chmod 600 <файл>`;
    }
    accessSync(path, constants.R_OK);
    return null;
  } catch (err) {
    return unreadable(err.code ?? err.name);
  }
}

/**
 * Cookie Телемоста из файла: строка YANDEX_TELEMOST_COOKIE=… или TELEMOST_COOKIE=…, в кавычках или без; нет её — ''.
 * Не loadEnvFile: в cookie бывают и кавычки, и « #», значение нужно целиком.
 */
export function readCookieFile(path) {
  const problem = cookieFileProblem(path);
  if (problem) throw new Error(problem);
  let text;
  try {
    text = readFileSync(path, 'utf8');
  } catch (err) {
    throw new Error(unreadable(err.code ?? err.name));
  }
  const values = {};
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const m = /^\s*(YANDEX_TELEMOST_COOKIE|TELEMOST_COOKIE)\s*=(.*)$/.exec(line);
    if (m) values[m[1]] = unquote(m[2]);
  }
  return values.YANDEX_TELEMOST_COOKIE || values.TELEMOST_COOKIE || '';
}

/** Значение в кавычках — до последней такой же кавычки, хвост («  # пояснение») отбрасывается; без кавычек — как есть. */
const unquote = (value) => value.trim().replace(/^(['"])(.*)\1(\s+#.*)?$/, '$2').trim();

/** Папка настроек: YANDEX_MCP_HOME или стандартное место для ОС. */
export function homeDir(env = process.env, platform = process.platform) {
  if (env.YANDEX_MCP_HOME) return resolve(env.YANDEX_MCP_HOME);
  if (platform === 'win32') return join(env.APPDATA || join(homedir(), 'AppData', 'Roaming'), 'ya360-mcp');
  if (platform === 'darwin') return join(homedir(), 'Library', 'Application Support', 'ya360-mcp');
  return join(env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'ya360-mcp');
}

export const settingsFile = (home) => join(home, 'config.json');

export function readSettings(home) {
  const file = settingsFile(home);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (err) {
    throw new Error(`не читается ${file}: ${err.message}`);
  }
}

export function writeSettings(home, settings) {
  mkdirSync(home, { recursive: true });
  const file = settingsFile(home);
  writeFileSync(`${file}.tmp`, `${JSON.stringify({ version: 1, ...settings }, null, 2)}\n`);
  renameSync(`${file}.tmp`, file);
  return file;
}

/**
 * Собирает настройки. Секреты из хранилища ОС читаются одним заходом и только если есть config.json
 * и значение не пришло из окружения.
 *   settings — настройки из памяти вместо config.json (мастер проверяет вход до сохранения);
 *   secrets  — секреты из памяти вместо хранилища ОС (имя → значение).
 */
export function loadConfig({ env = process.env, legacyPath = resolve(ROOT, '.env'), settings: given, secrets: givenSecrets } = {}) {
  const home = homeDir(env);
  const settings = given ?? readSettings(home);
  const s = settings ?? {};
  // прежний .env читается, только пока нет config.json — иначе он незаметно перекрывал бы новые настройки
  const legacy = settings ? null : loadEnvFile(legacyPath);
  // незаполненное поле плагина может прийти как есть — «${user_config.x}»; считаем его пустым
  const get = (name) => String(env[name] ?? legacy?.[name] ?? '').trim().replace(/^\$\{[^}]+\}$/, '');
  const flag = (name) => /^(1|true|yes|да)$/i.test(get(name));
  const problems = [];

  const trackerFilePath = get('YANDEX_TRACKER_ENV_FILE') || s.tracker?.envFile || '';
  let trackerFile = {};
  if (trackerFilePath) {
    trackerFile = loadEnvFile(resolve(ROOT, trackerFilePath)) ?? {};
    if (!Object.keys(trackerFile).length) problems.push(`YANDEX_TRACKER_ENV_FILE указывает на несуществующий или пустой файл: ${trackerFilePath}`);
  }

  const account = get('YANDEX_MCP_ACCOUNT') || s.account || 'default';
  const fromEnv = {
    'tracker.token': get('YANDEX_TRACKER_TOKEN') || trackerFile.TRACKER_TOKEN || '',
    'mail.password': get('YANDEX_MAIL_APP_PASSWORD'),
    'calendar.password': get('YANDEX_CALENDAR_APP_PASSWORD'),
    'oauth.clientSecret': get('YANDEX_OAUTH_CLIENT_SECRET'),
    'oauth.tokens': '',
    'telemost.cookie': unquote(get('YANDEX_TELEMOST_COOKIE')),
  };

  const store = settings ? secretStore(home) : null;
  let stored = {};
  if (givenSecrets) stored = { ...givenSecrets };
  else if (store) {
    const wanted = SECRETS.filter((n) => !fromEnv[n]).map((n) => `${account}:${n}`);
    try {
      const raw = store.read(wanted);
      stored = Object.fromEntries(Object.entries(raw).map(([k, v]) => [k.slice(account.length + 1), v]));
    } catch (err) {
      problems.push(`хранилище секретов (${store.name}) недоступно: ${err.message}`);
    }
  }
  const secret = (name) => fromEnv[name] || stored[name] || '';
  const secretSource = (name) => (fromEnv[name] ? 'окружение' : stored[name] ? store.name : null);

  // ── OAuth: один токен на все сервисы, продлевается сам
  const oauth = {
    // своё приложение (переменная или config.json) главнее общего приложения проекта
    clientId: get('YANDEX_OAUTH_CLIENT_ID') || s.oauth?.clientId || SHARED_CLIENT_ID,
    clientSecret: secret('oauth.clientSecret'),
    staticToken: get('YANDEX_OAUTH_TOKEN'),
    tokens: null,
  };
  if (stored['oauth.tokens']) {
    try {
      oauth.tokens = JSON.parse(stored['oauth.tokens']);
    } catch {
      problems.push('сохранённый токен Яндекса повреждён — войди заново (ya360-mcp login)');
    }
  }
  const oauthReady = () => !!(oauth.staticToken || oauth.tokens?.access_token);
  let refreshing = null;
  async function oauthToken() {
    if (oauth.staticToken) return oauth.staticToken;
    if (!oauth.tokens?.access_token) throw new Error('вход через Яндекс не выполнен — запусти `ya360-mcp login`');
    const t = oauth.tokens;
    const expiring = t.expires_at && t.expires_at - Date.now() < DAY;
    // Яндекс продлевает токен только с секретом приложения (проверено 27.09.2026: «Wrong client secret»).
    // Общее приложение секрета не имеет — его токен живёт год, а за 2 недели до конца status() напомнит войти заново.
    if (expiring && t.refresh_token && oauth.clientId && oauth.clientSecret) {
      refreshing ??= refreshTokens({ clientId: oauth.clientId, clientSecret: oauth.clientSecret, refreshToken: t.refresh_token })
        .then((fresh) => {
          oauth.tokens = fresh;
          try {
            store?.write(`${account}:oauth.tokens`, JSON.stringify(fresh));
          } catch (err) {
            // новый токен в памяти работает; не сохранили — при следующем запуске продлим ещё раз
            problems.push(`продлённый токен не сохранён: ${err.message}`);
          }
          return fresh;
        })
        .finally(() => {
          refreshing = null;
        });
      try {
        return (await refreshing).access_token;
      } catch (err) {
        // продлить не вышло (сеть, сменился секрет), но старый токен ещё жив — работаем с ним
        if (t.expires_at > Date.now()) {
          problems.push(err.message);
          return t.access_token;
        }
        throw err;
      }
    }
    if (t.expires_at && t.expires_at < Date.now()) throw new Error('токен Яндекса истёк и не продлевается — войди заново (ya360-mcp login)');
    return t.access_token;
  }

  // ── права: в режиме только-окружения по умолчанию только чтение, в прежнем .env — всё, как было
  const permissionsSpec = get('YANDEX_MCP_PERMISSIONS') || s.permissions || (legacy && !settings ? 'full' : 'read');
  let permissions;
  try {
    const spec = Array.isArray(permissionsSpec) ? permissionsSpec.map((x) => String(x).toLowerCase()) : String(permissionsSpec).toLowerCase();
    permissions = parsePermissions(spec);
  } catch (err) {
    // опечатка в поле «Права» не должна ронять сервер: работаем на чтение и говорим об этом в yandex_status
    problems.push(`права не разобраны (${err.message}) — включено только чтение`);
    permissions = parsePermissions('read');
  }
  // аварийный выключатель: YANDEX_MCP_READONLY=1 оставляет только чтение, что бы ни было в настройках
  if (flag('YANDEX_MCP_READONLY')) for (const g of [...permissions]) if (!g.endsWith('.read')) permissions.delete(g);

  const login = get('YANDEX_LOGIN') || s.login || '';
  const svc = (name) => s[name] ?? {};

  const tracker = {
    enabled: svc('tracker').enabled !== false,
    // явный токен Трекера главнее; иначе способ из настроек; в режиме окружения с одним OAuth-токеном — он
    auth: get('YANDEX_TRACKER_TOKEN') || trackerFile.TRACKER_TOKEN ? 'token' : svc('tracker').auth || (oauth.staticToken && !secret('tracker.token') ? 'oauth' : 'token'),
    token: secret('tracker.token'),
    orgId: get('YANDEX_TRACKER_ORG_ID') || trackerFile.TRACKER_ORG_ID || svc('tracker').orgId || '',
    cloudOrgId: get('YANDEX_TRACKER_CLOUD_ORG_ID') || trackerFile.TRACKER_CLOUD_ORG_ID || svc('tracker').cloudOrgId || '',
    defaultQueue: get('YANDEX_TRACKER_QUEUE') || svc('tracker').defaultQueue || '',
    defaultBoard: get('YANDEX_TRACKER_BOARD') || svc('tracker').defaultBoard || '',
    api: get('YANDEX_TRACKER_API') || 'https://api.tracker.yandex.net/v3',
    ui: get('YANDEX_TRACKER_UI') || 'https://tracker.yandex.ru',
  };
  tracker.authorization = async () => `OAuth ${tracker.auth === 'oauth' ? await oauthToken() : tracker.token}`;

  // Вики ходит с входом и организацией Трекера
  const wiki = {
    enabled: svc('wiki').enabled !== false,
    auth: tracker.auth,
    api: get('YANDEX_WIKI_API') || 'https://api.wiki.yandex.net/v1',
    ui: get('YANDEX_WIKI_UI') || 'https://wiki.yandex.ru',
  };

  const mail = {
    enabled: svc('mail').enabled !== false,
    auth: svc('mail').auth || (oauth.staticToken && !secret('mail.password') ? 'oauth' : 'app-password'),
    user: get('YANDEX_MAIL_LOGIN') || svc('mail').login || login,
    password: secret('mail.password'),
    fromName: get('YANDEX_MAIL_FROM_NAME') || svc('mail').fromName || '',
    imapHost: get('YANDEX_IMAP_HOST') || 'imap.yandex.ru',
    smtpHost: get('YANDEX_SMTP_HOST') || 'smtp.yandex.ru',
  };
  // пароль из окружения главнее выбранного способа входа: так проще перейти с паролей на OAuth и обратно
  if (fromEnv['mail.password']) mail.auth = 'app-password';
  mail.credentials = async () =>
    mail.auth === 'oauth' ? { user: mail.user, accessToken: await oauthToken() } : { user: mail.user, pass: mail.password };

  const calendar = {
    enabled: svc('calendar').enabled !== false,
    auth: svc('calendar').auth || (oauth.staticToken && !secret('calendar.password') ? 'oauth' : 'app-password'),
    user: get('YANDEX_CALENDAR_LOGIN') || svc('calendar').login || login,
    password: secret('calendar.password'),
    url: get('YANDEX_CALDAV_URL') || 'https://caldav.yandex.ru',
    defaultCalendar: get('YANDEX_CALENDAR_DEFAULT') || svc('calendar').defaultCalendar || '',
  };
  if (fromEnv['calendar.password']) calendar.auth = 'app-password';
  calendar.credentials = async () =>
    calendar.auth === 'oauth'
      ? { type: 'oauth', username: calendar.user, token: await oauthToken() }
      : { type: 'password', username: calendar.user, password: calendar.password };

  // Телемост: вход по cookie браузерной сессии. Файл главнее: его правят, не перезапуская сервер
  const cookieFile = get('YANDEX_TELEMOST_COOKIE_FILE') || String(svc('telemost').cookieFile ?? '');
  const confirm = get('YANDEX_TELEMOST_CONFIRM') || svc('telemost').confirm || 'elicitation';
  const confirmKnown = ['elicitation', 'chat'].includes(confirm);
  if (!confirmKnown) problems.push('YANDEX_TELEMOST_CONFIRM (telemost.confirm): нужно elicitation или chat — действует elicitation');
  const telemost = {
    enabled: svc('telemost').enabled !== false,
    auth: 'cookie',
    confirm: confirmKnown ? confirm : 'elicitation',
    cookieFile: cookieFile && resolve(ROOT, cookieFile.replace(/^~(?=$|[\\/])/, () => homedir())),
  };
  /** Cookie на момент вызова; значение в текст ошибки не попадает. */
  telemost.cookie = async () => {
    const cookie = telemost.cookieFile ? readCookieFile(telemost.cookieFile) : secret('telemost.cookie');
    if (!cookie.includes('Session_id=')) {
      throw new Error(
        'в cookie Телемоста нет Session_id — скопируй заголовок Cookie запроса к messenger.360.yandex.ru целиком ' +
        `в YANDEX_TELEMOST_COOKIE или в файл из ${COOKIE_FILE}`,
      );
    }
    return cookie;
  };

  const config = {
    home,
    source: settings ? 'config.json' : legacy ? '.env рядом с кодом' : 'переменные окружения',
    account,
    tz: get('YANDEX_TZ') || s.timezone || 'Europe/Moscow',
    downloadDir: get('YANDEX_MCP_DOWNLOAD_DIR') || s.downloadDir || join(tmpdir(), 'ya360-mcp'),
    permissions,
    tracker,
    mail,
    calendar,
    wiki,
    telemost,
    oauth,
    oauthToken,
    store,
  };

  const needOauth = (what) => (oauthReady() ? [] : [`вход через Яндекс для ${what} (ya360-mcp login)`]);

  /** Вход и организация Трекера — они же нужны Вики. */
  const trackerAccess = () => {
    const out = [];
    if (tracker.auth === 'oauth') out.push(...needOauth('Трекера'));
    else if (!tracker.token) out.push('токен Трекера (YANDEX_TRACKER_TOKEN или ya360-mcp setup)');
    if (!tracker.orgId && !tracker.cloudOrgId) out.push('ID организации: YANDEX_TRACKER_ORG_ID (Яндекс 360) или YANDEX_TRACKER_CLOUD_ORG_ID (Yandex Cloud)');
    return out;
  };

  /** Чего не хватает сервису; пустой массив — сервис готов. */
  config.missing = (service) => {
    const out = [];
    if (service === 'tracker') return tracker.enabled ? trackerAccess() : ['выключен в настройках'];
    if (service === 'wiki') return wiki.enabled ? trackerAccess() : ['выключен в настройках'];
    if (service === 'telemost') {
      if (!telemost.enabled) return ['выключен в настройках'];
      return telemost.cookieFile || secret('telemost.cookie')
        ? []
        : ['cookie сессии Телемоста (YANDEX_TELEMOST_COOKIE или YANDEX_TELEMOST_COOKIE_FILE)'];
    }
    for (const [name, c, label] of [['mail', mail, 'Почты'], ['calendar', calendar, 'Календаря']]) {
      if (service !== name) continue;
      if (!c.enabled) return ['выключен в настройках'];
      if (!c.user) out.push('адрес ящика (YANDEX_LOGIN), например ivan@yandex.ru');
      if (c.auth === 'oauth') out.push(...needOauth(label));
      else if (!c.password) out.push(`пароль приложения для ${label} (${name === 'mail' ? 'YANDEX_MAIL_APP_PASSWORD' : 'YANDEX_CALENDAR_APP_PASSWORD'} или ya360-mcp setup)`);
    }
    return out;
  };

  /** Сколько дней осталось токену Яндекса, если он не продлевается сам; null — продлевается или срока нет. */
  config.oauthDaysLeft = () => {
    const at = oauth.tokens?.expires_at;
    if (!at || oauth.staticToken || (oauth.clientSecret && oauth.tokens?.refresh_token)) return null;
    return Math.floor((at - Date.now()) / DAY);
  };

  /** Сводка без секретов. */
  config.status = () => {
    const svcStatus = (name, extra) => {
      const m = config.missing(name);
      return { enabled: m.length === 0, missing: m, ...extra };
    };
    const daysLeft = config.oauthDaysLeft();
    const cookieProblem = telemost.enabled && telemost.cookieFile ? cookieFileProblem(telemost.cookieFile) : null;
    const reminders = cookieProblem ? [cookieProblem] : [];
    if (daysLeft !== null && daysLeft < 14) {
      reminders.push(
        daysLeft < 0
          ? 'токен Яндекса истёк — войдите заново: yandex_login в чате или ya360-mcp login'
          : `токен Яндекса истекает через ${daysLeft} дн. — войдите заново: yandex_login в чате или ya360-mcp login`,
      );
    }
    return {
      source: config.source,
      settingsFile: settings ? settingsFile(home) : null,
      secretStore: store?.name ?? null,
      account,
      timezone: config.tz,
      downloadDir: config.downloadDir,
      tracker: svcStatus('tracker', {
        auth: tracker.auth,
        credentialFrom: tracker.auth === 'oauth' ? null : trackerFilePath && trackerFile.TRACKER_TOKEN ? trackerFilePath : secretSource('tracker.token'),
        org: tracker.orgId ? 'Яндекс 360 (X-Org-Id)' : tracker.cloudOrgId ? 'Yandex Cloud (X-Cloud-Org-Id)' : null,
        defaultQueue: tracker.defaultQueue || null,
        defaultBoard: tracker.defaultBoard || null,
      }),
      mail: svcStatus('mail', { login: mail.user || null, auth: mail.auth, credentialFrom: mail.auth === 'oauth' ? null : secretSource('mail.password') }),
      calendar: svcStatus('calendar', { login: calendar.user || null, auth: calendar.auth, credentialFrom: calendar.auth === 'oauth' ? null : secretSource('calendar.password') }),
      wiki: svcStatus('wiki', { auth: wiki.auth }),
      telemost: svcStatus('telemost', { confirm: telemost.confirm, credentialFrom: telemost.cookieFile ? 'файл' : secretSource('telemost.cookie') }),
      oauth: {
        app: !oauth.clientId ? null : oauth.clientId === SHARED_CLIENT_ID ? 'общее приложение ya360-mcp' : 'своё приложение',
        loggedIn: oauthReady(),
        expiresAt: oauth.tokens?.expires_at ? new Date(oauth.tokens.expires_at).toISOString() : null,
        renewsItself: oauthReady() && config.oauthDaysLeft() === null,
      },
      problems: [...problems, ...reminders],
    };
  };

  return config;
}
