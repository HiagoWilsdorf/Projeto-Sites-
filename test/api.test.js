'use strict';
const test = require('node:test');
const assert = require('node:assert');
const os = require('node:os');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const { connect } = require('../src/db');
const { createApp } = require('../src/app');
const { createStorage } = require('../src/storage');
const { runAutomations } = require('../src/scheduler');
const F = require('../src/finance');

async function setup() {
  const db = await connect({ url: '', dir: '' });
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'emp-'));
  const app = createApp({ db, storage: createStorage({ dir }) });
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  // Cada "navegador" tem seu próprio cookie.
  const browser = () => {
    let cookie = '';
    let account = '';
    const call = async (method, url, body, headers = {}) => {
      const isBuf = Buffer.isBuffer(body);
      const res = await fetch(base + url, {
        method,
        headers: { ...(isBuf ? {} : { 'Content-Type': 'application/json' }), cookie, ...(account ? { 'x-account': account } : {}), ...headers },
        body: body == null ? undefined : isBuf ? body : JSON.stringify(body),
      });
      const sc = res.headers.get('set-cookie');
      if (sc) cookie = sc.split(';')[0];
      const data = res.headers.get('content-type')?.includes('json') ? await res.json() : await res.text();
      return { status: res.status, data };
    };
    call.setAccount = (id) => { account = id ? String(id) : ''; };
    return call;
  };
  return { db, server, browser, close: async () => { server.close(); await db.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

function sink() {
  const sent = [];
  return new Promise((r) => {
    const s = http.createServer((req, res) => {
      let b = '';
      req.on('data', (c) => { b += c; });
      req.on('end', () => { sent.push(JSON.parse(b || '{}')); res.setHeader('Content-Type', 'application/json'); res.end('{"id":1}'); });
    });
    s.listen(0, () => r({ sent, url: `http://127.0.0.1:${s.address().port}/`, close: () => s.close() }));
  });
}

test('conta central x afiliados: cada um vê só o seu, a central vê tudo', async () => {
  const t = await setup();
  try {
    const admin = t.browser();
    assert.strictEqual((await admin('GET', '/api/dashboard')).status, 401);
    const st = await admin('POST', '/api/auth/setup', { name: 'Central', email: 'central@x.com', password: 'segredo1' });
    assert.strictEqual(st.status, 200);
    assert.strictEqual((await admin('POST', '/api/auth/setup', { name: 'Outro', email: 'o@x.com', password: 'segredo1' })).status, 400);

    const aff = (await admin('POST', '/api/accounts', { name: 'Afiliado João', email: 'joao@x.com', password: 'senha123' })).data;
    const aff2 = (await admin('POST', '/api/accounts', { name: 'Afiliada Ana', email: 'ana@x.com', password: 'senha123' })).data;

    const joao = t.browser();
    assert.strictEqual((await joao('POST', '/api/auth/login', { email: 'joao@x.com', password: 'errada' })).status, 401);
    assert.strictEqual((await joao('POST', '/api/auth/login', { email: 'JOAO@x.com', password: 'senha123' })).status, 200);
    const ana = t.browser();
    await ana('POST', '/api/auth/login', { email: 'ana@x.com', password: 'senha123' });

    // Afiliado cadastra cliente + empréstimo
    const today = F.todayIn('America/Sao_Paulo');
    const start = F.addMonths(today, -2);
    const l1 = await joao('POST', '/api/loans', {
      new_client: { name: 'Maria Souza', phone: '(11) 98888-7777' }, owner_id: aff2.id, // owner_id é ignorado para afiliado
      principal_cents: 100000, interest_rate: 10, method: 'simple', frequency: 'monthly', installments_count: 3, start_date: start,
    });
    assert.strictEqual(l1.status, 201, JSON.stringify(l1.data));
    assert.strictEqual(l1.data.owner_id, aff.id);
    assert.strictEqual(l1.data.confirmation.status, 'pending_manual');
    assert.ok(l1.data.confirmation.body.includes('1/3 –'));
    const l2 = await ana('POST', '/api/loans', { new_client: { name: 'Pedro', phone: '21999990000' }, principal_cents: 50000, interest_rate: 5, method: 'price', frequency: 'weekly', installments_count: 4 });
    assert.strictEqual(l2.status, 201);

    // Isolamento
    assert.strictEqual((await joao('GET', '/api/clients')).data.length, 1);
    assert.strictEqual((await joao('GET', `/api/loans/${l2.data.id}`)).status, 404);
    assert.strictEqual((await joao('GET', `/api/clients/${l2.data.client_id}`)).status, 404);
    assert.strictEqual((await joao('GET', '/api/accounts')).status, 403);
    assert.strictEqual((await joao('PUT', '/api/settings', { system_name: 'x' })).status, 403);
    assert.ok((await joao('GET', '/api/dashboard')).data.totals.overdue > 0);
    assert.strictEqual((await ana('GET', '/api/dashboard')).data.totals.overdue, 0);

    // Central vê tudo e pode focar em uma conta
    assert.strictEqual((await admin('GET', '/api/clients')).data.length, 2);
    admin.setAccount(aff2.id);
    const onlyAna = (await admin('GET', '/api/clients')).data;
    assert.deepStrictEqual(onlyAna.map((c) => c.name), ['Pedro']);
    admin.setAccount(null);
    const accounts = (await admin('GET', '/api/accounts')).data;
    assert.strictEqual(accounts.length, 3);
    assert.ok(accounts.find((a) => a.id === aff.id).overdue_cents > 0);
    assert.strictEqual((await admin('GET', `/api/loans/${l1.data.id}`)).status, 200);

    // Pagamento pela central na conta do afiliado
    const inst = l1.data.installments[0];
    const pay = await admin('POST', `/api/installments/${inst.id}/pay`, { amount_cents: inst.remaining_cents, carry_over: false, send_receipt: false });
    assert.strictEqual(pay.status, 200, JSON.stringify(pay.data));
    assert.strictEqual(pay.data.applied[0].settled, true);

    // Automações geram cobranças por conta, sem duplicar
    const r1 = await runAutomations(t.db, { force: true, slotIndex: 0 });
    assert.ok(r1.created >= 1);
    assert.strictEqual((await runAutomations(t.db, { force: true, slotIndex: 0 })).created, 0);
    const msgsJoao = (await joao('GET', '/api/messages?status=pending_manual')).data;
    assert.ok(msgsJoao.length >= 1 && msgsJoao.every((m) => m.owner_id === aff.id));
    assert.ok(msgsJoao[0].wa_link.startsWith('https://wa.me/55'));

    // Afiliado desativado não entra
    await admin('PUT', `/api/accounts/${aff2.id}`, { active: false });
    assert.strictEqual((await ana('GET', '/api/dashboard')).status, 401);
    assert.strictEqual((await t.browser()('POST', '/api/auth/login', { email: 'ana@x.com', password: 'senha123' })).status, 403);

    // Segundo administrador (suporte) com acesso total
    const sup = await admin('POST', '/api/accounts', { name: 'Suporte', email: 'suporte@x.com', password: 'suporte1', role: 'admin' });
    assert.strictEqual(sup.status, 201);
    assert.strictEqual(sup.data.role, 'admin');
    const suporte = t.browser();
    await suporte('POST', '/api/auth/login', { email: 'suporte@x.com', password: 'suporte1' });
    assert.strictEqual((await suporte('GET', '/api/accounts')).status, 200);
    assert.strictEqual((await suporte('GET', `/api/loans/${l1.data.id}`)).status, 200);
    // Afiliado não consegue se promover; sempre resta um administrador ativo
    assert.strictEqual((await joao('POST', '/api/accounts', { name: 'X', email: 'x@x.com', password: 'xxxxxx', role: 'admin' })).status, 403);
    await suporte('PUT', `/api/accounts/${st.data.user.id}`, { active: false });
    assert.strictEqual((await suporte('PUT', `/api/accounts/${sup.data.id}`, { role: 'affiliate' })).status, 200); // não altera o próprio papel
    assert.strictEqual((await suporte('GET', '/api/me')).data.user.role, 'admin');
    await suporte('PUT', `/api/accounts/${st.data.user.id}`, { active: true });

    // CSV respeita o escopo
    const csv = (await joao('GET', '/api/export/clientes.csv')).data;
    assert.ok(csv.includes('Maria Souza') && !csv.includes('Pedro'));
  } finally { await t.close(); }
});

test('WhatsApp → link de cadastro → envio de documentos → aprovação no site', async () => {
  const t = await setup();
  const wa = await sink();
  try {
    const admin = t.browser();
    await admin('POST', '/api/auth/setup', { name: 'Central', email: 'central@x.com', password: 'segredo1' });
    const aff = (await admin('POST', '/api/accounts', { name: 'Afiliado', email: 'af@x.com', password: 'senha123' })).data;
    const af = t.browser();
    await af('POST', '/api/auth/login', { email: 'af@x.com', password: 'senha123' });
    await af('PUT', '/api/account-settings', { wa_provider: 'webhook', wa_webhook_url: wa.url, pix_key: 'pix-afiliado', business_name: 'Crédito do Afiliado' });
    const acc = (await af('GET', '/api/account-settings')).data;
    const hook = new URL(acc.webhook_url).pathname;

    // 1) Pessoa nova manda mensagem no WhatsApp do afiliado → recebe link de cadastro
    const anon = t.browser();
    await anon('POST', hook, { data: { key: { remoteJid: '5511977776666@s.whatsapp.net', fromMe: false, id: 'A1' }, pushName: 'Carlos', message: { conversation: 'Oi, quero um empréstimo' } } });
    assert.strictEqual(wa.sent.length, 1);
    assert.ok(wa.sent[0].message.includes('Crédito do Afiliado'));
    const link = wa.sent[0].message.match(/cadastro\.html\?t=([a-f0-9]+)/);
    assert.ok(link, wa.sent[0].message);
    const token = link[1];
    // grupo é ignorado
    await anon('POST', hook, { data: { key: { remoteJid: '1203-99@g.us', fromMe: false, id: 'G1' }, message: { conversation: 'oi' } } });
    assert.strictEqual(wa.sent.length, 1);
    // outra conta não vê o cadastro
    assert.strictEqual((await admin('GET', '/api/applications')).data.length, 1);
    admin.setAccount((await admin('GET', '/api/me')).data.user.id);
    assert.strictEqual((await admin('GET', '/api/applications')).data.length, 0);
    admin.setAccount(null);

    // 2) Cliente preenche o cadastro e envia os documentos pelo link
    const view = (await anon('GET', `/api/public/apply/${token}`)).data;
    assert.strictEqual(view.upload_mode, 'local');
    assert.strictEqual(view.data.phone, '5511977776666');
    assert.ok(view.document_types.length >= 5);
    await anon('PUT', `/api/public/apply/${token}`, { name: 'Carlos Lima', phone: '5511977776666', document: '123.456.789-00', requested_cents: 150000 });
    const early = await anon('POST', `/api/public/apply/${token}/submit`);
    assert.strictEqual(early.status, 400);
    assert.ok(early.data.error.includes('Falta enviar'));
    const uploaded = [];
    for (const dt of view.document_types) {
      const ct = dt.kind === 'video' ? 'video/mp4' : dt.kind === 'file' ? 'application/pdf' : 'image/jpeg';
      const r = await anon('PUT', `/api/public/apply/${token}/upload-local?type=${dt.id}&name=x.${ct.split('/')[1]}`, Buffer.from(`conteudo-${dt.id}`), { 'Content-Type': ct });
      assert.strictEqual(r.status, 200, JSON.stringify(r.data));
      uploaded.push(r.data);
    }
    // formato errado é recusado
    const badType = await anon('PUT', `/api/public/apply/${token}/upload-local?type=${view.document_types[0].id}&name=a.exe`, Buffer.from('x'), { 'Content-Type': 'application/x-msdownload' });
    assert.strictEqual(badType.status, 400);
    const sub = await anon('POST', `/api/public/apply/${token}/submit`);
    assert.strictEqual(sub.status, 200, JSON.stringify(sub.data));
    assert.strictEqual(sub.data.status, 'submitted');
    assert.ok(wa.sent[1].message.includes('Recebemos seu cadastro'), 'aviso automático de recebimento');
    wa.sent.splice(1, 1);
    assert.strictEqual((await anon('PUT', `/api/public/apply/${token}`, { name: 'x' })).status, 400);

    // Mensagem durante a análise → bot avisa que está em análise
    await anon('POST', hook, { data: { key: { remoteJid: '5511977776666@s.whatsapp.net', fromMe: false, id: 'A2' }, message: { conversation: 'e aí?' } } });
    assert.ok(wa.sent[1].message.includes('análise'));

    // 3) Afiliado analisa: recusa um documento e pede correção
    const list = (await af('GET', '/api/applications?status=submitted')).data;
    assert.strictEqual(list.length, 1);
    const appId = list[0].id;
    const det = (await af('GET', `/api/applications/${appId}`)).data;
    assert.strictEqual(det.files.length, view.document_types.length);
    const file = await af('GET', `/api/files/${det.files[0].id}`);
    assert.strictEqual(file.data, `conteudo-${view.document_types[0].id}`);
    assert.strictEqual((await t.browser()('GET', `/api/files/${det.files[0].id}`)).status, 401);
    assert.strictEqual((await af('PUT', `/api/application-files/${det.files[0].id}`, { status: 'rejected' })).status, 400);
    await af('PUT', `/api/application-files/${det.files[0].id}`, { status: 'rejected', reason: 'Foto borrada' });
    const ch = await af('POST', `/api/applications/${appId}/request-changes`, {});
    assert.strictEqual(ch.status, 200);
    assert.ok(wa.sent[2].message.includes('Foto borrada') && wa.sent[2].message.includes(token));

    // Cliente reenvia o documento recusado
    const v2 = (await anon('GET', `/api/public/apply/${token}`)).data;
    assert.strictEqual(v2.status, 'needs_changes');
    assert.ok(v2.review_notes.includes('Foto borrada'));
    await anon('PUT', `/api/public/apply/${token}/upload-local?type=${view.document_types[0].id}&name=n.jpg`, Buffer.from('nova'), { 'Content-Type': 'image/jpeg' });
    assert.strictEqual((await anon('POST', `/api/public/apply/${token}/submit`)).data.status, 'submitted');
    assert.ok(wa.sent.at(-1).message.includes('Recebemos seu cadastro'));
    wa.sent.pop();

    // 4) Aprova todos os documentos e o cadastro → vira cliente do afiliado
    const det2 = (await af('GET', `/api/applications/${appId}`)).data;
    assert.strictEqual((await af('POST', `/api/applications/${appId}/approve`, {})).status, 400); // ainda há pendentes
    for (const f of det2.files.filter((x) => x.status === 'pending')) await af('PUT', `/api/application-files/${f.id}`, { status: 'approved' });
    const ap = await af('POST', `/api/applications/${appId}/approve`, {});
    assert.strictEqual(ap.status, 200, JSON.stringify(ap.data));
    const client = (await af('GET', `/api/clients/${ap.data.client_id}`)).data;
    assert.strictEqual(client.name, 'Carlos Lima');
    assert.strictEqual(client.owner_id, aff.id);
    assert.ok(client.files.length >= view.document_types.length);
    assert.ok(wa.sent[3].message.includes('aprovado'));

    // 4b) Depois da aprovação o sistema pede a chave Pix; a resposta fica guardada no perfil
    assert.ok(wa.sent[4].message.includes('chave Pix'), wa.sent[4].message);
    assert.strictEqual(client.payout_status, 'waiting');
    await anon('POST', hook, { data: { key: { remoteJid: '5511977776666@s.whatsapp.net', fromMe: false, id: 'P1' }, message: { conversation: 'oi, tudo bem?' } } });
    assert.ok(wa.sent.at(-1).message.includes('Não consegui identificar'), wa.sent.at(-1).message);
    await anon('POST', hook, { data: { key: { remoteJid: '5511977776666@s.whatsapp.net', fromMe: false, id: 'P2' }, message: { conversation: 'minha chave é 123.456.789-09' } } });
    assert.ok(wa.sent.at(-1).message.includes('12345678909'), wa.sent.at(-1).message);
    const withPix = (await af('GET', `/api/clients/${client.id}`)).data;
    assert.strictEqual(withPix.payout_pix, '12345678909');
    assert.strictEqual(withPix.payout_status, 'received');
    assert.ok((await af('GET', '/api/alerts')).data.items.some((i) => i.category === 'liberacao' && i.client_id === client.id));

    // 5) Agora é cliente: bot responde o menu
    const loan = await af('POST', '/api/loans', { client_id: client.id, principal_cents: 150000, interest_rate: 10, method: 'simple', frequency: 'monthly', installments_count: 3 });
    assert.strictEqual(loan.data.confirmation.status, 'sent');
    assert.strictEqual((await af('GET', `/api/clients/${client.id}`)).data.payout_status, 'released');
    await anon('POST', hook, { data: { key: { remoteJid: '5511977776666@s.whatsapp.net', fromMe: false, id: 'A3' }, message: { conversation: '1' } } });
    assert.ok(wa.sent.at(-1).message.includes('próxima parcela'));

    // Link geral da conta (para divulgar)
    const slug = new URL(acc.signup_url).searchParams.get('c');
    assert.strictEqual((await anon('GET', `/api/public/signup/${slug}`)).data.business_name, 'Crédito do Afiliado');
    const s2 = await anon('POST', `/api/public/signup/${slug}`, { name: 'Bia', phone: '(31) 98888-1111' });
    assert.strictEqual(s2.status, 201);
    assert.strictEqual((await af('GET', '/api/applications?status=pending')).data.length, 1);

    // Recusa: o motivo vai na mensagem para o cliente
    const bia = (await af('GET', '/api/applications?status=pending')).data[0];
    const rj = await af('POST', `/api/applications/${bia.id}/reject`, { note: 'renda não comprovada', notify: true });
    assert.strictEqual(rj.status, 200, JSON.stringify(rj.data));
    assert.ok(wa.sent.at(-1).message.includes('Motivo: renda não comprovada'), wa.sent.at(-1).message);

    // token errado no webhook
    assert.strictEqual((await anon('POST', '/api/webhooks/whatsapp/errado', {})).status, 403);
  } finally { wa.close(); await t.close(); }
});

test('cron da Vercel exige o segredo', async () => {
  const t = await setup();
  try {
    const b = t.browser();
    process.env.CRON_SECRET = 'abc';
    assert.strictEqual((await b('GET', '/api/cron/automations')).status, 401);
    const ok = await b('GET', '/api/cron/automations', null, { Authorization: 'Bearer abc' });
    assert.strictEqual(ok.status, 200);
    assert.strictEqual(ok.data.created, 0);
  } finally { delete process.env.CRON_SECRET; await t.close(); }
});

test('backup diário criptografado: gera, copia documentos e restaura tudo', async () => {
  const backupDir = fs.mkdtempSync(path.join(os.tmpdir(), 'bkp-'));
  const docsDir = fs.mkdtempSync(path.join(os.tmpdir(), 'docs-'));
  process.env.BACKUP_ENCRYPTION_KEY = require('node:crypto').randomBytes(32).toString('base64');
  process.env.CRON_SECRET = 'segredo-cron';
  const backup = require('../src/backup');
  const db = await connect({ url: '', dir: '' });
  const app = createApp({ db, storage: createStorage({ dir: docsDir }), backupDir });
  const server = await new Promise((r) => { const s = app.listen(0, () => r(s)); });
  const base = `http://127.0.0.1:${server.address().port}`;
  let cookie = '';
  const call = async (method, url, body, headers = {}) => {
    const isBuf = Buffer.isBuffer(body);
    const res = await fetch(base + url, { method, headers: { ...(isBuf ? {} : { 'Content-Type': 'application/json' }), cookie, ...headers }, body: body == null ? undefined : isBuf ? body : JSON.stringify(body) });
    const sc = res.headers.get('set-cookie'); if (sc) cookie = sc.split(';')[0];
    const ct = res.headers.get('content-type') || '';
    return { status: res.status, data: ct.includes('json') ? await res.json() : Buffer.from(await res.arrayBuffer()) };
  };
  try {
    await call('POST', '/api/auth/setup', { name: 'Central', email: 'c@x.com', password: 'segredo1' });
    await call('POST', '/api/loans', { new_client: { name: 'Maria', phone: '11988887777', document: '111' }, principal_cents: 100000, interest_rate: 10, method: 'simple', frequency: 'monthly', installments_count: 3 });
    const link = (await call('POST', '/api/applications', { phone: '11977776666', name: 'Ana' })).data.link;
    const token = new URL(link).searchParams.get('t');
    const types = (await call('GET', `/api/public/apply/${token}`)).data.document_types;
    await call('PUT', `/api/public/apply/${token}/upload-local?type=${types[0].id}&name=a.jpg`, Buffer.from('foto-rg'), { 'Content-Type': 'image/jpeg' });

    // Cron protegido
    assert.strictEqual((await call('GET', '/api/cron/backup')).status, 401);
    const run = await call('GET', '/api/cron/backup', null, { Authorization: 'Bearer segredo-cron' });
    assert.strictEqual(run.status, 200, JSON.stringify(run.data));
    assert.strictEqual(run.data.encrypted, true);
    assert.strictEqual(run.data.files_copied, 1);
    assert.strictEqual(run.data.counts.clients, 1);
    // Segunda execução não copia o mesmo documento de novo
    assert.strictEqual((await call('POST', '/api/backups/run')).data.files_copied, 0);

    // O arquivo está criptografado (não contém o nome do cliente em texto)
    const list = (await call('GET', '/api/backups')).data;
    assert.ok(list.list.length >= 2 && list.last.ok);
    const raw = fs.readFileSync(path.join(backupDir, list.list[0].pathname));
    assert.ok(!raw.includes(Buffer.from('Maria')));
    assert.ok(fs.existsSync(path.join(backupDir, 'files')));
    const json = await call('GET', `/api/backups/download?pathname=${encodeURIComponent(list.list[0].pathname)}&format=json`);
    assert.strictEqual(json.data.tables.clients[0].name, 'Maria');

    // Desastre: apaga dados e restaura do backup
    const snapshot = backup.open(raw);
    await db.query('DELETE FROM payments'); await db.query('DELETE FROM loans'); await db.query('DELETE FROM messages'); await db.query('DELETE FROM clients');
    assert.strictEqual(await db.val('SELECT COUNT(*)::int FROM clients'), 0);
    await backup.restore(db, snapshot);
    assert.strictEqual(await db.val('SELECT COUNT(*)::int FROM clients'), 1);
    assert.strictEqual(await db.val('SELECT COUNT(*)::int FROM installments'), 3);
    assert.strictEqual(await db.val('SELECT COUNT(*)::int FROM users'), 1);
    // depois de restaurar, o sistema continua funcionando (login e novos registros)
    const again = await call('POST', '/api/auth/login', { email: 'c@x.com', password: 'segredo1' });
    assert.strictEqual(again.status, 200);
    const l2 = await call('POST', '/api/loans', { new_client: { name: 'Novo', phone: '11900000000' }, principal_cents: 5000, interest_rate: 1, method: 'simple', frequency: 'monthly', installments_count: 1 });
    assert.strictEqual(l2.status, 201, JSON.stringify(l2.data));

    // Chave errada não abre o backup
    process.env.BACKUP_ENCRYPTION_KEY = require('node:crypto').randomBytes(32).toString('base64');
    assert.throws(() => backup.open(raw));
  } finally {
    delete process.env.BACKUP_ENCRYPTION_KEY; delete process.env.CRON_SECRET;
    server.close(); await db.close();
  }
});

test('empréstimo diário: parcelas sem domingo, 1 cobrança por cliente por dia, cobrança do dia agrupada', async () => {
  const t = await setup();
  try {
    const admin = t.browser();
    await admin('POST', '/api/auth/setup', { name: 'Central', email: 'c@x.com', password: 'segredo1' });
    const today = F.todayIn('America/Sao_Paulo');
    // Começou há 10 dias: várias parcelas diárias em atraso + a de hoje.
    const start = F.addDays(today, -10);
    const l = await admin('POST', '/api/loans', {
      new_client: { name: 'Diarista', phone: '11911112222' }, principal_cents: 100000, interest_rate: 20, method: 'flat_total',
      frequency: 'daily', installments_count: 24, start_date: start, skip_days: '0', send_confirmation: false,
    });
    assert.strictEqual(l.status, 201, JSON.stringify(l.data));
    assert.strictEqual(l.data.total_cents, 120000); // 20% sobre o contrato
    assert.ok(l.data.installments.every((i) => i.amount_cents === 5000));
    assert.ok(l.data.installments.every((i) => F.weekday(i.due_date) !== 0), 'nenhuma parcela no domingo');
    assert.strictEqual(l.data.skip_days, '0');

    // Segundo empréstimo diário do mesmo cliente: continua 1 mensagem por dia para ele
    await admin('POST', '/api/loans', { client_id: l.data.client_id, principal_cents: 20000, interest_rate: 10, method: 'flat_total', frequency: 'daily', installments_count: 10, start_date: start, send_confirmation: false });

    const run1 = await runAutomations(t.db, { force: true, slotIndex: 0 });
    assert.strictEqual(run1.created, 1, JSON.stringify(run1));
    const msgs = (await admin('GET', '/api/messages?status=pending_manual')).data;
    assert.strictEqual(msgs.length, 1);
    assert.ok(msgs[0].body.includes('Em atraso') && /(Total para ficar em dia|Valor para ficar em dia|Total de hoje): \*R\$/.test(msgs[0].body), msgs[0].body);
    assert.strictEqual((await runAutomations(t.db, { force: true, slotIndex: 0 })).created, 0, 'não repete no mesmo dia');

    // Cobrança do dia agrupada por cliente
    const col = (await admin('GET', '/api/collections')).data;
    assert.strictEqual(col.by_client.length, 1);
    const g = col.by_client[0];
    assert.ok(g.late_count >= 5 && g.total_cents > g.late_cents - 1);

    // Botão Cobrar (manual) gera o mesmo resumo
    const prev = await admin('POST', `/api/clients/${l.data.client_id}/daily-charge`, { preview: true });
    assert.ok(prev.data.body.includes('Diarista'), prev.data.body);

    // Receber o total do dia quita todos os atrasos e a de hoje (abate em sequência)
    const pay = await admin('POST', `/api/clients/${l.data.client_id}/pay-day`, { amount_cents: g.total_cents, send_receipt: false });
    assert.strictEqual(pay.status, 200, JSON.stringify(pay.data));
    const after = (await admin('GET', '/api/collections')).data;
    assert.strictEqual(after.by_client.length, 0);
    assert.strictEqual(after.received_today, g.total_cents);
    const dash = (await admin('GET', '/api/dashboard')).data.totals;
    assert.strictEqual(dash.received_today, g.total_cents);
    assert.strictEqual(dash.to_collect_today, 0);
  } finally { await t.close(); }
});

test('cron não envia cobranças aos domingos', async () => {
  const sched = require('../src/scheduler');
  const realToday = F.todayIn;
  const db = await connect({ url: '', dir: '' });
  try {
    F.todayIn = () => '2026-12-20'; // domingo
    const r = await sched.runAutomations(db, { force: true, cron: true });
    assert.ok(/Domingo/.test(r.skipped || ''), JSON.stringify(r));
    F.todayIn = () => '2026-12-21'; // segunda
    assert.strictEqual((await sched.runAutomations(db, { force: true, cron: true, now: '07:05' })).skipped, null);
  } finally { F.todayIn = realToday; await db.close(); }
});

test('planos padrão: /api/plans e simulação usam 35% com parcela arredondada', async () => {
  const t = await setup();
  try {
    const admin = t.browser();
    await admin('POST', '/api/auth/setup', { name: 'Central', email: 'c@x.com', password: 'segredo1' });
    const { data: plans } = await admin('GET', '/api/plans');
    assert.deepStrictEqual(plans.map((p) => [p.principal_cents, p.count, p.installment_cents, p.total_cents]), [[50000, 10, 6800, 68000], [50000, 20, 3400, 68000]]);
    const { data: sim } = await admin('POST', '/api/loans/simulate', { principal_cents: 50000, installments_count: 20, interest_rate: 35, method: 'flat_total', frequency: 'daily' });
    assert.strictEqual(sim.installments[0].amount_cents, 3400);
    const { data: raw } = await admin('POST', '/api/loans/simulate', { principal_cents: 50000, installments_count: 20, interest_rate: 35, method: 'flat_total', frequency: 'daily', round_up: false });
    assert.strictEqual(raw.installments[0].amount_cents, 3375);
  } finally { await t.close(); }
});

test('cobrança diária em 3 horários (07:00, 09:40, 12:00): 1 mensagem por horário e para quem já pagou', async () => {
  const t = await setup();
  try {
    const admin = t.browser();
    await admin('POST', '/api/auth/setup', { name: 'Central', email: 'c@x.com', password: 'segredo1' });
    await admin('PUT', '/api/settings', { skip_sunday_messages: '0' });
    const slots = (await admin('GET', '/api/daily-slots')).data;
    assert.deepStrictEqual(slots.map((x) => x.time), ['07:00', '09:40', '12:00']);
    assert.deepStrictEqual(slots.map((x) => x.template_name), ['Cobrança diária', 'Cobrança diária — 2º aviso', 'Cobrança diária — 3º aviso']);

    const today = F.todayIn('America/Sao_Paulo');
    const l = await admin('POST', '/api/loans', {
      new_client: { name: 'Cliente Horário', phone: '11933334444' }, principal_cents: 50000, interest_rate: 35, method: 'flat_total',
      frequency: 'daily', installments_count: 10, start_date: F.addDays(today, -1), skip_days: '', send_confirmation: false,
    });
    assert.strictEqual(l.status, 201, JSON.stringify(l.data));
    const run = (now) => runAutomations(t.db, { force: true, cron: true, now });

    assert.match((await run('06:45')).skipped || '', /Fora dos horários/);
    const r1 = await run('07:08');
    assert.strictEqual(r1.created, 1, JSON.stringify(r1));
    assert.strictEqual((await run('07:23')).created, 0, 'o 1º horário não repete');
    assert.strictEqual((await run('09:30')).created, 0, 'antes das 09:40 nada sai');
    const r2 = await run('09:52');
    assert.strictEqual(r2.created, 1, JSON.stringify(r2));
    let msgs = (await admin('GET', '/api/messages?status=pending_manual')).data;
    assert.strictEqual(msgs.length, 2);
    assert.ok(msgs.some((m) => m.body.includes('ainda não identificamos o pagamento')), 'usa o modelo do 2º aviso');

    // Cliente paga o dia: o 3º aviso não sai
    const col = (await admin('GET', '/api/collections')).data.by_client[0];
    await admin('POST', `/api/clients/${l.data.client_id}/pay-day`, { amount_cents: col.total_cents, send_receipt: false });
    assert.strictEqual((await run('12:04')).created, 0, 'quem pagou não recebe o 3º aviso');
    const late = await run('15:30');
    assert.strictEqual(late.skipped, null, 'sem limite de tempo: o agendamento continua rodando à tarde');
    assert.strictEqual(late.created, 0, 'quem pagou continua sem receber, e nada sai em dobro');

    // Rodada não terminou (cliente novo, sem nenhuma mensagem hoje): tudo o que faltou sai, em ordem.
    const l2 = await admin('POST', '/api/loans', {
      new_client: { name: 'Cliente Atrasado na Fila', phone: '11955556666' }, principal_cents: 50000, interest_rate: 35, method: 'flat_total',
      frequency: 'daily', installments_count: 10, start_date: F.addDays(today, -1), skip_days: '', send_confirmation: false,
    });
    assert.strictEqual(l2.status, 201);
    const catchUp = await run('15:45');
    assert.strictEqual(catchUp.created, 3, '07:00, 09:40 e 12:00 saem para quem ficou de fora: ' + JSON.stringify(catchUp));
    assert.strictEqual((await run('16:00')).created, 0, 'e não repetem');

    // Horários editáveis no painel
    await admin('PUT', '/api/settings', { daily_slots: JSON.stringify([{ time: '08:15', template_id: slots[2].template_id }]) });
    assert.deepStrictEqual((await admin('GET', '/api/daily-slots')).data.map((x) => x.time), ['08:15']);
  } finally { await t.close(); }
});

test('InfinitePay: link na cobrança, webhook conferido no /payment_check e baixa automática (sem duplicar)', async () => {
  const t = await setup();
  const realFetch = global.fetch;
  const calls = [];
  let paid = false;
  // Simula a InfinitePay; o resto (servidor de teste) continua com o fetch real.
  global.fetch = async (url, init) => {
    const u = String(url);
    if (!u.startsWith('https://api.checkout.infinitepay.io')) return realFetch(url, init);
    const body = JSON.parse(init.body);
    calls.push({ path: new URL(u).pathname, body });
    const json = (o) => new Response(JSON.stringify(o), { status: 200, headers: { 'Content-Type': 'application/json' } });
    if (u.endsWith('/links')) return json({ url: `https://checkout.infinitepay.io/lacreoficial?lenc=${body.order_nsu}` });
    if (u.endsWith('/payment_check')) return json(paid && body.transaction_nsu === 'tx-1' ? { success: true, paid: true, amount: 6800, paid_amount: 6800, installments: 1, capture_method: 'pix' } : { success: false });
    return json({});
  };
  try {
    const admin = t.browser();
    await admin('POST', '/api/auth/setup', { name: 'Central', email: 'c@x.com', password: 'segredo1' });
    await admin('PUT', '/api/account-settings', { infinitepay_handle: '$LacreOficial', business_name: 'Lacre' });
    const today = F.todayIn('America/Sao_Paulo');
    const l = await admin('POST', '/api/loans', {
      new_client: { name: 'Pagador Pix', phone: '11955556666' }, principal_cents: 50000, interest_rate: 35, method: 'flat_total',
      frequency: 'daily', installments_count: 10, start_date: F.addDays(today, -1), first_due_date: today, skip_days: '', send_confirmation: false,
    });
    assert.strictEqual(l.status, 201, JSON.stringify(l.data));

    // A mensagem leva a página "Pagar" (o cliente escolhe o valor). Nenhum link é criado no envio.
    const r1 = await runAutomations(t.db, { force: true, slotIndex: 0 });
    assert.strictEqual(r1.created, 1, JSON.stringify(r1));
    assert.strictEqual(calls.length, 0);
    const msg = (await admin('GET', '/api/messages?status=pending_manual')).data[0];
    const m = msg.body.match(/pagar\.html\?c=(\d+)&t=([\w-]+)/);
    assert.ok(m, msg.body);
    const pub = t.browser();
    const page = `/api/public/pay/${m[1]}/${m[2]}`;
    assert.strictEqual((await pub('GET', `/api/public/pay/${m[1]}/errado00errado00`)).status, 404, 'código errado não abre');
    const info = await pub('GET', page);
    assert.strictEqual(info.status, 200);
    assert.strictEqual(info.data.first_name, 'Pagador');
    assert.strictEqual(info.data.suggested_cents, 6800);
    assert.ok(!('balance_cents' in info.data), 'não expõe saldo');
    assert.strictEqual((await pub('POST', page, { amount_cents: 50 })).status, 400);
    assert.strictEqual((await pub('POST', page, { amount_cents: 99999999 })).status, 400);
    // O cliente escolhe R$ 68,00
    const go = await pub('POST', page, { amount_cents: 6800 });
    assert.strictEqual(go.status, 200, JSON.stringify(go.data));
    const link = calls.find((c) => c.path === '/links');
    assert.strictEqual(link.body.handle, 'lacreoficial');
    assert.strictEqual(link.body.items[0].price, 6800);
    assert.ok(link.body.webhook_url.endsWith('/api/webhooks/infinitepay'));
    assert.ok(go.data.url.includes(`lenc=${link.body.order_nsu}`));
    // Mesmo valor de novo: reaproveita o link
    await pub('POST', page, { amount_cents: 6800 });
    assert.strictEqual(calls.filter((c) => c.path === '/links').length, 1);

    const hook = (b) => t.browser()('POST', '/api/webhooks/infinitepay', b);
    // Webhook falso (pagamento não confirmado na InfinitePay) não dá baixa
    const fake = await hook({ order_nsu: link.body.order_nsu, transaction_nsu: 'tx-1', invoice_slug: 'sl-1', amount: 6800, paid_amount: 6800 });
    assert.strictEqual(fake.status, 400);
    assert.strictEqual((await admin('GET', '/api/collections')).data.by_client.length, 1, 'continua devendo');
    assert.strictEqual((await hook({ order_nsu: 'nao-existe', transaction_nsu: 'x', invoice_slug: 'y' })).status, 200);

    // Pagamento real confirmado: baixa automática
    paid = true;
    const ok = await hook({ order_nsu: link.body.order_nsu, transaction_nsu: 'tx-1', invoice_slug: 'sl-1', amount: 6800, paid_amount: 6800, capture_method: 'pix' });
    assert.strictEqual(ok.status, 200, JSON.stringify(ok.data));
    assert.strictEqual(ok.data.status, 'paid');
    const after = (await admin('GET', '/api/collections')).data;
    assert.strictEqual(after.by_client.length, 0, 'pagou o dia');
    assert.strictEqual(after.received_today, 6800);

    // Webhook repetido + volta do cliente: não paga duas vezes
    assert.strictEqual((await hook({ order_nsu: link.body.order_nsu, transaction_nsu: 'tx-1', invoice_slug: 'sl-1' })).data.status, 'already_paid');
    const back = await t.browser()('GET', `/api/public/infinitepay/retorno?order_nsu=${link.body.order_nsu}&transaction_nsu=tx-1&slug=sl-1`);
    assert.ok([200, 302].includes(back.status));
    assert.strictEqual((await admin('GET', '/api/collections')).data.received_today, 6800);
    const pays = await t.db.query('SELECT * FROM payments');
    assert.strictEqual(pays.length, 1);
    assert.strictEqual(pays[0].method, 'infinitepay_pix');

    // Próximo horário do dia: quem pagou não recebe
    assert.strictEqual((await runAutomations(t.db, { force: true, slotIndex: 2 })).created, 0);

    // Pagou só uma parte (ainda com atraso no sistema): também não recebe mais avisos hoje
    const l2 = await admin('POST', '/api/loans', {
      new_client: { name: 'Pagou Parte', phone: '11944443333' }, principal_cents: 50000, interest_rate: 35, method: 'flat_total',
      frequency: 'daily', installments_count: 10, start_date: F.addDays(today, -4), first_due_date: F.addDays(today, -3), skip_days: '', send_confirmation: false,
    });
    assert.strictEqual((await runAutomations(t.db, { force: true, slotIndex: 0 })).created, 1);
    const part = await admin('POST', `/api/clients/${l2.data.client_id}/pay-day`, { amount_cents: 1000, send_receipt: false });
    assert.strictEqual(part.status, 200, JSON.stringify(part.data));
    const r3 = await runAutomations(t.db, { force: true, slotIndex: 1 });
    assert.strictEqual(r3.created, 0, JSON.stringify(r3));
    assert.strictEqual(r3.paid_today, 2);
  } finally { global.fetch = realFetch; await t.close(); }
});
