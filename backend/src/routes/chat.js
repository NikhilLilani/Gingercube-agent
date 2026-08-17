import { one, query } from '../db/pool.js';
import { runAgentTurn } from '../services/agent.js';
import { captureDiff, workingTreeStatus } from '../services/git.js';
import { redactSecrets } from '../services/secrets.js';

async function audit(workspaceId, event, detail) {
  await query(
    'INSERT INTO audit_log (workspace_id, event, detail) VALUES ($1, $2, $3)',
    [workspaceId, event, JSON.stringify(detail)],
  );
}

export default async function chatRoutes(app) {
  /**
   * Run one agent turn, streaming progress over SSE.
   *
   * The turn starts from a clean working tree and ends by capturing whatever
   * the agent changed as a `proposed` change row. Nothing is committed here —
   * approval is a separate, explicit call.
   */
  app.post('/workspaces/:id/chat', async (request, reply) => {
    const workspaceId = request.params.id;
    const { prompt } = request.body ?? {};

    if (!prompt) return reply.code(400).send({ error: 'prompt is required' });

    const workspace = await one('SELECT * FROM workspaces WHERE id = $1', [workspaceId]);
    if (!workspace) return reply.code(404).send({ error: 'workspace not found' });

    const status = await workingTreeStatus(workspace.local_path);
    if (!status.clean) {
      return reply.code(409).send({
        error:
          'Working tree is not clean. Commit, stash, or discard the existing ' +
          'changes first so the agent\'s edits stay attributable.',
        files: status.files,
      });
    }

    await query(
      'INSERT INTO chat_messages (workspace_id, role, content) VALUES ($1, $2, $3)',
      [workspaceId, 'user', prompt],
    );

    reply.raw.writeHead(200, {
      'Content-Type': 'text/event-stream',
      'Cache-Control': 'no-cache',
      Connection: 'keep-alive',
    });

    const send = (event, data) => {
      reply.raw.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    };

    const abortController = new AbortController();
    request.raw.on('close', () => abortController.abort());

    let assistantText = '';
    let sessionId = workspace.agent_session_id;

    try {
      for await (const event of runAgentTurn({
        workspacePath: workspace.local_path,
        prompt,
        resumeSessionId: workspace.agent_session_id,
        ignoreRules: workspace.ignore_rules,
        abortController,
      })) {
        if (event.type === 'session') {
          sessionId = event.sessionId;
          continue;
        }

        if (event.type === 'text') {
          assistantText += event.text;
          send('text', { text: event.text });
        } else if (event.type === 'tool_use') {
          send('tool_use', { name: event.name });
        } else if (event.type === 'tool_result') {
          send('tool_result', { isError: event.isError });
        } else if (event.type === 'result') {
          send('result', {
            isError: event.isError,
            costUsd: event.costUsd,
            numTurns: event.numTurns,
          });
        }
      }

      // Persist memory: the session id is what makes the next turn remember
      // this one, per workspace.
      if (sessionId && sessionId !== workspace.agent_session_id) {
        await query(
          'UPDATE workspaces SET agent_session_id = $2, updated_at = now() WHERE id = $1',
          [workspaceId, sessionId],
        );
      }

      if (assistantText) {
        await query(
          'INSERT INTO chat_messages (workspace_id, role, content) VALUES ($1, $2, $3)',
          [workspaceId, 'assistant', assistantText],
        );
      }

      // Capture whatever the agent touched as a reviewable diff.
      const { diff, files, skipped } = await captureDiff(workspace.local_path);
      if (diff.trim()) {
        const { text: safeDiff, findings } = redactSecrets(diff);
        const change = await one(
          `INSERT INTO changes (workspace_id, summary, diff, files)
           VALUES ($1, $2, $3, $4) RETURNING id, files, status, created_at`,
          [workspaceId, prompt.slice(0, 200), safeDiff, JSON.stringify(files)],
        );
        await audit(workspaceId, 'change_proposed', {
          changeId: change.id,
          files,
          skipped,
          redactions: findings.length,
        });
        send('change', { ...change, redactions: findings.length, skipped });
      } else {
        send('change', null);
      }

      send('done', {});
    } catch (error) {
      request.log.error({ err: error }, 'agent turn failed');
      send('error', { message: error.message });
    } finally {
      reply.raw.end();
    }
  });
}
