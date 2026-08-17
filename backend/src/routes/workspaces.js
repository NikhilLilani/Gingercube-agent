import { stat } from 'node:fs/promises';
import { resolve } from 'node:path';
import { query, one } from '../db/pool.js';
import { isRepo, workingTreeStatus } from '../services/git.js';
import { invalidateDenyMatcher } from '../services/secrets.js';

export default async function workspaceRoutes(app) {
  app.get('/workspaces', async () => {
    return query(
      `SELECT id, name, local_path, ignore_rules, created_at, updated_at
       FROM workspaces ORDER BY created_at DESC`,
    );
  });

  app.post('/workspaces', async (request, reply) => {
    const { name, localPath, ignoreRules = '' } = request.body ?? {};
    if (!name || !localPath) {
      return reply.code(400).send({ error: 'name and localPath are required' });
    }

    const path = resolve(localPath);

    try {
      const info = await stat(path);
      if (!info.isDirectory()) {
        return reply.code(400).send({ error: `${path} is not a directory` });
      }
    } catch {
      return reply.code(400).send({ error: `${path} does not exist` });
    }

    if (!(await isRepo(path))) {
      return reply.code(400).send({
        error:
          `${path} is not a git repository. Every agent change is captured as ` +
          `a git diff, so run \`git init\` there first.`,
      });
    }

    const workspace = await one(
      `INSERT INTO workspaces (name, local_path, ignore_rules)
       VALUES ($1, $2, $3)
       ON CONFLICT (local_path) DO UPDATE SET name = EXCLUDED.name, updated_at = now()
       RETURNING *`,
      [name, path, ignoreRules],
    );

    invalidateDenyMatcher(path);
    return reply.code(201).send(workspace);
  });

  app.get('/workspaces/:id', async (request, reply) => {
    const workspace = await one('SELECT * FROM workspaces WHERE id = $1', [
      request.params.id,
    ]);
    if (!workspace) return reply.code(404).send({ error: 'not found' });

    const git = await workingTreeStatus(workspace.local_path);
    return { ...workspace, git };
  });

  app.patch('/workspaces/:id', async (request, reply) => {
    const { name, ignoreRules } = request.body ?? {};
    const workspace = await one(
      `UPDATE workspaces
       SET name = COALESCE($2, name),
           ignore_rules = COALESCE($3, ignore_rules),
           updated_at = now()
       WHERE id = $1 RETURNING *`,
      [request.params.id, name ?? null, ignoreRules ?? null],
    );
    if (!workspace) return reply.code(404).send({ error: 'not found' });
    invalidateDenyMatcher(workspace.local_path);
    return workspace;
  });

  app.delete('/workspaces/:id', async (request, reply) => {
    await query('DELETE FROM workspaces WHERE id = $1', [request.params.id]);
    return reply.code(204).send();
  });

  app.get('/workspaces/:id/history', async (request, reply) => {
    const workspace = await one('SELECT id FROM workspaces WHERE id = $1', [
      request.params.id,
    ]);
    if (!workspace) return reply.code(404).send({ error: 'not found' });

    const [messages, changes] = await Promise.all([
      query(
        `SELECT id, role, content, created_at FROM chat_messages
         WHERE workspace_id = $1 ORDER BY created_at ASC`,
        [request.params.id],
      ),
      query(
        `SELECT id, summary, files, status, commit_sha, created_at FROM changes
         WHERE workspace_id = $1 ORDER BY created_at DESC`,
        [request.params.id],
      ),
    ]);

    return { messages, changes };
  });
}
