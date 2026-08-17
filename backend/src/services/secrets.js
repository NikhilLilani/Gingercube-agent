import { readFile } from 'node:fs/promises';
import { join, relative, resolve, sep } from 'node:path';
import ignore from 'ignore';

/**
 * Two independent gates:
 *
 *   1. Path gate  — files the agent may not open at all (`isPathBlocked`).
 *   2. Content gate — redaction of secret-looking strings in anything we
 *      extract ourselves for prompts or embeddings (`redactSecrets`).
 *
 * The path gate is the one that protects the agent's own Read/Edit tools,
 * because those read the filesystem directly. The content gate protects
 * everything this backend pulls out of the repo itself (RAG chunks, file
 * previews sent to the UI).
 */

// Always blocked, regardless of .gitignore, on every workspace.
const DEFAULT_DENY = [
  '.env',
  '.env.*',
  '**/.env',
  '**/.env.*',
  '*.pem',
  '*.key',
  '*.p12',
  '*.pfx',
  '*.keystore',
  'id_rsa*',
  'id_ecdsa*',
  'id_ed25519*',
  '**/.ssh/**',
  '**/.aws/**',
  '**/.gnupg/**',
  '**/.npmrc',
  '**/.netrc',
  '**/.pypirc',
  '**/credentials',
  '**/credentials.json',
  '**/service-account*.json',
  '**/secrets.*',
  '**/*.secret',
  '**/*secrets.y?(a)ml',
  '**/.git/config',
];

const matcherCache = new Map();

async function readIfPresent(path) {
  try {
    return await readFile(path, 'utf8');
  } catch {
    return '';
  }
}

/**
 * Build the deny matcher for a workspace: built-in denylist + the repo's
 * .gitignore + the workspace's own .agentignore.
 */
export async function buildDenyMatcher(workspaceRoot, extraRules = '') {
  const cached = matcherCache.get(workspaceRoot);
  if (cached && cached.extraRules === extraRules) return cached.matcher;

  const gitignore = await readIfPresent(join(workspaceRoot, '.gitignore'));
  const agentignore = await readIfPresent(join(workspaceRoot, '.agentignore'));

  const matcher = ignore().add([
    ...DEFAULT_DENY,
    ...gitignore.split('\n'),
    ...agentignore.split('\n'),
    ...extraRules.split('\n'),
  ]);

  matcherCache.set(workspaceRoot, { matcher, extraRules });
  return matcher;
}

export function invalidateDenyMatcher(workspaceRoot) {
  matcherCache.delete(workspaceRoot);
}

/**
 * True when `targetPath` escapes the workspace or matches a deny rule.
 * Escaping the workspace root is always blocked — that is the sandbox boundary,
 * not a convenience check.
 */
export async function isPathBlocked(workspaceRoot, targetPath, extraRules = '') {
  const root = resolve(workspaceRoot);
  const target = resolve(root, targetPath);

  const rel = relative(root, target);
  if (rel === '' ) return false;
  if (rel.startsWith('..') || rel.startsWith(sep) || resolve(rel) === rel) {
    return true; // outside the workspace
  }

  const matcher = await buildDenyMatcher(root, extraRules);
  return matcher.ignores(rel.split(sep).join('/'));
}

// --- content gate --------------------------------------------------------

const SECRET_PATTERNS = [
  // provider-specific, high confidence
  { name: 'anthropic-key', re: /\bsk-ant-[A-Za-z0-9_-]{20,}/g },
  { name: 'openai-key', re: /\bsk-(?:proj-)?[A-Za-z0-9]{32,}/g },
  { name: 'aws-access-key-id', re: /\b(?:A3T[A-Z0-9]|AKIA|ASIA|ABIA|ACCA)[A-Z0-9]{16}\b/g },
  { name: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9]{36,}/g },
  { name: 'slack-token', re: /\bxox[abposr]-[A-Za-z0-9-]{10,}/g },
  { name: 'google-api-key', re: /\bAIza[A-Za-z0-9_-]{35}\b/g },
  { name: 'stripe-key', re: /\b[rs]k_(?:live|test)_[A-Za-z0-9]{20,}/g },
  { name: 'jwt', re: /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g },
  { name: 'private-key-block', re: /-----BEGIN[A-Z ]*PRIVATE KEY-----[\s\S]*?-----END[A-Z ]*PRIVATE KEY-----/g },
  { name: 'connection-string', re: /\b[a-z][a-z0-9+.-]*:\/\/[^\s:@/]+:[^\s:@/]+@[^\s/]+/gi },
  // generic assignment, e.g. API_TOKEN = "..."
  {
    name: 'assigned-secret',
    re: /\b([A-Za-z0-9_]*(?:SECRET|TOKEN|PASSWORD|PASSWD|APIKEY|API_KEY|PRIVATE_KEY|ACCESS_KEY)[A-Za-z0-9_]*)\s*[:=]\s*["'`]([^"'`\n]{8,})["'`]/gi,
  },
];

/** Shannon entropy in bits per character. */
export function shannonEntropy(value) {
  if (!value) return 0;
  const counts = new Map();
  for (const ch of value) counts.set(ch, (counts.get(ch) ?? 0) + 1);
  let entropy = 0;
  for (const count of counts.values()) {
    const p = count / value.length;
    entropy -= p * Math.log2(p);
  }
  return entropy;
}

const HIGH_ENTROPY_CANDIDATE = /\b[A-Za-z0-9+/=_-]{28,}\b/g;
const ENTROPY_THRESHOLD = 4.0;

function mask(value) {
  const head = value.slice(0, 4);
  return `${head}${'█'.repeat(Math.min(12, Math.max(4, value.length - 4)))}`;
}

/**
 * Redact secret-looking strings. Returns the redacted text plus a list of what
 * was hit, so the caller can log/surface that a redaction happened.
 */
export function redactSecrets(text) {
  if (!text) return { text: '', findings: [] };

  const findings = [];
  let out = text;

  for (const { name, re } of SECRET_PATTERNS) {
    out = out.replace(re, (match, ...groups) => {
      // For the assigned-secret pattern, only the value is secret.
      if (name === 'assigned-secret') {
        const [key, value] = groups;
        findings.push({ type: name, key });
        return match.replace(value, mask(value));
      }
      findings.push({ type: name });
      return mask(match);
    });
  }

  // Entropy sweep for anything the named patterns missed.
  out = out.replace(HIGH_ENTROPY_CANDIDATE, (match) => {
    if (match.includes('█')) return match;
    if (shannonEntropy(match) < ENTROPY_THRESHOLD) return match;
    findings.push({ type: 'high-entropy' });
    return mask(match);
  });

  return { text: out, findings };
}
