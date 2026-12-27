import { getEnv } from './env.js';
import { startJobWorker } from './queue.js';
import { closeDb } from './db/index.js';
import { closeRedis } from './redis.js';

getEnv();
const worker = startJobWorker();
console.log('LeadPulse BullMQ background worker running...');

async function shutdown(signal: string) {
  console.log(`\nWorker received ${signal}, closing...`);
  await worker.close();
  await Promise.all([closeRedis(), closeDb()]);
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
