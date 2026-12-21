import Fastify, { LogController } from 'fastify';
import fastifyStatic from '@fastify/static';
import { config } from './config.ts';
import { SCHEMA_VERSION } from './db.ts';
import { closeAll, db, openKnownUsers, resolveUser, runAs } from './users.ts';
import { registerSync } from './sync.ts';
import { setupPush } from './push.ts';
import { setupModules } from './modules/registry.ts';
import { scheduleReplan, startPlanner } from './planner.ts';

const verbose = ['debug', 'trace'].includes(config.logLevel);
const app = Fastify({
  logger: { level: config.logLevel },
  logController: new LogController({ disableRequestLogging: !verbose }),
});
// Per-request lines are off by default; failures are not.
app.addHook('onError', async (req, _reply, err) => {
  if (!verbose && ((err as { statusCode?: number }).statusCode ?? 500) >= 500) req.log.error({ err, url: req.url }, 'request failed');
});

if (config.token) {
  app.addHook('onRequest', async (req, reply) => {
    if (!req.url.startsWith('/api/')) return;
    if (req.headers.authorization !== `Bearer ${config.token}`) {
      return reply.code(401).send({ error: 'unauthorized' });
    }
  });
}

// Who is calling: the reverse proxy sets a header (see users.ts). Without a users file there is one user.
app.addHook('onRequest', (req, reply, done) => {
  if (!req.url.startsWith('/api/') || req.url.startsWith('/api/health')) return done();
  const r = resolveUser(req.headers);
  if (!r.user) {
    void reply.code(r.status).send({ error: r.error });
    return;
  }
  runAs(r.user, done);
});

app.get('/api/health', async () => ({ ok: true, schemaVersion: SCHEMA_VERSION }));

setupModules(app, db, (moduleId) => scheduleReplan(db, app, false, moduleId));
registerSync(app, db);
setupPush(app, db);

// Open existing users' databases now, so a bad schema fails at startup and their planning/reminders run.
openKnownUsers();
startPlanner(db, app);

await app.register(fastifyStatic, { root: config.publicDir });

const close = () => app.close().then(() => closeAll()).finally(() => process.exit(0));
process.on('SIGTERM', close);
process.on('SIGINT', close);

await app.listen({ port: config.port, host: config.host });
if (config.dev) app.log.warn('dev mode: one default user, no auth header needed');
