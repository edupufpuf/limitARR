import { test, before } from 'node:test';
import assert from 'node:assert/strict';
import request from 'supertest';
import { createApp } from '../src/app.js';
import { db } from '../src/db.js';
import { getDaysUntilMonthlyReset } from '../src/quota.js';

// Tests de rutas con la DB en memoria (DB_PATH=:memory: en npm test). No se
// crean bibliotecas habilitadas a propósito: así refreshQuotaCache corta antes
// de llamar a Tautulli/Seerr y los tests no tocan la red.

const app = createApp();
const agent = request.agent(app); // conserva la cookie de sesión entre llamadas

before(async () => {
  await agent.post('/api/auth/setup').send({ password: 'secreto-de-test' }).expect(200);
});

test('auth: la sesión creada en el setup vale para rutas protegidas', async () => {
  const res = await agent.get('/api/auth/me').expect(200);
  assert.equal(res.body.authed, true);
  assert.equal(res.body.needsSetup, false);
});

test('auth: sin sesión, las rutas protegidas devuelven 401', async () => {
  await request(app).get('/api/overrides').expect(401);
});

test('auth: un segundo setup se rechaza con 409', async () => {
  await request(app).post('/api/auth/setup').send({ password: 'otra-cosa-123' }).expect(409);
});

test('auth Plex: usuario normal solo ve su cupo y gestiona su propio chat', async () => {
  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `);
  upsertSetting.run('tautulli_url', 'http://tautulli.test');
  upsertSetting.run('tautulli_api_key', 'test-key');
  upsertSetting.run('seerr_url', 'http://seerr.test');
  upsertSetting.run('seerr_api_key', 'test-key');
  db.prepare("DELETE FROM settings WHERE key = 'plex_token'").run();
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (1777, 'Películas', 'movie', 'standard', 1, 4)
  `).run();
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit, sequential_seasons)
    VALUES (1778, 'Series', 'show', 'standard', 1, 2, 1)
  `).run();
  db.prepare(`
    INSERT OR REPLACE INTO quota_cache (user_id, library_id, limit_applied, outstanding, balance, pending_items)
    VALUES (1880, 1777, 4, 1, 3, ?)
  `).run(JSON.stringify([{
    title: 'The Batman',
    mediaType: 'movie',
    tmdbId: 414906,
    seasonNumber: null,
    posterUrl: null,
    unavailable: false,
    watchedPercent: 25,
    ratingKey: null,
  }]));
  db.prepare(`
    INSERT OR REPLACE INTO quota_cache (user_id, library_id, limit_applied, outstanding, balance, pending_items)
    VALUES (1880, 1778, 2, 1, 1, ?)
  `).run(JSON.stringify([
    {
      title: 'Serie de prueba - Temporada 2',
      mediaType: 'tv',
      tmdbId: 700,
      seasonNumber: 2,
      posterUrl: 'https://image.tmdb.org/t/p/w185/serie.jpg',
      unavailable: true,
    },
    // Duplicado heredado de una caché creada antes de la corrección.
    {
      title: 'Serie de prueba - Temporada 2',
      mediaType: 'tv',
      tmdbId: 700,
      seasonNumber: 2,
      posterUrl: 'https://image.tmdb.org/t/p/w185/serie.jpg',
      unavailable: true,
    },
  ]));
  db.prepare(`
    INSERT INTO season_queue
      (id, tmdb_id, season_number, previous_season_number, user_id, seerr_user_id, library_id, created_at)
    VALUES (17780, 700, 3, 2, 1880, 44, 1778, '2026-07-14 09:00:00')
  `).run();
  db.prepare(`
    INSERT INTO decisions_log
      (request_id, user_id, username, library_id, media_title, media_type, tmdb_id, decision, created_at)
    VALUES (990, 1880, 'ana', 1777, 'The Batman', 'movie', 414906, 'approved', '2026-07-01 12:00:00')
  `).run();
  // Issue #20 en el panel de usuario: fila reciente (mes en curso de verdad,
  // no la fecha fija de arriba) para /me/quota/monthly-history.
  db.prepare(`
    INSERT INTO decisions_log
      (request_id, user_id, username, library_id, media_title, media_type, tmdb_id, decision, created_at)
    VALUES (992, 1880, 'ana', 1777, 'Dune', 'movie', 438631, 'approved', datetime('now'))
  `).run();
  // De otro usuario, para comprobar que /me/ no deja verlo por mucho que se
  // adivine el userId — el cacheId sale de la sesión, no de la URL.
  db.prepare(`
    INSERT INTO decisions_log
      (request_id, user_id, username, library_id, media_title, media_type, tmdb_id, decision, created_at)
    VALUES (993, 9999, 'otro', 1777, 'No es mío', 'movie', 111, 'approved', datetime('now'))
  `).run();

  const originalFetch = global.fetch;
  global.fetch = async (input, options = {}) => {
    const url = String(input);
    if (url.includes('/api/v2/pins?')) return new Response(JSON.stringify({ id: 99, code: 'plex-code' }), { status: 200 });
    if (url.includes('/api/v2/pins/99')) return new Response(JSON.stringify({ authToken: 'user-token' }), { status: 200 });
    if (url.endsWith('/api/v2/user')) {
      return new Response(JSON.stringify({ id: 8800, username: 'ana', email: 'ana@example.test' }), { status: 200 });
    }
    if (url.startsWith('http://tautulli.test')) {
      return new Response(JSON.stringify({ response: { result: 'success', data: [{ user_id: '1880', username: 'ana', friendly_name: 'Ana', email: 'ana@example.test', is_admin: '0' }] } }), { status: 200 });
    }
    if (url.startsWith('http://seerr.test/api/v1/request?filter=pending') && url.includes('mediaType=movie')) {
      return new Response(JSON.stringify({
        results: [{
          id: 991,
          status: 1,
          type: 'movie',
          media: { mediaType: 'movie', tmdbId: 603 },
          createdAt: '2026-07-13T08:00:00Z',
          requestedBy: { id: 44, email: 'ana@example.test', plexUsername: 'ana' },
        }],
        pageInfo: { results: 1 },
      }), { status: 200 });
    }
    if (url.startsWith('http://seerr.test/api/v1/request?filter=pending') && url.includes('mediaType=tv')) {
      return new Response(JSON.stringify({
        results: [{
          id: 994,
          status: 1,
          type: 'tv',
          media: { mediaType: 'tv', tmdbId: 700 },
          seasons: [{ seasonNumber: 2 }],
          createdAt: '2026-07-15T08:00:00Z',
          requestedBy: { id: 44, email: 'ana@example.test', plexUsername: 'ana' },
        }],
        pageInfo: { results: 1 },
      }), { status: 200 });
    }
    if (url.startsWith('http://seerr.test/api/v1/request?filter=pending')) {
      return new Response(JSON.stringify({ results: [], pageInfo: { results: 0 } }), { status: 200 });
    }
    if (url === 'http://seerr.test/api/v1/movie/603') {
      return new Response(JSON.stringify({ title: 'Matrix', posterPath: '/matrix.jpg' }), { status: 200 });
    }
    if (url === 'http://seerr.test/api/v1/tv/700') {
      return new Response(JSON.stringify({ name: 'Serie de prueba', posterPath: '/serie.jpg', seasons: [] }), { status: 200 });
    }
    // Historial de cupo mensual (issue #20): solo cuenta lo YA disponible, así
    // que Dune necesita mediaInfo.status >= 4 para no quedar fuera.
    if (url === 'http://seerr.test/api/v1/movie/438631') {
      return new Response(JSON.stringify({ title: 'Dune', mediaInfo: { status: 5 } }), { status: 200 });
    }
    if (url.startsWith('http://seerr.test')) {
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url} ${options.method || 'GET'}`);
  };

  try {
    const plexAgent = request.agent(app);
    const start = await plexAgent.post('/api/auth/plex/start').expect(200);
    assert.match(start.body.authUrl, /^https:\/\/app\.plex\.tv\/auth/);
    const login = await plexAgent.post('/api/auth/plex/check').expect(200);
    assert.equal(login.body.role, 'user');

    await plexAgent.get('/api/settings').expect(403);
    const quota = (await plexAgent.get('/api/me/quota').expect(200)).body;
    assert.equal(quota.userId, 1880);
    assert.equal(quota.libraries[0].balance, 3);
    assert.equal(quota.libraries[0].pendingItems[0].title, 'The Batman');
    assert.deepEqual(quota.libraries[0].pendingItems[1], {
      title: 'Matrix',
      mediaType: 'movie',
      tmdbId: 603,
      seasonNumber: null,
      posterUrl: 'https://image.tmdb.org/t/p/w185/matrix.jpg',
      pendingApproval: true,
      requestId: 991,
      requestedAt: '2026-07-13T08:00:00Z',
    });
    const series = quota.libraries.find((library) => library.libraryId === 1778);
    // La T2 ya está en el cupo: la solicitud pendiente idéntica de Seerr no
    // debe añadir una segunda carátula "Pdte. Aprobar".
    assert.equal(series.pendingItems.filter((item) => item.tmdbId === 700 && item.seasonNumber === 2).length, 1);
    assert.equal(series.pendingItems.some((item) => item.requestId === 994), false);
    assert.deepEqual(series.pendingItems[1], {
      title: 'Serie de prueba - Temporada 3',
      mediaType: 'tv',
      tmdbId: 700,
      seasonNumber: 3,
      posterUrl: 'https://image.tmdb.org/t/p/w185/serie.jpg',
      pendingApproval: true,
      requestId: null,
      requestedAt: '2026-07-14T09:00:00Z',
      sequentialQueue: true,
      previousSeasonNumber: 2,
    });

    const detail = (await plexAgent
      .get('/api/me/quota/pending-detail/1777?tmdbId=414906&mediaType=movie')
      .expect(200)).body;
    assert.equal(detail.requestedAt, '2026-07-01 12:00:00');
    assert.deepEqual(detail.watchers, []);
    await plexAgent
      .get('/api/me/quota/pending-detail/1777?tmdbId=999999&ratingKey=secret')
      .expect(404);

    const history = (await plexAgent.get('/api/me/quota/monthly-history/1777').expect(200)).body;
    assert.deepEqual(history.map((r) => r.media_title), ['Dune']); // no la de 9999, ni la de 2026-07-01
    const historyTotal = (await plexAgent.get('/api/me/quota/monthly-history-total').expect(200)).body;
    assert.deepEqual(historyTotal.map((r) => r.media_title), ['Dune']);

    await plexAgent.put('/api/me/notifications').send({ chatId: '123456' }).expect(200);
    assert.equal(db.prepare('SELECT chat_id FROM telegram_links WHERE user_id = 1880').get().chat_id, '123456');
    await plexAgent.delete('/api/me/notifications').expect(204);

    // Pedido de Edu (2 ago 2026): solo el admin lo toca, no el propio usuario.
    await plexAgent.get('/api/users/1880/session-guard').expect(403);
    const guardDefault = (await agent.get('/api/users/1880/session-guard').expect(200)).body;
    assert.equal(guardDefault.enabled, true); // activado por defecto sin tocar nada
    const guardOff = (await agent.put('/api/users/1880/session-guard').send({ enabled: false }).expect(200)).body;
    assert.equal(guardOff.enabled, false);
    const guardCheck = (await agent.get('/api/users/1880/session-guard').expect(200)).body;
    assert.equal(guardCheck.enabled, false);
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM telegram_links WHERE user_id = 1880').run();
    db.prepare('DELETE FROM quota_cache WHERE user_id = 1880 OR library_id IN (1777, 1778)').run();
    db.prepare('DELETE FROM season_queue WHERE id = 17780').run();
    db.prepare('DELETE FROM decisions_log WHERE request_id IN (990, 992, 993)').run();
    db.prepare('DELETE FROM session_guard_settings WHERE user_id = 1880').run();
    db.prepare('DELETE FROM libraries WHERE id IN (1777, 1778)').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key')").run();
  }
});

test('grupos: crear con cupo agregado y listarlo', async () => {
  const created = await agent.post('/api/groups').send({ name: 'Familia', aggregated: true }).expect(200);
  const groups = (await agent.get('/api/groups').expect(200)).body;
  const familia = groups.find((g) => g.id === created.body.id);
  assert.equal(familia.aggregated, 1);
  assert.deepEqual(familia.members, []);
});

test('grupos: nombre repetido devuelve 409', async () => {
  await agent.post('/api/groups').send({ name: 'Duplicado' }).expect(200);
  await agent.post('/api/groups').send({ name: 'Duplicado' }).expect(409);
});

test('grupos: asignar miembros los mueve de grupo (máx. un grupo por usuario)', async () => {
  const a = (await agent.post('/api/groups').send({ name: 'Grupo A' }).expect(200)).body.id;
  const b = (await agent.post('/api/groups').send({ name: 'Grupo B' }).expect(200)).body.id;

  await agent.put(`/api/groups/${a}/members`).send({ userIds: [501, 502] }).expect(200);
  await agent.put(`/api/groups/${b}/members`).send({ userIds: [502] }).expect(200);

  const groups = (await agent.get('/api/groups').expect(200)).body;
  assert.deepEqual(groups.find((g) => g.id === a).members, [501]);
  assert.deepEqual(groups.find((g) => g.id === b).members, [502]);
});

test('grupos: desactivar el cupo agregado borra la fila de caché del grupo', async () => {
  const id = (await agent.post('/api/groups').send({ name: 'Agregado', aggregated: true }).expect(200)).body.id;
  db.prepare(`
    INSERT INTO quota_cache (user_id, library_id, limit_applied, outstanding, balance)
    VALUES (?, 1, 4, 2, 2)
  `).run(-id);

  await agent.put(`/api/groups/${id}`).send({ aggregated: false }).expect(200);

  const row = db.prepare('SELECT 1 FROM quota_cache WHERE user_id = ?').get(-id);
  assert.equal(row, undefined);
});

test('grupos: eliminar un grupo agregado limpia miembros, overrides y caché', async () => {
  const id = (await agent.post('/api/groups').send({ name: 'Efímero', aggregated: true }).expect(200)).body.id;
  await agent.put(`/api/groups/${id}/members`).send({ userIds: [601] }).expect(200);
  db.prepare('INSERT INTO group_overrides (group_id, library_id, limit_override) VALUES (?, 9, 3)').run(id);
  db.prepare(`
    INSERT INTO quota_cache (user_id, library_id, limit_applied, outstanding, balance)
    VALUES (?, 9, 3, 1, 2)
  `).run(-id);

  await agent.delete(`/api/groups/${id}`).expect(200);

  assert.equal(db.prepare('SELECT 1 FROM groups WHERE id = ?').get(id), undefined);
  assert.equal(db.prepare('SELECT 1 FROM group_members WHERE group_id = ?').get(id), undefined);
  assert.equal(db.prepare('SELECT 1 FROM group_overrides WHERE group_id = ?').get(id), undefined);
  assert.equal(db.prepare('SELECT 1 FROM quota_cache WHERE user_id = ?').get(-id), undefined);
});

test('grupos: PUT sobre un grupo inexistente devuelve 404', async () => {
  await agent.put('/api/groups/99999').send({ aggregated: true }).expect(404);
});

// --- v2: roles (mismo patrón que grupos, sin cupo agregado) ---

test('roles: vienen los 4 por defecto sembrados (Usuario/Amigo/Invitado/Admin)', async () => {
  const roles = (await agent.get('/api/roles').expect(200)).body;
  const names = roles.map((r) => r.name).sort();
  assert.deepEqual(names, ['Admin', 'Amigo', 'Invitado', 'Usuario']);
});

test('roles: crear y listar', async () => {
  const created = await agent.post('/api/roles').send({ name: 'Rol de Prueba' }).expect(200);
  const roles = (await agent.get('/api/roles').expect(200)).body;
  const found = roles.find((r) => r.id === created.body.id);
  assert.equal(found.name, 'Rol de Prueba');
  assert.deepEqual(found.members, []);
});

test('roles: nombre repetido devuelve 409', async () => {
  await agent.post('/api/roles').send({ name: 'Rol Duplicado' }).expect(200);
  await agent.post('/api/roles').send({ name: 'Rol Duplicado' }).expect(409);
});

test('roles: asignar miembros los mueve de rol (máx. un rol por usuario)', async () => {
  const a = (await agent.post('/api/roles').send({ name: 'Rol A' }).expect(200)).body.id;
  const b = (await agent.post('/api/roles').send({ name: 'Rol B' }).expect(200)).body.id;

  await agent.put(`/api/roles/${a}/members`).send({ userIds: [801, 802] }).expect(200);
  await agent.put(`/api/roles/${b}/members`).send({ userIds: [802] }).expect(200);

  const roles = (await agent.get('/api/roles').expect(200)).body;
  assert.deepEqual(roles.find((r) => r.id === a).members, [801]);
  assert.deepEqual(roles.find((r) => r.id === b).members, [802]);
});

test('roles: eliminar limpia miembros y overrides', async () => {
  const id = (await agent.post('/api/roles').send({ name: 'Rol Efímero' }).expect(200)).body.id;
  await agent.put(`/api/roles/${id}/members`).send({ userIds: [901] }).expect(200);
  db.prepare('INSERT INTO role_overrides (role_id, library_id, limit_override) VALUES (?, 9, 3)').run(id);

  await agent.delete(`/api/roles/${id}`).expect(200);

  assert.equal(db.prepare('SELECT 1 FROM roles WHERE id = ?').get(id), undefined);
  assert.equal(db.prepare('SELECT 1 FROM user_roles WHERE role_id = ?').get(id), undefined);
  assert.equal(db.prepare('SELECT 1 FROM role_overrides WHERE role_id = ?').get(id), undefined);
});

test('roles: override por biblioteca acepta límite, caducidad y cupo mensual', async () => {
  const id = (await agent.post('/api/roles').send({ name: 'Rol Overrides' }).expect(200)).body.id;
  await agent.put(`/api/roles/${id}/overrides/42`).send({ limitOverride: 2, expiryOverride: 15, monthlyLimitOverride: 3 }).expect(200);

  const roles = (await agent.get('/api/roles').expect(200)).body;
  const override = roles.find((r) => r.id === id).overrides.find((o) => o.library_id === 42);
  assert.equal(override.limit_override, 2);
  assert.equal(override.expiry_override, 15);
  assert.equal(override.monthly_limit_override, 3);

  await agent.delete(`/api/roles/${id}/overrides/42`).expect(200);
  const rolesAfter = (await agent.get('/api/roles').expect(200)).body;
  assert.equal(rolesAfter.find((r) => r.id === id).overrides.length, 0);
});

// --- v2: temporizador de aprobación (acción puntual sobre una solicitud) ---

test('requests: aplazar y quitar aplazamiento', async () => {
  await agent.post('/api/requests/12345/hold').send({ days: 7 }).expect(200);
  let row = db.prepare('SELECT * FROM request_holds WHERE request_id = ?').get(12345);
  assert.ok(row);

  await agent.delete('/api/requests/12345/hold').expect(200);
  row = db.prepare('SELECT * FROM request_holds WHERE request_id = ?').get(12345);
  assert.equal(row, undefined);
});

test('requests: aplazar sin días válidos devuelve 400', async () => {
  await agent.post('/api/requests/12346/hold').send({ days: 0 }).expect(400);
  await agent.post('/api/requests/12346/hold').send({}).expect(400);
});

test('overrides: alta, listado y borrado', async () => {
  await agent.put('/api/overrides/701/42').send({ limitOverride: 2, note: 'castigado' }).expect(200);

  let rows = (await agent.get('/api/overrides').expect(200)).body;
  const row = rows.find((o) => o.user_id === 701 && o.library_id === 42);
  assert.equal(row.limit_override, 2);
  assert.equal(row.note, 'castigado');

  await agent.delete('/api/overrides/701/42').expect(200);
  rows = (await agent.get('/api/overrides').expect(200)).body;
  assert.equal(rows.some((o) => o.user_id === 701 && o.library_id === 42), false);
});

test('overrides: 0 se guarda como límite válido (bloqueo total)', async () => {
  await agent.put('/api/overrides/702/42').send({ limitOverride: 0 }).expect(200);
  const rows = (await agent.get('/api/overrides').expect(200)).body;
  assert.equal(rows.find((o) => o.user_id === 702 && o.library_id === 42).limit_override, 0);
});

test('decisions: filtra por decisión y por texto', async () => {
  db.exec(`
    INSERT INTO decisions_log (request_id, user_id, username, library_id, media_title, decision) VALUES
      (900, 801, 'ana', 5, 'Matrix', 'approved'),
      (901, 801, 'ana', 5, 'Heat', 'no_quota'),
      (902, 802, 'bea', 5, 'Matrix', 'approved')
  `);

  const approved = (await agent.get('/api/decisions?decision=approved').expect(200)).body;
  assert.equal(approved.total, 2);

  const ana = (await agent.get('/api/decisions?q=ana').expect(200)).body;
  assert.equal(ana.total, 2);
  assert.equal(ana.rows.every((r) => r.username === 'ana'), true);
});

test('decisions: las salvadas de Maintainerr aparecen mezcladas como pseudo-decisión', async () => {
  // Nombre distintivo para no mezclar con las filas 'ana' de tests anteriores
  // (decisions_log no se limpia entre tests de este fichero).
  db.exec(`
    INSERT INTO decisions_log (request_id, user_id, username, library_id, media_title, decision, created_at) VALUES
      (910, 801, 'zzsalvatest', 5, 'Matrix', 'approved', '2026-01-01 10:00:00')
  `);
  db.exec(`
    INSERT INTO salvados (media_server_id, tmdb_id, title, telegram_user_id, telegram_name, user_id, saved_at, expires_at) VALUES
      ('7001', 603, 'The Matrix', '999', 'zzsalvatest', 801, '2026-01-02 10:00:00', datetime('now', '+15 days'))
  `);

  const all = (await agent.get('/api/decisions?q=zzsalvatest').expect(200)).body;
  assert.equal(all.total, 2);
  // Más reciente primero: la salvada (02 ene) antes que la aprobada (01 ene).
  assert.equal(all.rows[0].decision, 'salvado');
  assert.equal(all.rows[0].media_title, 'The Matrix');
  assert.equal(all.rows[1].decision, 'approved');

  const onlySalvados = (await agent.get('/api/decisions?decision=salvado&q=zzsalvatest').expect(200)).body;
  assert.equal(onlySalvados.total, 1);
  assert.equal(onlySalvados.rows[0].media_title, 'The Matrix');

  const onlyApproved = (await agent.get('/api/decisions?decision=approved&q=zzsalvatest').expect(200)).body;
  assert.equal(onlyApproved.total, 1);
  assert.equal(onlyApproved.rows.some((r) => r.decision === 'salvado'), false);
});

// --- issue de jesusgarrigues (20 jul 2026): quitar del cupo / resetear en el Registro, con deshacer ---

test('quota/dismiss: loguea "dismissed" en el registro y POST /decisions/:id/undo lo deshace', async () => {
  db.exec(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (1999, 'Películas', 'movie', 'standard', 0, 4)
  `);
  db.exec(`
    INSERT INTO decisions_log (request_id, user_id, username, library_id, media_title, tmdb_id, decision) VALUES
      (990, 8801, 'ana', 1999, 'Matrix', 603, 'approved')
  `);

  await agent
    .post('/api/quota/dismiss/8801/1999')
    .send({ tmdbId: 603, title: 'Matrix', username: 'ana' })
    .expect(200);

  const logged = (await agent.get('/api/decisions?q=Matrix').expect(200)).body.rows
    .find((r) => r.decision === 'dismissed' && r.username === 'ana');
  assert.ok(logged, 'debe aparecer una fila "dismissed" en el registro');
  assert.equal(logged.undone_at, null);

  await agent.post(`/api/decisions/${logged.id}/undo`).expect(200);
  const afterUndo = (await agent.get('/api/decisions?q=Matrix').expect(200)).body.rows
    .find((r) => r.id === logged.id);
  assert.notEqual(afterUndo.undone_at, null);

  const original = db.prepare('SELECT voided_at FROM decisions_log WHERE request_id = 990').get();
  assert.equal(original.voided_at, null); // deshecho: vuelve a contar

  db.prepare('DELETE FROM decisions_log WHERE user_id = 8801').run();
  db.prepare('DELETE FROM libraries WHERE id = 1999').run();
});

test('quota/reset: loguea "reset" en el registro y se puede deshacer', async () => {
  db.exec(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (1998, 'Películas', 'movie', 'standard', 0, 4)
  `);

  await agent.post('/api/quota/reset/8802/1998').send({ username: 'bea' }).expect(200);
  const logged = (await agent.get('/api/decisions?q=bea').expect(200)).body.rows
    .find((r) => r.decision === 'reset');
  assert.ok(logged, 'debe aparecer una fila "reset" en el registro');
  assert.ok(db.prepare('SELECT reset_at FROM quota_resets WHERE user_id = 8802 AND library_id = 1998').get());

  await agent.post(`/api/decisions/${logged.id}/undo`).expect(200);
  assert.equal(
    db.prepare('SELECT reset_at FROM quota_resets WHERE user_id = 8802 AND library_id = 1998').get(),
    undefined
  );

  db.prepare('DELETE FROM decisions_log WHERE user_id = 8802').run();
  db.prepare('DELETE FROM libraries WHERE id = 1998').run();
});

test('POST /decisions/:id/undo: 404 si no existe o ya no es deshacible', async () => {
  await agent.post('/api/decisions/999999999/undo').expect(404);
});

test('cupo: cargo manual resta un hueco sin tmdb y se quita con el ✕ normal', async () => {
  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `);
  upsertSetting.run('tautulli_url', 'http://tautulli.test');
  upsertSetting.run('tautulli_api_key', 'test-key');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (1778, 'Series', 'show', 'standard', 1, 4)
  `).run();

  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('http://tautulli.test')) {
      return new Response(JSON.stringify({ response: { result: 'success', data: { data: [] } } }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const charge = await agent
      .post('/api/quota/manual-charge/1880/1778')
      .send({ title: 'Serie mala bajada a mano', username: 'ana', note: 'Descarga manual, calidad mala en Seerr' })
      .expect(200);
    assert.equal(charge.body.outstanding, 1);
    assert.equal(charge.body.balance, 3); // límite 4 - 1
    assert.equal(charge.body.pendingItems[0].title, 'Serie mala bajada a mano');
    assert.equal(charge.body.pendingItems[0].tmdbId, null);
    assert.equal(charge.body.pendingItems[0].unavailable, false);
    assert.equal(charge.body.pendingItems[0].note, 'Descarga manual, calidad mala en Seerr');

    const row = db
      .prepare(`SELECT * FROM decisions_log WHERE user_id = 1880 AND library_id = 1778 AND decision = 'approved'`)
      .get();
    assert.equal(row.tmdb_id, null);
    assert.equal(row.season_number, null);
    assert.equal(row.media_type, 'tv');
    assert.equal(row.note, 'Descarga manual, calidad mala en Seerr');
    assert.ok(row.request_id < 0, 'el request_id manual debe ser negativo para no chocar con ids reales de Seerr');

    const dismissResult = await agent
      .post('/api/quota/dismiss/1880/1778')
      .send({ title: 'Serie mala bajada a mano' })
      .expect(200);
    assert.equal(dismissResult.body.dismissed, 1);
    assert.equal(dismissResult.body.balance, 4);
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE library_id = 1778').run();
    db.prepare('DELETE FROM quota_cache WHERE library_id = 1778').run();
    db.prepare('DELETE FROM libraries WHERE id = 1778').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key')").run();
  }
});

// --- v2: cupo mensual — cuenta lo aprobado en el mes, se vea o no ---

test('cupo mensual: cuenta cargos aprobados en el mes, independientemente de si se ven', async () => {
  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `);
  upsertSetting.run('tautulli_url', 'http://tautulli.test');
  upsertSetting.run('tautulli_api_key', 'test-key');
  upsertSetting.run('seerr_url', 'http://seerr.test');
  upsertSetting.run('seerr_api_key', 'test-key');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit, monthly_quota_enabled, monthly_limit)
    VALUES (1779, 'Películas', 'movie', 'standard', 1, 4, 1, 1)
  `).run();

  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('http://tautulli.test')) {
      const cmd = new URL(url).searchParams.get('cmd');
      const data = cmd === 'get_users' ? [{ user_id: 1890, username: 'ana' }] : { data: [] };
      return new Response(JSON.stringify({ response: { result: 'success', data } }), { status: 200 });
    }
    if (url.startsWith('http://seerr.test')) {
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const first = await agent
      .post('/api/quota/manual-charge/1890/1779')
      .send({ title: 'Vista fuera de Seerr 1' })
      .expect(200);
    assert.deepEqual(first.body.monthly, { enabled: true, limit: 1, used: 1, remaining: 0, daysUntilReset: getDaysUntilMonthlyReset() });

    // Un segundo cargo manual sigue aplicándose (acción del admin, no pasa por
    // el tope): el mensual queda en 2/1, por encima del límite, y así se enseña.
    const second = await agent
      .post('/api/quota/manual-charge/1890/1779')
      .send({ title: 'Vista fuera de Seerr 2' })
      .expect(200);
    assert.deepEqual(second.body.monthly, { enabled: true, limit: 1, used: 2, remaining: 0, daysUntilReset: getDaysUntilMonthlyReset() });

    const quota = (await agent.get('/api/quota').expect(200)).body;
    const lib = quota.find((u) => u.userId === 1890)?.libraries.find((l) => l.libraryId === 1779);
    assert.deepEqual(lib.monthly, { enabled: true, limit: 1, used: 2 });

    // Issue #20: el historial detrás del contador trae las mismas 2 filas.
    const history = (await agent.get('/api/quota/monthly-history/1890/1779').expect(200)).body;
    assert.equal(history.length, 2);
    assert.deepEqual(
      history.map((r) => r.media_title).sort(),
      ['Vista fuera de Seerr 1', 'Vista fuera de Seerr 2']
    );
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE library_id = 1779').run();
    db.prepare('DELETE FROM quota_cache WHERE library_id = 1779').run();
    db.prepare('DELETE FROM libraries WHERE id = 1779').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key')").run();
  }
});

test('cupo mensual: una aprobación no disponible reserva hueco 2 días y después lo libera', async () => {
  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `);
  upsertSetting.run('tautulli_url', 'http://tautulli.test');
  upsertSetting.run('tautulli_api_key', 'test-key');
  upsertSetting.run('seerr_url', 'http://seerr.test');
  upsertSetting.run('seerr_api_key', 'test-key');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit, monthly_quota_enabled, monthly_limit)
    VALUES (1786, 'Películas', 'movie', 'standard', 1, 4, 1, 5)
  `).run();
  // Aprobada este mes pero todavía sin descargar (status 2 = pedida, no lista).
  db.prepare(`
    INSERT INTO decisions_log (request_id, user_id, username, library_id, media_title, media_type, tmdb_id, decision, created_at)
    VALUES
      (-9201, 1896, 'jesus', 1786, 'Aún descargando', 'movie', 777001, 'approved', datetime('now')),
      (-9203, 1896, 'jesus', 1786, 'Sin descargar antigua', 'movie', 777003, 'approved', datetime('now', '-3 days'))
  `).run();

  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('http://tautulli.test')) {
      const cmd = new URL(url).searchParams.get('cmd');
      const data = cmd === 'get_users' ? [{ user_id: 1896, username: 'jesus' }] : { data: [] };
      return new Response(JSON.stringify({ response: { result: 'success', data } }), { status: 200 });
    }
    if (url === 'http://seerr.test/api/v1/movie/777001' || url === 'http://seerr.test/api/v1/movie/777003') {
      return new Response(JSON.stringify({ title: 'Aún descargando', mediaInfo: { status: 2 } }), { status: 200 });
    }
    if (url.startsWith('http://seerr.test')) {
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    // El cargo manual y la solicitud reciente cuentan; la no disponible de
    // hace 3 días ya ha liberado su reserva mensual.
    const res = await agent
      .post('/api/quota/manual-charge/1896/1786')
      .send({ title: 'Vista fuera de Seerr' })
      .expect(200);
    assert.deepEqual(res.body.monthly, { enabled: true, limit: 5, used: 2, remaining: 3, daysUntilReset: getDaysUntilMonthlyReset() });

    const history = (await agent.get('/api/quota/monthly-history/1896/1786').expect(200)).body;
    assert.deepEqual(
      history.map((r) => r.media_title).sort(),
      ['Aún descargando', 'Vista fuera de Seerr']
    );
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE library_id = 1786').run();
    db.prepare('DELETE FROM quota_cache WHERE library_id = 1786').run();
    db.prepare('DELETE FROM libraries WHERE id = 1786').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key')").run();
  }
});

test('cupo mensual total: una aprobación sin descargar reserva hueco durante 2 días', async () => {
  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `);
  upsertSetting.run('monthly_quota_mode', 'total');
  upsertSetting.run('monthly_total_limit', '5');
  upsertSetting.run('tautulli_url', 'http://tautulli.test');
  upsertSetting.run('tautulli_api_key', 'test-key');
  upsertSetting.run('seerr_url', 'http://seerr.test');
  upsertSetting.run('seerr_api_key', 'test-key');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (1787, 'Películas', 'movie', 'standard', 1, 4)
  `).run();
  db.prepare(`
    INSERT INTO decisions_log (request_id, user_id, username, library_id, media_title, media_type, tmdb_id, decision, created_at)
    VALUES (-9202, 1897, 'jesus', 1787, 'Aún descargando', 'movie', 777002, 'approved', datetime('now'))
  `).run();

  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('http://tautulli.test')) {
      const cmd = new URL(url).searchParams.get('cmd');
      const data = cmd === 'get_users' ? [{ user_id: 1897, username: 'jesus' }] : { data: [] };
      return new Response(JSON.stringify({ response: { result: 'success', data } }), { status: 200 });
    }
    if (url === 'http://seerr.test/api/v1/movie/777002') {
      return new Response(JSON.stringify({ title: 'Aún descargando', mediaInfo: { status: 2 } }), { status: 200 });
    }
    if (url.startsWith('http://seerr.test')) {
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    await agent
      .post('/api/quota/manual-charge/1897/1787')
      .send({ title: 'Vista fuera de Seerr' })
      .expect(200);
    const quota = (await agent.get('/api/quota').expect(200)).body;
    const user = quota.find((u) => u.userId === 1897);
    assert.equal(user.monthlyTotal.used, 2); // cargo manual + solicitud aún sin descargar
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE library_id = 1787').run();
    db.prepare('DELETE FROM quota_cache WHERE library_id = 1787').run();
    db.prepare('DELETE FROM libraries WHERE id = 1787').run();
    db.prepare(
      "DELETE FROM settings WHERE key IN ('monthly_quota_mode', 'monthly_total_limit', 'tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key')"
    ).run();
  }
});

test('GET /quota: recentlyWatched trae los últimos 30 días sin duplicar películas o temporadas', async () => {
  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `);
  upsertSetting.run('tautulli_url', 'http://tautulli.test');
  upsertSetting.run('tautulli_api_key', 'test-key');
  upsertSetting.run('seerr_url', 'http://seerr.test');
  upsertSetting.run('seerr_api_key', 'test-key');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (1782, 'Películas', 'movie', 'standard', 1, 4)
  `).run();
  db.prepare('INSERT INTO quota_cache (user_id, library_id, limit_applied, outstanding, balance) VALUES (1892, 1782, 4, 0, 4)').run();
  db.prepare(`
    INSERT INTO decisions_log (request_id, user_id, library_id, media_title, poster_url, decision, created_at)
    VALUES (-9101, 1892, 1782, 'Vista hace poco', 'https://image.tmdb.org/x.jpg', 'watched', datetime('now', '-5 days'))
  `).run();
  db.prepare(`
    INSERT INTO decisions_log (request_id, user_id, library_id, media_title, decision, created_at)
    VALUES (-9102, 1892, 1782, 'Vista hace 40 días', 'watched', datetime('now', '-40 days'))
  `).run();
  const insertWatchedSeason = db.prepare(`
    INSERT INTO decisions_log
      (request_id, user_id, library_id, media_title, media_type, tmdb_id, season_number, poster_url, decision, created_at)
    VALUES (?, 1892, 1782, 'División Palermo - Temporada 2', 'tv', 100910, 2, '/division-palermo.jpg', 'watched', datetime('now', ?))
  `);
  insertWatchedSeason.run(-9103, '-4 days');
  insertWatchedSeason.run(-9104, '-1 day');
  db.prepare(`
    INSERT INTO decisions_log
      (request_id, user_id, library_id, media_title, media_type, tmdb_id, poster_url, decision, created_at)
    VALUES (-9105, 1892, 1782, 'Borrada sin verla', 'movie', 9105, '/borrada.jpg', 'deleted_unwatched', datetime('now', '-3 days'))
  `).run();
  db.prepare(`
    INSERT INTO decisions_log
      (request_id, user_id, library_id, media_title, media_type, tmdb_id, decision, created_at)
    VALUES (-9106, 1892, 1782, 'Borrada antigua', 'movie', 9106, 'deleted_unwatched', datetime('now', '-31 days'))
  `).run();

  db.prepare(`
    INSERT INTO decisions_log (request_id, user_id, library_id, media_title, media_type, decision)
    VALUES (-9107, 1892, 1782, 'Sigue en Plex', 'movie', 'deleted_unwatched')
  `).run();

  db.prepare(`
    INSERT INTO decisions_log (request_id, user_id, library_id, media_title, media_type, tmdb_id, decision)
    VALUES (-9108, 1892, 1782, 'Disponible en Seerr', 'movie', 9108, 'deleted_unwatched')
  `).run();

  db.prepare(`
    INSERT INTO decisions_log (request_id, user_id, library_id, media_title, media_type, decision, voided_at)
    VALUES (-9109, 1892, 1782, 'Borrado falso corregido', 'movie', 'deleted_unwatched', datetime('now'))
  `).run();

  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('http://tautulli.test')) {
      const cmd = new URL(url).searchParams.get('cmd');
      const data = cmd === 'get_users' ? [{ user_id: 1892, username: 'jesus' }]
        : { data: cmd === 'get_library_media_info' ? [{ rating_key: '123', title: 'Sigue en Plex', media_type: 'movie' }] : [] };
      return new Response(JSON.stringify({ response: { result: 'success', data } }), { status: 200 });
    }
    if (new URL(url).pathname === '/api/v1/movie/9108') {
      return Response.json({ mediaInfo: { status: 5, status4k: 1 } });
    }
    if (url.startsWith('http://seerr.test')) {
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const quota = (await agent.get('/api/quota').expect(200)).body;
    const user = quota.find((u) => u.userId === 1892);
    assert.deepEqual(user.recentlyWatched.map((r) => r.title), ['División Palermo - Temporada 2', 'Vista hace poco']);
    assert.equal(user.recentlyWatched.filter((r) => r.title === 'División Palermo - Temporada 2').length, 1);
    assert.equal(user.recentlyWatched[1].posterUrl, 'https://image.tmdb.org/x.jpg');
    assert.deepEqual(user.recentlyDeletedUnwatched.map((r) => r.title), ['Borrada sin verla']);
    const list = (await agent.get('/api/decisions?decision=deleted_unwatched&q=Sigue%20en%20Plex').expect(200)).body;
    assert.deepEqual(list, { rows: [], total: 0 });
    const available = (await agent.get('/api/decisions?decision=deleted_unwatched&q=Disponible%20en%20Seerr').expect(200)).body;
    assert.deepEqual(available, { rows: [], total: 0 });
    const corrected = (await agent.get('/api/decisions?q=Borrado%20falso%20corregido').expect(200)).body;
    assert.deepEqual(corrected, { rows: [], total: 0 });
    assert.equal(user.recentlyDeletedUnwatched[0].posterUrl, '/borrada.jpg');
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE library_id = 1782').run();
    db.prepare('DELETE FROM quota_cache WHERE library_id = 1782').run();
    db.prepare('DELETE FROM libraries WHERE id = 1782').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key')").run();
  }
});

test('GET /quota/movie-history usa la petición más reciente si una película o temporada se volvió a añadir', async () => {
  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `);
  upsertSetting.run('tautulli_url', 'http://tautulli-history.test');
  upsertSetting.run('tautulli_api_key', 'test-key');
  upsertSetting.run('plex_url', 'http://plex-history.test');
  upsertSetting.run('plex_token', 'plex-test-key');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (2991, 'Películas historial', 'movie', 'standard', 1, 3)
  `).run();
  const insert = db.prepare(`
    INSERT INTO decisions_log
      (request_id, user_id, username, library_id, media_title, media_type, tmdb_id, poster_url, decision, created_at, voided_at)
    VALUES (?, 2991, 'historia', 2991, ?, 'movie', ?, ?, ?, ?, ?)
  `);
  insert.run(99101, 'Pendiente antigua', 99101, '/poster-1.jpg', 'approved', '2026-01-01 10:00:00', '2026-03-01 10:00:00');
  insert.run(99102, 'Ya vista', 99102, '/poster-2.jpg', 'approved', '2026-02-01 10:00:00', null);
  insert.run(99102, 'Ya vista', 99102, '/poster-2.jpg', 'watched', '2026-02-10 10:00:00', null);
  insert.run(99103, 'Retirada', 99103, null, 'approved', '2026-03-01 10:00:00', '2026-03-05 10:00:00');
  insert.run(99106, 'Pendiente antigua', 99101, '/poster-new.jpg', 'approved', '2026-04-01 10:00:00', null);
  const insertSeason = db.prepare(`
    INSERT INTO decisions_log
      (request_id, user_id, username, library_id, media_title, media_type, tmdb_id, season_number, poster_url, decision, created_at, voided_at)
    VALUES (?, 2991, 'historia', 2991, ?, 'tv', 88001, ?, ?, 'approved', ?, ?)
  `);
  insertSeason.run(99104, 'Serie antigua - Temporada 2', 2, '/season-2.jpg', '2026-01-15 10:00:00', '2026-03-02 10:00:00');
  insertSeason.run(99105, 'Serie antigua - Temporada 3', 3, '/season-3.jpg', '2026-01-16 10:00:00', null);
  insertSeason.run(99107, 'Serie antigua - Temporada 2', 2, '/season-2-new.jpg', '2026-04-02 10:00:00', null);

  const originalFetch = global.fetch;
  const plexCalls = [];
  global.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.origin !== 'http://plex-history.test') {
      throw new Error(`unexpected fetch ${url}`);
    }
    plexCalls.push(url.pathname);
    const metadata = url.pathname.startsWith('/library/sections/')
      ? [
        { ratingKey: '1', title: 'Pendiente antigua', type: 'movie' },
        { ratingKey: '2', title: 'Ya vista', type: 'movie' },
        { ratingKey: '3', title: 'Serie antigua', type: 'show' },
      ]
      : url.pathname === '/library/metadata/3/children'
        ? [{ ratingKey: '31', title: 'Temporada 2', type: 'season', index: 2 }]
        : null;
    if (!metadata) throw new Error(`unexpected Plex path ${url.pathname}`);
    return new Response(JSON.stringify({
      MediaContainer: { Metadata: metadata },
    }), { status: 200 });
  };

  try {
    const res = await agent.get('/api/quota/movie-history').expect(200);
    const ours = res.body.filter((item) => [99101, 99102, 99103, 99104, 99105, 99106, 99107].includes(item.requestId));
    assert.deepEqual(ours.map((item) => [item.requestId, item.status]), [
      [99102, 'watched'],
      [99106, 'pending'],
      [99107, 'pending'],
    ]);
    assert.equal(ours[1].requestedAt, '2026-04-01 10:00:00');
    assert.equal(ours[1].posterUrl, '/poster-new.jpg');
    assert.equal(ours[1].libraryName, 'Películas historial');
    assert.equal(ours[2].mediaType, 'tv');
    assert.equal(ours[2].seasonNumber, 2);
    assert.equal(ours[2].requestedAt, '2026-04-02 10:00:00');
    assert.equal(plexCalls.filter((path) => path === '/library/metadata/3/children').length, 1);
    assert.ok(plexCalls.some((path) => path.startsWith('/library/sections/')));
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE request_id BETWEEN 99101 AND 99107').run();
    db.prepare('DELETE FROM libraries WHERE id = 2991').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'plex_url', 'plex_token')").run();
  }
});

// Issue #21 (jesusgarrigues): un grupo agregado comparte cupo, pero "quién lo
// ha visto" se perdía al juntar el historial de todos los miembros en una
// sola lista — sin distinguirlo no se sabe qué miembro liberó el hueco.
test('GET /quota: recentlyWatched de un grupo agregado incluye qué miembro la vio', async () => {
  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `);
  upsertSetting.run('tautulli_url', 'http://tautulli.test');
  upsertSetting.run('tautulli_api_key', 'test-key');
  upsertSetting.run('seerr_url', 'http://seerr.test');
  upsertSetting.run('seerr_api_key', 'test-key');

  const groupId = (await agent.post('/api/groups').send({ name: 'Familia Showman', aggregated: true }).expect(200)).body.id;
  await agent.put(`/api/groups/${groupId}/members`).send({ userIds: [2001, 2002] }).expect(200);
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (1783, 'Películas', 'movie', 'standard', 1, 4)
  `).run();
  db.prepare('INSERT INTO quota_cache (user_id, library_id, limit_applied, outstanding, balance) VALUES (?, 1783, 4, 0, 4)').run(-groupId);
  db.prepare(`
    INSERT INTO decisions_log (request_id, user_id, library_id, media_title, decision, created_at)
    VALUES (-9201, 2002, 1783, 'El gran showman', 'watched', datetime('now', '-2 days'))
  `).run();
  db.prepare(`
    INSERT INTO decisions_log (request_id, user_id, library_id, media_title, decision, created_at)
    VALUES (-9202, 2001, 1783, 'La película borrada', 'deleted_unwatched', datetime('now', '-1 day'))
  `).run();

  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('http://tautulli.test')) {
      const cmd = new URL(url).searchParams.get('cmd');
      const data = cmd === 'get_users' ? [{ user_id: 2001, username: 'papa' }, { user_id: 2002, username: 'hijo' }] : { data: [] };
      return new Response(JSON.stringify({ response: { result: 'success', data } }), { status: 200 });
    }
    if (url.startsWith('http://seerr.test')) {
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const quota = (await agent.get('/api/quota').expect(200)).body;
    const group = quota.find((u) => u.userId === -groupId);
    assert.equal(group.recentlyWatched[0].title, 'El gran showman');
    assert.equal(group.recentlyWatched[0].watchedBy, 'hijo');
    assert.equal(group.recentlyDeletedUnwatched[0].title, 'La película borrada');
    assert.equal(group.recentlyDeletedUnwatched[0].deletedFor, 'papa');
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE library_id = 1783').run();
    db.prepare('DELETE FROM quota_cache WHERE library_id = 1783').run();
    db.prepare('DELETE FROM libraries WHERE id = 1783').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key')").run();
    await agent.delete(`/api/groups/${groupId}`).expect(200);
  }
});

test('cupo mensual total: el historial trae las filas aprobadas de todas las bibliotecas', async () => {
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (1781, 'Películas', 'movie', 'standard', 1, 4)
  `).run();
  db.prepare(`
    INSERT INTO decisions_log (request_id, user_id, username, library_id, media_title, decision, created_at)
    VALUES (-9001, 1891, 'bea', 1781, 'Película del mes', 'approved', datetime('now'))
  `).run();

  try {
    const history = (await agent.get('/api/quota/monthly-history-total/1891').expect(200)).body;
    assert.equal(history.length, 1);
    assert.equal(history[0].media_title, 'Película del mes');
    assert.equal(history[0].library_id, 1781);
  } finally {
    db.prepare('DELETE FROM decisions_log WHERE library_id = 1781').run();
    db.prepare('DELETE FROM libraries WHERE id = 1781').run();
  }
});

test('POST /quota/penalty: resta huecos del límite normal y del mensual, y se acumulan', async () => {
  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `);
  upsertSetting.run('tautulli_url', 'http://tautulli.test');
  upsertSetting.run('tautulli_api_key', 'test-key');
  upsertSetting.run('seerr_url', 'http://seerr.test');
  upsertSetting.run('seerr_api_key', 'test-key');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit, monthly_quota_enabled, monthly_limit)
    VALUES (1783, 'Películas', 'movie', 'standard', 1, 4, 1, 3)
  `).run();

  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('http://tautulli.test')) {
      const cmd = new URL(url).searchParams.get('cmd');
      const data = cmd === 'get_users' ? [{ user_id: 1893, username: 'jesus' }] : { data: [] };
      return new Response(JSON.stringify({ response: { result: 'success', data } }), { status: 200 });
    }
    if (url.startsWith('http://seerr.test')) {
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    // Sin penalización todavía: límite normal en 4 (el de la biblioteca).
    const baseline = await agent
      .post('/api/quota/manual-charge/1893/1783')
      .send({ title: 'Algo visto fuera de Seerr' })
      .expect(200);
    assert.equal(baseline.body.limit, 4);

    // Dos penalizaciones normales activas a la vez se SUMAN (4 - 1 - 2 = 1).
    let res = await agent
      .post('/api/quota/penalty/1893/1783')
      .send({ kind: 'normal', holes: 1, months: 1, username: 'jesus' })
      .expect(200);
    assert.equal(res.body.limit, 3);
    res = await agent
      .post('/api/quota/penalty/1893/1783')
      .send({ kind: 'normal', holes: 2, months: 1, username: 'jesus' })
      .expect(200);
    assert.equal(res.body.limit, 1);

    // Penalización de cupo mensual (modo per_library, el que tiene esta lib): 3 - 1 = 2.
    await agent
      .post('/api/quota/penalty/1893/1783')
      .send({ kind: 'monthly', holes: 1, months: 1, username: 'jesus' })
      .expect(200);
    const quota = (await agent.get('/api/quota').expect(200)).body;
    const lib = quota.find((u) => u.userId === 1893)?.libraries.find((l) => l.libraryId === 1783);
    assert.equal(lib.monthly.limit, 2);

    // Queda en el Registro, sin undo_data (v1 sin deshacer/gestión).
    const logged = db.prepare(
      "SELECT undo_data FROM decisions_log WHERE library_id = 1783 AND decision = 'penalty_applied'"
    ).all();
    assert.equal(logged.length, 3);
    assert.ok(logged.every((r) => r.undo_data == null));
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE library_id = 1783').run();
    db.prepare('DELETE FROM quota_cache WHERE library_id = 1783').run();
    db.prepare('DELETE FROM penalties WHERE library_id = 1783').run();
    db.prepare('DELETE FROM libraries WHERE id = 1783').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key')").run();
  }
});

test('POST /quota/penalty: en modo cupo mensual total, resta del total en vez del de la biblioteca', async () => {
  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `);
  upsertSetting.run('monthly_quota_mode', 'total');
  upsertSetting.run('monthly_total_limit', '5');
  upsertSetting.run('tautulli_url', 'http://tautulli.test');
  upsertSetting.run('tautulli_api_key', 'test-key');
  upsertSetting.run('seerr_url', 'http://seerr.test');
  upsertSetting.run('seerr_api_key', 'test-key');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (1784, 'Películas', 'movie', 'standard', 1, 4)
  `).run();

  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('http://tautulli.test')) {
      const cmd = new URL(url).searchParams.get('cmd');
      const data = cmd === 'get_users' ? [{ user_id: 1894, username: 'jesus' }] : { data: [] };
      return new Response(JSON.stringify({ response: { result: 'success', data } }), { status: 200 });
    }
    if (url.startsWith('http://seerr.test')) {
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    await agent
      .post('/api/quota/penalty/1894/1784')
      .send({ kind: 'monthly', holes: 2, months: 1, username: 'jesus' })
      .expect(200);
    const quota = (await agent.get('/api/quota').expect(200)).body;
    const user = quota.find((u) => u.userId === 1894);
    assert.equal(user.monthlyTotal.limit, 3); // 5 - 2, no ligado a la biblioteca 1784

    const penalty = db.prepare('SELECT library_id FROM penalties WHERE user_id = 1894').get();
    assert.equal(penalty.library_id, null);
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE user_id = 1894').run();
    db.prepare('DELETE FROM quota_cache WHERE library_id = 1784').run();
    db.prepare('DELETE FROM penalties WHERE user_id = 1894').run();
    db.prepare('DELETE FROM libraries WHERE id = 1784').run();
    db.prepare(
      "DELETE FROM settings WHERE key IN ('monthly_quota_mode', 'monthly_total_limit', 'tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key')"
    ).run();
  }
});

test('penalties: una penalización caducada (ends_at pasado) deja de aplicar', async () => {
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (1785, 'Películas', 'movie', 'standard', 0, 4)
  `).run();
  db.prepare(`
    INSERT INTO penalties (user_id, library_id, kind, holes, ends_at)
    VALUES (1895, 1785, 'normal', 2, datetime('now', '-1 day'))
  `).run();

  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `);
  upsertSetting.run('tautulli_url', 'http://tautulli.test');
  upsertSetting.run('tautulli_api_key', 'test-key');
  upsertSetting.run('seerr_url', 'http://seerr.test');
  upsertSetting.run('seerr_api_key', 'test-key');
  db.prepare('UPDATE libraries SET enabled = 1 WHERE id = 1785').run();

  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('http://tautulli.test')) {
      const cmd = new URL(url).searchParams.get('cmd');
      const data = cmd === 'get_users' ? [{ user_id: 1895, username: 'jesus' }] : { data: [] };
      return new Response(JSON.stringify({ response: { result: 'success', data } }), { status: 200 });
    }
    if (url.startsWith('http://seerr.test')) {
      return new Response(JSON.stringify({ results: [] }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const res = await agent
      .post('/api/quota/manual-charge/1895/1785')
      .send({ title: 'Algo' })
      .expect(200);
    assert.equal(res.body.limit, 4); // caducada, no resta
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM decisions_log WHERE library_id = 1785').run();
    db.prepare('DELETE FROM quota_cache WHERE library_id = 1785').run();
    db.prepare('DELETE FROM penalties WHERE library_id = 1785').run();
    db.prepare('DELETE FROM libraries WHERE id = 1785').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key')").run();
  }
});

test('cupo: recalcular todos limpia la caché de usuarios que ya no están activos en Tautulli', async () => {
  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `);
  upsertSetting.run('tautulli_url', 'http://tautulli.test');
  upsertSetting.run('tautulli_api_key', 'test-key');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (1780, 'Series', 'show', 'standard', 1, 4)
  `).run();
  // Fila fantasma: alguien a quien ya se le quitó el compartido en Plex
  // (deleted_user en Tautulli), pero quota_cache aún lo recuerda de antes.
  db.prepare(`
    INSERT INTO quota_cache (user_id, library_id, limit_applied, outstanding, balance)
    VALUES (999999, 1780, 4, 1, 3)
  `).run();

  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.startsWith('http://tautulli.test')) {
      const cmd = new URL(url).searchParams.get('cmd');
      if (cmd === 'get_users') {
        // Ya no incluye al 999999: se le quitó el compartido.
        return new Response(JSON.stringify({ response: { result: 'success', data: [] } }), { status: 200 });
      }
      throw new Error(`unexpected tautulli cmd ${cmd}`);
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const result = await agent.post('/api/quota/recalculate').expect(200);
    assert.equal(result.body.removed, 1);

    const row = db.prepare('SELECT 1 FROM quota_cache WHERE user_id = 999999').get();
    assert.equal(row, undefined);
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM quota_cache WHERE library_id = 1780').run();
    db.prepare('DELETE FROM libraries WHERE id = 1780').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key')").run();
  }
});

test('notifications: los toggles de aviso se guardan y se leen', async () => {
  let s = (await agent.get('/api/notifications/settings').expect(200)).body;
  assert.equal(s.notifyApproved, true); // default ON
  assert.equal(s.notifyFreed, true);

  s = (await agent.put('/api/notifications/settings').send({ notifyApproved: false }).expect(200)).body;
  assert.equal(s.notifyApproved, false);
  assert.equal(s.notifyFreed, true); // el otro no cambia

  await agent.put('/api/notifications/settings').send({ notifyApproved: true }).expect(200); // deja el default como estaba
});

// Pedido de Edu (11 ago 2026): unificar TODOS los avisos (antes solo
// no_quota/approved/freed tenían toggle, y solo no_quota tenía texto
// editable) — catálogo servido por /notifications/types.
test('notifications: catálogo unificado /notifications/types — toggle y mensaje por aviso', async () => {
  const list = (await agent.get('/api/notifications/types').expect(200)).body;
  assert.ok(list.length >= 10);
  const multiSeason = list.find((t) => t.id === 'multi_season_declined');
  assert.ok(multiSeason, 'un aviso que ANTES no tenía toggle ahora aparece en el catálogo');
  assert.equal(multiSeason.enabled, true); // default ON
  assert.match(multiSeason.message, /temporadas de golpe/);

  const updated = (await agent
    .put('/api/notifications/types/multi_season_declined')
    .send({ enabled: false, message: 'Texto de prueba {titulo}' })
    .expect(200)).body;
  assert.equal(updated.enabled, false);
  assert.equal(updated.message, 'Texto de prueba {titulo}');

  // Otro tipo no se ve afectado.
  const freed = (await agent.get('/api/notifications/types').expect(200)).body.find((t) => t.id === 'freed');
  assert.equal(freed.enabled, true);

  await agent.put('/api/notifications/types/unknown_type').send({ enabled: false }).expect(404);

  // Restaura el default para no dejar el toggle apagado en la DB de tests.
  await agent
    .put('/api/notifications/types/multi_season_declined')
    .send({ enabled: true, message: multiSeason.message })
    .expect(200);
});

test('notifications: chat pegado en formato Tautulli "chat/topic" se separa al guardar', async () => {
  let s = (await agent
    .put('/api/notifications/settings')
    .send({ mode: 'group', groupChatId: '-1001234567890/42' })
    .expect(200)).body;
  assert.equal(s.groupChatId, '-1001234567890');
  assert.equal(s.groupTopicId, '42');

  // Un topic explícito gana sobre el pegado al chat.
  s = (await agent
    .put('/api/notifications/settings')
    .send({ groupChatId: '-1001234567890/42', groupTopicId: '7' })
    .expect(200)).body;
  assert.equal(s.groupChatId, '-1001234567890');
  assert.equal(s.groupTopicId, '7');
});

test('notifications: por DM llega a TODOS los vinculados, no solo a quien tiene pendientes', async () => {
  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `);
  upsertSetting.run('tautulli_url', 'http://tautulli.test');
  upsertSetting.run('tautulli_api_key', 'test-key');
  upsertSetting.run('telegram_bot_token', 'test-bot-token');
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (1789, 'Películas', 'movie', 'standard', 1, 4)
  `).run();
  db.prepare(`
    INSERT OR REPLACE INTO quota_cache (user_id, library_id, limit_applied, outstanding, balance, pending_items)
    VALUES (1990, 1789, 4, 1, 3, ?)
  `).run(JSON.stringify([{ title: 'Con pendiente', requestId: 199001, requestedAt: '2026-09-20 10:00:00' }]));
  db.prepare("INSERT INTO telegram_links (user_id, chat_id, linked_at) VALUES (1990, 'chat-1990', datetime('now'))").run();
  db.prepare("INSERT INTO telegram_links (user_id, chat_id, linked_at) VALUES (1991, 'chat-1991', datetime('now'))").run();

  const sentToChat = {};
  const originalFetch = global.fetch;
  global.fetch = async (input, options) => {
    const url = String(input);
    if (url.startsWith('http://tautulli.test')) {
      const cmd = new URL(url).searchParams.get('cmd');
      const data = cmd === 'get_users'
        ? [{ user_id: 1990, username: 'con_pendiente' }, { user_id: 1991, username: 'sin_pendiente' }]
        : { data: [] };
      return new Response(JSON.stringify({ response: { result: 'success', data } }), { status: 200 });
    }
    if (url.includes('api.telegram.org')) {
      const body = JSON.parse(options.body);
      sentToChat[body.chat_id] = body.text;
      return new Response(JSON.stringify({ ok: true, result: {} }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const res = await agent.post('/api/notifications/pending-summary').send({ target: 'dm' }).expect(200);
    assert.equal(res.body.mode, 'dm');
    assert.equal(res.body.users, 2);
    assert.equal(res.body.withPending, 1);
    assert.match(sentToChat['chat-1990'], /Con pendiente/);
    assert.match(sentToChat['chat-1990'], /pedido el 20\/09\/2026 · hace \d+ días/);
    assert.match(sentToChat['chat-1991'], /Nada pendiente de ver/);
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM quota_cache WHERE library_id = 1789').run();
    db.prepare('DELETE FROM libraries WHERE id = 1789').run();
    db.prepare('DELETE FROM telegram_links WHERE user_id IN (1990, 1991)').run();
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'telegram_bot_token')").run();
  }
});

test('notifications: el resumen de pendientes acepta forzar el destino en el body', async () => {
  await agent
    .put('/api/notifications/settings')
    .send({ mode: 'group', groupChatId: '', groupTopicId: '' })
    .expect(200);

  // target: 'dm' ignora el modo grupo guardado (sin usuarios vinculados no envía nada).
  const dm = (await agent.post('/api/notifications/pending-summary').send({ target: 'dm' }).expect(200)).body;
  assert.equal(dm.mode, 'dm');

  // target: 'group' sin chat configurado corta con 404.
  await agent.post('/api/notifications/pending-summary').send({ target: 'group' }).expect(404);

  // Un target inválido cae al modo guardado (grupo sin chat → 404).
  await agent.post('/api/notifications/pending-summary').send({ target: 'lo-que-sea' }).expect(404);
});

test('notifications: probar grupo sin nada guardado ni en el body devuelve 404', async () => {
  await agent
    .put('/api/notifications/settings')
    .send({ groupChatId: '', groupTopicId: '' })
    .expect(200);
  await agent.post('/api/notifications/test-group').send({}).expect(404);
  // Con chat en el body (formulario sin guardar) ya no es "no configurado":
  // pasa del 404 e intenta enviar (502 aquí porque no hay bot de verdad).
  const res = await agent
    .post('/api/notifications/test-group')
    .send({ groupChatId: '-100999', groupTopicId: '3' });
  assert.notEqual(res.status, 404);
});

// --- cargo manual desde el buscador de Plex ---

test('GET /media/plex-search: busca en Tautulli y resuelve el poster por tmdbId vía Seerr', async () => {
  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `);
  upsertSetting.run('tautulli_url', 'http://tautulli.test');
  upsertSetting.run('tautulli_api_key', 'test-key');
  upsertSetting.run('seerr_url', 'http://seerr.test');
  upsertSetting.run('seerr_api_key', 'test-key');

  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.includes('cmd=search')) {
      return new Response(JSON.stringify({
        response: {
          result: 'success',
          data: { results_list: { movie: [{ rating_key: '555', title: 'Interestelar', guids: ['tmdb://157336'] }] } },
        },
      }), { status: 200 });
    }
    if (url === 'http://seerr.test/api/v1/movie/157336') {
      return new Response(JSON.stringify({ title: 'Interestelar', posterPath: '/interestelar.jpg' }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const res = await agent.get('/api/media/plex-search?q=interestelar').expect(200);
    assert.deepEqual(res.body.results, [
      { title: 'Interestelar', posterUrl: 'https://image.tmdb.org/t/p/w185/interestelar.jpg' },
    ]);
  } finally {
    global.fetch = originalFetch;
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key')").run();
  }
});

test('GET /media/plex-search?mediaType=tv: temporadas sueltas con título "Serie - Temporada N"', async () => {
  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `);
  upsertSetting.run('tautulli_url', 'http://tautulli.test');
  upsertSetting.run('tautulli_api_key', 'test-key');
  upsertSetting.run('seerr_url', 'http://seerr.test');
  upsertSetting.run('seerr_api_key', 'test-key');

  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.includes('cmd=search')) {
      return new Response(JSON.stringify({
        response: {
          result: 'success',
          data: {
            results_list: {
              season: [{ rating_key: '777', title: 'Temporada 1', parent_title: 'La nena', media_index: '1', guids: ['tmdb://281041'] }],
            },
          },
        },
      }), { status: 200 });
    }
    if (url === 'http://seerr.test/api/v1/tv/281041') {
      return new Response(JSON.stringify({ name: 'La nena', seasons: [], posterPath: '/lanena.jpg' }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const res = await agent.get('/api/media/plex-search?q=nena&mediaType=tv').expect(200);
    assert.deepEqual(res.body.results, [
      { title: 'La nena - Temporada 1', posterUrl: 'https://image.tmdb.org/t/p/w185/lanena.jpg' },
    ]);
  } finally {
    global.fetch = originalFetch;
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'seerr_url', 'seerr_api_key')").run();
  }
});

test('POST /quota/manual-charge: acepta posterUrl y no lo pisa a null', async () => {
  // enabled=0 a propósito: refreshQuotaCache corta antes de llamar a Tautulli/Seerr
  // (ver comentario de cabecera del archivo) — aquí solo interesa comprobar que la
  // ruta pasa posterUrl a addManualCharge, no el recálculo completo del cupo.
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (1888, 'Películas', 'movie', 'standard', 0, 4)
  `).run();

  await agent
    .post('/api/quota/manual-charge/9001/1888')
    .send({ title: 'Interestelar', note: 'ya en Plex', posterUrl: 'https://image.tmdb.org/t/p/w185/interestelar.jpg' })
    .expect(200);

  const row = db.prepare(
    "SELECT tmdb_id, poster_url FROM decisions_log WHERE user_id = 9001 AND library_id = 1888"
  ).get();
  assert.equal(row.tmdb_id, null);
  assert.equal(row.poster_url, 'https://image.tmdb.org/t/p/w185/interestelar.jpg');

  db.prepare('DELETE FROM decisions_log WHERE user_id = 9001').run();
  db.prepare('DELETE FROM quota_cache WHERE user_id = 9001').run();
  db.prepare('DELETE FROM libraries WHERE id = 1888').run();
});

test('POST /notifications/broadcast/test: sin sesión activa del admin, 404', async () => {
  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `);
  upsertSetting.run('tautulli_url', 'http://tautulli.test');
  upsertSetting.run('tautulli_api_key', 'test-key');
  upsertSetting.run('broadcast_enabled', '1');
  upsertSetting.run('broadcast_message', 'Vincula tu Telegram');

  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.includes('cmd=get_users')) {
      return new Response(JSON.stringify({ response: { result: 'success', data: [{ user_id: 5829977, username: 'edupufpuf', is_admin: '1' }] } }), { status: 200 });
    }
    if (url.includes('cmd=get_activity')) {
      return new Response(JSON.stringify({ response: { result: 'success', data: { sessions: [] } } }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    await agent.post('/api/notifications/broadcast/test').expect(404);
  } finally {
    global.fetch = originalFetch;
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'broadcast_enabled', 'broadcast_message')").run();
  }
});

test('POST /notifications/broadcast/test: corta la sesión activa del admin, nunca la de otro usuario', async () => {
  const upsertSetting = db.prepare(`
    INSERT INTO settings (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value=excluded.value
  `);
  upsertSetting.run('tautulli_url', 'http://tautulli.test');
  upsertSetting.run('tautulli_api_key', 'test-key');
  upsertSetting.run('broadcast_enabled', '1');
  upsertSetting.run('broadcast_message', 'Vincula tu Telegram');

  const terminateCalls = [];
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url.includes('cmd=get_users')) {
      return new Response(JSON.stringify({
        response: {
          result: 'success',
          data: [
            { user_id: 5829977, username: 'edupufpuf', is_admin: '1' },
            { user_id: 9002, username: 'otro', is_admin: '0' },
          ],
        },
      }), { status: 200 });
    }
    if (url.includes('cmd=get_activity')) {
      return new Response(JSON.stringify({
        response: {
          result: 'success',
          data: {
            sessions: [
              { session_key: 'sess-otro', user_id: 9002, username: 'otro', full_title: 'A', started: '1000' },
              { session_key: 'sess-admin', user_id: 5829977, username: 'edupufpuf', full_title: 'B', started: '2000' },
            ],
          },
        },
      }), { status: 200 });
    }
    if (url.includes('cmd=terminate_session')) {
      terminateCalls.push(new URL(url).searchParams.get('session_key'));
      return new Response(JSON.stringify({ response: { result: 'success', data: {} } }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    await agent.post('/api/notifications/broadcast/test').expect(200);
    assert.deepEqual(terminateCalls, ['sess-admin']);
  } finally {
    global.fetch = originalFetch;
    db.prepare("DELETE FROM settings WHERE key IN ('tautulli_url', 'tautulli_api_key', 'broadcast_enabled', 'broadcast_message')").run();
  }
});
