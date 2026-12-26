/**
 * A throwaway MongoDB for tests that never outlives the test.
 *
 * `mongo.stop()` on a test's last line only runs when the test gets that far.
 * A failed assertion, an invalid environment or Ctrl+C skips it, and each skip
 * leaves a data folder of about 200 MB in the system temp directory. This
 * removes the folder on every exit the process can observe. A hard kill
 * (Task Manager, `taskkill /F`) cannot be caught.
 *
 * Not for `dev:local` or `inspect`: those keep their data on purpose.
 */
import fs from 'node:fs';
import path from 'node:path';
import { MongoMemoryServer } from 'mongodb-memory-server';

export async function createTestMongo(): Promise<MongoMemoryServer> {
  const server = await MongoMemoryServer.create();
  const info = server.instanceInfo;
  const dir = info?.tmpDir;
  const mongod = info?.instance.mongodProcess;

  process.once('exit', () => {
    // Only ever a folder the library made for itself.
    if (!dir || !path.basename(dir).startsWith('mongo-mem-') || !fs.existsSync(dir)) return;
    mongod?.kill('SIGKILL');
    // Exit handlers are synchronous, and Windows holds the files for a moment
    // after mongod dies, so retry briefly instead of awaiting.
    const pause = new Int32Array(new SharedArrayBuffer(4));
    for (let attempt = 0; attempt < 50; attempt++) {
      try {
        fs.rmSync(dir, { recursive: true, force: true });
        return;
      } catch {
        Atomics.wait(pause, 0, 0, 100);
      }
    }
    console.warn(`could not remove the test database folder ${dir}`);
  });

  // A signal ends the process without an 'exit' event unless it is handled.
  process.once('SIGINT', () => process.exit(130));
  process.once('SIGTERM', () => process.exit(143));

  return server;
}
