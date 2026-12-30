import { getEnv } from './env.js';
import { createApp } from './app.js';
import { attachInboxWebSocket } from './inbox/ws-hub.js';
import { initWorkflowEventListener } from './workflows/runner.js';
import { initMobilePushListener } from './mobile/push.js';
import { closeDb } from './db/index.js';
import { closeRedis } from './redis.js';
import { closeQueue } from './queue.js';

const env = getEnv();
const app = createApp();

const server = app.listen(env.PORT, env.HOST, () => {
  console.log(`LeadPulse Node/TypeScript server running at http://${env.HOST}:${env.PORT}/`);
});
attachInboxWebSocket(server);
initWorkflowEventListener();
initMobilePushListener();

async function shutdown(signal: string) {
  console.log(`\nReceived ${signal}, shutting down cleanly...`);
  server.close(async () => {
    await Promise.all([closeQueue(), closeRedis(), closeDb()]);
    process.exit(0);
  });
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
