import { test } from 'node:test';
import assert from 'node:assert/strict';
import { getMovieAvailability, getShowDetails, getSonarrSeriesId } from '../src/services/seerr.js';
import { getRadarrMovieUrl, getRadarrWaitState, searchRadarrMovie, setRadarrMovieMonitored } from '../src/services/radarr.js';
import { getSonarrSeriesUrl, getSonarrWaitState, searchSonarrSeason, setSonarrSeasonMonitored } from '../src/services/sonarr.js';
import { processDownloadWaitlist } from '../src/downloadWaitlist.js';
import { updateSettings, setRawSetting } from '../src/settings.js';
import { db } from '../src/db.js';

updateSettings({ seerr_url: 'http://seerr.test', seerr_api_key: 'k' });

test('Seerr: una pelicula o temporada borrada no esta disponible', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = new URL(String(input));
    if (url.pathname === '/api/v1/movie/99706') {
      return Response.json({ mediaInfo: { status: 6, status4k: 5 } });
    }
    if (url.pathname === '/api/v1/tv/99707') {
      return Response.json({ mediaInfo: { seasons: [
        { seasonNumber: 1, status: 6, updatedAt: '2026-12-01T10:00:00Z' },
        { seasonNumber: 2, status: 5, updatedAt: '2026-12-01T10:00:00Z' },
      ] } });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    assert.equal((await getMovieAvailability([99706])).get(99706).unavailable, true);
    assert.equal((await getMovieAvailability([99706], true)).get(99706).unavailable, false);
    const show = await getShowDetails(99707);
    assert.equal(show.seasonStatuses[1], 6);
    assert.equal(show.seasonAvailableSince[1], undefined);
    assert.equal(show.seasonAvailableSince[2], Date.parse('2026-12-01T10:00:00Z'));
  } finally {
    global.fetch = originalFetch;
  }
});

test('Radarr waitlist: pausa, detecta release aceptable y activa busqueda', async () => {
  updateSettings({ radarr_url: 'http://radarr.test', radarr_api_key: 'rk' });
  const writes = [];
  const originalFetch = global.fetch;
  global.fetch = async (input, options = {}) => {
    const url = String(input);
    if (url === 'http://radarr.test/api/v3/movie?tmdbId=101') {
      return new Response(JSON.stringify([{ id: 44, monitored: true, hasFile: false }]), { status: 200 });
    }
    if (url === 'http://radarr.test/api/v3/queue?page=1&pageSize=100') {
      return new Response(JSON.stringify({ records: [] }), { status: 200 });
    }
    if (url === 'http://radarr.test/api/v3/release?movieId=44') {
      return new Response(JSON.stringify([{ title: 'valida', rejections: [] }]), { status: 200 });
    }
    if (url === 'http://radarr.test/api/v3/movie/44' || url === 'http://radarr.test/api/v3/command') {
      writes.push({ url, method: options.method, body: JSON.parse(options.body) });
      return new Response(JSON.stringify({ id: 1 }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    await setRadarrMovieMonitored(101, false);
    const state = await getRadarrWaitState(101);
    assert.equal(state.releaseAvailable, true);
    await searchRadarrMovie(101);
    assert.equal(writes[0].body.monitored, false);
    assert.equal(writes.at(-1).body.name, 'MoviesSearch');
  } finally {
    global.fetch = originalFetch;
    setRawSetting('radarr_url', '');
    setRawSetting('radarr_api_key', '');
  }
});

test('Sonarr waitlist: controla solo la temporada y lanza SeasonSearch', async () => {
  updateSettings({ sonarr_url: 'http://sonarr.test', sonarr_api_key: 'sk' });
  const writes = [];
  const series = { id: 55, seasons: [{ seasonNumber: 1, monitored: true, statistics: { episodeFileCount: 0 } }] };
  const originalFetch = global.fetch;
  global.fetch = async (input, options = {}) => {
    const url = String(input);
    if (url === 'http://sonarr.test/api/v3/series/55' && options.method === 'PUT') {
      const body = JSON.parse(options.body);
      writes.push({ url, body });
      Object.assign(series, body);
      return new Response(JSON.stringify(series), { status: 200 });
    }
    if (url === 'http://sonarr.test/api/v3/series/55') return new Response(JSON.stringify(series), { status: 200 });
    if (url === 'http://sonarr.test/api/v3/queue?page=1&pageSize=100&includeUnknownSeriesItems=true') {
      return new Response(JSON.stringify({ records: [] }), { status: 200 });
    }
    if (url === 'http://sonarr.test/api/v3/release?seriesId=55&seasonNumber=1') {
      return new Response(JSON.stringify([{ title: 'valida', rejections: [] }]), { status: 200 });
    }
    if (url === 'http://sonarr.test/api/v3/command') {
      writes.push({ url, body: JSON.parse(options.body) });
      return new Response(JSON.stringify({ id: 1 }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };
  try {
    await setSonarrSeasonMonitored(55, 1, false);
    const state = await getSonarrWaitState(55, 1);
    assert.equal(state.releaseAvailable, true);
    await searchSonarrSeason(55, 1);
    assert.equal(writes[0].body.seasons[0].monitored, false);
    assert.equal(writes.at(-1).body.name, 'SeasonSearch');
  } finally {
    global.fetch = originalFetch;
    updateSettings({ sonarr_url: '', sonarr_api_key: '' });
  }
});

test('waitlist: no consulta Radarr antes de next_check_at', async () => {
  updateSettings({ radarr_url: 'http://radarr-wait.test', radarr_api_key: 'rk' });
  db.prepare(`
    INSERT OR REPLACE INTO libraries (id, name, section_type, kind, enabled, default_limit)
    VALUES (9981, 'Películas espera', 'movie', 'standard', 1, 4)
  `).run();
  db.prepare(`
    INSERT INTO decisions_log
      (request_id, user_id, library_id, media_title, media_type, tmdb_id, decision)
    VALUES (9981, 9981, 9981, 'Estreno futuro', 'movie', 9981, 'approved')
  `).run();
  db.prepare(`
    INSERT INTO download_waitlist
      (request_id, user_id, library_id, media_type, tmdb_id, season_number, state, next_check_at)
    VALUES (9981, 9981, 9981, 'movie', 9981, -1, 'waiting', datetime('now', '+6 hours'))
  `).run();

  let fetches = 0;
  const originalFetch = global.fetch;
  global.fetch = async () => {
    fetches += 1;
    throw new Error('no debe consultar Radarr todavía');
  };
  try {
    await processDownloadWaitlist();
    assert.equal(fetches, 0);
  } finally {
    global.fetch = originalFetch;
    db.prepare('DELETE FROM download_waitlist WHERE request_id = 9981').run();
    db.prepare('DELETE FROM decisions_log WHERE request_id = 9981').run();
    db.prepare('DELETE FROM libraries WHERE id = 9981').run();
    setRawSetting('radarr_url', '');
    setRawSetting('radarr_api_key', '');
  }
});

// Bug real: una petición en biblioteca 4K mostraba el estado de la versión
// estándar (o al revés), porque siempre se leía mediaInfo.status y nunca
// mediaInfo.status4k. Seerr los guarda como campos separados por película.
test('getMovieAvailability: usa status4k para bibliotecas 4K, status para estándar', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url === 'http://seerr.test/api/v1/movie/603') {
      return new Response(JSON.stringify({
        mediaInfo: { status: 5, status4k: 3, mediaAddedAt: '2026-07-01T00:00:00Z' },
      }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const standard = await getMovieAvailability([603], false);
    assert.equal(standard.get(603).unavailable, false); // status 5 = disponible
    assert.equal(standard.get(603).status, 5);

    const fourK = await getMovieAvailability([603], true);
    assert.equal(fourK.get(603).unavailable, true); // status4k 3 = procesando, no disponible
    assert.equal(fourK.get(603).status, 3);
  } finally {
    global.fetch = originalFetch;
  }
});

// Bug real (caso Toy Story 5, sin estrenar): status 3 (PROCESSING) solo dice
// que Radarr monitoriza la petición, no que haya descarga activa. Sin mirar
// downloadStatus (cola real de Radarr/Sonarr) el panel decía "Descargando"
// para algo que ni siquiera se puede empezar a bajar todavía.
test('getMovieAvailability: status 3 sin downloadStatus no trae queueStatus', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url === 'http://seerr.test/api/v1/movie/700') {
      return new Response(JSON.stringify({
        mediaInfo: { status: 3, downloadStatus: [] },
      }), { status: 200 });
    }
    if (url === 'http://seerr.test/api/v1/movie/701') {
      return new Response(JSON.stringify({
        mediaInfo: { status: 3, downloadStatus: [{ status: 'downloading', title: 'X' }] },
      }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const notYet = await getMovieAvailability([700], false);
    assert.equal(notYet.get(700).status, 3);
    assert.equal(notYet.get(700).queueStatus, null);
    assert.equal(notYet.get(700).unavailable, true);

    const active = await getMovieAvailability([701], false);
    assert.equal(active.get(701).queueStatus, 'downloading');
  } finally {
    global.fetch = originalFetch;
  }
});

// Bug real (caso Toy Story 5): sin nada en cola, se caía a un "pendiente de
// descarga" genérico. La app de Radarr real muestra "Estado: No Disponible"
// para esta película (isAvailable=false) — NO es el status de estreno
// (inCinemas/released), es un campo aparte según isAvailable/monitored/hasFile.
// Verificado contra Radarr real de producción antes de implementar (curl a
// /api/v3/movie/31: isAvailable false, monitored true, hasFile false).
test('getMovieAvailability: con Radarr configurado, usa su "Estado" cuando no hay cola', async () => {
  updateSettings({ radarr_url: 'http://radarr.test', radarr_api_key: 'k' });
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url === 'http://seerr.test/api/v1/movie/800') {
      return new Response(JSON.stringify({
        mediaInfo: { status: 3, downloadStatus: [], externalServiceId: 42 },
      }), { status: 200 });
    }
    if (url === 'http://radarr.test/api/v3/movie/42') {
      return new Response(JSON.stringify({ status: 'inCinemas', isAvailable: false, monitored: true, hasFile: false }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const availability = await getMovieAvailability([800], false);
    assert.equal(availability.get(800).radarrLabel, 'No disponible');
  } finally {
    global.fetch = originalFetch;
    setRawSetting('radarr_url', '');
    setRawSetting('radarr_api_key', '');
  }
});

test('getMovieAvailability: Radarr "Falta" cuando ya cumple isAvailable pero sin archivo', async () => {
  updateSettings({ radarr_url: 'http://radarr.test', radarr_api_key: 'k' });
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url === 'http://seerr.test/api/v1/movie/802') {
      return new Response(JSON.stringify({
        mediaInfo: { status: 3, downloadStatus: [], externalServiceId: 44 },
      }), { status: 200 });
    }
    if (url === 'http://radarr.test/api/v3/movie/44') {
      return new Response(JSON.stringify({ status: 'released', isAvailable: true, monitored: true, hasFile: false }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const availability = await getMovieAvailability([802], false);
    assert.equal(availability.get(802).radarrLabel, 'Falta');
  } finally {
    global.fetch = originalFetch;
    setRawSetting('radarr_url', '');
    setRawSetting('radarr_api_key', '');
  }
});

test('getMovieAvailability: sin Radarr configurado, radarrLabel queda null (no rompe nada)', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url === 'http://seerr.test/api/v1/movie/801') {
      return new Response(JSON.stringify({
        mediaInfo: { status: 3, downloadStatus: [], externalServiceId: 43 },
      }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`); // si llamara a Radarr, fallaría aquí
  };

  try {
    const availability = await getMovieAvailability([801], false);
    assert.equal(availability.get(801).radarrLabel, null);
  } finally {
    global.fetch = originalFetch;
  }
});

test('getShowDetails: queueStatus de Sonarr por temporada, vía episode.seasonNumber', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url === 'http://seerr.test/api/v1/tv/900') {
      return new Response(JSON.stringify({
        name: 'La nena',
        seasons: [],
        mediaInfo: {
          seasons: [{ seasonNumber: 1, status: 3 }, { seasonNumber: 2, status: 3 }],
          downloadStatus: [
            { status: 'downloading', episode: { seasonNumber: 1 } },
            { status: 'queued', episode: { seasonNumber: 1 } }, // primer episodio de la temporada manda
          ],
        },
      }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const details = await getShowDetails(900);
    assert.equal(details.seasonQueueStatus[1], 'downloading');
    assert.equal(details.seasonQueueStatus[2], undefined); // sin cola activa
  } finally {
    global.fetch = originalFetch;
  }
});

// Sonarr no tiene un "Estado" único por temporada como Radarr por película —
// se deriva de sus estadísticas reales. Verificado contra Sonarr real de
// producción: serie "Silo" temporada 2, monitored=false, 0/10 episodios.
test('getShowDetails: con Sonarr configurado, deriva sonarrLabel para la temporada pedida', async () => {
  updateSettings({ sonarr_url: 'http://sonarr.test', sonarr_api_key: 'k' });
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url === 'http://seerr.test/api/v1/tv/901') {
      return new Response(JSON.stringify({
        name: 'Silo',
        seasons: [],
        mediaInfo: {
          externalServiceId: 40,
          seasons: [{ seasonNumber: 1, status: 5 }, { seasonNumber: 2, status: 1 }],
          downloadStatus: [],
        },
      }), { status: 200 });
    }
    if (url === 'http://sonarr.test/api/v3/series/40') {
      return new Response(JSON.stringify({
        seasons: [
          { seasonNumber: 1, monitored: true, statistics: { episodeFileCount: 10 } },
          { seasonNumber: 2, monitored: false, statistics: { episodeFileCount: 0 } },
        ],
      }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const s1 = await getShowDetails(901, 1);
    assert.equal(s1.sonarrLabel, null); // status 5 = disponible, ni se consulta Sonarr

    const s2 = await getShowDetails(901, 2);
    assert.equal(s2.sonarrLabel, 'No monitorizada');
  } finally {
    global.fetch = originalFetch;
    setRawSetting('sonarr_url', '');
    setRawSetting('sonarr_api_key', '');
  }
});

test('getShowDetails: sonarrLabel "Faltan episodios" si ya emitió pero sin monitorizar el archivo', async () => {
  updateSettings({ sonarr_url: 'http://sonarr.test', sonarr_api_key: 'k' });
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url === 'http://seerr.test/api/v1/tv/902') {
      return new Response(JSON.stringify({
        name: 'X-Men 97',
        seasons: [],
        mediaInfo: {
          externalServiceId: 35,
          seasons: [{ seasonNumber: 1, status: 1 }],
          downloadStatus: [],
        },
      }), { status: 200 });
    }
    if (url === 'http://sonarr.test/api/v3/series/35') {
      return new Response(JSON.stringify({
        seasons: [
          { seasonNumber: 1, monitored: true, statistics: { episodeFileCount: 0, previousAiring: '2024-01-01T00:00:00Z' } },
        ],
      }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const details = await getShowDetails(902, 1);
    assert.equal(details.sonarrLabel, 'Faltan episodios');
  } finally {
    global.fetch = originalFetch;
    setRawSetting('sonarr_url', '');
    setRawSetting('sonarr_api_key', '');
  }
});

// Issue #22 (jesusgarrigues): botón "Ver en Radarr" — busca por tmdbId
// directamente (Radarr sí lo indexa, a diferencia de Sonarr) y usa el
// titleSlug de la respuesta para armar la URL de la ficha en su UI.
test('getRadarrMovieUrl: arma la URL con el titleSlug de Radarr', async () => {
  updateSettings({ radarr_url: 'http://radarr.test', radarr_api_key: 'k' });
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url === 'http://radarr.test/api/v3/movie?tmdbId=316029') {
      return new Response(JSON.stringify([{ id: 28, titleSlug: 'el-gran-showman-316029' }]), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    const link = await getRadarrMovieUrl(316029);
    assert.equal(link, 'http://radarr.test/movie/el-gran-showman-316029');
  } finally {
    global.fetch = originalFetch;
    setRawSetting('radarr_url', '');
    setRawSetting('radarr_api_key', '');
  }
});

test('getRadarrMovieUrl: sin coincidencia en Radarr, devuelve null', async () => {
  updateSettings({ radarr_url: 'http://radarr.test', radarr_api_key: 'k' });
  const originalFetch = global.fetch;
  global.fetch = async () => new Response(JSON.stringify([]), { status: 200 });

  try {
    assert.equal(await getRadarrMovieUrl(999999), null);
  } finally {
    global.fetch = originalFetch;
    setRawSetting('radarr_url', '');
    setRawSetting('radarr_api_key', '');
  }
});

// Sonarr indexa por tvdbId, no por tmdbId — el id interno de la serie sale de
// Seerr (mediaInfo.externalServiceId), igual que ya hace sonarrLabel.
test('getSonarrSeriesId: lee el externalServiceId de Seerr para una serie', async () => {
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url === 'http://seerr.test/api/v1/tv/1399') {
      return new Response(JSON.stringify({ mediaInfo: { externalServiceId: 3 } }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    assert.equal(await getSonarrSeriesId(1399), 3);
  } finally {
    global.fetch = originalFetch;
  }
});

test('getSonarrSeriesUrl: arma la URL con el titleSlug de Sonarr', async () => {
  updateSettings({ sonarr_url: 'http://sonarr.test', sonarr_api_key: 'k' });
  const originalFetch = global.fetch;
  global.fetch = async (input) => {
    const url = String(input);
    if (url === 'http://sonarr.test/api/v3/series/3') {
      return new Response(JSON.stringify({ id: 3, titleSlug: 'new-girl' }), { status: 200 });
    }
    throw new Error(`unexpected fetch ${url}`);
  };

  try {
    assert.equal(await getSonarrSeriesUrl(3), 'http://sonarr.test/series/new-girl');
  } finally {
    global.fetch = originalFetch;
    setRawSetting('sonarr_url', '');
    setRawSetting('sonarr_api_key', '');
  }
});
