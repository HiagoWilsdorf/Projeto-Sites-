'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { buildDigest } = require('../src/scheduler');

// Banco falso só com o necessário.
function fakeDb(insts) {
  const settings = new Map();
  return {
    one: async (sql, p) => (/FROM loans/.test(sql) ? { id: 1, installments_count: insts.length }
      : /pay_link_secret/.test(sql) ? (settings.has('s') ? { value: settings.get('s') } : null)
        : /FROM installments/.test(sql) ? insts[0] : null),
    query: async (sql, p) => { if (/pay_link_secret/.test(sql)) settings.set('s', p[0]); return insts; },
  };
}
const inst = (number, due, cents) => ({ id: number, loan_id: 1, number, due_date: due, amount_cents: cents, paid_cents: 0, status: 'open', installments_count: 3, late_fee_percent: 0, late_interest_daily: 0 });

test('a mensagem leva a página onde o cliente escolhe o valor (sem valor fixo no link)', async () => {
  const insts = [inst(1, '2026-12-22', 5500), inst(2, '2026-12-28', 5500)];
  const d = await buildDigest(fakeDb(insts), { client: { id: 9, name: 'Ana Teste' }, settings: { infinitepay_handle: 'loja' }, today: '2026-12-28', rows: insts, templateBody: 'Pague: {link_pagamento}' });
  assert.match(d.body, /^Pague: https?:\/\/\S+\/pagar\.html\?c=9&t=[\w-]{16}$/);
});

test('sem InfinitePay configurada, a mensagem leva a chave Pix', async () => {
  const insts = [inst(1, '2026-12-28', 5500)];
  const d = await buildDigest(fakeDb(insts), { client: { id: 9, name: 'Ana' }, settings: { pix_key: 'pix@x' }, today: '2026-12-28', rows: insts, templateBody: '{link_pagamento}' });
  assert.equal(d.body, 'Chave PIX: pix@x');
});
