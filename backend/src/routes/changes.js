import { one, query } from '../db/pool.js';
import { commitAll, discardAll, revertCommit } from '../services/git.js';

async function loadChange(changeId) {
  return one(
    `SELECT c.*, w.local_path
     FROM changes c JOIN workspaces w ON w.id = c.workspace_id
     WHERE c.id = $1`,
    [changeId],
  );
}

async function audit(workspaceId, event, detail) {
  await query(
    'INSERT INTO audit_log (workspace_id, event, detail) VALUES ($1, $2, $3)',
    [workspaceId, event, JSON.stringify(detail)],
  );
}

/**
 * A git subject line, not the whole prompt. Takes the first sentence or line of
 * the request and caps it at a conventional 72 characters; the full request
 * goes in the body where it belongs.
 */
export function defaultCommitMessage(summary) {
  const request = (summary || '').trim();
  if (!request) return 'agent: automated change\n\nApproved via Automation Superhero.';

  const firstLine = request.split(/\n|(?<=[.!?])\s/)[0].trim();
  const prefix = 'agent: ';
  const room = 72 - prefix.length;
  const subject =
    firstLine.length > room ? `${firstLine.slice(0, room - 1).trimEnd()}…` : firstLine;

  return `${prefix}${subject}\n\nRequest: ${request}\n\nApproved via Automation Superhero.`;
}

export default async function changeRoutes(app) {
  app.get('/workspaces/:id/changes', async (request) => {
    return query(
      `SELECT id, summary, files, status, commit_sha, created_at
       FROM changes WHERE workspace_id = $1 ORDER BY created_at DESC`,
      [request.params.id],
    );
  });

  app.get('/changes/:changeId', async (request, reply) => {
    const change = await loadChange(request.params.changeId);
    if (!change) return reply.code(404).send({ error: 'not found' });
    return change;
  });

  /** Approve: commit the working tree as-is. */
  app.post('/changes/:changeId/approve', async (request, reply) => {
    const change = await loadChange(request.params.changeId);
    if (!change) return reply.code(404).send({ error: 'not found' });
    if (change.status !== 'proposed') {
      return reply.code(409).send({ error: `change is already ${change.status}` });
    }

    const message = request.body?.message ?? defaultCommitMessage(change.summary);

    const sha = await commitAll(change.local_path, message);

    const updated = await one(
      `UPDATE changes SET status = 'applied', commit_sha = $2, updated_at = now()
       WHERE id = $1 RETURNING id, status, commit_sha`,
      [change.id, sha],
    );
    await audit(change.workspace_id, 'change_applied', { changeId: change.id, sha });
    return updated;
  });

  /** Reject: throw the uncommitted work away. */
  app.post('/changes/:changeId/reject', async (request, reply) => {
    const change = await loadChange(request.params.changeId);
    if (!change) return reply.code(404).send({ error: 'not found' });
    if (change.status !== 'proposed') {
      return reply.code(409).send({ error: `change is already ${change.status}` });
    }

    await discardAll(change.local_path);

    const updated = await one(
      `UPDATE changes SET status = 'rejected', updated_at = now()
       WHERE id = $1 RETURNING id, status`,
      [change.id],
    );
    await audit(change.workspace_id, 'change_rejected', { changeId: change.id });
    return updated;
  });

  /** Rollback an already-applied change, as a new revert commit. */
  app.post('/changes/:changeId/revert', async (request, reply) => {
    const change = await loadChange(request.params.changeId);
    if (!change) return reply.code(404).send({ error: 'not found' });
    if (change.status !== 'applied') {
      return reply.code(409).send({ error: 'only applied changes can be reverted' });
    }

    const revertSha = await revertCommit(change.local_path, change.commit_sha);

    const updated = await one(
      `UPDATE changes SET status = 'reverted', updated_at = now()
       WHERE id = $1 RETURNING id, status`,
      [change.id],
    );
    await audit(change.workspace_id, 'change_reverted', {
      changeId: change.id,
      revertSha,
    });
    return { ...updated, revertSha };
  });
}
