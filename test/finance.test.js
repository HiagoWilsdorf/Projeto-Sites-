'use strict';
const test = require('node:test');
const assert = require('node:assert');
const F = require('../src/finance');

test('addMonths preserva o dia âncora e ajusta fim de mês', () => {
  assert.strictEqual(F.addMonths('2026-01-31', 1), '2026-02-28');
  assert.strictEqual(F.addMonths('2028-01-31', 1), '2028-02-29');
  assert.strictEqual(F.dueDateFor('2026-01-31', 'monthly', 2), '2026-03-31');
  assert.strictEqual(F.addMonths('2026-11-15', 3), '2027-02-15');
});

test('juros simples: soma das parcelas = principal + juros', () => {
  const s = F.buildSchedule({ principalCents: 100000, rate: 10, method: 'simple', count: 3, firstDueDate: '2026-12-01', frequency: 'monthly' });
  assert.strictEqual(s.length, 3);
  const total = s.reduce((a, r) => a + r.amount_cents, 0);
  assert.strictEqual(total, 130002, 'parcelas iguais arredondadas para cima no centavo (3 × 433,34)');
  assert.ok(s.every((r) => r.amount_cents === 43334));
  assert.strictEqual(s.reduce((a, r) => a + r.principal_cents, 0), 100000);
  assert.deepStrictEqual(s.map((r) => r.due_date), ['2026-12-01', '2027-01-01', '2027-02-01']);
});

test('tabela Price: parcelas fixas e principal amortizado por completo', () => {
  const s = F.buildSchedule({ principalCents: 100000, rate: 5, method: 'price', count: 12, firstDueDate: '2026-12-10', frequency: 'monthly' });
  assert.strictEqual(s.reduce((a, r) => a + r.principal_cents, 0), 100000);
  assert.strictEqual(s[0].amount_cents, 11283); // PMT de 1000 a 5% em 12x ≈ 112,83
  assert.ok(Math.abs(s[11].amount_cents - 11283) <= 12);
});

test('só juros: principal na última parcela', () => {
  const s = F.buildSchedule({ principalCents: 50000, rate: 20, method: 'interest_only', count: 3, firstDueDate: '2026-12-01', frequency: 'weekly' });
  assert.deepStrictEqual(s.map((r) => r.amount_cents), [10000, 10000, 60000]);
  assert.deepStrictEqual(s.map((r) => r.due_date), ['2026-12-01', '2026-12-08', '2026-12-15']);
});

test('encargos de atraso: multa + mora diária', () => {
  const inst = { status: 'open', due_date: '2026-11-01', amount_cents: 10000, paid_cents: 0, waived_penalty: 0, penalty_cents: 0 };
  const loan = { late_fee_percent: 2, late_interest_daily: 1 };
  const st = F.installmentState(inst, loan, '2026-11-11');
  assert.strictEqual(st.days_late, 10);
  assert.strictEqual(st.late_fee_cents, 200);
  assert.strictEqual(st.late_interest_cents, 1000);
  assert.strictEqual(st.remaining_cents, 11200);
  assert.strictEqual(st.situation, 'overdue');
  assert.strictEqual(F.installmentState({ ...inst, waived_penalty: 1 }, loan, '2026-11-11').remaining_cents, 10000);
  assert.strictEqual(F.installmentState(inst, loan, '2026-11-01').situation, 'due_today');
});

test('planos diários: R$ 500 + 35% em 10× de R$ 68 e 20× de R$ 34 (arredondado)', () => {
  const base = { principalCents: 50000, rate: 35, method: 'flat_total', firstDueDate: '2026-12-01', frequency: 'daily', skipDays: [0], roundUp: true };
  const s10 = F.buildSchedule({ ...base, count: 10 });
  assert.deepStrictEqual([...new Set(s10.map((r) => r.amount_cents))], [6800]);
  assert.strictEqual(s10.reduce((a, r) => a + r.principal_cents, 0), 50000);
  const s20 = F.buildSchedule({ ...base, count: 20 });
  assert.deepStrictEqual([...new Set(s20.map((r) => r.amount_cents))], [3400]);
  assert.strictEqual(s20.reduce((a, r) => a + r.amount_cents, 0), 68000);
  assert.strictEqual(s20.reduce((a, r) => a + r.principal_cents, 0), 50000);
  assert.ok(s20.every((r) => new Date(r.due_date + 'T12:00:00Z').getUTCDay() !== 0));
  // sem arredondar, 20× ficaria 33,75
  assert.strictEqual(F.buildSchedule({ ...base, count: 20, roundUp: false })[0].amount_cents, 3375);
});

test('mensagens: {a|b} sorteia uma opção e {variavel} é substituída', () => {
  const M = require('../src/messaging');
  const tpl = '{Oi|Olá|Bom dia}, {primeiro_nome}! {☀️|}';
  assert.strictEqual(M.render(tpl, { primeiro_nome: 'Ana' }, () => 0), 'Oi, Ana! ☀️');
  assert.strictEqual(M.render(tpl, { primeiro_nome: 'Ana' }, () => 0.99), 'Bom dia, Ana! ');
  assert.strictEqual(M.render('{x} {desconhecida}', { x: 'a|b' }), 'a|b {desconhecida}');
  assert.ok(M.needsPacing({ wa_provider: 'zapi' }) && !M.needsPacing({ wa_provider: 'manual' }));
});

test('InfinitePay: com chave da API o link pede só Pix, pagamento único e validade no dia', async () => {
  const IP = require('../src/infinitepay');
  const realFetch = global.fetch;
  let sent;
  global.fetch = async (url, init) => { sent = { url: String(url), headers: init.headers, body: JSON.parse(init.body) }; return new Response(JSON.stringify({ url: 'https://checkout.infinitepay.io/x/abc' }), { status: 200 }); };
  try {
    const future = new Date(Date.now() + 3600e3).toISOString();
    const r = await IP.createLink({ infinitepay_handle: '$Loja', infinitepay_api_key: 'inchk_teste' }, { amountCents: 6800, description: 'Parcela', orderNsu: 'o1', validUntil: future });
    assert.deepStrictEqual(r, { url: 'https://checkout.infinitepay.io/x/abc', priceCents: 7556 });
    assert.strictEqual(sent.body.items[0].price, 7556, 'cartão R$ 75,56');
    assert.strictEqual(Math.round(7556 * 0.9), 6800, 'no Pix com 10% de desconto: R$ 68,00');
    assert.strictEqual(sent.headers['X-Api-Key'], 'inchk_teste');
    assert.strictEqual(sent.body.handle, 'loja');
    assert.deepStrictEqual(sent.body.options, { payment_methods_enabled: ['pix'], single_payment: true, discounts: { pix: 10 }, valid_until: future });
    assert.strictEqual(IP.creditFor(6800, 6799), 6800, 'arredondamento do desconto mínimo conta como pago');
    assert.strictEqual(IP.creditFor(6800, 6800 + 300), 6800, 'juros do cartão não viram crédito extra');
    assert.strictEqual(IP.creditFor(6800, 6120), 6120, 'pagou menos: credita só o pago');
    await IP.createLink({ infinitepay_handle: 'loja' }, { amountCents: 6800, description: 'Parcela', orderNsu: 'o2' });
    assert.strictEqual(sent.body.options, undefined, 'sem chave: sem opções');
    assert.strictEqual(sent.body.items[0].price, 6800, 'sem chave: preço = devido');
    for (const a of [100, 3400, 6800, 12345, 999999]) {
      const p = IP.linkPrice(a, { infinitepay_api_key: 'k' });
      assert.ok(Math.round(p * 0.9) >= a && IP.creditFor(a, Math.round(p * 0.9)) === a && IP.creditFor(a, p) === a, `valor ${a}`);
    }
  } finally { global.fetch = realFetch; }
});

test('Z-API Omni: envio, status, webhook e mensagem recebida', async () => {
  const M = require('../src/messaging');
  const realFetch = global.fetch;
  const calls = [];
  global.fetch = async (url, init = {}) => {
    calls.push({ url: String(url), method: init.method, headers: init.headers, body: init.body ? JSON.parse(init.body) : null });
    const u = String(url);
    const r = u.endsWith('/send-text') ? { messageId: 'ABC' } : u.endsWith('/zapi/status') ? { connected: true } : u.endsWith('/webhooks') && init.method === 'GET' ? [] : { id: 'w1' };
    return new Response(JSON.stringify(r), { status: 200 });
  };
  try {
    const s = { wa_provider: 'zapi_omni', wa_omni_channel: 'CH1', wa_omni_key: 'sk_x', default_country_code: '55' };
    const r = await M.sendWhatsApp(s, '(11) 98888-7777', 'Oi');
    assert.deepStrictEqual(r, { status: 'sent', providerId: 'ABC' });
    assert.strictEqual(calls[0].url, 'https://api.omni.z-api.io/v1/channels/CH1/send-text');
    assert.strictEqual(calls[0].headers.Authorization, 'Bearer sk_x');
    assert.deepStrictEqual(calls[0].body, { recipient: { identifier: '5511988887777' }, content: { type: 'TEXT', body: { message: 'Oi' } } });
    assert.strictEqual((await M.connectionStatus(s)).connected, true);
    assert.deepStrictEqual(await M.omniEnsureWebhook(s, 'https://site/api/webhooks/whatsapp/t'), { ok: true, created: true });
    assert.strictEqual(calls.at(-1).body.payloadFormat, 'Z_API');
    assert.ok(M.needsPacing(s));
    const inb = M.parseInbound({ message: { _id: 'M1', sender: { identifier: '5511988887777', name: 'Ana' }, metadata: { from_me: false }, contents: [{ type: 'TEXT', message: 'oi' }] }, messageEventType: 'NEW_MESSAGE' });
    assert.deepStrictEqual(inb, [{ phone: '5511988887777', name: 'Ana', text: 'oi', id: 'M1' }]);
    assert.deepStrictEqual(M.parseInbound({ message: { _id: 'M2', sender: { identifier: 'X' }, metadata: { from_me: true }, contents: [] } }), []);
  } finally { global.fetch = realFetch; }
});

test('plano R$ 500 em 24x a 35%: 24 parcelas iguais de R$ 28,13', () => {
  const s = F.buildSchedule({ principalCents: 50000, rate: 35, method: 'flat_total', count: 24, firstDueDate: '2026-12-27', frequency: 'daily' });
  assert.ok(s.every((r) => r.amount_cents === 2813));
  assert.strictEqual(s.reduce((a, r) => a + r.amount_cents, 0), 67512);
  assert.strictEqual(s[1].due_date, '2026-12-28', 'todos os dias, inclusive domingo');
});

test('score: começa em 0 e sobe com pagamentos em dia; atraso tira pontos', () => {
  const S = require('../src/score');
  assert.strictEqual(S.scoreFrom({}).stars, 0);
  assert.strictEqual(S.scoreFrom({ on_time: 4 }).stars, 0);
  assert.strictEqual(S.scoreFrom({ on_time: 5 }).stars, 1);
  assert.strictEqual(S.scoreFrom({ on_time: 24 }).stars, 2);
  assert.strictEqual(S.scoreFrom({ on_time: 24, late: 4 }).stars, 1);
  assert.strictEqual(S.scoreFrom({ on_time: 100 }).stars, 5);
  assert.strictEqual(S.scoreFrom({ on_time: 100 }).to_next, 0);
  assert.strictEqual(S.scoreFrom({ on_time: 10 }).to_next, 5);
  assert.strictEqual(S.scoreFrom({ on_time: 2, overdue: 5 }).points, 0);
});

test('pausa: nenhuma cobrança automática antes da data de retorno', async () => {
  const S = require('../src/scheduler');
  const g = { automations_enabled: '1', automations_paused_until: '2999-01-01', timezone: 'America/Sao_Paulo' };
  const db = { one: async () => null, query: async (sql) => (/FROM settings/.test(sql) ? Object.entries(g).map(([key, value]) => ({ key, value })) : []), val: async () => 0 };
  const r = await S.runAutomations(db, { cron: true, force: true }).catch((e) => ({ skipped: 'erro ' + e.message }));
  assert.ok(String(r.skipped).includes('pausadas'), r.skipped);
});

test('zonas por parcelas em atraso: verde, amarelo, vermelho, preto', () => {
  const S = require('../src/score');
  assert.deepEqual([0, 3, 4, 7, 8, 14, 15].map((n) => S.zoneOf(n, '3,7,14')), ['verde', 'verde', 'amarelo', 'amarelo', 'vermelho', 'vermelho', 'preto']);
  assert.equal(S.zoneOf(5, 'lixo'), 'amarelo');
});
