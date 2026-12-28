'use strict';
const test = require('node:test');
const assert = require('node:assert');
const IP = require('../src/infinitepay');
const { buildDigest } = require('../src/scheduler');

// Banco falso só com o necessário.
function fakeDb(insts) {
  return {
    one: async (sql) => (/FROM loans/.test(sql) ? { id: 1, installments_count: insts.length } : /FROM installments/.test(sql) ? insts[0] : null),
    query: async () => insts,
  };
}
const inst = (number, due, cents) => ({ id: number, loan_id: 1, number, due_date: due, amount_cents: cents, paid_cents: 0, status: 'open', installments_count: 3, late_fee_percent: 0, late_interest_daily: 0 });

async function amountFor(insts, today) {
  let got = null;
  const orig = IP.dailyCharge;
  IP.dailyCharge = async (db, a) => { got = a.amountCents; return { url: 'https://x', amount_cents: a.amountCents, price_cents: a.amountCents }; };
  try {
    await buildDigest(fakeDb(insts), { client: { id: 9, name: 'Ana Teste' }, settings: {}, today, rows: insts, templateBody: '{link_pagamento}', createCharge: false });
  } finally { IP.dailyCharge = orig; }
  return got;
}

test('com parcela hoje, o link cobra só a diária de hoje', async () => {
  const insts = [inst(1, '2026-12-26', 5500), inst(2, '2026-12-28', 5500), inst(3, '2026-12-29', 3500)];
  assert.equal(await amountFor(insts, '2026-12-28'), 5500);
});

test('contrato já vencido: o link cobra UMA parcela, não o saldo inteiro', async () => {
  const insts = [inst(1, '2026-12-22', 5500), inst(2, '2026-12-23', 5500), inst(3, '2026-12-24', 3500)];
  assert.equal(await amountFor(insts, '2026-12-28'), 5500);
});

test('contrato vencido com saldo menor que uma parcela: cobra só o que falta', async () => {
  const insts = [inst(1, '2026-12-22', 5500)];
  insts[0].paid_cents = 4000;
  assert.equal(await amountFor(insts, '2026-12-28'), 1500);
});
