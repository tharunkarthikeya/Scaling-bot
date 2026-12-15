/**
 * The CRM's staff call report, sent as a PDF to one administrator's WhatsApp.
 *
 * Against an in-memory MongoDB, a stubbed CRM and a stubbed WhatsApp API, with
 * shadow mode OFF, so whatever the bot tried to send is seen here.
 */
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongo = await MongoMemoryServer.create();
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = mongo.getUri();
process.env.MONGODB_DB = 'call_report_test';
process.env.RESUME_ATS_DB = 'call_report_ats';
process.env.REDIS_URL = '';
process.env.ROLE = 'all';
process.env.SHADOW_MODE = 'false';
process.env.ADMIN_API_KEY = 'a-long-test-admin-key';
// Set explicitly: otherwise dotenv fills in the real CRM and lines from .env.
process.env.CRM_API_URL = 'https://crm.example.com';
process.env.CRM_API_KEY = 'service-key';
process.env.WHATSAPP_STAFF_NOTIFICATION_PHONE_NUMBER_ID = '100000000000001';
process.env.WHATSAPP_CALL_REPORT_TEMPLATE = 'staff_call_report';
process.env.WHATSAPP_CALL_REPORT_TEMPLATE_LANG = 'en';
process.env.STAFF_PHONE_DEFAULT_COUNTRY_CODE = '91';

const { config, graphBaseUrl } = await import('./config.js');
const { connectDb, closeDb } = await import('./db/client.js');
const { ensureIndexes, isStaffWhatsAppNumber } = await import('./db/models.js');
const { atsCollection, ATS_COLLECTIONS } = await import('./ats/client.js');
const { refreshSourcingContactNumbers } = await import('./ats/sourcingGuard.js');
const { sendText } = await import('./whatsapp/client.js');
const { flushSentForInbox } = await import('./crm/inbox-relay.js');
const { buildServer } = await import('./server.js');

const YOOSUF = { id: 'admin-y', name: 'Yoosuf', phone: '98765 00001', role: 'admin', active: true };
const PDF = Buffer.from('%PDF-1.7\nthe page');

const uploads: FormData[] = [];
const sends: any[] = [];
/** What the CRM's shared inbox was handed. */
const inboxCopies: unknown[] = [];
let person: Record<string, unknown> | undefined = YOOSUF;
let metaRefuses = false;

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = String(input);
  if (url.startsWith('https://crm.example.com/')) {
    // The inbox reads this very line, so anything copied to it would be seen here.
    if (url.endsWith('/whatsapp/inbox-lines')) return Response.json({ phone_number_ids: ['100000000000001'], waba_ids: [] });
    if (init?.method === 'POST') {
      inboxCopies.push(init.body);
      return Response.json({});
    }
    if (url.endsWith('/staff/admin-y/contact') && person) return Response.json(person);
    if (url.endsWith('/attendance/directory')) return Response.json({ contacts: [] });
    return new Response('{}', { status: 404 });
  }
  if (url === `${graphBaseUrl}/100000000000001/media`) {
    uploads.push(init?.body as FormData);
    return Response.json({ id: 'MEDIA-1' });
  }
  if (url === `${graphBaseUrl}/100000000000001/messages`) {
    if (metaRefuses) return Response.json({ error: { message: 'Template does not exist', code: 132001 } }, { status: 404 });
    sends.push(JSON.parse(String(init?.body)));
    return Response.json({ messages: [{ id: 'wamid.REPORT' }] });
  }
  throw new Error(`unexpected request to ${url}`);
}) as typeof fetch;

await connectDb();
await ensureIndexes();
await atsCollection(ATS_COLLECTIONS.sourcingClients).insertOne({ type: 'agent', phone: '+91 98765 43210' });
await refreshSourcingContactNumbers();
const app = await buildServer();

const REPORT = {
  recipient_id: 'admin-y',
  period: '15 Dec 2026',
  calls: 627,
  picked: 311,
  missed: 34,
  talked_later: 24,
  talk_time: '8h 20m',
  filename: 'staff-call-report-2026-12-15.pdf',
  pdf_base64: PDF.toString('base64'),
};
const post = (payload: object, key = 'a-long-test-admin-key') =>
  app.inject({ method: 'POST', url: '/api/staff-call-report', headers: { 'x-api-key': key }, payload });

async function check(name: string, run: () => Promise<void>) {
  uploads.length = 0;
  sends.length = 0;
  person = YOOSUF;
  metaRefuses = false;
  await run();
  console.log(`  \x1b[32mok\x1b[0m  ${name}`);
}

console.log('\n\x1b[1mThe staff call report on WhatsApp\x1b[0m');

await check('the PDF goes to the one person the CRM named, in the approved template', async () => {
  const res = await post(REPORT);
  assert.equal(res.statusCode, 200);
  assert.deepEqual(res.json(), { sent: true, wamid: 'wamid.REPORT', shadowed: false });

  assert.equal(uploads.length, 1);
  assert.equal(uploads[0]!.get('messaging_product'), 'whatsapp');
  assert.equal(uploads[0]!.get('type'), 'application/pdf');
  const file = uploads[0]!.get('file') as File;
  assert.equal(file.name, 'staff-call-report-2026-12-15.pdf');
  assert.deepEqual(Buffer.from(await file.arrayBuffer()), PDF);

  assert.equal(sends.length, 1);
  assert.equal(sends[0].to, '919876500001');
  assert.equal(sends[0].type, 'template');
  assert.equal(sends[0].template.name, 'staff_call_report');
  assert.deepEqual(sends[0].template.components, [
    {
      type: 'header',
      parameters: [{ type: 'document', document: { id: 'MEDIA-1', filename: 'staff-call-report-2026-12-15.pdf' } }],
    },
    {
      type: 'body',
      parameters: ['Yoosuf', '15 Dec 2026', '627', '311', '34', '24', '8h 20m'].map((text) => ({ type: 'text', text })),
    },
  ]);
  assert.equal(await isStaffWhatsAppNumber('919876500001'), true, 'his reply is not a new candidate');
});

await check('the shared CRM inbox gets no copy of it, unlike an ordinary message on that line', async () => {
  await post(REPORT);
  await flushSentForInbox();
  assert.equal(inboxCopies.length, 0);
  await sendText('919876500001', 'hello', '100000000000001');
  await flushSentForInbox();
  assert.equal(inboxCopies.length, 1);
});

await check('a zero is sent as a zero, not as "Not stated"', async () => {
  await post({ ...REPORT, missed: 0, talked_later: 0 });
  const values = sends[0].template.components[1].parameters.map((p: { text: string }) => p.text);
  assert.deepEqual(values.slice(4, 6), ['0', '0']);
});

await check('nobody without the key, and nothing that is not a PDF', async () => {
  assert.equal((await post(REPORT, 'wrong')).statusCode, 401);
  assert.equal((await post({ ...REPORT, pdf_base64: Buffer.from('<html>').toString('base64') })).statusCode, 400);
  assert.equal((await post({ ...REPORT, recipient_id: '' })).statusCode, 400);
  assert.equal(uploads.length + sends.length, 0);
});

await check('it says why when it cannot be sent, and never throws', async () => {
  const reason = async () => (await post(REPORT)).json();
  person = { ...YOOSUF, phone: '' };
  assert.deepEqual(await reason(), { sent: false, reason: 'staff_has_no_usable_phone' });
  person = { ...YOOSUF, active: false };
  assert.deepEqual(await reason(), { sent: false, reason: 'staff_inactive' });
  person = undefined;
  assert.deepEqual(await reason(), { sent: false, reason: 'staff_not_found' });
  assert.equal(uploads.length + sends.length, 0);
  person = YOOSUF;
  metaRefuses = true;
  assert.deepEqual(await reason(), { sent: false, reason: 'send_failed' });
});

await check('a Sourcing Hub agent is never sent it', async () => {
  // Somebody who is not staff to the bot and whose number is an agent's.
  person = { ...YOOSUF, id: '', phone: '+91 98765 43210' };
  assert.deepEqual((await post(REPORT)).json(), { sent: false, reason: 'send_failed' });
  assert.equal(sends.length, 0);
});

await check('with no approved template it is switched off', async () => {
  (config as { WHATSAPP_CALL_REPORT_TEMPLATE?: string }).WHATSAPP_CALL_REPORT_TEMPLATE = undefined;
  assert.deepEqual((await post(REPORT)).json(), { sent: false, reason: 'call_report_template_not_configured' });
  assert.equal(uploads.length + sends.length, 0);
});

await app.close();
await closeDb();
await mongo.stop();
console.log('\n\x1b[32mStaff call report checks passed\x1b[0m\n');
process.exit(0);
