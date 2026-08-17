import 'dotenv/config';

export const config = {
  port: Number(process.env.PORT ?? 8787),
  host: process.env.HOST ?? '127.0.0.1',
  databaseUrl:
    process.env.DATABASE_URL ?? 'postgres://localhost:5432/automation_superhero',
  agentModel: process.env.AGENT_MODEL ?? 'claude-opus-5',
  agentPermissionMode: process.env.AGENT_PERMISSION_MODE ?? 'acceptEdits',
};
