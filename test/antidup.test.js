'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { connect } = require('../src/db');
const M = require('../src/messaging');

test('mesma cobrança nunca sai duas vezes, mesmo com duas execuções ao mesmo tempo', async () => {
  const db = await connect({ url: '', dir: '' });
  const args = { ownerId: null, phone: '11999990000', dedupeKey: 'dg:c1:2026-12-28', channel: 'whatsapp', kind: 'daily', body: 'oi', settings: { wa_provider: 'manual' } };
  const [a, b] = await Promise.all([M.dispatch(db, args), M.dispatch(db, args)]);
  assert.equal([a, b].filter(Boolean).length, 1);
  const rows = await db.query("SELECT status FROM messages WHERE dedupe_key='dg:c1:2026-12-28'");
  assert.equal(rows.length, 1);
  assert.notEqual(rows[0].status, 'sending');
  assert.equal(await M.dispatch(db, args), null);
});
