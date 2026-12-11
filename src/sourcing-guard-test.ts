/** Sourcing Hub inbound suppression against an isolated MongoDB. */
import assert from 'node:assert/strict';
import { MongoMemoryServer } from 'mongodb-memory-server';

const mongo = await MongoMemoryServer.create();
process.env.NODE_ENV = 'test';
process.env.MONGODB_URI = mongo.getUri();
process.env.MONGODB_DB = 'sourcing_guard_bot';
process.env.RESUME_ATS_DB = 'sourcing_guard_ats';
process.env.REDIS_URL = '';

const { connectDb, closeDb } = await import('./db/client.js');
const { atsCollection, ATS_COLLECTIONS } = await import('./ats/client.js');
const {
  isOwnSourcingNumber,
  isSourcingWhatsAppNumber,
  ownSourcingNumbersFrom,
  refreshSourcingContactNumbers,
  sourcingNumbersFrom,
} = await import('./ats/sourcingGuard.js');

await connectDb();
const sourcing = atsCollection(ATS_COLLECTIONS.sourcingClients);

await sourcing.insertMany([
  {
    type: 'agent',
    phone: '+91 98765 43210',
    handlingStaff: { id: 'staff-1', name: 'Zara', phone: '+91 90000 11111' },
  },
  {
    type: 'client',
    mobileNumbers: ['98765 43211', '+971 50 123 4567'],
  },
  {
    type: 'associate',
    contactPersons: [
      { name: 'Primary', number: '+91-98765-43212' },
      { name: 'Secondary', value: '98765 43213' },
    ],
  },
  {
    type: 'future sourcing type',
    whatsapp: { primary: '+91 98765 43214', alternate: '+91 98765 43215' },
  },
]);

const extracted = sourcingNumbersFrom({
  contacts: [{ number: '+91 90000 00001' }, { value: '90000 00002' }],
  registrationNumber: '123456789012',
});
assert.ok(extracted.includes('919000000001'));
assert.ok(extracted.includes('919000000002'));
assert.ok(!extracted.includes('123456789012'), 'a company registration number is not a phone');

const loaded = await refreshSourcingContactNumbers();
assert.ok(loaded >= 7, 'every stored contact number was loaded');

for (const waId of [
  '919876543210',
  '919876543211',
  '971501234567',
  '919876543212',
  '919876543213',
  '919876543214',
  '919876543215',
]) {
  assert.equal(await isSourcingWhatsAppNumber(waId), true, waId);
}
assert.equal(await isSourcingWhatsAppNumber('919000000099'), false);

// The numbers a Sourcing Hub row holds for itself and its contacts, which the
// bot sends nothing but the job order template. Not the staff filed on it.
const own = ownSourcingNumbersFrom({
  type: 'agent',
  phone: '+91 98765 43210',
  whatsapp: { primary: '+91 98765 43214' },
  contacts: [{ name: 'Imran', phone: '+971 50 123 4567' }, { number: '90000 00002' }],
  handlingStaff: { id: 'staff-1', name: 'Zara', phone: '+91 90000 11111' },
  createdBy: { name: 'Admin', mobile: '+91 90000 33333' },
});
for (const number of ['919876543210', '919876543214', '971501234567', '919000000002']) {
  assert.ok(own.includes(number), `${number} is the row's own`);
}
assert.ok(!own.includes('919000011111'), "the agent's handling staff is not the agent");
assert.ok(!own.includes('919000033333'), 'whoever created the row is not the agent');

for (const waId of ['919876543210', '919876543211', '971501234567', '919876543212', '919876543214']) {
  assert.equal(await isOwnSourcingNumber(waId), true, waId);
}
assert.equal(await isSourcingWhatsAppNumber('919000011111'), true, 'the wide guard still reads every field');
assert.equal(await isOwnSourcingNumber('919000011111'), false, 'the handling staff can still be messaged');
assert.equal(await isOwnSourcingNumber('919000000099'), false);

await closeDb();
await mongo.stop();

console.log('\n\x1b[32mSourcing contact guard checks passed\x1b[0m\n');
