import { simpleGit } from 'simple-git';

/**
 * Build artifacts an agent's own verification run tends to leave behind
 * (running the tests it just wrote, compiling, installing). Without this they
 * land in the proposed diff and get committed on approval — noise at best, and
 * in the case of build output, wrong.
 *
 * Repos that already gitignore these never hit this list; it exists so a repo
 * with imperfect hygiene doesn't get polluted by the agent.
 */
const ARTIFACT_GLOBS = [
  '__pycache__',
  '*.pyc',
  '*.pyo',
  '.pytest_cache',
  '.ruff_cache',
  '.mypy_cache',
  'node_modules',
  '.DS_Store',
  '*.class',
  '*.o',
  'coverage',
  '.coverage',
  '.nyc_output',
];

/** git pathspecs that exclude the artifact globs at any depth. */
const EXCLUDE_PATHSPEC = ARTIFACT_GLOBS.flatMap((glob) => [
  `:(exclude)${glob}`,
  `:(exclude)**/${glob}`,
  `:(exclude)**/${glob}/**`,
]);

export function isArtifactPath(filePath) {
  const segments = filePath.split('/');
  return segments.some((segment) =>
    ARTIFACT_GLOBS.some((glob) =>
      glob.startsWith('*')
        ? segment.endsWith(glob.slice(1))
        : segment === glob,
    ),
  );
}

export function gitFor(workspacePath) {
  return simpleGit({ baseDir: workspacePath });
}

export async function isRepo(workspacePath) {
  try {
    return await gitFor(workspacePath).checkIsRepo();
  } catch {
    return false;
  }
}

/**
 * Working tree state before an agent run. A run starts from a clean tree so
 * that everything the agent touches is unambiguously attributable to it.
 */
export async function workingTreeStatus(workspacePath) {
  const status = await gitFor(workspacePath).status();
  // Build artifacts don't count as dirt — otherwise a single test run leaves
  // droppings that block every subsequent turn.
  const files = status.files.map((f) => f.path).filter((p) => !isArtifactPath(p));
  return {
    clean: files.length === 0,
    files,
    branch: status.current,
  };
}

/**
 * Diff of everything the agent changed, including new files but excluding
 * build artifacts. Returns `skipped` so the caller can surface what was left
 * out rather than silently dropping it.
 */
export async function captureDiff(workspacePath) {
  const git = gitFor(workspacePath);

  // Stage intent-to-add so untracked files show up in the diff without
  // actually committing anything.
  const status = await git.status();
  const skipped = [];
  for (const file of status.not_added) {
    if (isArtifactPath(file)) {
      skipped.push(file);
      continue;
    }
    await git.raw(['add', '--intent-to-add', '--', file]);
  }

  const diff = await git.diff(['--', '.', ...EXCLUDE_PATHSPEC]);
  const changed = await git.status();
  const files = [
    ...new Set([
      ...changed.modified,
      ...changed.created,
      ...changed.not_added,
      ...changed.deleted,
    ]),
  ].filter((file) => !isArtifactPath(file));

  return { diff, files, skipped };
}

export async function commitAll(workspacePath, message) {
  const git = gitFor(workspacePath);
  // Same exclusions as the diff the user reviewed — approving commits exactly
  // what was shown, nothing more.
  await git.add(['--', '.', ...EXCLUDE_PATHSPEC]);
  const result = await git.commit(message);
  return result.commit;
}

/** Throw away every uncommitted change — the reject path. */
export async function discardAll(workspacePath) {
  const git = gitFor(workspacePath);
  await git.raw(['reset']);
  await git.raw(['checkout', '--', '.']);
  await git.raw(['clean', '-fd']);
}

/** Undo an already-applied commit, keeping history (the rollback path). */
export async function revertCommit(workspacePath, sha) {
  const git = gitFor(workspacePath);
  await git.raw(['revert', '--no-edit', sha]);
  const log = await git.log({ maxCount: 1 });
  return log.latest?.hash ?? null;
}
