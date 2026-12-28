'use strict';
const { getSettings, accountSettings } = require('./db');
const F = require('./finance');
const M = require('./messaging');
const IP = require('./infinitepay');

function inWindow(settings) {
  const now = F.nowTimeIn(settings.timezone);
  return now >= (settings.send_window_start || '00:00') && now <= (settings.send_window_end || '23:59');
}

/**
 * Situação de cobrança de um cliente hoje: parcelas que vencem hoje e em atraso (todas as frequências).
 * @param rows parcelas abertas já com `loan` carregado (late_fee_percent, late_interest_daily, installments_count)
 */
function dailyPosition(rows, today) {
  const due = [];
  const late = [];
  for (const r of rows) {
    if (r.due_date > today) continue;
    const st = F.installmentState(r, r, today);
    if (st.remaining_cents <= 0) continue;
    (st.situation === 'overdue' ? late : due).push(st);
  }
  late.sort((a, b) => (a.due_date < b.due_date ? -1 : 1));
  const sum = (l) => l.reduce((s, i) => s + i.remaining_cents, 0);
  return { due, late, due_cents: sum(due), late_cents: sum(late), total_cents: sum(due) + sum(late), max_days_late: late.reduce((m, i) => Math.max(m, i.days_late), 0) };
}

/** Variáveis do resumo diário ({resumo_hoje}, {total_em_dia}, …). */
function digestVars(pos) {
  const lines = [];
  for (const i of pos.due) lines.push(`Parcela de hoje (${i.number}/${i.installments_count}): ${F.formatBRL(i.remaining_cents)}`);
  if (pos.late.length) {
    lines.push(`Em atraso: ${pos.late.length} parcela(s), ${F.formatBRL(pos.late_cents)} com multa e juros (a mais antiga venceu em ${F.formatDateBR(pos.late[0].due_date)})`);
  }
  return {
    resumo_hoje: lines.join('\n'),
    total_em_dia: F.formatBRL(pos.total_cents),
    valor_hoje: F.formatBRL(pos.due_cents),
    qtd_atraso: String(pos.late.length),
    valor_atraso: F.formatBRL(pos.late_cents),
    dias_atraso: String(pos.max_days_late),
  };
}

/** Monta o texto da cobrança diária de um cliente (ou null se nada vence hoje nem está atrasado). */
/** O cliente pagou algum valor hoje (baixa manual ou pelo link)? */
async function paidToday(db, clientId, today) {
  return !!(await db.one(`SELECT 1 AS ok FROM payments p JOIN loans l ON l.id=p.loan_id WHERE l.client_id=$1 AND p.paid_at=$2 AND p.amount_cents>0 LIMIT 1`, [clientId, today]));
}

async function buildDigest(db, { client, settings, today, rows, templateBody, createCharge = true }) {
  const pos = dailyPosition(rows, today);
  if (!pos.total_cents) return null;
  const first = pos.due[0] || pos.late[0];
  const loan = await db.one('SELECT * FROM loans WHERE id=$1', [first.loan_id]);
  // Link de pagamento: a página "Pagar" do cliente, onde ELE digita quanto vai pagar. O link da
  // InfinitePay é gerado na hora, nesse valor, e a baixa é feita no valor pago (mais antigas primeiro).
  // Nenhum valor é cobrado "no escuro": o saldo importado pode estar desatualizado.
  const payUrl = IP.enabled(settings) && /\{(pagamento|link_pagamento)\}/.test(templateBody)
    ? await IP.payPageUrl(db, client.id, M.siteUrl())
    : null;
  const pix = settings.pix_key || '(consulte-nos)';
  const extra = {
    ...digestVars(pos),
    link_pagamento: payUrl || `Chave PIX: ${pix}`,
    pagamento: payUrl ? `Pague pelo link (você escolhe o valor):\n${payUrl}` : `Chave PIX: ${pix}`,
  };
  const body = M.render(templateBody, await M.buildContext(db, { settings, client, loan, installment: first, extra }));
  return { body, loanId: loan.id, installmentId: first.id, pos, payUrl };
}

const DEFAULT_SLOTS = [['07:00', 'Cobrança diária'], ['09:40', 'Cobrança diária — 2º aviso'], ['12:00', 'Cobrança diária — 3º aviso']];
const SLOT_GRACE_MIN = 120; // só para a prévia manual; o agendamento não tem limite (cada horário vai até o fim)

/** Horários da cobrança diária, em ordem: [{ time:'07:00', template_id, template_name, body }]. */
async function dailySlots(db, g) {
  const templates = await db.query('SELECT id, name, body FROM templates ORDER BY id');
  const byId = new Map(templates.map((t) => [t.id, t]));
  let list = [];
  try { list = JSON.parse(g.daily_slots || '[]'); } catch { list = []; }
  if (!Array.isArray(list) || !list.length) {
    list = DEFAULT_SLOTS.map(([time, name]) => ({ time, template_id: templates.find((t) => t.name === name)?.id }));
  }
  return list
    .filter((x) => /^([01]\d|2[0-3]):[0-5]\d$/.test(x?.time) && byId.has(Number(x.template_id)))
    .map((x) => { const t = byId.get(Number(x.template_id)); return { time: x.time, template_id: t.id, template_name: t.name, body: t.body }; })
    .sort((a, b) => (a.time < b.time ? -1 : 1));
}

const toMin = (hhmm) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

/** Qual horário está valendo agora: o último que já passou (dentro da tolerância). */
function activeSlot(slots, now, { strict = true } = {}) {
  let idx = -1;
  slots.forEach((s, i) => { if (s.time <= now) idx = i; });
  if (idx < 0) return strict ? -1 : (slots.length ? 0 : -1);
  if (strict && toMin(now) - toMin(slots[idx].time) > SLOT_GRACE_MIN) return -1;
  return idx;
}

async function digestTemplate(db) {
  return (await db.one("SELECT body FROM templates WHERE name ILIKE 'Cobrança diária%' ORDER BY id LIMIT 1"))?.body
    || 'Olá {primeiro_nome}!\n\n{resumo_hoje}\n\nTotal para ficar em dia: {total_em_dia}\nPIX: {pix}\n\n{empresa}';
}

/**
 * Executa as cobranças automáticas.
 * - Empréstimos diários (com o resumo diário ligado): UMA mensagem por cliente por dia, com a parcela do dia e os atrasos.
 * - Demais empréstimos: regras por parcela (lembrete antes, no dia, atraso).
 * @param {object} opts { ownerId, force (ignora janela/ligado), cron (respeita "não enviar aos domingos"), dryRun }
 */
async function runAutomations(db, opts = {}) {
  const g = await getSettings(db);
  const summary = { ran_at: new Date().toISOString(), skipped: null, created: 0, sent: 0, pending_manual: 0, failed: 0, preview: [] };
  if (!opts.force && g.automations_enabled !== '1') { summary.skipped = 'Automações desativadas'; return summary; }
  if (opts.cron && g.automations_enabled !== '1') { summary.skipped = 'Automações desativadas'; return summary; }
  if (!opts.force && !inWindow(g)) { summary.skipped = `Fora da janela de envio (${g.send_window_start}–${g.send_window_end})`; return summary; }
  const today = F.todayIn(g.timezone);
  // Pausa: nenhuma cobrança automática antes desta data (ex.: "não enviar nada hoje, só amanhã")
  if (opts.cron && g.automations_paused_until && today < g.automations_paused_until) { summary.skipped = `Cobranças pausadas até ${F.formatDateBR(g.automations_paused_until)}`; return summary; }
  if (opts.cron && g.skip_sunday_messages === '1' && F.weekday(today) === 0) { summary.skipped = 'Domingo: cobranças automáticas não são enviadas'; return summary; }

  const rules = await db.query('SELECT r.*, t.body AS template_body FROM rules r JOIN templates t ON t.id=r.template_id WHERE r.active');
  const maxBefore = rules.filter((r) => r.trigger === 'before_due').reduce((m, r) => Math.max(m, r.days), 0);
  const params = [F.addDays(today, maxBefore)];
  let ownerFilter = '';
  if (opts.ownerId) { params.push(opts.ownerId); ownerFilter = 'AND l.owner_id=$2'; }
  // Só o que interessa hoje: vencidas, de hoje e as próximas dentro do maior "lembrete antes".
  const insts = await db.query(`
    SELECT i.*, l.client_id, l.owner_id, l.frequency, l.late_fee_percent, l.late_interest_daily, l.installments_count
    FROM installments i
    JOIN loans l ON l.id=i.loan_id JOIN clients c ON c.id=l.client_id JOIN users u ON u.id=l.owner_id
    WHERE i.status='open' AND l.status='active' AND NOT c.archived AND u.active AND i.due_date <= $1 ${ownerFilter}
    ORDER BY i.due_date, i.number`, params);
  // Mensagens já enviadas (evita repetir) em uma consulta só.
  const sentKeys = new Set((await db.query("SELECT dedupe_key FROM messages WHERE dedupe_key IS NOT NULL AND created_at > now() - interval '400 days'")).map((r) => r.dedupe_key));

  const cache = { s: new Map(), c: new Map(), l: new Map() };
  const memo = async (map, key, fn) => { if (!map.has(key)) map.set(key, await fn()); return map.get(key); };
  // Anti-bloqueio: com provedores não oficiais (Z-API/Evolution) as mensagens saem espaçadas por
  // uma pausa aleatória, como uma pessoa enviando. Se o tempo da execução acabar, o restante fica
  // para a próxima execução do dia (nada é enviado em dobro: cada mensagem tem chave única).
  const started = Date.now();
  const budget = opts.timeBudgetMs ?? Infinity;
  const pauseMin = Math.max(0, Number(g.wa_pause_min_seconds ?? 8)) * 1000;
  const pauseMax = Math.max(pauseMin, Number(g.wa_pause_max_seconds ?? 20) * 1000);
  const sleep = opts.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
  let pacedSends = 0;
  summary.deferred = 0;
  const deliver = async (args, previewLabel) => {
    if (opts.dryRun) {
      summary.preview.push({ rule: previewLabel, client: args.client.name, owner_id: args.ownerId, installment_id: args.installmentId, channel: args.channel, body: args.body });
      return;
    }
    if (args.channel === 'whatsapp' && M.needsPacing(args.settings)) {
      const wait = pacedSends ? pauseMin + Math.random() * (pauseMax - pauseMin) : 0;
      if (Date.now() - started + wait > budget) { summary.deferred++; return; }
      if (wait) await sleep(wait);
      pacedSends++;
    }
    const msg = await M.dispatch(db, args);
    if (!msg) return;
    sentKeys.add(args.dedupeKey);
    summary.created++;
    if (msg.status === 'sent') summary.sent++;
    else if (msg.status === 'pending_manual') summary.pending_manual++;
    else if (msg.status === 'failed') summary.failed++;
  };

  const digestOn = g.daily_digest_enabled === '1';
  // Cobrança diária em horários: no agendamento (a cada 15 min) só envia quando um horário chegou.
  const slots = await dailySlots(db, g);
  const now = opts.now || F.nowTimeIn(g.timezone);
  // Quais horários rodar agora. No agendamento: TODOS os horários de hoje que já chegaram, em ordem,
  // sem limite de tempo — um horário só "termina" quando todos os clientes receberam a mensagem dele.
  // (Se a rodada das 07h ainda não acabou quando chegam as 09h30, primeiro termina a das 07h.)
  let slotList;
  if (opts.slotIndex != null) slotList = slots[opts.slotIndex] ? [opts.slotIndex] : [];
  else if (opts.cron) slotList = slots.map((s, i) => (s.time <= now ? i : -1)).filter((i) => i >= 0);
  else { const i = activeSlot(slots, now, { strict: false }); slotList = i >= 0 ? [i] : []; }
  const slotIdx = slotList.length ? slotList[slotList.length - 1] : -1;
  const slot = slots[slotIdx] || null;
  summary.slot = slotList.length ? slotList.map((i) => `${slots[i].time} — ${slots[i].template_name}`).join(' | ') : null;
  if (opts.cron && !slot) { summary.skipped = `Fora dos horários de cobrança (agora ${now})`; return summary; }
  const dailyByClient = new Map();

  for (const inst of insts) {
    if (digestOn && inst.frequency === 'daily') {
      if (!dailyByClient.has(inst.client_id)) dailyByClient.set(inst.client_id, []);
      dailyByClient.get(inst.client_id).push(inst);
      continue;
    }
    const daysToDue = F.diffDays(today, inst.due_date);
    for (const rule of rules) {
      let key = null;
      if (rule.trigger === 'before_due') {
        if (daysToDue >= 1 && daysToDue <= rule.days) key = `r${rule.id}:i${inst.id}`;
      } else if (rule.trigger === 'on_due') {
        if (daysToDue === 0) key = `r${rule.id}:i${inst.id}`;
      } else if (rule.trigger === 'after_due') {
        const late = -daysToDue;
        if (late >= rule.days && late > 0) {
          const k = rule.repeat_every > 0 ? Math.floor((late - rule.days) / rule.repeat_every) : 0;
          if (!(rule.max_repeats > 0 && k >= rule.max_repeats)) key = `r${rule.id}:i${inst.id}:${k}`;
        }
      }
      if (!key || sentKeys.has(key)) continue;
      const settings = await memo(cache.s, inst.owner_id, () => accountSettings(db, inst.owner_id));
      const client = await memo(cache.c, inst.client_id, () => db.one('SELECT * FROM clients WHERE id=$1', [inst.client_id]));
      const loan = await memo(cache.l, inst.loan_id, () => db.one('SELECT * FROM loans WHERE id=$1', [inst.loan_id]));
      const body = M.render(rule.template_body, await M.buildContext(db, { settings, client, loan, installment: inst }));
      const kind = rule.trigger === 'after_due' ? 'overdue' : rule.trigger === 'on_due' ? 'due' : 'reminder';
      await deliver({ ownerId: inst.owner_id, client, loanId: loan.id, installmentId: inst.id, ruleId: rule.id, dedupeKey: key, channel: rule.channel, kind, body, settings }, rule.name);
    }
  }

  // Resumo diário: uma mensagem por cliente com empréstimo diário.
  for (const si of (slotList.length ? slotList : [-1])) {
    if (!dailyByClient.size) break;
    const sl = slots[si] || null;
    const tpl = sl ? sl.body : await digestTemplate(db);
    // 1º horário mantém a chave antiga; os seguintes ganham :s2, :s3… (cada horário sai 1 vez por cliente por dia)
    const suffix = si > 0 ? `:s${si + 1}` : '';
    for (const [clientId, rows] of dailyByClient) {
      const key = `dg:c${clientId}:${today}${suffix}`;
      if (sentKeys.has(key)) continue;
      // Conferido na hora de cada envio (a rodada leva mais de 1 hora): quem já pagou qualquer valor hoje
      // não recebe mais avisos no dia. Os saldos antigos podem estar desatualizados, então pagar já basta.
      if (await paidToday(db, clientId, today)) { summary.paid_today = (summary.paid_today || 0) + 1; continue; }
      const client = await memo(cache.c, clientId, () => db.one('SELECT * FROM clients WHERE id=$1', [clientId]));
      const settings = await memo(cache.s, rows[0].owner_id, () => accountSettings(db, rows[0].owner_id));
      const d = await buildDigest(db, { client, settings, today, rows, templateBody: tpl, createCharge: !opts.dryRun });
      if (!d) continue;
      await deliver({ ownerId: rows[0].owner_id, client, loanId: d.loanId, installmentId: d.installmentId, dedupeKey: key, channel: 'whatsapp', kind: 'daily', body: d.body, settings }, (sl ? sl.template_name : 'Cobrança diária'));
    }
  }
  return summary;
}

module.exports = { dailySlots, activeSlot, runAutomations, inWindow, dailyPosition, buildDigest, digestTemplate, digestVars };
