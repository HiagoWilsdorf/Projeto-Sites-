'use strict';
/**
 * Integração com a InfinitePay (Checkout integrado).
 * - Cada cobrança do dia vira um link de pagamento (Pix ou cartão) na conta InfinitePay do credor.
 * - A baixa é automática: a InfinitePay avisa pelo webhook e o sistema CONFIRMA com /payment_check
 *   antes de dar baixa (o webhook não tem assinatura, então nunca confiamos só nele).
 * Documentação: https://www.infinitepay.io/checkout-documentacao
 */
const crypto = require('node:crypto');
const F = require('./finance');

const API = 'https://api.checkout.infinitepay.io';
const PIX_MIN_DISCOUNT = 0.01; // % — tolerância de arredondamento
// Cartão mais caro, Pix no valor certo: o link sai com preço = devido ÷ 0,9 e 10% de desconto no Pix.
// Ex.: devido R$ 68,00 → link R$ 75,56 → no Pix o cliente paga R$ 68,00; no cartão, R$ 75,56 (cobre a taxa).
const PIX_DISCOUNT = 10; // %

/** Preço do link para que o Pix (com o desconto) dê exatamente o valor devido. Sem chave da API não há opções → preço = devido. */
function linkPrice(amountCents, s) {
  if (!s?.infinitepay_api_key) return amountCents;
  return Math.ceil((amountCents * 100) / (100 - PIX_DISCOUNT));
}

/** Quanto creditar: o valor da cobrança se o pago cobre (descontando o arredondamento do desconto mínimo). */
function creditFor(amountCents, paidCents) {
  const paid = Number(paidCents) || amountCents;
  const tolerance = Math.ceil(amountCents * PIX_MIN_DISCOUNT / 100) + 1;
  return paid >= amountCents - tolerance ? amountCents : paid;
}

const handleOf = (s) => String(s?.infinitepay_handle || '').trim().replace(/^\$/, '').toLowerCase();
const enabled = (s) => !!handleOf(s);

async function call(path, body, apiKey) {
  const res = await fetch(`${API}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(apiKey ? { 'X-Api-Key': apiKey } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(15000),
  });
  const text = await res.text();
  let data;
  try { data = JSON.parse(text); } catch { data = { raw: text }; }
  if (!res.ok) throw new Error(`InfinitePay HTTP ${res.status}: ${JSON.stringify(data).slice(0, 200)}`);
  return data;
}

function phoneE164(phone, cc = '55') {
  let d = String(phone || '').replace(/\D/g, '');
  if (!d) return undefined;
  if (d.length <= 11) d = cc + d;
  return `+${d}`;
}

/** Cria um link de pagamento para o valor devido. Retorna { url, priceCents } (preço do link, maior no cartão). */
async function createLink(s, { amountCents, description, orderNsu, webhookUrl, redirectUrl, customer, validUntil }) {
  const priceCents = linkPrice(amountCents, s);
  const body = {
    handle: handleOf(s),
    items: [{ quantity: 1, price: priceCents, description: String(description).slice(0, 120) }],
    order_nsu: orderNsu,
  };
  if (webhookUrl) body.webhook_url = webhookUrl;
  if (redirectUrl) body.redirect_url = redirectUrl;
  if (customer?.name || customer?.phone) {
    body.customer = { name: customer.name || undefined, phone_number: phoneE164(customer.phone, s.default_country_code) };
  }
  // Com a chave da API: Pix com desconto exato (= valor devido), um pagamento por link, válido só no dia da cobrança.
  if (s.infinitepay_api_key) {
    body.options = { payment_methods_enabled: ['pix'], single_payment: true, discounts: { pix: PIX_DISCOUNT } };
    if (validUntil && new Date(validUntil) > new Date(Date.now() + 5 * 60000)) body.options.valid_until = validUntil;
  }
  const d = await call('/links', body, s.infinitepay_api_key || undefined);
  const url = d.url || d.link || d.checkout_url;
  if (!url) throw new Error('A InfinitePay não devolveu o link de pagamento');
  return { url, priceCents };
}

/** Confere na InfinitePay se o pagamento foi feito. */
async function paymentCheck(s, { orderNsu, transactionNsu, slug }) {
  return call('/payment_check', { handle: handleOf(s), order_nsu: orderNsu, transaction_nsu: transactionNsu, slug }, s.infinitepay_api_key || undefined);
}

/**
 * Link de pagamento do dia do cliente (cria se não existir).
 * Reaproveita o link de hoje quando o valor é o mesmo; se o valor mudou, gera outro.
 * Retorna null se a conta não usa InfinitePay ou se a InfinitePay falhar (a mensagem cai para a chave PIX).
 */
async function dailyCharge(db, { client, settings, today, amountCents, siteUrl, create = true }) {
  if (!enabled(settings) || !(amountCents >= 100)) return null;
  const existing = await db.one(`SELECT * FROM charges WHERE client_id=$1 AND day=$2 AND status='open' AND amount_cents=$3 ORDER BY id DESC LIMIT 1`,
    [client.id, today, amountCents]);
  if (existing) return existing;
  if (!create) return { url: '(o link de pagamento é gerado no envio)', preview: true };
  const orderNsu = `emp-${client.id}-${today.replace(/-/g, '')}-${crypto.randomBytes(4).toString('hex')}`;
  try {
    const { url, priceCents } = await createLink(settings, {
      amountCents,
      description: `${settings.business_name || 'Empréstimo'} — parcela(s) ${F.formatDateBR(today)}`,
      orderNsu,
      webhookUrl: `${siteUrl}/api/webhooks/infinitepay`,
      redirectUrl: `${siteUrl}/api/public/infinitepay/retorno`,
      customer: { name: client.name, phone: client.phone },
      validUntil: `${today}T23:59:59-03:00`,
    });
    // Valor novo no mesmo dia (ex.: pagou parte em dinheiro): o link antigo deixa de valer para o sistema.
    await db.query("UPDATE charges SET status='replaced' WHERE client_id=$1 AND day=$2 AND status='open'", [client.id, today]);
    return await db.one(`INSERT INTO charges(owner_id, client_id, day, amount_cents, price_cents, order_nsu, url) VALUES ($1,$2,$3,$4,$5,$6,$7) RETURNING *`,
      [client.owner_id, client.id, today, amountCents, priceCents, orderNsu, url]);
  } catch (e) {
    console.error('[infinitepay] link não gerado', e.message);
    return null;
  }
}

/**
 * Link da página "Pagar" do cliente: o próprio cliente digita quanto vai pagar, o sistema gera o
 * link da InfinitePay nesse valor e dá baixa no que ele pagou (das parcelas mais antigas para as novas).
 * O código do link é uma assinatura (HMAC) do id do cliente com um segredo guardado no banco.
 */
async function payLinkSecret(db) {
  let row = await db.one("SELECT value FROM settings WHERE key='pay_link_secret'");
  if (!row?.value) {
    await db.query("INSERT INTO settings(key, value) VALUES ('pay_link_secret', $1) ON CONFLICT (key) DO NOTHING", [crypto.randomBytes(32).toString('hex')]);
    row = await db.one("SELECT value FROM settings WHERE key='pay_link_secret'");
  }
  return row.value;
}
async function payToken(db, clientId) {
  return crypto.createHmac('sha256', await payLinkSecret(db)).update(`pagar:${clientId}`).digest('base64url').slice(0, 16);
}
async function checkPayToken(db, clientId, token) {
  const good = Buffer.from(await payToken(db, clientId));
  const got = Buffer.from(String(token || ''));
  return got.length === good.length && crypto.timingSafeEqual(got, good);
}
async function payPageUrl(db, clientId, siteUrl) {
  return `${String(siteUrl || '').replace(/\/+$/, '')}/pagar.html?c=${clientId}&t=${await payToken(db, clientId)}`;
}

module.exports = { API, PIX_MIN_DISCOUNT, PIX_DISCOUNT, linkPrice, creditFor, handleOf, enabled, createLink, paymentCheck, dailyCharge, payToken, checkPayToken, payPageUrl };
