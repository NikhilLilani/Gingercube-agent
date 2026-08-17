import Fastify from 'fastify';
import cors from '@fastify/cors';
import { config } from './config.js';
import { pool } from './db/pool.js';
import workspaceRoutes from './routes/workspaces.js';
import chatRoutes from './routes/chat.js';
import changeRoutes from './routes/changes.js';

const app = Fastify({ logger: true });

await app.register(cors, { origin: true });

app.get('/health', async () => {
  const { rows } = await pool.query('SELECT 1 AS ok');
  return { ok: rows[0].ok === 1, model: config.agentModel };
});

await app.register(workspaceRoutes);
await app.register(chatRoutes);
await app.register(changeRoutes);

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, async () => {
    await app.close();
    await pool.end();
    process.exit(0);
  });
}

await app.listen({ port: config.port, host: config.host });
