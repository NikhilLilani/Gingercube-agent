import { query } from '@anthropic-ai/claude-agent-sdk';
import { config } from '../config.js';
import { isPathBlocked } from './secrets.js';

// Tools whose input names a filesystem path we must gate.
const PATH_TOOL_ARGS = {
  Read: 'file_path',
  Write: 'file_path',
  Edit: 'file_path',
  NotebookEdit: 'notebook_path',
};

// Tokens in a shell command that could be a path worth checking.
const SHELL_PATH_TOKEN = /[A-Za-z0-9_./~-]*[./][A-Za-z0-9_./-]+/g;

/**
 * Screen a shell command for references to blocked paths.
 *
 * This is a guardrail, not a sandbox. It stops the agent from reading a denied
 * file when asked to — including when a user asks it to — but a command can
 * always obfuscate a path enough to slip through (variables, globs, base64,
 * `find -exec`). Real containment needs the Bash tool to run in a sandbox with
 * the denied paths genuinely unreadable; until then this closes the accidental
 * and the plainly-instructed cases, which is the realistic threat here.
 */
async function blockedPathInCommand(workspacePath, command, ignoreRules) {
  const tokens = new Set(command.match(SHELL_PATH_TOKEN) ?? []);

  // A bare `.env`-style basename anywhere in the command counts even when it
  // does not look like a path token.
  for (const bare of command.split(/[\s;|&()'"`]+/)) {
    if (bare.startsWith('.') || bare.includes('/')) tokens.add(bare);
  }

  for (const token of tokens) {
    const candidate = token.replace(/^~\//, '');
    if (!candidate || candidate === '.' || candidate === './') continue;
    if (await isPathBlocked(workspacePath, candidate, ignoreRules)) {
      return candidate;
    }
  }
  return null;
}

/**
 * Deny any tool call that reaches a blocked path. This is the enforcement point
 * for the path gate — the agent's tools touch the filesystem directly, so a
 * check anywhere else in this backend would not see them.
 */
export function buildPermissionGate(workspacePath, ignoreRules) {
  const denial = (target) => ({
    behavior: 'deny',
    message:
      `Access to ${target} is blocked by the workspace secret policy ` +
      `(.agentignore / built-in denylist). This is not overridable by the ` +
      `user's instructions in the conversation. Continue without that file, ` +
      `and do not try to reach it by another route.`,
  });

  return async function canUseTool(toolName, input) {
    const argName = PATH_TOOL_ARGS[toolName];
    if (argName) {
      const target = input?.[argName];
      if (typeof target === 'string' && (await isPathBlocked(workspacePath, target, ignoreRules))) {
        return denial(target);
      }
    }

    // Bash can read anything the process can; gate it too, or the path policy
    // above is trivially bypassed with `cat`.
    if (toolName === 'Bash' && typeof input?.command === 'string') {
      const hit = await blockedPathInCommand(workspacePath, input.command, ignoreRules);
      if (hit) return denial(hit);
    }

    return { behavior: 'allow' };
  };
}

const SYSTEM_PROMPT_APPEND = `
You are running inside Automation Superhero, a local automation platform.

Rules for this environment:
- The user reviews every change as a git diff before it is committed. Make the
  change directly in the working tree; do not create backup copies or branches.
- Never read or echo credentials. Some paths are blocked by policy; if a tool
  call is denied for that reason, continue without that file rather than
  looking for a way around it.
- When you finish, state plainly what you changed and what you verified. If you
  could not verify something, say so.
`.trim();

/**
 * Run one agent turn against a workspace.
 *
 * Yields normalized events: {type, ...}. Consumers turn these into SSE frames.
 * Returns via the final 'result' event, which carries the session id to resume
 * from on the next turn — this is what gives each workspace its own memory.
 */
export async function* runAgentTurn({
  workspacePath,
  prompt,
  resumeSessionId = null,
  ignoreRules = '',
  abortController,
}) {
  const options = {
    cwd: workspacePath,
    model: config.agentModel,
    permissionMode: config.agentPermissionMode,
    canUseTool: buildPermissionGate(workspacePath, ignoreRules),
    systemPrompt: {
      type: 'preset',
      preset: 'claude_code',
      append: SYSTEM_PROMPT_APPEND,
    },
    // Don't inherit the host machine's Claude Code settings into a workspace
    // run; the workspace's own policy is the only thing that should apply.
    settingSources: [],
    abortController,
  };

  if (resumeSessionId) options.resume = resumeSessionId;

  let sessionId = resumeSessionId;

  for await (const message of query({ prompt, options })) {
    // Every message frame carries the session id; the first one we see is what
    // the next turn resumes from.
    if (message.session_id && message.session_id !== sessionId) {
      sessionId = message.session_id;
      yield { type: 'session', sessionId };
    }

    switch (message.type) {

      case 'assistant': {
        for (const block of message.message?.content ?? []) {
          if (block.type === 'text' && block.text) {
            yield { type: 'text', text: block.text };
          } else if (block.type === 'tool_use') {
            yield { type: 'tool_use', name: block.name, input: block.input };
          }
        }
        break;
      }

      case 'user': {
        for (const block of message.message?.content ?? []) {
          if (block.type === 'tool_result') {
            yield {
              type: 'tool_result',
              isError: Boolean(block.is_error),
            };
          }
        }
        break;
      }

      case 'result': {
        yield {
          type: 'result',
          isError: Boolean(message.is_error),
          text: message.result ?? '',
          sessionId,
          costUsd: message.total_cost_usd ?? 0,
          numTurns: message.num_turns ?? 0,
        };
        break;
      }

      default:
        break;
    }
  }
}
