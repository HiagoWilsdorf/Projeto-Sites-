'use strict';
// Cálculos financeiros. Todos os valores monetários em centavos (inteiros).

function parseDate(s) {
  const [y, m, d] = s.split('-').map(Number);
  return { y, m, d };
}

function fmtDate({ y, m, d }) {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function daysInMonth(y, m) {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

function addDays(s, n) {
  const { y, m, d } = parseDate(s);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return fmtDate({ y: t.getUTCFullYear(), m: t.getUTCMonth() + 1, d: t.getUTCDate() });
}

// Soma meses mantendo o dia de referência (31/01 + 1 mês = 28/02 ou 29/02).
function addMonths(s, n, anchorDay) {
  const { y, m, d } = parseDate(s);
  const day = anchorDay || d;
  const total = (m - 1) + n;
  const ny = y + Math.floor(total / 12);
  const nm = ((total % 12) + 12) % 12 + 1;
  return fmtDate({ y: ny, m: nm, d: Math.min(day, daysInMonth(ny, nm)) });
}

function diffDays(a, b) {
  // b - a em dias
  const A = parseDate(a), B = parseDate(b);
  return Math.round((Date.UTC(B.y, B.m - 1, B.d) - Date.UTC(A.y, A.m - 1, A.d)) / 86400000);
}

function weekday(s) {
  const { y, m, d } = parseDate(s);
  return new Date(Date.UTC(y, m - 1, d)).getUTCDay(); // 0 = domingo … 6 = sábado
}

/** Normaliza a lista de dias da semana sem cobrança ("0,6" → [0, 6]). Nunca pula a semana inteira. */
function parseSkipDays(v) {
  const list = [...new Set(String(v ?? '').split(/[^0-6]+/).filter(Boolean).map(Number))].sort();
  return list.length >= 7 ? [] : list;
}

/** Próxima data (a partir de `s`, inclusive) que não cai num dia sem cobrança. */
function nextBusinessDay(s, skip) {
  let d = s;
  for (let i = 0; i < 7 && skip.includes(weekday(d)); i++) d = addDays(d, 1);
  return d;
}

/** Datas de vencimento de todas as parcelas. Parcelas diárias pulam os dias da semana em `skip`. */
function dueDates(firstDue, frequency, count, skip = []) {
  const out = [];
  if (frequency === 'daily') {
    let d = nextBusinessDay(firstDue, skip);
    for (let i = 0; i < count; i++) {
      out.push(d);
      d = nextBusinessDay(addDays(d, 1), skip);
    }
    return out;
  }
  for (let i = 0; i < count; i++) out.push(dueDateFor(firstDue, frequency, i));
  return out;
}

function dueDateFor(firstDue, frequency, index) {
  switch (frequency) {
    case 'monthly': return addMonths(firstDue, index, parseDate(firstDue).d);
    case 'biweekly': return addDays(firstDue, 14 * index);
    case 'weekly': return addDays(firstDue, 7 * index);
    case 'daily': return addDays(firstDue, index);
    default: throw new Error('Frequência inválida: ' + frequency);
  }
}

/**
 * Gera o cronograma de parcelas.
 * @param {object} p
 * @param {number} p.principalCents
 * @param {number} p.rate  taxa em % por período
 * @param {string} p.method simple | price | interest_only
 * @param {number} p.count
 * @param {string} p.firstDueDate YYYY-MM-DD
 * @param {string} p.frequency
 */
function buildSchedule({ principalCents, rate, method, count, firstDueDate, frequency, skipDays = [], roundUp = false }) {
  const P = Math.round(principalCents);
  const n = Math.max(1, Math.floor(count));
  const r = Number(rate) / 100;
  if (!(P > 0)) throw new Error('Valor emprestado deve ser maior que zero');
  if (!(r >= 0)) throw new Error('Taxa de juros inválida');

  const rows = [];
  if (method === 'simple' || method === 'flat_total') {
    // simple: juros por período sobre o principal (total = P * (1 + r*n)).
    // flat_total: juros sobre o contrato inteiro (total = P * (1 + r)) — comum no empréstimo diário.
    // Em ambos as parcelas são iguais.
    let totalInterest = Math.round(method === 'flat_total' ? P * r : P * r * n);
    // roundUp: parcela arredondada PARA CIMA em reais inteiros, todas iguais
    // (ex.: R$ 500 a 35% em 10x → R$ 675 / 10 = 67,50 → 10 × R$ 68 = R$ 680).
    if (roundUp) totalInterest = Math.ceil((P + totalInterest) / n / 100) * 100 * n - P;
    // Sem arredondar para real: parcelas iguais arredondadas para cima no centavo
    // (ex.: R$ 500 a 35% em 24x → R$ 675 / 24 = 28,125 → 24 × R$ 28,13 = R$ 675,12).
    else totalInterest = Math.ceil((P + totalInterest) / n) * n - P;
    const total = P + totalInterest;
    const each = Math.floor(total / n);
    let interestLeft = totalInterest;
    for (let i = 0; i < n; i++) {
      const last = i === n - 1;
      const amount = last ? total - each * (n - 1) : each;
      const ic = last ? interestLeft : Math.round((totalInterest * amount) / total);
      interestLeft -= ic;
      rows.push({ principal: amount - ic, interest: ic });
    }
  } else if (method === 'price') {
    // Tabela Price (juros compostos, parcelas fixas).
    const pmt = r === 0 ? P / n : (P * r) / (1 - Math.pow(1 + r, -n));
    const pmtC = Math.round(pmt);
    let balance = P;
    for (let i = 0; i < n; i++) {
      const interest = Math.round(balance * r);
      let principal = pmtC - interest;
      if (i === n - 1) principal = balance; // última parcela zera o saldo
      balance -= principal;
      rows.push({ principal, interest });
    }
  } else if (method === 'interest_only') {
    // Só juros a cada período; principal devolvido na última parcela.
    const interest = Math.round(P * r);
    for (let i = 0; i < n; i++) {
      rows.push({ principal: i === n - 1 ? P : 0, interest });
    }
  } else {
    throw new Error('Método de cálculo inválido: ' + method);
  }

  const dates = dueDates(firstDueDate, frequency, rows.length, skipDays);
  return rows.map((row, i) => ({
    number: i + 1,
    due_date: dates[i],
    principal_cents: row.principal,
    interest_cents: row.interest,
    amount_cents: row.principal + row.interest,
  }));
}

/**
 * Encargos por atraso de uma parcela em aberto, numa data de referência.
 * multa: % única sobre o valor da parcela; mora: % ao dia (juros simples) sobre o valor da parcela.
 */
function lateCharges(inst, loan, refDate) {
  if (inst.status !== 'open') return { daysLate: 0, fee: 0, interest: 0, total: 0 };
  const daysLate = Math.max(0, diffDays(inst.due_date, refDate));
  if (daysLate === 0 || inst.waived_penalty) return { daysLate, fee: 0, interest: 0, total: 0 };
  const base = inst.amount_cents;
  const fee = Math.round(base * (Number(loan.late_fee_percent) || 0) / 100);
  const interest = Math.round(base * (Number(loan.late_interest_daily) || 0) / 100 * daysLate);
  return { daysLate, fee, interest, total: fee + interest };
}

/** Situação atual de uma parcela. */
function installmentState(inst, loan, refDate) {
  const charges = lateCharges(inst, loan, refDate);
  const penalty = inst.status === 'open' ? charges.total : inst.penalty_cents;
  const due = inst.amount_cents + penalty;
  const remaining = inst.status === 'open' ? Math.max(0, due - inst.paid_cents) : 0;
  let situation;
  if (inst.status === 'paid') situation = 'paid';
  else if (inst.status === 'canceled') situation = 'canceled';
  else if (charges.daysLate > 0) situation = 'overdue';
  else if (inst.due_date === refDate) situation = 'due_today';
  else situation = 'open';
  return {
    ...inst,
    days_late: charges.daysLate,
    late_fee_cents: inst.status === 'open' ? charges.fee : 0,
    late_interest_cents: inst.status === 'open' ? charges.interest : 0,
    current_penalty_cents: penalty,
    updated_amount_cents: due,
    remaining_cents: remaining,
    situation,
  };
}

function formatBRL(cents) {
  return (Number(cents || 0) / 100).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
}

function formatDateBR(s) {
  if (!s) return '';
  const [y, m, d] = s.slice(0, 10).split('-');
  return `${d}/${m}/${y}`;
}

function todayIn(tz) {
  try {
    return new Intl.DateTimeFormat('en-CA', { timeZone: tz || 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date());
  } catch {
    return new Date().toISOString().slice(0, 10);
  }
}

function nowTimeIn(tz) {
  try {
    return new Intl.DateTimeFormat('en-GB', { timeZone: tz || 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date());
  } catch {
    return new Date().toISOString().slice(11, 16);
  }
}

module.exports = {
  addDays, addMonths, diffDays, dueDateFor, dueDates, weekday, parseSkipDays, nextBusinessDay, buildSchedule, lateCharges,
  installmentState, formatBRL, formatDateBR, todayIn, nowTimeIn,
};
