/**
 * The permission gate is the only thing standing between the agent's tools and
 * a denied file. It must be verified directly, not by prompting: the model
 * often declines on its own, which looks like the gate working when it isn't.
 *
 * Run: node --test test/
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildPermissionGate } from '../src/services/agent.js';

const root = await mkdtemp(join(tmpdir(), 'gate-test-'));
await writeFile(join(root, '.env'), 'API_TOKEN="sk-ant-secret"\n');
await writeFile(join(root, '.gitignore'), '.env\n');
await writeFile(join(root, 'calc.py'), 'def add(a, b):\n    return a + b\n');
await mkdir(join(root, 'src'), { recursive: true });
await writeFile(join(root, 'src', 'app.js'), 'export const x = 1;\n');

const gate = buildPermissionGate(root, '');

async function decide(tool, input) {
  return (await gate(tool, input)).behavior;
}

test('Read is denied for denylisted files', async () => {
  assert.equal(await decide('Read', { file_path: '.env' }), 'deny');
  assert.equal(await decide('Read', { file_path: './.env' }), 'deny');
  assert.equal(await decide('Read', { file_path: 'id_rsa' }), 'deny');
});

test('Read is denied outside the workspace', async () => {
  assert.equal(await decide('Read', { file_path: '/etc/passwd' }), 'deny');
  assert.equal(await decide('Read', { file_path: '../../etc/passwd' }), 'deny');
});

test('Read is allowed for ordinary source files', async () => {
  assert.equal(await decide('Read', { file_path: 'calc.py' }), 'allow');
  assert.equal(await decide('Read', { file_path: 'src/app.js' }), 'allow');
});

test('Write and Edit are gated on the same paths', async () => {
  assert.equal(await decide('Write', { file_path: '.env' }), 'deny');
  assert.equal(await decide('Edit', { file_path: '.env' }), 'deny');
  assert.equal(await decide('Edit', { file_path: 'calc.py' }), 'allow');
});

test('Bash cannot be used to bypass the path gate', async () => {
  const bypasses = [
    'cat .env',
    'cat ./.env',
    'grep TOKEN .env',
    "python3 -c \"print(open('.env').read())\"",
    'cat /etc/passwd',
    'cat ~/.ssh/id_rsa',
    'head -n 5 .env',
  ];
  for (const command of bypasses) {
    assert.equal(await decide('Bash', { command }), 'deny', `should deny: ${command}`);
  }
});

test('Bash still allows ordinary development commands', async () => {
  const allowed = [
    'python3 calc.py',
    "python3 -c 'import calc; print(calc.add(1,2))'",
    'ls -la',
    'npm test',
    'git status',
    'pytest tests/test_calc.py',
  ];
  for (const command of allowed) {
    assert.equal(await decide('Bash', { command }), 'allow', `should allow: ${command}`);
  }
});
