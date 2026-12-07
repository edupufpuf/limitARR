import { db } from './db.js';
import { getRawSetting } from './settings.js';

const getRow = db.prepare('SELECT enabled, max_streams FROM session_guard_settings WHERE user_id = ?');
const upsert = db.prepare(`
  INSERT INTO session_guard_settings (user_id, enabled, max_streams, updated_at) VALUES (?, ?, ?, datetime('now'))
  ON CONFLICT (user_id) DO UPDATE SET enabled = excluded.enabled, max_streams = excluded.max_streams, updated_at = excluded.updated_at
`);
const getGroupLimit = db.prepare(`
  SELECT g.max_streams FROM group_members gm JOIN groups g ON g.id = gm.group_id WHERE gm.user_id = ?
`);
const getRoleLimit = db.prepare(`
  SELECT r.max_streams FROM user_roles ur JOIN roles r ON r.id = ur.role_id WHERE ur.user_id = ?
`);

// Comportamiento histórico (pedido de Edu, 2 ago 2026): sin ajuste = 1 stream
// a la vez. El ajuste global lo cambia para todos los que no tengan otro valor.
export const LEGACY_MAX_STREAMS = 1;

export function getGlobalMaxStreams() {
  const raw = getRawSetting('max_streams_default');
  if (raw == null || raw === '') return LEGACY_MAX_STREAMS;
  const n = Number(raw);
  return Number.isInteger(n) && n >= 0 ? n : LEGACY_MAX_STREAMS;
}

// Límite efectivo y de dónde sale. limit 0 = sin límite.
// Precedencia: usuario > grupo > rol > global. Una fila antigua con enabled = 0
// (guardián apagado para ese usuario) cuenta como override de usuario «sin
// límite», para no cambiar nada a quien ya lo tenía apagado.
export function resolveMaxStreams(userId) {
  const row = getRow.get(userId);
  if (row?.max_streams != null) return { limit: row.max_streams, source: 'user' };
  if (row && !row.enabled) return { limit: 0, source: 'user' };
  const group = getGroupLimit.get(userId)?.max_streams;
  if (group != null) return { limit: group, source: 'group' };
  const role = getRoleLimit.get(userId)?.max_streams;
  if (role != null) return { limit: role, source: 'role' };
  return { limit: getGlobalMaxStreams(), source: 'default' };
}

export function isSessionGuardEnabled(userId) {
  return resolveMaxStreams(userId).limit > 0;
}

// Override explícito del usuario: número (0 = sin límite) o null (hereda).
export function getUserMaxStreamsOverride(userId) {
  const row = getRow.get(userId);
  if (row?.max_streams != null) return row.max_streams;
  if (row && !row.enabled) return 0;
  return null;
}

export function setUserMaxStreams(userId, maxStreams) {
  upsert.run(userId, 1, maxStreams);
}

// Compatibilidad con el interruptor antiguo: apagar = sin límite, encender =
// vuelve a heredar.
export function setSessionGuardEnabled(userId, enabled) {
  if (enabled) upsert.run(userId, 1, null);
  else upsert.run(userId, 0, 0);
}
