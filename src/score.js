'use strict';
/**
 * Score automático do cliente (0 a 5 estrelas), calculado pelo histórico de parcelas.
 * - Cliente novo começa com 0 estrelas.
 * - Cada parcela paga até o dia do vencimento: +1 ponto.
 * - Cada parcela paga atrasada ou vencida em aberto: −3 pontos (mínimo 0).
 * - Estrelas por pontos: 1★ = 5, 2★ = 15, 3★ = 30, 4★ = 60, 5★ = 100.
 *   (um plano de 24 diárias pago em dia ≈ 2★; quem renova e continua em dia chega a 5★)
 */
const THRESHOLDS = [5, 15, 30, 60, 100];
const LATE_PENALTY = 3;

function scoreFrom({ on_time = 0, late = 0, overdue = 0 }) {
  const points = Math.max(0, on_time - LATE_PENALTY * (late + overdue));
  const stars = THRESHOLDS.filter((t) => points >= t).length;
  const next = THRESHOLDS[stars] ?? null;
  const prev = stars ? THRESHOLDS[stars - 1] : 0;
  return {
    stars, points, on_time, late, overdue,
    next_star_at: next,
    to_next: next == null ? 0 : next - points,
    progress: next == null ? 100 : Math.round(((points - prev) / (next - prev)) * 100),
  };
}

/** Score de vários clientes de uma vez. Retorna Map(client_id → score). */
async function scores(db, clientIds, today) {
  const out = new Map();
  const ids = [...new Set(clientIds.map(Number).filter(Boolean))];
  for (const id of ids) out.set(id, scoreFrom({}));
  if (!ids.length) return out;
  const rows = await db.query(`SELECT l.client_id,
      COUNT(*) FILTER (WHERE i.status='paid' AND i.paid_at IS NOT NULL AND i.paid_at <= i.due_date)::int AS on_time,
      COUNT(*) FILTER (WHERE i.status='paid' AND i.paid_at IS NOT NULL AND i.paid_at > i.due_date)::int AS late,
      COUNT(*) FILTER (WHERE i.status='open' AND i.due_date < $2)::int AS overdue
    FROM installments i JOIN loans l ON l.id=i.loan_id
    WHERE l.client_id = ANY($1::int[]) AND l.status <> 'canceled'
    GROUP BY l.client_id`, [ids, today]);
  for (const r of rows) out.set(Number(r.client_id), scoreFrom(r));
  // Parcelas em atraso para a zona: valor vencido em aberto ÷ valor da parcela (como no sistema antigo:
  // uma parcela paga pela metade não conta como uma inteira atrasada).
  const eq = await db.query(`SELECT client_id, SUM(n)::int AS n FROM (
      SELECT l.client_id, FLOOR(SUM(i.amount_cents - COALESCE(i.paid_cents, 0))::numeric / NULLIF(MAX(i.amount_cents), 0))::int AS n
      FROM installments i JOIN loans l ON l.id=i.loan_id
      WHERE l.client_id = ANY($1::int[]) AND l.status <> 'canceled' AND i.status='open' AND i.due_date < $2
      GROUP BY l.id, l.client_id) t GROUP BY client_id`, [ids, today]);
  for (const r of eq) { const sc = out.get(Number(r.client_id)); if (sc) sc.overdue_equiv = Number(r.n) || 0; }
  for (const sc of out.values()) if (sc.overdue_equiv == null) sc.overdue_equiv = 0;
  return out;
}

/**
 * Zona do cliente pela quantidade de parcelas vencidas em aberto.
 * limits = "3,7,14": verde até 3, amarelo até 7, vermelho até 14, preto acima.
 */
const ZONES = ['verde', 'amarelo', 'vermelho', 'preto'];
function parseZoneLimits(v) {
  const n = String(v || '').split(/[,;\s]+/).map((x) => parseInt(x, 10)).filter((x) => Number.isFinite(x) && x >= 0);
  return n.length === 3 && n[0] < n[1] && n[1] < n[2] ? n : [3, 7, 14];
}
function zoneOf(overdueCount, limits) {
  const [g, y, r] = parseZoneLimits(limits);
  const c = Number(overdueCount) || 0;
  return c <= g ? 'verde' : c <= y ? 'amarelo' : c <= r ? 'vermelho' : 'preto';
}

module.exports = { THRESHOLDS, LATE_PENALTY, ZONES, scoreFrom, scores, parseZoneLimits, zoneOf };
