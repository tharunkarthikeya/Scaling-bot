/**
 * The bot never messages a Sourcing Hub agent: the new job order template is
 * the only thing one is ever sent (user rules, 2026-11-14 and 2026-12-11).
 *
 * Against an in-memory MongoDB (the bot's own database and the shared ATS that
 * holds `sourcing_clients`), a stubbed CRM and a stubbed WhatsApp API, with
 * shadow mode OFF, so anything the bot tried to send would be seen here.
 *
 * 1. At the webhook: an agent's text or file, on every line, including the
 *    attendance line +91 63817 27653 that used to send "contact the staff",
 *    gets no message and no read receipt.
 * 2. At the send itself: every way the bot can send, addressed to an agent (or
 *    a client), is refused before it reaches Meta. Only the job order template
 *    goes. The agent's handling staff, and an employee whose number was typed
 *    onto a Sourcing Hub row, are not cut off.
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongo = await MongoMemoryServer.create();
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = mongo.getUri();
process.env.MONGODB_DB = 'agent_silence_test';
process.env.RESUME_ATS_DB = 'agent_silence_ats';
process.env.REDIS_URL = '';
process.env.ROLE = 'all';
process.env.SHADOW_MODE = 'false';
process.env.MOCK_WHATSAPP_MEDIA = 'true';
// Set explicitly: otherwise dotenv fills in the real CRM from .env.
process.env.CRM_API_URL = 'https://crm.example.com';
process.env.CRM_API_KEY = 'service-key';
process.env.WHATSAPP_ATTENDANCE_PHONE_NUMBER_ID = '1344483985421841';
process.env.WHATSAPP_AGENT_PHONE_NUMBER_ID = '558448830676126';
process.env.WHATSAPP_AGENT_JOB_ORDER_TEMPLATE = 'agent_job_order_brief';
process.env.WHATSAPP_REENGAGEMENT_TEMPLATE = 'reengage';
process.env.WHATSAPP_STAFF_ASSIGNMENT_TEMPLATE = 'staff_assignment';
process.env.WHATSAPP_STAFF_ENQUIRY_TEMPLATE = 'staff_enquiry';
process.env.WHATSAPP_SLA_ALERT_TEMPLATE = 'sla_alert';

const { config, graphBaseUrl } = await import('./config.js');
const { connectDb, closeDb } = await import('./db/client.js');
const { ensureIndexes, rememberStaffContact } = await import('./db/models.js');
const { atsCollection, ATS_COLLECTIONS } = await import('./ats/client.js');
const { refreshSourcingContactNumbers } = await import('./ats/sourcingGuard.js');
const { queue } = await import('./queue/index.js');
const { buildServer } = await import('./server.js');
const { processAgentResume } = await import('./agents/resumes.js');
const client = await import('./whatsapp/client.js');

const RAFI_LINE = '558448830676126';
const ATTENDANCE_LINE = '1344483985421841';
const MAIN_LINE = config.WHATSAPP_PHONE_NUMBER_ID;

/** An active agent, written the way the Sourcing Hub saves one. */
const AGENT = '919876543210';
/** The second contact person on the same agent. */
const AGENT_CONTACT = '971501234567';
/** An agent marked INACTIVE: still an agent, still sent nothing. */
const INACTIVE_AGENT = '919811122233';
/** A Sourcing Hub client. */
const CLIENT = '919555555555';
/** The staff member who handles the agent, filed on the agent's row. */
const HANDLING_STAFF = '919000011111';
/** An employee whose own number was also typed onto an agent row as a contact. */
const STAFF_ON_AGENT_ROW = '919000022222';
const CANDIDATE = '919000000009';

await connectDb();
await ensureIndexes();
await atsCollection(ATS_COLLECTIONS.sourcingClients).insertMany([
  {
    type: 'agent',
    status: 'ACTIVE',
    name: 'Gulf Manpower',
    phone: '+91 98765 43210',
    contacts: [{ name: 'Imran', phone: '+971 50 123 4567' }],
    handlingStaff: { id: 'staff-zara', name: 'Zara', phone: '+91 90000 11111' },
  },
  { type: 'agent', status: 'INACTIVE', name: 'Old Agency', phone: '9811122233' },
  { type: 'client', status: 'ACTIVE', name: 'Builder LLC', phone: '+91 95555 55555' },
  { type: 'agent', status: 'ACTIVE', name: 'Typo Agency', contacts: [{ phone: '90000 22222' }] },
]);
await refreshSourcingContactNumbers();
await rememberStaffContact({ staffId: 'staff-ravi', waId: STAFF_ON_AGENT_ROW, name: 'Ravi', active: true });

/** Every request to WhatsApp's Graph API: messages and read receipts alike. */
const graph: Array<{ url: string; body: any }> = [];
const AGENTS_POLICY = {
  should_reply: false,
  action: 'ignore',
  reason: 'sourcing_contact_number',
  sourcing_type: 'agent',
  agent_staff: { name: 'Zara', phone: '+91 90000 11111' },
};

globalThis.fetch = (async (input: string | URL, init?: RequestInit) => {
  const url = String(input);
  if (url === 'https://crm.example.com/whatsapp/reply-policy') {
    const { phone } = JSON.parse(String(init?.body)) as { phone: string };
    if ([AGENT, AGENT_CONTACT, INACTIVE_AGENT].includes(phone)) return Response.json(AGENTS_POLICY);
    return Response.json({ should_reply: true, action: 'continue', reason: 'external_sender' });
  }
  if (url === 'https://crm.example.com/bot-suppression-directory') return Response.json({ numbers: [] });
  if (url === 'https://crm.example.com/attendance/directory') return Response.json({ contacts: [], count: 0 });
  if (url === 'https://crm.example.com/attendance/events') {
    return Response.json({ code: 'unknown_sender', detail: 'Not staff.' }, { status: 403 });
  }
  if (url === 'https://crm.example.com/whatsapp/inbox-lines') {
    return Response.json({ phone_number_ids: [], waba_ids: [] });
  }
  if (url === 'https://crm.example.com/agent-resumes') {
    return Response.json({ status: 'created', candidate_id: 'c1', candidate_code: 'CND-1', full_name: 'Ramesh' });
  }
  if (url.startsWith(graphBaseUrl)) {
    graph.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
    return Response.json({ messages: [{ id: `wamid.OUT${graph.length}` }] });
  }
  return new Response('unexpected', { status: 500 });
}) as typeof fetch;

/** What reached WhatsApp addressed to this number. */
const sentTo = (waId: string) => graph.filter((call) => String(call.body.to ?? '').replace(/\D/g, '') === waId);
const receipts = () => graph.filter((call) => call.body.status === 'read');

const resumes: Array<Parameters<typeof processAgentResume>[0]> = [];
const otherJobs: unknown[] = [];
queue.register('agent_resume', async (payload) => {
  resumes.push(payload);
  await processAgentResume(payload);
});
queue.register('agent_handoff', async (payload) => void otherJobs.push(payload));
queue.register('agent_question', async (payload) => void otherJobs.push(payload));
queue.register('inbound_message', async (payload) => void otherJobs.push(payload));
queue.register('line_redirect', async (payload) => void otherJobs.push(payload));
await queue.start();

const app = await buildServer();

async function deliver(waId: string, message: Record<string, unknown>, line: string): Promise<number> {
  const raw = Buffer.from(
    JSON.stringify({
      object: 'whatsapp_business_account',
      entry: [{
        id: 'WABA',
        changes: [{
          field: 'messages',
          value: {
            messaging_product: 'whatsapp',
            metadata: { phone_number_id: line },
            contacts: [{ wa_id: waId, profile: { name: 'Imran' } }],
            messages: [{ from: waId, timestamp: String(Math.floor(Date.now() / 1000)), ...message }],
          },
        }],
      }],
    }),
  );
  const signature =
    'sha256=' + crypto.createHmac('sha256', config.WHATSAPP_APP_SECRET).update(raw).digest('hex');
  const res = await app.inject({
    method: 'POST',
    url: '/webhook',
    headers: { 'content-type': 'application/json', 'x-hub-signature-256': signature },
    payload: raw,
  });
  return res.statusCode;
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

async function refused(run: () => Promise<unknown>, what: string): Promise<void> {
  await assert.rejects(run, client.SourcingRecipientRefusedError, `${what} was not refused`);
}

let passed = 0;
async function check(name: string, run: () => Promise<void>) {
  graph.length = 0;
  resumes.length = 0;
  otherJobs.length = 0;
  await run();
  passed++;
  console.log(`  \x1b[32mok\x1b[0m  ${name}`);
}

console.log('\n\x1b[1mAgents are never messaged: at the webhook\x1b[0m');

let n = 0;
for (const [label, line] of [
  ['the attendance line +91 63817 27653 (the old "contact the staff" line)', ATTENDANCE_LINE],
  ["Rafi's line +91 98844 47455", RAFI_LINE],
  ['the main line', MAIN_LINE],
] as const) {
  await check(`agent texts on ${label}: nothing sent, no read receipt, nothing queued`, async () => {
    for (const body of ['Hi', 'What is the salary?', 'check in', 'IN']) {
      assert.equal(await deliver(AGENT, { id: `wamid.TXT-${++n}`, type: 'text', text: { body } }, line), 200);
    }
    assert.equal(
      await deliver(AGENT_CONTACT, { id: `wamid.TXT-${++n}`, type: 'text', text: { body: 'Any update?' } }, line),
      200,
    );
    await settle();
    assert.deepEqual(graph, [], 'something was sent to WhatsApp for an agent');
    assert.deepEqual(otherJobs, [], 'an agent message was queued for a reply');
  });

  await check(`agent CV on ${label}: handed to the CRM, the agent is sent nothing`, async () => {
    await deliver(
      AGENT,
      { id: `wamid.DOC-${++n}`, type: 'document', document: { id: `MEDIA-${n}`, mime_type: 'application/pdf', filename: 'cv.pdf' } },
      line,
    );
    await settle();
    assert.equal(resumes.length, 1, 'the CV did not reach résumé intake');
    assert.deepEqual(otherJobs, []);
    assert.equal(sentTo(AGENT).length, 0, 'the agent was sent something for their CV');
    assert.equal(receipts().length, 0, 'the agent message was marked read');
  });
}

await check('an agent writing again and again still gets nothing, on any line', async () => {
  for (let i = 0; i < 5; i++) {
    for (const line of [ATTENDANCE_LINE, RAFI_LINE, MAIN_LINE]) {
      await deliver(AGENT, { id: `wamid.AGAIN-${++n}`, type: 'text', text: { body: `hello ${i}` } }, line);
    }
  }
  await settle();
  assert.deepEqual(graph, []);
  assert.deepEqual(otherJobs, []);
});

console.log('\n\x1b[1mAgents are never messaged: at the send\x1b[0m');

await check('every kind of message to an agent is refused before it reaches Meta', async () => {
  await refused(() => client.sendText(AGENT, 'For any queries, please contact Zara.', ATTENDANCE_LINE), 'a text');
  await refused(() => client.send(AGENT, { kind: 'text', body: 'Hello' }), 'a text via send()');
  await refused(
    () => client.send(AGENT, { kind: 'buttons', body: 'Pick one', buttons: [{ id: 'a', title: 'A' }] }),
    'buttons',
  );
  await refused(
    () => client.send(AGENT, { kind: 'list', body: 'Pick one', buttonText: 'Open', rows: [{ id: 'a', title: 'A' }] }),
    'a list',
  );
  await refused(() => client.sendLocationRequest(AGENT, 'Share your location', ATTENDANCE_LINE), 'a location request');
  await refused(() => client.sendReengagementTemplate(AGENT), 'the re-engagement template');
  await refused(() => client.sendStaffEnquiryTemplate(AGENT, ['a', 'b', 'c', 'd']), 'the staff enquiry template');
  await refused(() => client.sendSlaAlertTemplate(AGENT, ['a', 'b', 'c']), 'the SLA alert template');
  await refused(
    () => client.sendStaffAssignmentTemplate(AGENT, { header: 'h', body: ['a', 'b'] }),
    'the staff assignment template',
  );
  assert.deepEqual(graph, [], 'a refused message still reached WhatsApp');
});

await check('every number of the agent is covered, however it is written', async () => {
  for (const to of [AGENT, '+91 98765 43210', AGENT_CONTACT, '+971501234567']) {
    await refused(() => client.sendText(to, 'Hello', RAFI_LINE), `a text to ${to}`);
  }
  assert.deepEqual(graph, []);
});

await check('an inactive agent and a Sourcing Hub client are refused too', async () => {
  await refused(() => client.sendText(INACTIVE_AGENT, 'Hello', RAFI_LINE), 'a text to an inactive agent');
  await refused(() => client.sendText(CLIENT, 'Hello', RAFI_LINE), 'a text to a client');
  assert.deepEqual(graph, []);
});

await check('the job order template is the one thing that reaches an agent', async () => {
  const result = await client.sendAgentJobOrderTemplate(AGENT, ['Imran', 'Welder'], 'https://adiragroups.com/a.jpg');
  assert.equal(result.shadowed, false);
  assert.equal(graph.length, 1);
  assert.equal(graph[0]!.url, `${graphBaseUrl}/${RAFI_LINE}/messages`);
  assert.equal(graph[0]!.body.to, AGENT);
  assert.equal(graph[0]!.body.type, 'template');
  assert.equal(graph[0]!.body.template.name, 'agent_job_order_brief');
});

await check('a new agent is refused as soon as the directory refreshes', async () => {
  const fresh = '919777777777';
  await client.sendText(fresh, 'Hello', RAFI_LINE); // not yet in the Sourcing Hub
  await atsCollection(ATS_COLLECTIONS.sourcingClients).insertOne({ type: 'agent', phone: '97777 77777' });
  await refreshSourcingContactNumbers();
  await refused(() => client.sendText(fresh, 'Hello again', RAFI_LINE), 'a text to a just-added agent');
  assert.equal(graph.length, 1, 'only the send from before the agent was added');
});

console.log('\n\x1b[1mNobody else is cut off\x1b[0m');

await check("the agent's handling staff still gets messages", async () => {
  await client.sendText(HANDLING_STAFF, 'Attendance recorded at 09:42.', ATTENDANCE_LINE);
  await client.sendStaffAssignmentTemplate(HANDLING_STAFF, { header: 'h', body: ['a', 'b'] });
  assert.equal(sentTo(HANDLING_STAFF).length, 2);
});

await check('an employee whose number is also on an agent row still gets messages', async () => {
  await client.sendText(STAFF_ON_AGENT_ROW, 'Attendance recorded at 09:42.', ATTENDANCE_LINE);
  assert.equal(sentTo(STAFF_ON_AGENT_ROW).length, 1);
});

await check('candidates are untouched: messages and read receipts', async () => {
  await client.sendText(CANDIDATE, 'Welcome!');
  await client.send(CANDIDATE, { kind: 'buttons', body: 'Pick one', buttons: [{ id: 'a', title: 'A' }] });
  await client.markAsRead('wamid.SOMETHING');
  assert.equal(sentTo(CANDIDATE).length, 2);
  assert.equal(receipts().length, 1);
});

console.log(`\n${passed} passed\n`);
await app.close();
await closeDb();
await mongo.stop();
process.exit(0);
