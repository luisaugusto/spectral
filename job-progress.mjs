import { createHash, randomUUID } from 'node:crypto';

const known = new Map([
  ['xcodebuild', 'Xcode build or test'],
  ['xcrun', 'Xcode tool'],
  ['simctl', 'Simulator command'],
  ['git', 'Git command'],
  ['swift', 'Swift command'],
  ['swiftc', 'Swift compilation'],
  ['python', 'Python check'],
  ['python3', 'Python check'],
  ['sh', 'Shell command'],
  ['bash', 'Shell command'],
  ['zsh', 'Shell command'],
  ['node', 'Node command'],
  ['make', 'Make command'],
]);
const labels = new Set([...known.values(), 'Remote command']);
export function commandLabel(argv) {
  const exe = String(argv?.[0] ?? '')
    .split('/')
    .pop();
  if (
    ['sh', 'bash', 'zsh'].includes(exe) &&
    argv?.[1] === '-c' &&
    typeof argv[2] === 'string' &&
    /(?:^|[;&|\n])\s*(?:[\w./-]+\/)?xcodebuild(?=\s|$)/m.test(argv[2])
  )
    return 'Xcode build or test';
  return known.get(exe) || 'Remote command';
}

// Persist a small vocabulary of diagnostic categories rather than arbitrary
// remote output or arguments (which may contain credentials or private data).
const assertionNames = [
  'XCTAssertFalse',
  'XCTAssertTrue',
  'XCTAssertEqual',
  'XCTAssertNotEqual',
  'XCTAssertNil',
  'XCTAssertNotNil',
  'XCTAssertThrowsError',
  'XCTAssertNoThrow',
  'XCTAssertGreaterThan',
  'XCTAssertLessThan',
  'XCTAssertGreaterThanOrEqual',
  'XCTAssertLessThanOrEqual',
  'XCTFail',
];
const errorCategories = [
  ...assertionNames.map((name) => [new RegExp('\\b' + name + ' failed\\b'), name + ' failed']),
  [/XCTAssert(?:\w+)? failed|AssertionError|assertion failed/i, 'Assertion failed'],
  [/\*\* TEST FAILED \*\*|test suite .* failed/i, 'Test suite failed'],
  [/\*\* BUILD FAILED \*\*|compilation failed|compiler error/i, 'Build or compilation failed'],
  [/permission denied|authentication failed|unauthorized|forbidden/i, 'Permission or authentication failure'],
  [/no space left on device/i, 'Insufficient disk space'],
  [/connection reset|connection refused|could not resolve host|network is unreachable/i, 'Network failure'],
  [/timed out|timeout exceeded/i, 'Command timed out'],
  [/not found|no such file or directory/i, 'Command or file not found'],
  [/merge conflict|CONFLICT \(/i, 'Merge conflict'],
];
const safeCategories = new Set(errorCategories.map(([, label]) => label));
function diagnosticCategory(stdout, stderr, status) {
  if (status === 'timed_out') return 'Command timed out';
  const tail = stderr.slice(-12000) + '\n' + stdout.slice(-12000);
  return errorCategories.find(([pattern]) => pattern.test(tail))?.[1];
}

// Raw output, command arguments and provider IDs never enter snapshots.
export function createCommandTracker(
  send,
  { now = () => new Date().toISOString(), makeId = randomUUID } = {},
) {
  const byRemote = new Map();
  function started(argv) {
    const command = { id: makeId(), label: commandLabel(argv), at: now() };
    send({ kind: 'commandStarted', ...command });
    return command;
  }
  function received(d, command) {
    const key = d.job_id ?? d.job?.id ?? d.id,
      previous = key ? byRemote.get(key) : null;
    command ??= previous?.command;
    if (!command) return;
    const stdout = String(d.stdout ?? d.job?.stdout ?? ''),
      stderr = String(d.stderr ?? d.job?.stderr ?? '');
    const hash =
      stdout || stderr ? createHash('sha256').update(stdout).update('\0').update(stderr).digest('hex') : null;
    const status = d.state ?? d.job?.state,
      exitCode = d.exit_code ?? d.job?.exit_code;
    const done =
      Number.isInteger(exitCode) ||
      ['completed', 'failed', 'canceled', 'cancelled', 'timed_out'].includes(status);
    const newOutput = hash !== null && hash !== previous?.hash;
    const completedNow = done && !previous?.done;
    if (newOutput || completedNow)
      send({
        kind: 'commandObserved',
        id: command.id,
        label: command.label,
        at: now(),
        hasOutput: newOutput,
        done: completedNow,
        exitCode: Number.isInteger(exitCode) ? exitCode : undefined,
        ...(completedNow &&
        ((Number.isInteger(exitCode) && exitCode !== 0) || status === 'failed' || status === 'timed_out')
          ? { failed: true, errorCategory: diagnosticCategory(stdout, stderr, status) }
          : {}),
      });
    if (key) {
      byRemote.set(key, { command, hash: hash ?? previous?.hash, done: done || previous?.done === true });
      if (byRemote.size > 256) byRemote.delete(byRemote.keys().next().value);
    }
  }
  function failed(command, error) {
    send({
      kind: 'commandObserved',
      id: command.id,
      label: command.label,
      at: now(),
      hasOutput: false,
      done: true,
      failed: true,
      errorCategory: diagnosticCategory('', String(error?.message || ''), 'failed'),
    });
  }
  return { started, received, failed };
}

export function updateJobProgress(progress, event) {
  if (
    !event ||
    typeof event.at !== 'string' ||
    !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(event.at)
  )
    return false;
  if (event.kind === 'patchSaved') {
    progress.patchSavedAt = event.at;
    return true;
  }
  if (typeof event.id !== 'string' || !/^[-a-f0-9]{36}$/i.test(event.id)) return false;
  if (event.kind === 'commandStarted' && labels.has(event.label)) {
    progress.command = { id: event.id, label: event.label, startedAt: event.at, state: 'running' };
    return true;
  }
  if (event.kind !== 'commandObserved') return false;
  let changed = false;
  if (event.hasOutput === true && (!progress.lastOutputAt || event.at > progress.lastOutputAt)) {
    progress.lastOutputAt = event.at;
    changed = true;
  }
  if (event.done === true) {
    const current = progress.command?.id === event.id;
    const label = current ? progress.command.label : labels.has(event.label) ? event.label : null;
    const failed = event.failed === true || (Number.isInteger(event.exitCode) && event.exitCode !== 0);
    // Older commands may finish after a newer command starts. Preserve
    // their safe failure metadata without altering the latest command.
    if (failed && label && (!progress.lastFailure || event.at >= progress.lastFailure.at)) {
      const exitCode =
        Number.isSafeInteger(event.exitCode) && Math.abs(event.exitCode) <= 255 ? event.exitCode : null;
      progress.lastFailure = {
        label,
        at: event.at,
        exitCode,
        category: safeCategories.has(event.errorCategory)
          ? event.errorCategory
          : 'Command failed (no recognized error category)',
      };
      changed = true;
    }
    if (current && progress.command.state === 'running') {
      progress.command.state = failed ? 'failed' : event.exitCode === 0 ? 'succeeded' : 'ended';
      progress.command.finishedAt = event.at;
      changed = true;
    }
  }
  return changed;
}
