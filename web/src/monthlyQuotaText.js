export function monthlyQuotaText({ used, limit }, { personal = false } = {}) {
  const remaining = Math.max(0, limit - used);
  const action = personal ? 'puedes' : 'puede';
  return {
    remaining,
    headline: remaining === 0
      ? `Este mes no ${action} pedir más`
      : `Este mes ${action} pedir ${remaining} ${remaining === 1 ? 'solicitud más' : 'solicitudes más'}`,
    usage: `${used} de ${limit} ${limit === 1 ? 'solicitud usada' : 'solicitudes usadas'}`,
  };
}
