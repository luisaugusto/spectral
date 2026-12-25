import { createHash } from 'node:crypto';
const sha = (v) => typeof v === 'string' && /^[a-f0-9]{40}$/.test(v);
const digest = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const invalid = (s) => /[\x00-\x1f\x7f]/.test(s) || s.length > 500;
const testCommand =
  /^(?:xcodebuild|swift|pytest|python(?:3)?|node|npm|pnpm|yarn|cargo|go|dotnet|gradle|\.\/gradlew|mvn)$/;
const forbiddenFlag =
  /^(?:-skip-testing|--skip(?:[-=]|$)|--ignore(?:[-=]|$)|--passWithNoTests|--update(?:-?Snapshot|-?snapshots)|--no-test|--test-only|-u$)/i;
const escape = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
function identity(testId, output = false) {
  const parts = testId.replace(/\(\)$/, '').split(/::|[#/]/);
  const variants = [parts];
  // XCTest often omits the target and prints "-[Class method]".
  if (output && parts.length === 3 && testId.split('/').length === 3) variants.push(parts.slice(1));
  const separator = output ? '(?:[.#/ ]|::)' : '(?:[.#/]|::)';
  const pattern = variants.map((v) => v.map(escape).join(separator)).join('|');
  return new RegExp('(?:^|[^\\p{L}\\p{N}_./#])(?:' + pattern + ')(?:\\(\\))?(?![\\p{L}\\p{N}_./#]|::)', 'u');
}
export function validateMeasureArgv(argv, testId) {
  if (
    !Array.isArray(argv) ||
    argv.length < 2 ||
    argv.length > 40 ||
    argv.some((v) => typeof v !== 'string' || !v || invalid(v) || forbiddenFlag.test(v)) ||
    !testCommand.test(argv[0])
  )
    throw Error('Use a supported focused test runner, not a shell command or a skip/update option.');
  const [tool, ...args] = argv;
  const selector = identity(testId);
  if (!testId || !args.some((arg) => selector.test(arg)))
    throw Error('The measured command must name the selected test exactly.');
  if (tool === 'xcodebuild') {
    if (
      !args.includes('test') ||
      args.includes('test-without-building') ||
      !args.includes('-only-testing:' + testId.replace(/\(\)$/, ''))
    )
      throw Error('Use the Xcode test action that rebuilds source and a specific -only-testing selector.');
  } else if (tool === 'swift' && !args.includes('test')) throw Error('Use a focused Swift test command.');
  else if (tool === 'node' && !args.some((a) => a === '--test' || a.startsWith('--test-name-pattern')))
    throw Error('Use a Node test command.');
  else if (tool.startsWith('python') && !(args[0] === '-m' && ['pytest', 'unittest'].includes(args[1])))
    throw Error('Use python -m pytest or unittest.');
  else if (['npm', 'pnpm', 'yarn', 'cargo', 'go', 'dotnet'].includes(tool) && !args.includes('test'))
    throw Error('Use the repository’s focused test command.');
  return digest(argv);
}
export function selectedPass(output, testId) {
  const selected = identity(testId, true);
  const all = String(output || '')
    .split(/\r?\n/)
    .filter((line) => selected.test(line));
  if (all.some((line) => /(?:\bnot (?:ok|passed)\b|\bfailed\b|\bskip(?:ped)?\b|\bxfail\b)/i.test(line)))
    return null;
  const rows = all.filter((line) => /(?:\bpassed\b|\bpass\b|\bok\b|✓|✔)/i.test(line));
  if (!rows.length) return null;
  // Prefer the selected case's reported duration; fall back to elapsed targeted
  // command time for verbose runners that do not expose per-case timing.
  const times = rows
    .map((line) => /\((\d+(?:\.\d+)?)\s*(ms|s|seconds?)\)/i.exec(line))
    .filter(Boolean)
    .map((m) => Number(m[1]) * (m[2].toLowerCase() === 'ms' ? 0.001 : 1))
    .filter((n) => Number.isFinite(n) && n > 0);
  return { caseSeconds: times.length === 1 ? times[0] : null };
}
const treeScript = `set -euo pipefail
git diff --no-ext-diff --no-textconv --quiet
untracked=$(git ls-files --others --exclude-standard)
if printf '%s\\n' "$untracked" | grep -vE '^(\\.spectral/|$)' | grep -q .; then exit 4; fi
git rev-parse HEAD
git rev-parse 'HEAD^{tree}'
git write-tree`;
export async function captureTree(run) {
  const result = await run(['/bin/bash', '-c', treeScript]);
  const rows = String(result.stdout || '')
    .trim()
    .split(/\s+/);
  if (result.exit_code !== 0 || rows.length !== 3 || rows.some((v) => !sha(v)))
    throw Error('The measured checkout must have no unstaged or untracked source changes.');
  return { head: rows[0], baseTree: rows[1], tree: rows[2] };
}
const keyOf = (d) => d.job_id ?? d.job?.id ?? d.id;
const exitOf = (d) => d.exit_code ?? d.job?.exit_code;
const stateOf = (d) => d.state ?? d.job?.state;
/** Lives exclusively inside the trusted local MCP bridge. The remote agent can
 * request a measurement, but cannot author these IPC proofs. No raw test
 * arguments, output, or provider job identifiers leave this collector. */
export function createHealthMeasurer({
  testId,
  head,
  run,
  execute,
  wait,
  send,
  now = () => performance.now(),
}) {
  const used = new Set(),
    pending = new Map();
  let baseline = null;
  const checkTree = async (phase) => {
    const tree = await captureTree(run);
    if (tree.head !== head || (phase === 'baseline') !== (tree.tree === tree.baseTree))
      throw Error(
        phase === 'baseline'
          ? 'Measure the unchanged pinned source before editing.'
          : 'Stage a real candidate patch without moving HEAD before measuring.',
      );
    return tree;
  };
  async function observe(d, forced) {
    const key = keyOf(d),
      record = forced ?? pending.get(key);
    if (!record || record.done) return;
    const exit = exitOf(d),
      terminal =
        Number.isInteger(exit) || ['failed', 'canceled', 'cancelled', 'timed_out'].includes(stateOf(d));
    if (!terminal) return;
    record.done = true;
    pending.delete(key);
    const finished = forced ? now() : await record.finished;
    const elapsed = (finished - record.started) / 1000;
    if (exit !== 0)
      throw Error('The measured focused test command failed. No passing measurement was recorded.');
    const found = selectedPass(
      String(d.stdout ?? d.job?.stdout ?? '') + '\n' + String(d.stderr ?? d.job?.stderr ?? ''),
      testId,
    );
    if (!Number.isFinite(finished)) throw Error('Could not verify focused command completion time.');
    if (!found || (record.requiresCase && found.caseSeconds === null))
      throw Error(
        'The measured command did not show the selected test passing. Use verbose output; do not retry the paid benchmark automatically.',
      );
    const tree = await checkTree(record.phase);
    if (tree.tree !== record.tree.tree || tree.baseTree !== record.tree.baseTree)
      throw Error('Source or staged tree changed during the measured command.');
    const proof = {
      phase: record.phase,
      testId,
      head,
      tree: tree.tree,
      baseTree: tree.baseTree,
      commandDigest: record.commandDigest,
      wallSeconds: elapsed,
      caseSeconds: found.caseSeconds,
      passed: true,
    };
    if (record.phase === 'baseline') baseline = proof;
    send(proof);
  }
  async function start(phase, argv, timeout) {
    if (!['baseline', 'candidate'].includes(phase) || used.has(phase))
      throw Error('Only one measured baseline and one measured candidate are allowed.');
    const commandDigest = validateMeasureArgv(argv, testId);
    if (phase === 'candidate' && (!baseline || baseline.commandDigest !== commandDigest))
      throw Error('Measure the passing baseline first, then use the identical focused test command.');
    if (!Number.isSafeInteger(timeout) || timeout < 1 || timeout > 900)
      throw Error('Focused measurement timeout must be between 1 and 900 seconds.');
    used.add(phase);
    let tree;
    try {
      tree = await checkTree(phase);
    } catch (e) {
      used.delete(phase);
      throw e;
    }
    const record = {
      phase,
      tree,
      commandDigest,
      started: now(),
      done: false,
      requiresCase: argv[0] === 'xcodebuild',
    };
    const d = await execute(argv, timeout),
      key = keyOf(d);
    if (typeof key === 'string' && !Number.isInteger(exitOf(d))) {
      // Start the provider wait immediately. Agent polling only retrieves results.
      if (wait)
        record.finished = wait(d).then(
          (result) => (exitOf(result) === 0 ? now() : null),
          () => null,
        );
      pending.set(key, record);
    }
    if (!Number.isInteger(exitOf(d)) && !key) throw Error('NoMac did not identify the measurement command.');
    await observe(d, record);
    return d;
  }
  return { start, observe };
}
export function verifyMeasurement(proofs, { testId, head, baseTree, candidateTree }) {
  if (!Array.isArray(proofs) || proofs.length !== 2)
    throw Error(
      'A passing baseline and a passing candidate measurement are required. Nothing was published.',
    );
  const one = proofs.find((p) => p.phase === 'baseline'),
    two = proofs.find((p) => p.phase === 'candidate');
  if (
    !one ||
    !two ||
    [one, two].some(
      (p) =>
        p.testId !== testId ||
        p.head !== head ||
        p.baseTree !== baseTree ||
        p.passed !== true ||
        !Number.isFinite(p.wallSeconds) ||
        p.wallSeconds <= 0 ||
        !/^[a-f0-9]{64}$/.test(p.commandDigest),
    ) ||
    one.tree !== baseTree ||
    two.tree !== candidateTree ||
    candidateTree === baseTree ||
    one.commandDigest !== two.commandDigest
  )
    throw Error(
      'The measured test commands or source trees did not match the proposed patch. Nothing was published.',
    );
  const perCase = [one, two].every((p) => Number.isFinite(p.caseSeconds) && p.caseSeconds > 0);
  const beforeSeconds = perCase ? one.caseSeconds : one.wallSeconds,
    afterSeconds = perCase ? two.caseSeconds : two.wallSeconds;
  const savedPct = (100 * (beforeSeconds - afterSeconds)) / beforeSeconds;
  if (savedPct < 5 || beforeSeconds - afterSeconds < (perCase ? 0.01 : 0.1))
    throw Error('The matched sample did not show a meaningful speedup. Nothing was published.');
  return {
    testId,
    metric: perCase ? 'reported selected-case duration' : 'focused-command elapsed time (host observed)',
    beforeSeconds,
    afterSeconds,
    savedPct,
    baselineTree: baseTree,
    candidateTree,
    commandDigest: one.commandDigest,
  };
}
// Catch obvious skipped/focused-only test additions; semantic assertion
// equivalence requires the worker's scoped validation and normal PR review.
export function rejectObviousWeakening(diff) {
  const additions = String(diff)
    .split('\n')
    .filter((line) => line.startsWith('+') && !line.startsWith('+++'))
    .map((line) => line.slice(1));
  if (
    additions.some((line) =>
      /\b(?:XCTSkip(?:If|Unless)?\s*\(|(?:test|it|describe)\s*\.\s*(?:skip|only)\b|[xf](?:it|describe)\s*\(|pytest\.mark\.(?:skip|xfail)\b|t\.Skip(?:Now|f)?\s*\(|@Ignore\b|@unittest\.skip\b|XCTAssertTrue\s*\(\s*true\s*\))/.test(
        line,
      ),
    )
  )
    throw Error('The patch adds an obvious test skip, focus, or vacuous assertion. Nothing was published.');
}
