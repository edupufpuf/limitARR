import { test } from 'node:test';
import assert from 'node:assert/strict';
import { db } from '../src/db.js';
import { notifyStillUnavailable, enforceSingleSession, enforceBroadcast, notifyBypassedApprovals, runPollCycle, processSeasonQueue, refreshStaleAndNotify } from '../src/scheduler.js';
import { setSessionGuardEnabled } from '../src/sessionGuard.js';
import { setBroadcastSettings } from '../src/services/broadcast.js';

// Si a las 12h de aprobarse sigue sin estar en Plex, avisar y repetir como
// máximo una vez por semana mientras continúe sin estar disponible.

function upsertSetting(key, value) {
  db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `).run(key, value);
}

test('notifyStillUnavailable: avisa a las 12h y después como máximo una vez por semana', async () => {
  upsertSetting('seerr_url', 'http://seerr.test');
  upsertSetting('seerr_api_key', 'test-key');
  upsertSetting('telegram_bot_token', 'test-bot-token');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (9700, 'Películas', 'movie', 'standard', 1, 4)
  `).run();
  db.prepare(`
    INSERT INTO decisions_log (request_id, user_id, username, library_id, media_title, media_type, tmdb_id, decision, created_at)
    VALUES (9801, 9800, 'jesus', 9700, 'Todavía sin bajar', 'movie', 555001, 'approved', datetime('now', '-13 hours'))
  `).run();
  db.prepare(`
    INSERT INTO telegram_links (user_id, chat_id, linked_at) VALUES (9800, 'chat-9800', datetime('now'))
  `).run();

  const sentMessages = [];
  const originalFetch = global.fetch;
  global.fetch = async (input, options) => {
    const url = String(input);
    if (url === 'http://seerr.test/api/v1/movie/555001') {
      return new Response(JSON.stringify({ mediaInfo: { status: 2 } }), { status: 200 }); // 2 = pedida, no disponible
    }
    if (url.includes('api.telegram.org')) {
      sentMessages.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    await notifyStillUnavailable();
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].chat_id, 'chat-9800');
    assert.match(sentMessages[0].text, /Todavía sin bajar/);
    assert.match(sentMessages[0].text, /sigue sin estar disponible/);

    const logged = db.prepare(
      "SELECT * FROM decisions_log WHERE request_id = 9801 AND decision = 'unavailable_reminder'"
    ).get();
    assert.ok(logged, 'debe quedar logueado en Registro');

    // Un segundo ciclo inmediato no debe repetir el aviso.
    await notifyStillUnavailable();
    assert.equal(sentMessages.length, 1);

    // Al cumplir una semana desde el último aviso, vuelve a recordarlo.
    db.prepare(`
      UPDATE decisions_log SET created_at = datetime('now', '-7 days')
      WHERE request_id = 9801 AND decision = 'unavailable_reminder'
    `).run();
    await notifyStillUnavailable();
    assert.equal(sentMessages.length, 2);

    // Y la nueva marca vuelve a bloquearlo durante los siguientes siete días.
    await notifyStillUnavailable();
    assert.equal(sentMessages.length, 2);
    const reminderCount = db.prepare(`
      SELECT COUNT(*) AS total FROM decisions_log
      WHERE request_id = 9801 AND decision = 'unavailable_reminder'
    `).get().total;
    assert.equal(reminderCount, 2);
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE request_id = 9801').run();
    db.prepare('DELETE FROM telegram_links WHERE user_id = 9800').run();
    db.prepare('DELETE FROM libraries WHERE id = 9700').run();
    db.prepare("DELETE FROM settings WHERE key IN ('seerr_url', 'seerr_api_key', 'telegram_bot_token')").run();
  }
});

test('notifyStillUnavailable: no avisa si ya está disponible en Plex', async () => {
  upsertSetting('seerr_url', 'http://seerr.test');
  upsertSetting('seerr_api_key', 'test-key');
  upsertSetting('telegram_bot_token', 'test-bot-token');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (9701, 'Películas', 'movie', 'standard', 1, 4)
  `).run();
  db.prepare(`
    INSERT INTO decisions_log (request_id, user_id, username, library_id, media_title, media_type, tmdb_id, decision, created_at)
    VALUES (9802, 9801, 'jesus', 9701, 'Ya disponible', 'movie', 555002, 'approved', datetime('now', '-13 hours'))
  `).run();
  db.prepare(`
    INSERT INTO telegram_links (user_id, chat_id, linked_at) VALUES (9801, 'chat-9801', datetime('now'))
  `).run();

  const sentMessages = [];
  const originalFetch = global.fetch;
  global.fetch = async (input, options) => {
    const url = String(input);
    if (url === 'http://seerr.test/api/v1/movie/555002') {
      return new Response(JSON.stringify({ mediaInfo: { status: 5 } }), { status: 200 }); // 5 = disponible
    }
    if (url.includes('api.telegram.org')) {
      sentMessages.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    await notifyStillUnavailable();
    assert.equal(sentMessages.length, 0);
    const logged = db.prepare(
      "SELECT * FROM decisions_log WHERE request_id = 9802 AND decision = 'unavailable_reminder'"
    ).get();
    assert.equal(logged, undefined);
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE request_id = 9802').run();
    db.prepare('DELETE FROM telegram_links WHERE user_id = 9801').run();
    db.prepare('DELETE FROM libraries WHERE id = 9701').run();
    db.prepare("DELETE FROM settings WHERE key IN ('seerr_url', 'seerr_api_key', 'telegram_bot_token')").run();
  }
});

test('notifyStillUnavailable: un \'watched\' registrado no corta el recordatorio si sigue sin estar en Plex', async () => {
  upsertSetting('seerr_url', 'http://seerr.test');
  upsertSetting('seerr_api_key', 'test-key');
  upsertSetting('telegram_bot_token', 'test-bot-token');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (9702, 'Películas', 'movie', 'standard', 1, 4)
  `).run();
  db.prepare(`
    INSERT INTO decisions_log
      (request_id, user_id, username, library_id, media_title, media_type, tmdb_id, decision, created_at)
    VALUES
      (9803, 9802, 'jesus', 9702, 'Marcada vista', 'movie', 555003, 'approved', datetime('now', '-20 days')),
      (9803, 9802, 'jesus', 9702, 'Marcada vista', 'movie', 555003, 'unavailable_reminder', datetime('now', '-8 days')),
      (9803, 9802, 'jesus', 9702, 'Marcada vista', 'movie', 555003, 'watched', datetime('now', '-5 days'))
  `).run();
  db.prepare(`
    INSERT INTO telegram_links (user_id, chat_id, linked_at) VALUES (9802, 'chat-9802', datetime('now'))
  `).run();

  const sentMessages = [];
  const originalFetch = global.fetch;
  global.fetch = async (input, options) => {
    const url = String(input);
    if (url === 'http://seerr.test/api/v1/movie/555003') {
      return new Response(JSON.stringify({ mediaInfo: { status: 3 } }), { status: 200 });
    }
    if (url.includes('api.telegram.org')) {
      sentMessages.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    await notifyStillUnavailable();
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].chat_id, 'chat-9802');
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE request_id = 9803').run();
    db.prepare('DELETE FROM telegram_links WHERE user_id = 9802').run();
    db.prepare('DELETE FROM libraries WHERE id = 9702').run();
    db.prepare("DELETE FROM settings WHERE key IN ('seerr_url', 'seerr_api_key', 'telegram_bot_token')").run();
  }
});

test('notifyStillUnavailable: no vuelve a consultar lo que ya se vio disponible', async () => {
  upsertSetting('seerr_url', 'http://seerr.test');
  upsertSetting('seerr_api_key', 'test-key');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (9703, 'Películas', 'movie', 'standard', 1, 4)
  `).run();
  db.prepare(`
    INSERT INTO decisions_log
      (request_id, user_id, username, library_id, media_title, media_type, tmdb_id, decision, created_at)
    VALUES (9804, 9803, 'jesus', 9703, 'Ya llegó', 'movie', 555004, 'approved', datetime('now', '-13 hours'))
  `).run();

  const originalFetch = global.fetch;
  let fetches = 0;
  global.fetch = async (input) => {
    if (String(input) === 'http://seerr.test/api/v1/movie/555004') {
      fetches += 1;
      return new Response(JSON.stringify({ mediaInfo: { status: 5 } }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${input}`);
  };

  try {
    await notifyStillUnavailable();
    assert.equal(fetches, 1);
    await notifyStillUnavailable();
    assert.equal(fetches, 1);
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE request_id = 9804').run();
    db.prepare('DELETE FROM libraries WHERE id = 9703').run();
    db.prepare("DELETE FROM settings WHERE key IN ('seerr_url', 'seerr_api_key')").run();
  }
});

// Pedido de Edu (2 ago 2026): mismo usuario con 2 sesiones de Plex a la vez —
// se corta la más nueva, se deja la que ya estaba viendo desde antes.

function mockActivity({ tautulliUsers, sessions }) {
  return async (input) => {
    const url = String(input);
    if (url.includes('cmd=get_users')) {
      return new Response(JSON.stringify({ response: { result: 'success', data: tautulliUsers } }), { status: 200 });
    }
    if (url.includes('cmd=get_activity')) {
      return new Response(JSON.stringify({ response: { result: 'success', data: { sessions } } }), { status: 200 });
    }
    if (url.includes('cmd=terminate_session')) {
      return new Response(JSON.stringify({ response: { result: 'success', data: {} } }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
}

test('enforceSingleSession: corta la sesión más nueva, deja la más vieja', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');

  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.includes('cmd=terminate_session')) calls.push(new URL(url).searchParams.get('session_key'));
    return mockActivity({
      tautulliUsers: [{ user_id: 900, username: 'jesus', is_admin: '0' }],
      sessions: [
        { session_key: 'old', user_id: 900, username: 'jesus', full_title: 'A', started: '1000', machine_id: 'tv-salon' },
        { session_key: 'new', user_id: 900, username: 'jesus', full_title: 'B', started: '2000', machine_id: 'movil' },
      ],
    })(input);
  };

  try {
    await enforceSingleSession();
    assert.deepEqual(calls, ['new']);
  } finally {
    global.fetch = originalFetch;
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key')").run();
  }
});

test('enforceSingleSession: no corta dos registros del mismo dispositivo', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');

  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.includes('cmd=terminate_session')) calls.push(new URL(url).searchParams.get('session_key'));
    return mockActivity({
      tautulliUsers: [{ user_id: 903, username: 'pikohendrix', is_admin: '0' }],
      sessions: [
        { session_key: 'first', user_id: 903, username: 'pikohendrix', full_title: 'A', started: '1000', machine_id: 'same-device' },
        { session_key: 'overlap', user_id: 903, username: 'pikohendrix', full_title: 'B', started: '2000', machine_id: 'same-device' },
      ],
    })(input);
  };

  try {
    await enforceSingleSession();
    assert.deepEqual(calls, []);
  } finally {
    global.fetch = originalFetch;
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key')").run();
  }
});

test('enforceSingleSession: no corta si Tautulli no permite identificar el dispositivo', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');

  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.includes('cmd=terminate_session')) calls.push(new URL(url).searchParams.get('session_key'));
    return mockActivity({
      tautulliUsers: [{ user_id: 904, username: 'unknown-device', is_admin: '0' }],
      sessions: [
        { session_key: 'first', user_id: 904, username: 'unknown-device', full_title: 'A', started: '1000' },
        { session_key: 'second', user_id: 904, username: 'unknown-device', full_title: 'B', started: '2000' },
      ],
    })(input);
  };

  try {
    await enforceSingleSession();
    assert.deepEqual(calls, []);
  } finally {
    global.fetch = originalFetch;
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key')").run();
  }
});

test('enforceSingleSession: una sesión pausada en otro dispositivo no cuenta como reproducción simultánea', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');

  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.includes('cmd=terminate_session')) calls.push(new URL(url).searchParams.get('session_key'));
    return mockActivity({
      tautulliUsers: [{ user_id: 905, username: 'paused-user', is_admin: '0' }],
      sessions: [
        { session_key: 'paused', user_id: 905, username: 'paused-user', started: '1000', machine_id: 'tv', state: 'paused' },
        { session_key: 'playing', user_id: 905, username: 'paused-user', started: '2000', machine_id: 'phone', state: 'playing' },
      ],
    })(input);
  };

  try {
    await enforceSingleSession();
    assert.deepEqual(calls, []);
  } finally {
    global.fetch = originalFetch;
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key')").run();
  }
});

test('enforceSingleSession: a un admin nunca se le corta nada', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');

  const calls = [];
  const originalFetch = global.fetch;
  const mock = mockActivity({
    tautulliUsers: [{ user_id: 901, username: 'edu', is_admin: '1' }],
    sessions: [
      { session_key: 'old', user_id: 901, username: 'edu', full_title: 'A', started: '1000' },
      { session_key: 'new', user_id: 901, username: 'edu', full_title: 'B', started: '2000' },
    ],
  });
  global.fetch = async (input) => {
    const url = String(input);
    if (url.includes('cmd=terminate_session')) calls.push(new URL(url).searchParams.get('session_key'));
    return mock(input);
  };

  try {
    await enforceSingleSession();
    assert.deepEqual(calls, []);
  } finally {
    global.fetch = originalFetch;
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key')").run();
  }
});

test('enforceSingleSession: no corta si el usuario lo desactivó en su panel', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');
  setSessionGuardEnabled(902, false);

  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.includes('cmd=terminate_session')) calls.push(new URL(url).searchParams.get('session_key'));
    const mock = mockActivity({
      tautulliUsers: [{ user_id: 902, username: 'seve', is_admin: '0' }],
      sessions: [
        { session_key: 'old', user_id: 902, username: 'seve', full_title: 'A', started: '1000' },
        { session_key: 'new', user_id: 902, username: 'seve', full_title: 'B', started: '2000' },
      ],
    });
    return mock(input);
  };

  try {
    await enforceSingleSession();
    assert.deepEqual(calls, []);
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM session_guard_settings WHERE user_id = 902').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key')").run();
  }
});

// Pedido de Edu (10 ago 2026): empujar a vincular Telegram con un pop-up en
// Plex (terminate_session con mensaje) — solo a quien no está vinculado, solo
// una vez, nunca al admin.

test('enforceBroadcast: corta a quien no tiene Telegram vinculado, con el mensaje configurado', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');
  setBroadcastSettings({ enabled: true, message: 'Vincula tu Telegram en cupo.eduflix.win' });

  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.includes('cmd=terminate_session')) {
      calls.push({ sessionKey: new URL(url).searchParams.get('session_key'), message: new URL(url).searchParams.get('message') });
    }
    const mock = mockActivity({
      tautulliUsers: [{ user_id: 910, username: 'sin_vincular', is_admin: '0' }],
      sessions: [{ session_key: 'sess-910', user_id: 910, username: 'sin_vincular', full_title: 'A', started: '1000' }],
    });
    return mock(input);
  };

  try {
    await enforceBroadcast();
    assert.deepEqual(calls, [{ sessionKey: 'sess-910', message: 'Vincula tu Telegram en cupo.eduflix.win' }]);
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM broadcast_seen WHERE user_id = 910').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'broadcast_enabled', 'broadcast_message')").run();
  }
});

test('enforceBroadcast: no corta a quien ya tiene Telegram vinculado', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');
  setBroadcastSettings({ enabled: true, message: 'Vincula tu Telegram' });
  db.prepare("INSERT INTO telegram_links (user_id, chat_id, linked_at) VALUES (911, 'chat-911', datetime('now'))").run();

  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.includes('cmd=terminate_session')) calls.push(new URL(url).searchParams.get('session_key'));
    const mock = mockActivity({
      tautulliUsers: [{ user_id: 911, username: 'ya_vinculado', is_admin: '0' }],
      sessions: [{ session_key: 'sess-911', user_id: 911, username: 'ya_vinculado', full_title: 'A', started: '1000' }],
    });
    return mock(input);
  };

  try {
    await enforceBroadcast();
    assert.deepEqual(calls, []);
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM telegram_links WHERE user_id = 911').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'broadcast_enabled', 'broadcast_message')").run();
  }
});

test('enforceBroadcast: a un admin nunca se le corta nada', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');
  setBroadcastSettings({ enabled: true, message: 'Vincula tu Telegram' });

  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.includes('cmd=terminate_session')) calls.push(new URL(url).searchParams.get('session_key'));
    const mock = mockActivity({
      tautulliUsers: [{ user_id: 912, username: 'edu', is_admin: '1' }],
      sessions: [{ session_key: 'sess-912', user_id: 912, username: 'edu', full_title: 'A', started: '1000' }],
    });
    return mock(input);
  };

  try {
    await enforceBroadcast();
    assert.deepEqual(calls, []);
  } finally {
    global.fetch = originalFetch;
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'broadcast_enabled', 'broadcast_message')").run();
  }
});

test('enforceBroadcast: solo corta una vez por usuario mientras el mensaje no cambie', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');
  setBroadcastSettings({ enabled: true, message: 'Vincula tu Telegram' });

  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.includes('cmd=terminate_session')) calls.push(new URL(url).searchParams.get('session_key'));
    const mock = mockActivity({
      tautulliUsers: [{ user_id: 913, username: 'sin_vincular', is_admin: '0' }],
      sessions: [{ session_key: 'sess-913', user_id: 913, username: 'sin_vincular', full_title: 'A', started: '1000' }],
    });
    return mock(input);
  };

  try {
    await enforceBroadcast();
    await enforceBroadcast();
    assert.deepEqual(calls, ['sess-913']);

    // Cambiar el texto lo cuenta como aviso nuevo: vuelve a cortarle.
    setBroadcastSettings({ enabled: true, message: 'Nuevo texto' });
    await enforceBroadcast();
    assert.deepEqual(calls, ['sess-913', 'sess-913']);
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM broadcast_seen WHERE user_id = 913').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'broadcast_enabled', 'broadcast_message')").run();
  }
});

test('enforceBroadcast: desactivado no corta a nadie', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');
  setBroadcastSettings({ enabled: false, message: 'Vincula tu Telegram' });

  const calls = [];
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.includes('cmd=terminate_session')) calls.push(new URL(url).searchParams.get('session_key'));
    const mock = mockActivity({
      tautulliUsers: [{ user_id: 914, username: 'sin_vincular', is_admin: '0' }],
      sessions: [{ session_key: 'sess-914', user_id: 914, username: 'sin_vincular', full_title: 'A', started: '1000' }],
    });
    return mock(input);
  };

  try {
    await enforceBroadcast();
    assert.deepEqual(calls, []);
  } finally {
    global.fetch = originalFetch;
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'broadcast_enabled', 'broadcast_message')").run();
  }
});

// Caso Edu (3 ago 2026): admin de Seerr se autoaprueba al instante, sin pasar
// por la cola de pendientes — limitARR nunca lo procesa, así que ni cupo ni
// aviso. Aviso informativo aparte, detectado por "sin ninguna fila en
// decisions_log para este request_id".

function mockBypassed({ tautulliUsers, movieRequests = [], tvRequests = [], movieDetails = {} }) {
  return async (input, options) => {
    const url = String(input);
    if (url.includes('cmd=get_users')) {
      return new Response(JSON.stringify({ response: { result: 'success', data: tautulliUsers } }), { status: 200 });
    }
    if (url.includes('/api/v1/request?filter=approved') && url.includes('mediaType=movie')) {
      return new Response(JSON.stringify({ results: movieRequests }), { status: 200 });
    }
    if (url.includes('/api/v1/request?filter=approved') && url.includes('mediaType=tv')) {
      return new Response(JSON.stringify({ results: tvRequests }), { status: 200 });
    }
    const movieMatch = url.match(/\/api\/v1\/movie\/(\d+)$/);
    if (movieMatch) {
      return new Response(JSON.stringify(movieDetails[movieMatch[1]] ?? { title: 'Desconocida' }), { status: 200 });
    }
    if (url.includes('api.telegram.org')) {
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url} ${options?.method || 'GET'}`);
  };
}

test('notifyBypassedApprovals: avisa (una vez) de lo aprobado fuera de limitARR', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');
  upsertSetting('seerr_url', 'http://seerr.test');
  upsertSetting('seerr_api_key', 'test-key');
  upsertSetting('telegram_bot_token', 'test-bot-token');
  db.prepare("INSERT INTO telegram_links (user_id, chat_id, linked_at) VALUES (950, 'chat-950', datetime('now'))").run();
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (9900, 'Películas', 'movie', 'standard', 1, 4)
  `).run();

  const sentMessages = [];
  const originalFetch = global.fetch;
  const mock = mockBypassed({
    tautulliUsers: [{ user_id: 950, username: 'edu', is_admin: 1 }],
    movieRequests: [{
      id: 5001,
      status: 2,
      type: 'movie',
      media: { tmdbId: 601 },
      createdAt: '2026-08-03T06:30:00.000Z',
      requestedBy: { id: 1, email: null, plexUsername: 'edu' },
    }],
    movieDetails: { 601: { title: 'Constantine', posterPath: '/c.jpg' } },
  });
  global.fetch = async (input, options) => {
    const url = String(input);
    if (url.includes('api.telegram.org')) sentMessages.push(JSON.parse(options.body));
    return mock(input, options);
  };

  try {
    await notifyBypassedApprovals();
    assert.equal(sentMessages.length, 1);
    assert.equal(sentMessages[0].chat_id, 'chat-950');
    assert.match(sentMessages[0].text, /Constantine/);

    const logged = db.prepare(
      "SELECT * FROM decisions_log WHERE request_id = 5001 AND decision = 'approved_outside_limitarr'"
    ).get();
    assert.ok(logged);
    assert.equal(logged.user_id, 950);
    assert.equal(logged.library_id, 9900); // sin esto getBalance nunca la ve (bug real, 3 ago 2026)

    // Segundo ciclo: ya está logueado, no se repite el aviso.
    await notifyBypassedApprovals();
    assert.equal(sentMessages.length, 1);
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE request_id = 5001').run();
    db.prepare('DELETE FROM telegram_links WHERE user_id = 950').run();
    db.prepare('DELETE FROM libraries WHERE id = 9900').run();
    db.prepare(
      "DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key', 'telegram_bot_token')"
    ).run();
  }
});

test('notifyBypassedApprovals: en nombre de otro usuario (no admin) sí resta cupo', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');
  upsertSetting('seerr_url', 'http://seerr.test');
  upsertSetting('seerr_api_key', 'test-key');
  upsertSetting('telegram_bot_token', 'test-bot-token');
  db.prepare("INSERT INTO telegram_links (user_id, chat_id, linked_at) VALUES (952, 'chat-952', datetime('now'))").run();
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (9901, 'Películas', 'movie', 'standard', 1, 4)
  `).run();

  const sentMessages = [];
  const originalFetch = global.fetch;
  const mock = mockBypassed({
    // Edu (admin) pide en nombre de Rocío: la que hace match es la cuenta
    // de Rocío, no admin, aunque quien lo pidió/autoaprobó en Seerr fue Edu.
    tautulliUsers: [{ user_id: 952, username: 'rocio', is_admin: 0 }],
    movieRequests: [{
      id: 5003,
      status: 2,
      type: 'movie',
      media: { tmdbId: 603 },
      createdAt: '2026-08-06T06:30:00.000Z',
      requestedBy: { id: 3, email: null, plexUsername: 'rocio' },
    }],
    movieDetails: { 603: { title: 'Sentido y Sensibilidad', posterPath: '/s.jpg' } },
  });
  global.fetch = async (input, options) => {
    const url = String(input);
    if (url.includes('api.telegram.org')) sentMessages.push(JSON.parse(options.body));
    return mock(input, options);
  };

  try {
    await notifyBypassedApprovals();
    const logged = db.prepare("SELECT * FROM decisions_log WHERE request_id = 5003").get();
    assert.ok(logged);
    assert.equal(logged.decision, 'approved');
    assert.equal(logged.user_id, 952);
    assert.equal(logged.library_id, 9901);
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE request_id = 5003').run();
    db.prepare('DELETE FROM telegram_links WHERE user_id = 952').run();
    db.prepare('DELETE FROM libraries WHERE id = 9901').run();
    db.prepare(
      "DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key', 'telegram_bot_token')"
    ).run();
  }
});

test('notifyBypassedApprovals: no avisa de lo que limitARR ya procesó', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');
  upsertSetting('seerr_url', 'http://seerr.test');
  upsertSetting('seerr_api_key', 'test-key');
  upsertSetting('telegram_bot_token', 'test-bot-token');
  db.prepare("INSERT INTO telegram_links (user_id, chat_id, linked_at) VALUES (951, 'chat-951', datetime('now'))").run();
  // Ya tiene una fila (flujo normal, quota-gated) para este request_id.
  db.prepare(`
    INSERT INTO decisions_log (request_id, user_id, username, library_id, media_title, media_type, tmdb_id, decision)
    VALUES (5002, 951, 'jesus', 1, 'Ya procesada', 'movie', 602, 'approved')
  `).run();

  const sentMessages = [];
  const originalFetch = global.fetch;
  const mock = mockBypassed({
    tautulliUsers: [{ user_id: 951, username: 'jesus' }],
    movieRequests: [{
      id: 5002,
      status: 2,
      type: 'movie',
      media: { tmdbId: 602 },
      createdAt: '2026-08-03T06:30:00.000Z',
      requestedBy: { id: 2, email: null, plexUsername: 'jesus' },
    }],
  });
  global.fetch = async (input, options) => {
    const url = String(input);
    if (url.includes('api.telegram.org')) sentMessages.push(JSON.parse(options.body));
    return mock(input, options);
  };

  try {
    await notifyBypassedApprovals();
    assert.equal(sentMessages.length, 0);
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE request_id = 5002').run();
    db.prepare('DELETE FROM telegram_links WHERE user_id = 951').run();
    db.prepare(
      "DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key', 'telegram_bot_token')"
    ).run();
  }
});

// Caso Sebe («La sociedad de la nieve», dic 2026): solicitudes aprobadas a mano
// en Seerr que no se registraban y no salían ni en pendientes ni en lo pedido.
async function runBypassCase({ requestId, priorDecision = null, notifyEnabled = true }) {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');
  upsertSetting('seerr_url', 'http://seerr.test');
  upsertSetting('seerr_api_key', 'test-key');
  upsertSetting('telegram_bot_token', 'test-bot-token');
  if (!notifyEnabled) upsertSetting('telegram_notify_bypassed_approved', '0');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (9902, 'Películas', 'movie', 'standard', 1, 4)
  `).run();
  if (priorDecision) {
    db.prepare(`
      INSERT INTO decisions_log (request_id, user_id, username, library_id, media_title, media_type, tmdb_id, decision)
      VALUES (?, 953, 'sebe', 9902, 'La sociedad de la nieve', 'movie', 906126, ?)
    `).run(requestId, priorDecision);
  }
  const originalFetch = global.fetch;
  const sentMessages = [];
  const mock = mockBypassed({
    tautulliUsers: [{ user_id: 953, username: 'sebe', is_admin: 0 }],
    movieRequests: [{
      id: requestId,
      status: 2,
      type: 'movie',
      media: { tmdbId: 906126 },
      createdAt: '2026-12-10T10:00:00.000Z',
      requestedBy: { id: 9, email: null, plexUsername: 'sebe' },
    }],
    movieDetails: { 906126: { title: 'La sociedad de la nieve', posterPath: '/n.jpg' } },
  });
  global.fetch = async (input, options) => {
    if (String(input).includes('api.telegram.org')) sentMessages.push(JSON.parse(options.body));
    return mock(input, options);
  };
  try {
    await notifyBypassedApprovals();
    return {
      approved: db.prepare("SELECT * FROM decisions_log WHERE request_id = ? AND decision = 'approved'").all(requestId),
      sentMessages,
    };
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE request_id = ?').run(requestId);
    db.prepare('DELETE FROM libraries WHERE id = 9902').run();
    db.prepare(
      "DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key', 'telegram_bot_token', 'telegram_notify_bypassed_approved')"
    ).run();
  }
}

test('notifyBypassedApprovals: registra lo aprobado a mano en Seerr tras quedarse sin cupo', async () => {
  const { approved } = await runBypassCase({ requestId: 5004, priorDecision: 'no_quota' });
  assert.equal(approved.length, 1);
  assert.equal(approved[0].user_id, 953);
  assert.equal(approved[0].library_id, 9902);

  // Y no lo duplica en el siguiente ciclo.
  db.prepare(`
    INSERT INTO decisions_log (request_id, user_id, username, library_id, media_title, media_type, tmdb_id, decision)
    VALUES (5005, 953, 'sebe', 9902, 'La sociedad de la nieve', 'movie', 906126, 'approved')
  `).run();
  const again = await runBypassCase({ requestId: 5005 });
  assert.equal(again.approved.length, 1);
});

test('notifyBypassedApprovals: con el aviso desactivado, registra igual pero no manda Telegram', async () => {
  const { approved, sentMessages } = await runBypassCase({ requestId: 5006, notifyEnabled: false });
  assert.equal(approved.length, 1);
  assert.equal(sentMessages.length, 0);
});

// Issue #13 (fase 3), caso Ted Lasso (4 ago 2026): con sequential_seasons, una
// solicitud multi-temporada de golpe ya no se rechaza entera — se pide de
// nuevo solo la más baja en Seerr y el resto queda en season_queue hasta que
// le toque (ver processSeasonQueue). Mock de Seerr con estado mutable (no solo
// respuestas fijas) para comprobar que, en el MISMO ciclo, la cola no se
// adelanta antes de tiempo: la temporada 3 debe ver que la 2 sigue pendiente.
function mockSequentialSplit({ tautulliUsers, tvPending }) {
  const createdRequests = [];
  const declinedIds = [];
  let nextRequestId = 9920;

  const fetchImpl = async (input, options) => {
    const url = String(input);
    const method = options?.method || 'GET';

    if (url.includes('cmd=get_users')) {
      return new Response(JSON.stringify({ response: { result: 'success', data: tautulliUsers } }), { status: 200 });
    }
    if (url.includes('cmd=get_history')) {
      return new Response(JSON.stringify({ response: { result: 'success', data: { data: [] } } }), { status: 200 });
    }
    if (url.includes('/api/v1/request?filter=pending') && url.includes('mediaType=movie')) {
      return new Response(JSON.stringify({ results: [], pageInfo: { results: 0 } }), { status: 200 });
    }
    if (url.includes('/api/v1/request?filter=pending') && url.includes('mediaType=tv')) {
      return new Response(JSON.stringify({ results: tvPending, pageInfo: { results: tvPending.length } }), { status: 200 });
    }
    if (/\/api\/v1\/tv\/66260$/.test(url)) {
      return new Response(JSON.stringify({ title: 'Ted Lasso', posterPath: '/tedlasso.jpg', seasons: [], mediaInfo: null }), { status: 200 });
    }
    const declineMatch = url.match(/\/api\/v1\/request\/(\d+)\/decline$/);
    if (method === 'POST' && declineMatch) {
      const id = Number(declineMatch[1]);
      declinedIds.push(id);
      tvPending.splice(0, tvPending.length, ...tvPending.filter((r) => r.id !== id));
      return new Response(null, { status: 204 });
    }
    if (method === 'POST' && url.endsWith('/api/v1/request')) {
      const body = JSON.parse(options.body);
      createdRequests.push(body);
      const id = nextRequestId++;
      tvPending.push({
        id,
        status: 1,
        type: 'tv',
        media: { tmdbId: body.mediaId },
        seasons: body.seasons.map((s) => ({ seasonNumber: s })),
        createdAt: new Date().toISOString(),
        requestedBy: { id: body.userId, email: 'edu@test.com', plexUsername: 'edu' },
      });
      return new Response(JSON.stringify({ id }), { status: 201 });
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  };

  return { fetchImpl, createdRequests, declinedIds };
}

test('runPollCycle: Ted Lasso 2+3+4 con sequential_seasons se divide (pide t2, encola t3/t4) sin adelantar la cola en el mismo ciclo', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');
  upsertSetting('seerr_url', 'http://seerr.test');
  upsertSetting('seerr_api_key', 'test-key');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit, sequential_seasons, one_season_per_request)
    VALUES (9750, 'Series', 'show', 'standard', 1, 4, 1, 1)
  `).run();

  const tvPending = [{
    id: 9910,
    status: 2,
    type: 'tv',
    media: { tmdbId: 66260 },
    seasons: [{ seasonNumber: 2 }, { seasonNumber: 3 }, { seasonNumber: 4 }],
    createdAt: '2026-08-04T10:00:00.000Z',
    requestedBy: { id: 501, email: 'edu@test.com', plexUsername: 'edu' },
  }];
  const { fetchImpl, createdRequests, declinedIds } = mockSequentialSplit({
    tautulliUsers: [{ user_id: 6001, username: 'edu', email: 'edu@test.com', friendly_name: 'Edu', is_admin: '0' }],
    tvPending,
  });

  const originalFetch = global.fetch;
  global.fetch = fetchImpl;

  try {
    await runPollCycle();

    assert.deepEqual(declinedIds, [9910], 'la solicitud original de 3 temporadas se rechaza en Seerr');
    assert.equal(createdRequests.length, 1, 'solo se crea la solicitud de la temporada más baja en este ciclo');
    assert.deepEqual(createdRequests[0], { mediaType: 'tv', mediaId: 66260, seasons: [2], userId: 501 });

    const logged = db.prepare(
      "SELECT * FROM decisions_log WHERE request_id = 9910 AND decision = 'split_sequential'"
    ).get();
    assert.ok(logged, 'debe quedar logueado en Registro');
    assert.equal(logged.season_number, null);

    const queued = db.prepare(
      'SELECT season_number, previous_season_number FROM season_queue WHERE tmdb_id = 66260 ORDER BY season_number'
    ).all();
    assert.deepEqual(
      queued.map((r) => [r.season_number, r.previous_season_number]),
      [[3, 2], [4, 3]],
      'temporadas 3 y 4 esperan en cola; ninguna se pide todavía porque la 2 sigue pendiente de aprobar/ver'
    );
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE request_id = 9910').run();
    db.prepare('DELETE FROM season_queue WHERE tmdb_id = 66260').run();
    db.prepare('DELETE FROM libraries WHERE id = 9750').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key')").run();
  }
});

test('processSeasonQueue: pide la siguiente temporada únicamente cuando la anterior consta como vista', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');
  upsertSetting('seerr_url', 'http://seerr.test');
  upsertSetting('seerr_api_key', 'test-key');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit, sequential_seasons)
    VALUES (9751, 'Series', 'show', 'standard', 1, 4, 1)
  `).run();
  db.prepare(`
    INSERT INTO season_queue (id, tmdb_id, season_number, previous_season_number, user_id, seerr_user_id, library_id)
    VALUES (77001, 66261, 3, 2, 6002, 502, 9751)
  `).run();
  db.prepare(`
    INSERT INTO decisions_log
      (request_id, user_id, library_id, media_title, media_type, tmdb_id, season_number, decision)
    VALUES (77000, 6002, 9751, 'Serie - Temporada 2', 'tv', 66261, 2, 'watched')
  `).run();

  const { fetchImpl, createdRequests } = mockSequentialSplit({
    tautulliUsers: [{ user_id: 6002, username: 'edu2', email: 'edu2@test.com', friendly_name: 'Edu2', is_admin: '0' }],
    tvPending: [], // nada pendiente en Seerr para esta serie: la temporada 2 ya se vio/liberó
  });

  const originalFetch = global.fetch;
  global.fetch = fetchImpl;

  try {
    await processSeasonQueue();

    assert.equal(createdRequests.length, 1);
    assert.deepEqual(createdRequests[0], { mediaType: 'tv', mediaId: 66261, seasons: [3], userId: 502 });

    const remaining = db.prepare('SELECT 1 FROM season_queue WHERE id = 77001').get();
    assert.equal(remaining, undefined, 'la fila se borra al pedir la temporada en Seerr');
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM season_queue WHERE tmdb_id = 66261').run();
    db.prepare('DELETE FROM decisions_log WHERE request_id = 77000').run();
    db.prepare('DELETE FROM libraries WHERE id = 9751').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key')").run();
  }
});

test('processSeasonQueue: desbloquea con el visionado real aunque falte el log watched', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');
  upsertSetting('seerr_url', 'http://seerr.test');
  upsertSetting('seerr_api_key', 'test-key');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit, sequential_seasons)
    VALUES (9753, 'Series', 'show', 'standard', 1, 4, 1)
  `).run();
  db.prepare(`
    INSERT INTO season_queue (id, tmdb_id, season_number, previous_season_number, user_id, seerr_user_id, library_id)
    VALUES (77003, 197929, 3, 2, 6004, 504, 9753)
  `).run();

  const createdRequests = [];
  const originalFetch = global.fetch;
  global.fetch = async (input, options) => {
    const url = new URL(String(input));
    const method = options?.method || 'GET';
    const cmd = url.searchParams.get('cmd');

    if (url.pathname === '/api/v1/request' && url.searchParams.get('filter') === 'pending') {
      return new Response(JSON.stringify({ results: [], pageInfo: { results: 0 } }), { status: 200 });
    }
    if (url.pathname === '/api/v1/tv/197929') {
      return new Response(JSON.stringify({
        name: 'El inmortal',
        seasons: [{ seasonNumber: 2 }],
        mediaInfo: {
          ratingKey: '9500',
          seasons: [{ seasonNumber: 2, status: 5 }],
        },
      }), { status: 200 });
    }
    if (cmd === 'get_history') {
      const rows = Array.from({ length: 6 }, (_, index) => ({
        grandparent_title: 'El inmortal',
        parent_media_index: 2,
        media_index: index + 1,
        rating_key: String(9647 + index),
        parent_rating_key: '9646',
        grandparent_rating_key: '9500',
        percent_complete: 100,
        date: 1790540627,
      }));
      return new Response(JSON.stringify({ response: { result: 'success', data: { data: rows } } }), { status: 200 });
    }
    if (cmd === 'get_children_metadata' && url.searchParams.get('rating_key') === '9500') {
      return new Response(JSON.stringify({ response: { result: 'success', data: {
        children_list: [{ media_type: 'season', media_index: 2, rating_key: '9646' }],
      } } }), { status: 200 });
    }
    if (cmd === 'get_children_metadata' && url.searchParams.get('rating_key') === '9646') {
      const children = Array.from({ length: 6 }, (_, index) => ({
        media_type: 'episode', media_index: index + 1, rating_key: String(9647 + index), title: `Episodio ${index + 1}`,
      }));
      return new Response(JSON.stringify({ response: { result: 'success', data: { children_list: children } } }), { status: 200 });
    }
    if (method === 'POST' && url.pathname === '/api/v1/request') {
      createdRequests.push(JSON.parse(options.body));
      return new Response(JSON.stringify({ id: 77004 }), { status: 201 });
    }
    throw new Error(`unexpected fetch ${method} ${url}`);
  };

  try {
    await processSeasonQueue();
    assert.deepEqual(createdRequests, [{ mediaType: 'tv', mediaId: 197929, seasons: [3], userId: 504 }]);
    assert.equal(db.prepare('SELECT 1 FROM season_queue WHERE id = 77003').get(), undefined);
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM season_queue WHERE tmdb_id = 197929 AND user_id = 6004').run();
    db.prepare('DELETE FROM libraries WHERE id = 9753').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key')").run();
  }
});

test('processSeasonQueue: quitar la temporada anterior no desbloquea la siguiente', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');
  upsertSetting('seerr_url', 'http://seerr.test');
  upsertSetting('seerr_api_key', 'test-key');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit, sequential_seasons)
    VALUES (9752, 'Series', 'show', 'standard', 1, 4, 1)
  `).run();
  db.prepare(`
    INSERT INTO season_queue (id, tmdb_id, season_number, previous_season_number, user_id, seerr_user_id, library_id)
    VALUES (77002, 66262, 3, 2, 6003, 503, 9752)
  `).run();

  const { fetchImpl, createdRequests } = mockSequentialSplit({
    tautulliUsers: [{ user_id: 6003, username: 'edu3', email: 'edu3@test.com', friendly_name: 'Edu3', is_admin: '0' }],
    tvPending: [],
  });
  const originalFetch = global.fetch;
  global.fetch = fetchImpl;

  try {
    await processSeasonQueue();
    assert.equal(createdRequests.length, 0);
    assert.ok(db.prepare('SELECT 1 FROM season_queue WHERE id = 77002').get());
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM season_queue WHERE tmdb_id = 66262').run();
    db.prepare('DELETE FROM libraries WHERE id = 9752').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key')").run();
  }
});

test('refreshStaleAndNotify: registra vista una temporada no disponible aunque el contador siga 0', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');
  upsertSetting('seerr_url', 'http://seerr.test');
  upsertSetting('seerr_api_key', 'test-key');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (9754, 'Series', 'show', 'standard', 1, 4)
  `).run();
  db.prepare(`
    INSERT INTO decisions_log
      (request_id, user_id, username, library_id, media_title, media_type, tmdb_id, season_number, poster_url, decision)
    VALUES (77010, 6005, 'edu5', 9754, 'Serie - Temporada 2', 'tv', 197930, 2, '/poster.jpg', 'approved')
  `).run();
  db.prepare(`
    INSERT INTO quota_cache
      (user_id, library_id, limit_applied, outstanding, balance, pending_items, computed_at)
    VALUES (6005, 9754, 4, 0, 4, ?, datetime('now', '-10 minutes'))
  `).run(JSON.stringify([{
    title: 'Serie - Temporada 2', mediaType: 'tv', tmdbId: 197930, seasonNumber: 2,
    requestId: 77010, posterUrl: '/poster.jpg', unavailable: true, expiresAt: null,
  }]));

  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = new URL(String(input));
    const cmd = url.searchParams.get('cmd');
    if (url.pathname === '/api/v1/tv/197930') {
      return new Response(JSON.stringify({
        name: 'Serie',
        mediaInfo: { ratingKey: '9800', seasons: [{ seasonNumber: 2, status: 5 }] },
      }), { status: 200 });
    }
    if (cmd === 'get_history') {
      const rows = Array.from({ length: 6 }, (_, index) => ({
        grandparent_title: 'Serie', parent_media_index: 2, media_index: index + 1,
        rating_key: String(9811 + index), parent_rating_key: '9810', grandparent_rating_key: '9800',
        percent_complete: 100, date: Math.floor(Date.now() / 1000),
      }));
      return new Response(JSON.stringify({ response: { result: 'success', data: { data: rows } } }), { status: 200 });
    }
    if (cmd === 'search') {
      return new Response(JSON.stringify({ response: { result: 'success', data: { results_list: {
        show: [{ rating_key: '9800', title: 'Serie', guids: ['tmdb://197930'] }],
      } } } }), { status: 200 });
    }
    if (cmd === 'get_children_metadata' && url.searchParams.get('rating_key') === '9800') {
      return new Response(JSON.stringify({ response: { result: 'success', data: {
        children_list: [{ media_type: 'season', media_index: 2, rating_key: '9810' }],
      } } }), { status: 200 });
    }
    if (cmd === 'get_children_metadata' && url.searchParams.get('rating_key') === '9810') {
      const children = Array.from({ length: 6 }, (_, index) => ({
        media_type: 'episode', media_index: index + 1, rating_key: String(9811 + index), title: `Episodio ${index + 1}`,
      }));
      return new Response(JSON.stringify({ response: { result: 'success', data: { children_list: children } } }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    await refreshStaleAndNotify();
    const watched = db.prepare(`
      SELECT * FROM decisions_log
      WHERE request_id = 77010 AND season_number = 2 AND decision = 'watched'
    `).get();
    assert.ok(watched, 'debe registrar la temporada en Contenido visto aunque outstanding sea 0 antes y después');
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE request_id = 77010').run();
    db.prepare('DELETE FROM quota_cache WHERE user_id = 6005').run();
    db.prepare('DELETE FROM libraries WHERE id = 9754').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key')").run();
  }
});

test('refreshStaleAndNotify: una solicitud borrada en Seerr NO se registra como vista', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');
  upsertSetting('seerr_url', 'http://seerr.test');
  upsertSetting('seerr_api_key', 'test-key');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (9755, 'Pelis', 'movie', 'standard', 1, 4)
  `).run();
  // Aprobada y luego anulada (reconcileVoidedRequests: ya no existe en Seerr).
  db.prepare(`
    INSERT INTO decisions_log
      (request_id, user_id, username, library_id, media_title, media_type, tmdb_id, decision, voided_at)
    VALUES (77020, 6006, 'jorge', 9755, 'Peli no vista', 'movie', 555777, 'approved', datetime('now'))
  `).run();
  db.prepare(`
    INSERT INTO quota_cache
      (user_id, library_id, limit_applied, outstanding, balance, pending_items, computed_at)
    VALUES (6006, 9755, 4, 1, 3, ?, datetime('now', '-10 minutes'))
  `).run(JSON.stringify([{
    title: 'Peli no vista', mediaType: 'movie', tmdbId: 555777, seasonNumber: null,
    requestId: 77020, unavailable: false, expiresAt: null,
  }]));

  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.searchParams.get('cmd') === 'get_history') {
      return new Response(JSON.stringify({ response: { result: 'success', data: { data: [] } } }), { status: 200 });
    }
    return new Response(JSON.stringify({ results: [] }), { status: 200 });
  };

  try {
    await refreshStaleAndNotify();
    const watched = db.prepare(`
      SELECT 1 FROM decisions_log WHERE request_id = 77020 AND decision = 'watched'
    `).get();
    assert.equal(watched, undefined, 'una solicitud anulada no se ha visto: no debe ir a Contenido visto');
    const deleted = db.prepare(`
      SELECT 1 FROM decisions_log WHERE request_id = 77020 AND decision = 'deleted_unwatched'
    `).get();
    assert.ok(deleted, 'debe quedar registrada como borrada sin ver');
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE request_id = 77020').run();
    db.prepare('DELETE FROM quota_cache WHERE user_id = 6006').run();
    db.prepare('DELETE FROM libraries WHERE id = 9755').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key')").run();
  }
});

test('refreshStaleAndNotify: aprobación anulada pero vista en Tautulli se registra como vista (bug de David)', async () => {
  upsertSetting('tautulli_url', 'http://tautulli.test');
  upsertSetting('tautulli_api_key', 'test-key');
  upsertSetting('seerr_url', 'http://seerr.test');
  upsertSetting('seerr_api_key', 'test-key');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (9756, 'Pelis', 'movie', 'standard', 1, 4)
  `).run();
  db.prepare(`
    INSERT INTO decisions_log
      (request_id, user_id, username, library_id, media_title, media_type, tmdb_id, decision, created_at, voided_at)
    VALUES (77030, 6007, 'david', 9756, 'El ser querido', 'movie', 555888, 'approved', datetime('now', '-3 days'), datetime('now'))
  `).run();
  db.prepare(`
    INSERT INTO quota_cache
      (user_id, library_id, limit_applied, outstanding, balance, pending_items, computed_at)
    VALUES (6007, 9756, 4, 1, 3, ?, datetime('now', '-10 minutes'))
  `).run(JSON.stringify([{
    title: 'El ser querido', mediaType: 'movie', tmdbId: 555888, seasonNumber: null,
    requestId: 77030, unavailable: false, expiresAt: null,
  }]));

  const watchedAtSec = Math.floor(Date.now() / 1000) - 86400;
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.searchParams.get('cmd') === 'get_history') {
      return new Response(JSON.stringify({ response: { result: 'success', data: { data: [
        { full_title: 'El ser querido', percent_complete: 97, date: watchedAtSec },
      ] } } }), { status: 200 });
    }
    return new Response(JSON.stringify({ results: [] }), { status: 200 });
  };

  try {
    await refreshStaleAndNotify();
    assert.ok(
      db.prepare("SELECT 1 FROM decisions_log WHERE request_id = 77030 AND decision = 'watched'").get(),
      'vista en Tautulli: debe ir a Contenido visto'
    );
    assert.equal(
      db.prepare("SELECT 1 FROM decisions_log WHERE request_id = 77030 AND decision = 'deleted_unwatched'").get(),
      undefined,
      'no debe aparecer como borrada sin ver'
    );
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE request_id = 77030').run();
    db.prepare('DELETE FROM quota_cache WHERE user_id = 6007').run();
    db.prepare('DELETE FROM libraries WHERE id = 9756').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key')").run();
  }
});
