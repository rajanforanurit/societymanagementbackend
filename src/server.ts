import http from 'http';
import { logger } from './common/utils/logger';
import { connectDatabase, disconnectDatabase } from './config/database';
import { env } from './config/env';
import { createApp } from './app';
import { startScheduler } from './jobs/scheduler';
import { syncSystemRoles } from './modules/roles/roles.sync';
import { callService } from './modules/calls/call.service';
import { cloudflareConfigured, iceServers } from './modules/calls/ice.service';
import { publicPushStatus } from './modules/notifications/push.service';
import { prepareDomesticHelpIndexes } from './modules/domestic-help/domestic.indexes';
import { initSocket } from './realtime/socket';

async function main() {
  await connectDatabase();
  await prepareDomesticHelpIndexes();
  await syncSystemRoles().catch((e) => logger.error('role_sync_failed', { error: String(e) }));
  const app = createApp();
  const server = http.createServer(app);
  initSocket(server);
  const stopScheduler = env.SCHEDULER_ENABLED ? startScheduler() : () => undefined;

  const callSweep = setInterval(() => void callService.sweep().catch(() => undefined), 30000);
  callSweep.unref();

  server.listen(env.PORT, () => {
    logger.info('server_started', { port: env.PORT, docs: `http://localhost:${env.PORT}/api-docs`, openapi: `http://localhost:${env.PORT}/api-docs.json` });
    const push = publicPushStatus();
    if (push.problem) logger.error('push_not_ready', { problem: push.problem });
    else logger.info('push_ready', { fcm: push.fcmEnabled, apns: push.apnsEnabled });
    // Check the Cloudflare TURN key once at start-up so a wrong key shows in the logs and on /health.
    if (cloudflareConfigured()) {
      void iceServers('startup-check').then((ice) =>
        ice.provider === 'cloudflare' ? logger.info('turn_ready', { provider: 'cloudflare' }) : logger.error('turn_not_ready', { provider: 'cloudflare', fallback: ice.provider }),
      );
    }
  });

  const shutdown = async (signal: string) => {
    logger.info('shutdown', { signal });
    stopScheduler();
    server.close(async () => {
      await disconnectDatabase();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 10000).unref();
  };
  process.on('SIGINT', () => void shutdown('SIGINT'));
  process.on('SIGTERM', () => void shutdown('SIGTERM'));
  process.on('unhandledRejection', (reason) => logger.error('unhandled_rejection', { reason: String(reason) }));
}

main().catch((err) => {
  logger.error('startup_failed', { error: err.message });
  process.exit(1);
});
