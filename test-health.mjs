// Read-only GitHub Actions test report ingestion and local, deterministic analytics.
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { createHash, randomUUID } from 'node:crypto';
import { inflateRawSync } from 'node:zlib';
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import path from 'node:path';

const exec = promisify(execFile);
const MAX_ZIP = 30 * 1024 * 1024,
  MAX_FILE = 16 * 1024 * 1024,
  MAX_UNPACK = 64 * 1024 * 1024;
const MAX_ENTRIES = 2000,
  MAX_TESTS = 50000,
  MAX_ARTIFACTS = 20,
  MAX_RUNS = 1000,
  MAX_REPO_CASES = 500000;
const validRepo = (repo) => typeof repo === 'string' && /^[\w][\w.-]*\/[\w][\w.-]*$/.test(repo);
const positiveId = (n) => Number.isSafeInteger(Number(n)) && Number(n) > 0;
function requireRepo(repo) {
  if (!validRepo(repo)) throw Error('Choose a valid GitHub repository.');
  return repo.toLowerCase();
}
function requireId(n, label) {
  if (!positiveId(n)) throw Error('Invalid ' + label);
  return Number(n);
}
const finite = (n) => (typeof n === 'number' && Number.isFinite(n) && n >= 0 ? n : null);
const timestamp = (value) => (Number.isFinite(Date.parse(value)) ? new Date(value).toISOString() : null);
const elapsed = (start, end) => {
  const diff = (Date.parse(end) - Date.parse(start)) / 1000;
  return finite(diff);
};
const clean = (x, n = 300) =>
  typeof x === 'string'
    ? x
        .replace(/[\u0000-\u001f\u007f]/g, ' ')
        .trim()
        .slice(0, n)
    : null;
const asText = (bytes) => new TextDecoder('utf-8', { fatal: true }).decode(bytes);
const pct = (n, d) => (d > 0 && n >= 0 && n <= d ? (100 * n) / d : null);
function checkedJSON(bytes) {
  return JSON.parse(asText(bytes));
}
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');

// ZIP is never extracted to disk. The central directory is bounded and the
// local filename/header, CRC, output length and aggregate limits are checked.
const crcTable = Uint32Array.from({ length: 256 }, (_, i) => {
  let c = i;
  for (let j = 0; j < 8; j++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(bytes) {
  let c = 0xffffffff;
  for (const b of bytes) c = crcTable[(c ^ b) & 255] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function range(b, offset, length) {
  if (
    !Number.isSafeInteger(offset) ||
    !Number.isSafeInteger(length) ||
    offset < 0 ||
    length < 0 ||
    offset + length > b.length
  )
    throw Error('Truncated ZIP entry');
}
function safeZipName(name) {
  if (
    !name ||
    name.length > 1024 ||
    name.startsWith('/') ||
    name.includes('\\') ||
    name.includes('\0') ||
    /^[a-z]:/i.test(name) ||
    name.split('/').some((p) => p === '..' || p === '.') ||
    /[\x00-\x1f\x7f]/.test(name)
  )
    throw Error('Unsafe ZIP entry path');
  return name;
}
export function readReportZip(bytes) {
  const b = Buffer.from(bytes);
  if (b.length > MAX_ZIP || b.length < 22) throw Error('ZIP archive exceeds report limits or is truncated');
  let e = -1;
  for (let i = b.length - 22; i >= Math.max(0, b.length - 65557); i--)
    if (b.readUInt32LE(i) === 0x06054b50 && i + 22 + b.readUInt16LE(i + 20) === b.length) {
      e = i;
      break;
    }
  if (e < 0) throw Error('ZIP end directory not found');
  const count = b.readUInt16LE(e + 10),
    size = b.readUInt32LE(e + 12),
    offset = b.readUInt32LE(e + 16);
  if (
    b.readUInt16LE(e + 4) ||
    b.readUInt16LE(e + 6) ||
    b.readUInt16LE(e + 8) !== count ||
    count > MAX_ENTRIES ||
    offset + size !== e
  )
    throw Error('Unsupported ZIP directory (multi-disk, ZIP64 or oversize)');
  let at = offset,
    unpacked = 0;
  const entries = new Map();
  for (let i = 0; i < count; i++) {
    range(b, at, 46);
    if (b.readUInt32LE(at) !== 0x02014b50) throw Error('Invalid ZIP central header');
    const flags = b.readUInt16LE(at + 8),
      method = b.readUInt16LE(at + 10),
      crc = b.readUInt32LE(at + 16),
      compressed = b.readUInt32LE(at + 20),
      length = b.readUInt32LE(at + 24);
    const n = b.readUInt16LE(at + 28),
      extra = b.readUInt16LE(at + 30),
      comment = b.readUInt16LE(at + 32),
      disk = b.readUInt16LE(at + 34),
      attrs = b.readUInt32LE(at + 38),
      local = b.readUInt32LE(at + 42);
    range(b, at + 46, n + extra + comment);
    const name = safeZipName(asText(b.subarray(at + 46, at + 46 + n)));
    if (
      entries.has(name) ||
      disk ||
      flags & 1 ||
      ![0, 8].includes(method) ||
      ((attrs >>> 16) & 0xf000) === 0xa000 ||
      length > MAX_FILE ||
      (unpacked += length) > MAX_UNPACK
    )
      throw Error('Unsupported, duplicate or oversized ZIP entry');
    range(b, local, 30);
    if (
      b.readUInt32LE(local) !== 0x04034b50 ||
      b.readUInt16LE(local + 6) !== flags ||
      b.readUInt16LE(local + 8) !== method
    )
      throw Error('ZIP local header mismatch');
    const ln = b.readUInt16LE(local + 26),
      le = b.readUInt16LE(local + 28),
      start = local + 30 + ln + le;
    range(b, local + 30, ln + le);
    range(b, start, compressed);
    if (start + compressed > offset || asText(b.subarray(local + 30, local + 30 + ln)) !== name)
      throw Error('Invalid ZIP local entry');
    entries.set(name, { method, crc, length, compressed, start });
    at += 46 + n + extra + comment;
  }
  if (at !== e) throw Error('Invalid ZIP central directory length');
  // Overlapping local payloads can amplify work or misrepresent one artifact.
  const ranges = [...entries.values()].sort((a, b) => a.start - b.start);
  for (let i = 1; i < ranges.length; i++)
    if (ranges[i - 1].start + ranges[i - 1].compressed > ranges[i].start)
      throw Error('Overlapping ZIP payloads');
  return {
    names: [...entries.keys()],
    read(name) {
      const item = entries.get(name);
      if (!item) throw Error('Missing ZIP report ' + name);
      const packed = b.subarray(item.start, item.start + item.compressed);
      const data =
        item.method === 0 ? packed : inflateRawSync(packed, { maxOutputLength: Math.max(1, item.length) });
      if (data.length !== item.length || crc32(data) !== item.crc)
        throw Error('ZIP report checksum or length mismatch');
      return data;
    },
  };
}
const baseName = (name) => name.split('/').at(-1).toLowerCase();
const words = (name) =>
  String(name || '')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
const excludedReport = (name) =>
  /(?:test[ -]?flight|diagnostic|simulator-preview|screenshot|\.ipa|\.xcarchive)/i.test(name);
const declaredTestReport = (name) =>
  !excludedReport(name) &&
  /\b(?:junit|xctest|xcresult|coverage|test(?:s|ing)? (?:report|reports|result|results|output))\b/.test(
    words(name),
  );
const reportLike = (name) =>
  !excludedReport(name) &&
  /\b(?:test|tests|testing|junit|xctest|xcresult|coverage|report|reports|result|results)\b/.test(words(name));
const excludedTestName = (name) =>
  /\b(?:testflight|test flight|upload|publish|artifact|archive|signing|deploy|release|install|prepare|setup|set up|assert workflow|coverage gate|required check|runner health)\b/.test(
    words(name),
  );
const checkName = (name) =>
  !excludedTestName(name) &&
  /\b(?:fast|quick|lint|format|checks?|quality|static analysis|codeql|semgrep|swiftlint|typecheck|type check|compile|build|preflight|smoke check)\b/.test(
    words(name),
  );
const fastCheckName = (name) =>
  /\b(?:fast|quick|lint|format|static analysis|codeql|semgrep|swiftlint|typecheck|type check|preflight|smoke check)\b/.test(
    words(name),
  );
const testName = (name) =>
  !excludedTestName(name) &&
  /\b(?:test|tests|testing|testsuite|xctest|junit|pytest|e2e|end to end|test suite|full .{0,20}suite)\b/.test(
    words(name),
  );
const didExecute = (x) => {
  const conclusion = String(x?.conclusion || '').toLowerCase();
  if (['skipped', 'neutral', 'stale'].includes(conclusion)) return false;
  // Started and completed timestamps are evidence; a canceled step must
  // actually have occupied measurable time, not merely been marked canceled.
  const started = x?.startedAt || x?.started_at,
    ended = x?.completedAt || x?.completed_at;
  const span = elapsed(started, ended);
  return (
    span !== null && (span > 0 || ['success', 'failure', 'timed_out', 'action_required'].includes(conclusion))
  );
};
function executionEvidence(jobs) {
  const suite = [],
    checks = [];
  for (const j of array(jobs)) {
    if (!didExecute(j)) continue;
    const stepRows = Array.isArray(j.steps) ? j.steps : null;
    const actualSteps = stepRows?.filter(didExecute) || [];
    const actualTest = actualSteps.some((step) => testName(step.name) && !fastCheckName(step.name));
    // Explicit fast/check jobs without report evidence remain check-only, even
    // if they run some smoke/regression assertions. A general CI job can have a
    // genuine executed test step. Never use skipped steps as evidence.
    if (
      fastCheckName(j.name) &&
      !(/\b(?:full|complete|integration|unit|ui|end to end|e2e)\b/.test(words(j.name)) && testName(j.name))
    ) {
      if (
        actualTest &&
        /\b(?:full|complete|integration|end to end|e2e)\b/.test(
          words(actualSteps.find((step) => testName(step.name) && !fastCheckName(step.name))?.name),
        )
      ) {
        suite.push(j.name);
        continue;
      }
      checks.push(j.name);
      continue;
    }
    if (actualTest || (!stepRows?.length && testName(j.name))) {
      suite.push(j.name);
      continue;
    }
    if (checkName(j.name) || actualSteps.some((step) => checkName(step.name))) checks.push(j.name);
  }
  return { suite, checks };
}
export function classifyRunLane(run) {
  const reportEvidence =
    (run.tests?.length || run.testCounts?.total || 0) > 0 ||
    (['xcode', 'junit', 'mixed', 'coverage-only'].includes(run.reportKind) &&
      ['available', 'partial'].includes(run.reportStatus));
  if (reportEvidence) return { lane: 'suite', laneReason: 'Test report evidence was imported.' };
  const evidence = executionEvidence(run.jobs);
  if (evidence.suite.length)
    return {
      lane: 'suite',
      laneReason: 'Executed test job: ' + evidence.suite.slice(0, 3).join(', ') + '. Report may be missing.',
    };
  if (array(run.artifacts).some((a) => a.declaredTestReport === true || declaredTestReport(a.name)))
    return {
      lane: 'suite',
      laneReason: 'This exact attempt produced a test-report artifact; report content may be unavailable.',
    };
  if (evidence.checks.length)
    return {
      lane: 'checks',
      laneReason: 'Executed fast or quality checks, without evidence of a separate test suite.',
    };
  return { lane: 'metadata', laneReason: 'No imported test report or executed test-suite job evidence.' };
}
const inLane = (run, lane) => lane === 'all' || classifyRunLane(run).lane === lane;
function presentedRun(run) {
  const classification = classifyRunLane(run);
  return {
    ...run,
    ...classification,
    ...(classification.lane !== 'suite' && !hasReport(run) && run.reportStatus !== 'not-applicable'
      ? {
          historicalReportStatus: run.reportStatus,
          reportStatus: 'not-applicable',
          reportIssue: classification.laneReason,
        }
      : {}),
  };
}
function safeResult(value) {
  return value === 'Passed' || value === 'Failed' || value === 'Skipped' ? value : 'Unknown';
}
function xcodeCases(payload) {
  if (!Array.isArray(payload.testNodes)) throw Error('Missing XCTest hierarchy');
  const tests = [];
  const visit = (nodes, depth) => {
    if (depth > 25 || !Array.isArray(nodes)) throw Error('Invalid XCTest hierarchy');
    for (const n of nodes) {
      if (n.nodeType === 'Test Case') {
        const id = clean(
          n.nodeIdentifierURL?.split('/').slice(-3).join('/').replace(/\(\)$/, '') || n.nodeIdentifier,
          600,
        );
        if (!id || tests.length >= MAX_TESTS)
          throw Error('Missing XCTest case identity or test limit exceeded');
        tests.push({
          id,
          durationSeconds: finite(n.durationInSeconds),
          outcome: safeResult(n.result),
          kind: id.split('/')[0] || 'xctest',
        });
      } else if (n.children) visit(n.children, depth + 1);
    }
  };
  visit(payload.testNodes, 0);
  if (!tests.length) throw Error('No XCTest cases');
  return tests;
}
function parseCoverageMarkdown(text) {
  const m = text.match(
    /^(PASS|FAIL):\s+(\d+)\/(\d+) application lines covered \(([\d.]+)%\); minimum ([\d.]+)%\./m,
  );
  if (!m) return null;
  const covered = Number(m[2]),
    total = Number(m[3]),
    percentage = pct(covered, total);
  if (
    percentage === null ||
    !Number.isSafeInteger(covered) ||
    !Number.isSafeInteger(total) ||
    Math.abs(percentage - Number(m[4])) > 0.02
  )
    return null;
  return { pct: percentage, scope: 'application-full-denominator', covered, total, status: m[1] };
}
function parseXccov(payload) {
  const covered = Number(payload.coveredLines),
    total = Number(payload.executableLines);
  const percentage = pct(covered, total);
  if (percentage === null || !Number.isSafeInteger(covered) || !Number.isSafeInteger(total)) return null;
  return { pct: percentage, scope: 'xccov-report', covered, total, status: null };
}
function parsePhases(text) {
  const phases = [];
  for (const line of text.split(/\r?\n/).filter(Boolean)) {
    const [name, seconds, status, ...rest] = line.split('\t');
    if (
      !name ||
      !/^[\w.-]{1,80}$/.test(name) ||
      rest.length ||
      !/^\d+(?:\.\d+)?$/.test(seconds) ||
      !/^\d+$/.test(status)
    )
      throw Error('Invalid iOS timing row');
    const durationSeconds = finite(Number(seconds)),
      statusCode = Number(status);
    if (durationSeconds === null || !Number.isSafeInteger(statusCode)) throw Error('Invalid phase timing');
    phases.push({ name, durationSeconds, statusCode });
  }
  return phases;
}
function xmlDecode(s) {
  return s.replace(/&([^;\s]+);/g, (_, x) => {
    const standard = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };
    if (Object.hasOwn(standard, x)) return standard[x];
    const n = /^#\d+$/.test(x)
      ? Number(x.slice(1))
      : /^#x[\da-f]+$/i.test(x)
        ? parseInt(x.slice(2), 16)
        : NaN;
    if (!Number.isInteger(n) || n <= 0 || n > 0x10ffff || (n >= 0xd800 && n <= 0xdfff))
      throw Error('Invalid XML entity');
    return String.fromCodePoint(n);
  });
}
function xmlTokens(text, visit) {
  // Small, bounded XML tokenizer. No DTDs, entity definitions or external I/O.
  if (/<!DOCTYPE|<!ENTITY/i.test(text)) throw Error('XML declarations are not allowed');
  let pos = 0,
    count = 0;
  while ((pos = text.indexOf('<', pos)) >= 0) {
    if (++count > MAX_TESTS * 20) throw Error('Too many XML tags');
    let end;
    if (text.startsWith('<!--', pos)) {
      end = text.indexOf('-->', pos + 4);
      if (end < 0) throw Error('Unterminated XML comment');
      pos = end + 3;
      continue;
    }
    if (text.startsWith('<![CDATA[', pos)) {
      end = text.indexOf(']]>', pos + 9);
      if (end < 0) throw Error('Unterminated XML CDATA');
      pos = end + 3;
      continue;
    }
    if (text.startsWith('<?', pos)) {
      end = text.indexOf('?>', pos + 2);
      if (end < 0) throw Error('Unterminated XML instruction');
      pos = end + 2;
      continue;
    }
    let quote = '';
    for (end = pos + 1; end < text.length; end++) {
      const c = text[end];
      if (quote) {
        if (c === quote) quote = '';
      } else if (c === '"' || c === "'") quote = c;
      else if (c === '>') break;
      else if (c === '<') throw Error('Invalid XML tag');
    }
    if (end === text.length || quote) throw Error('Unterminated XML tag');
    const tag = text.slice(pos + 1, end),
      closing = tag.startsWith('/'),
      self = tag.endsWith('/');
    const body = tag.slice(closing ? 1 : 0, self ? -1 : undefined).trim();
    const match = body.match(/^([A-Za-z_][\w:.-]*)([\s\S]*)$/);
    if (!match) throw Error('Invalid XML tag');
    const name = match[1],
      attrs = {};
    let tail = match[2].trim();
    while (tail) {
      const a = tail.match(/^([A-Za-z_][\w:.-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')\s*/);
      if (!a || Object.hasOwn(attrs, a[1])) throw Error('Invalid XML attribute');
      attrs[a[1]] = xmlDecode(a[2] ?? a[3]);
      tail = tail.slice(a[0].length);
    }
    if (closing && (self || Object.keys(attrs).length)) throw Error('Invalid closing XML tag');
    visit({ name, attrs, closing, self });
    pos = end + 1;
  }
}
export function parseJUnit(text) {
  const stack = [],
    tests = [];
  let active = null,
    root = null;
  function close(name) {
    const item = stack.pop();
    if (!item || item.name !== name) throw Error('Mismatched XML tags');
    if (name === 'testcase') {
      if (!active) throw Error('Missing testcase');
      tests.push(active);
      active = null;
    }
  }
  xmlTokens(text, ({ name, attrs, closing, self }) => {
    const tag = name.split(':').at(-1);
    if (closing) {
      close(tag);
      return;
    }
    if (!stack.length) {
      if (root) throw Error('Multiple XML roots');
      root = tag;
      if (!['testsuite', 'testsuites'].includes(tag)) throw Error('Not a JUnit report');
    }
    if (stack.length > 30) throw Error('XML nesting exceeds limits');
    stack.push({ name: tag, attrs });
    if (tag === 'testcase') {
      if (active || tests.length >= MAX_TESTS) throw Error('Invalid JUnit testcase nesting or count');
      const suite = stack
        .slice(0, -1)
        .filter((x) => x.name === 'testsuite')
        .map((x) => clean(x.attrs.name, 200))
        .filter(Boolean)
        .join('/');
      const caseName = clean(attrs.name, 400);
      if (!caseName) throw Error('JUnit testcase has no name');
      const klass = clean(attrs.classname, 400) || suite || 'tests';
      const duration =
        typeof attrs.time === 'string' && attrs.time.trim() !== '' ? finite(Number(attrs.time)) : null;
      active = { id: klass + '/' + caseName, durationSeconds: duration, outcome: 'Passed', kind: klass };
    } else if (active && ['failure', 'error', 'skipped'].includes(tag)) {
      if (tag !== 'skipped' || active.outcome !== 'Failed')
        active.outcome = tag === 'skipped' ? 'Skipped' : 'Failed';
    }
    if (self) close(tag);
  });
  if (stack.length || !root || !tests.length) throw Error('Missing or incomplete JUnit testcases');
  return tests;
}
function parseCobertura(text) {
  let coverage = null;
  xmlTokens(text, ({ name, attrs, closing }) => {
    if (!closing && name === 'coverage' && !coverage) {
      const covered = Number(attrs['lines-covered']),
        total = Number(attrs['lines-valid']);
      const percentage = pct(covered, total);
      if (percentage !== null && Number.isSafeInteger(covered) && Number.isSafeInteger(total))
        coverage = { pct: percentage, scope: 'cobertura-line', covered, total, status: null };
    }
  });
  return coverage;
}
function mergeTestCases(tests) {
  const byId = new Map();
  for (const t of tests) {
    if (byId.size >= MAX_TESTS && !byId.has(t.id)) throw Error('Test case limit exceeded');
    const prior = byId.get(t.id);
    if (!prior) {
      byId.set(t.id, { ...t, executions: t.executions || 1 });
      continue;
    }
    prior.executions += t.executions || 1;
    prior.durationSeconds =
      prior.durationSeconds === null || t.durationSeconds === null
        ? null
        : prior.durationSeconds + t.durationSeconds;
    if (prior.outcome !== 'Failed')
      prior.outcome =
        t.outcome === 'Failed'
          ? 'Failed'
          : prior.outcome === 'Unknown' || t.outcome === 'Unknown'
            ? 'Unknown'
            : prior.outcome === 'Passed' || t.outcome === 'Passed'
              ? 'Passed'
              : 'Skipped';
  }
  return [...byId.values()];
}
export function parseReportArchive(bytes, _meta = {}) {
  const zip = readReportZip(bytes),
    tests = [],
    phases = [],
    warnings = [],
    coverages = [];
  const read = (name) => zip.read(name),
    find = (folder, base) => zip.names.find((name) => name === folder + base);
  const xcode = zip.names.filter(
    (n) => baseName(n) === 'executed-tests.json' && !/(?:selected-candidate|diagnostics)\//i.test(n),
  );
  const reportHashes = new Set();
  let kind = null,
    selectionScope = 'unknown',
    environment = {},
    summaryDurationSeconds = null;
  for (const name of xcode) {
    const folder = name.slice(0, name.lastIndexOf('/') + 1);
    const data = read(name),
      hash = digest(data);
    if (reportHashes.has(hash)) {
      warnings.push('Duplicate test report within artifact');
      continue;
    }
    reportHashes.add(hash);
    const cases = xcodeCases(checkedJSON(data));
    tests.push(...cases);
    kind = 'xcode';
    const companion = (base) => {
      const file = find(folder, base);
      return file ? read(file) : null;
    };
    const summaryBytes = companion('summary.json');
    if (summaryBytes) {
      const summary = checkedJSON(summaryBytes),
        d = summary.devicesAndConfigurations?.[0]?.device || {};
      const columns = ['architecture', 'modelName', 'osBuildNumber', 'osVersion', 'platform'];
      const device = Object.fromEntries(columns.map((key) => [key, clean(d[key])]).filter(([, v]) => v));
      if (summary.devicesAndConfigurations?.length > 1)
        warnings.push('Multiple Xcode device configurations; timings may not be comparable');
      environment = {
        ...device,
        buildOS: clean(summary.environmentDescription),
        configuration: clean(summary.devicesAndConfigurations?.[0]?.testPlanConfiguration?.configurationName),
      };
      if (finite(summary.startTime) !== null && finite(summary.finishTime) !== null)
        summaryDurationSeconds = finite(summary.finishTime - summary.startTime);
      if (Number.isSafeInteger(summary.totalTestCount) && summary.totalTestCount !== cases.length)
        warnings.push('XCTest summary and case count differ');
    }
    const timing = companion('ios-timings.tsv');
    if (timing) phases.push(...parsePhases(asText(timing)));
    const xcodeVersion = companion('xcode-version.txt'),
      runtime = companion('runtime.txt'),
      workers = companion('test-workers.txt');
    if (xcodeVersion) environment.xcode = clean(asText(xcodeVersion));
    if (runtime) environment.runtime = clean(asText(runtime));
    if (workers) environment.workers = clean(asText(workers), 80);
    const observed = companion('selection-observation.json');
    if (observed) {
      const execution = checkedJSON(observed).execution;
      selectionScope =
        execution === 'selected'
          ? 'selected'
          : execution === 'full' || execution === 'full-fallback'
            ? 'full'
            : 'unknown';
    }
    // Without explicit selection metadata the scope is unknown. The verified
    // historical Ledger seed separately records its known full queue lane.
    const gate = companion('coverage.md'),
      raw = companion('coverage.json');
    const coverage = (gate && parseCoverageMarkdown(asText(gate))) || (raw && parseXccov(checkedJSON(raw)));
    if (coverage) coverages.push(coverage);
  }
  // Do not double count a JUnit conversion of the same Xcode report.
  if (!xcode.length) {
    for (const name of zip.names.filter(
      (n) => /\.xml$/i.test(n) && !/(?:coverage|cobertura)/i.test(baseName(n)),
    )) {
      const raw = read(name),
        text = asText(raw);
      if (!/<(?:[\w.-]+:)?testsuites?\b/.test(text)) continue;
      const hash = digest(raw);
      if (reportHashes.has(hash)) {
        warnings.push('Duplicate JUnit report within artifact');
        continue;
      }
      reportHashes.add(hash);
      tests.push(...parseJUnit(text));
      kind = 'junit';
      if (tests.length > MAX_TESTS) throw Error('Test case limit exceeded');
    }
    for (const name of zip.names.filter((n) => /(?:coverage|cobertura)\.xml$/i.test(baseName(n)))) {
      const coverage = parseCobertura(asText(read(name)));
      if (coverage) coverages.push(coverage);
    }
  }
  const merged = mergeTestCases(tests);
  if (!merged.length && !coverages.length) return null;
  if (merged.some((t) => t.executions > 1))
    warnings.push('Repeated testcase IDs retained as multiple executions; excluded from timing baseline');
  if (xcode.length > 1)
    warnings.push('Multiple Xcode reports in one artifact; per-test comparability may be limited');
  const sameCoverage =
    coverages.length &&
    coverages.every(
      (c) =>
        c.scope === coverages[0].scope &&
        c.covered === coverages[0].covered &&
        c.total === coverages[0].total,
    );
  if (coverages.length > 1 && !sameCoverage)
    warnings.push('Multiple different coverage reports; no combined coverage percentage inferred');
  return {
    kind: kind || 'coverage-only',
    tests: merged,
    phases,
    warnings,
    environment,
    selectionScope,
    summaryDurationSeconds,
    coverage: sameCoverage ? coverages[0] : null,
    reportHash: reportHashes.size
      ? digest(
          Buffer.from(
            JSON.stringify({
              tests: [...reportHashes].sort(),
              coverage: coverages,
              environment,
              selectionScope,
            }),
          ),
        )
      : digest(bytes),
  };
}

// Default GitHub client: all access is read-only, authenticated by the user's
// existing gh CLI. Bounded responses; no untrusted shell interpolation.
async function ghRead(args, signal, binary = false) {
  const { stdout } = await exec(
    'gh',
    ['api', '--hostname', 'github.com', '--method', 'GET', '-H', 'X-GitHub-Api-Version: 2022-11-28', ...args],
    {
      encoding: binary ? 'buffer' : 'utf8',
      maxBuffer: binary ? MAX_ZIP : 8 * 1024 * 1024,
      timeout: 60000,
      signal,
    },
  );
  return binary ? stdout : JSON.parse(stdout);
}
export function githubActionsClient(request = ghRead) {
  const endpoint = (repo, suffix) => 'repos/' + requireRepo(repo) + '/' + suffix;
  async function paginate(repo, suffix, field, signal) {
    const all = [];
    for (let page = 1; page <= 10; page++) {
      const result = await request(
        [endpoint(repo, suffix + (suffix.includes('?') ? '&' : '?') + 'per_page=100&page=' + page)],
        signal,
      );
      if (!Array.isArray(result[field])) throw Error('Incomplete GitHub ' + field + ' response');
      all.push(...result[field]);
      if (result[field].length < 100) return all;
    }
    throw Error('GitHub ' + field + ' page limit exceeded');
  }
  return {
    metadata: (repo, { signal } = {}) => request(['repos/' + requireRepo(repo)], signal),
    listRuns: (repo, { page = 1, perPage = 30, since, before, signal } = {}) =>
      request(
        [
          endpoint(
            repo,
            'actions/runs?status=completed&per_page=' +
              perPage +
              '&page=' +
              page +
              (since || before
                ? '&created=' +
                  encodeURIComponent(
                    since && before ? since + '..' + before : since ? '>=' + since : '<' + before,
                  )
                : ''),
          ),
        ],
        signal,
      ),
    getRun: (repo, id, { attempt, signal } = {}) =>
      request(
        [
          endpoint(
            repo,
            'actions/runs/' +
              requireId(id, 'run') +
              (attempt ? '/attempts/' + requireId(attempt, 'attempt') : ''),
          ),
        ],
        signal,
      ),
    listJobs: (repo, id, attempt, { signal } = {}) =>
      paginate(
        repo,
        'actions/runs/' + requireId(id, 'run') + '/attempts/' + requireId(attempt, 'attempt') + '/jobs',
        'jobs',
        signal,
      ),
    listArtifacts: (repo, id, { signal } = {}) =>
      paginate(repo, 'actions/runs/' + requireId(id, 'run') + '/artifacts', 'artifacts', signal),
    downloadArtifact: (repo, id, { signal } = {}) =>
      request([endpoint(repo, 'actions/artifacts/' + requireId(id, 'artifact') + '/zip')], signal, true),
    defaultBranchContains: async (repo, sha, branch, { signal } = {}) => {
      if (!/^[a-f0-9]{40}$/i.test(sha || '') || typeof branch !== 'string' || !branch) return false;
      const result = await request(
        [endpoint(repo, 'compare/' + sha + '...' + encodeURIComponent(branch) + '?per_page=1')],
        signal,
      );
      return (
        result.merge_base_commit?.sha?.toLowerCase() === sha.toLowerCase() &&
        result.behind_by === 0 &&
        ['ahead', 'identical'].includes(result.status)
      );
    },
  };
}

const safeError = (e) =>
  clean(String(e?.message || e), 240)?.replace(
    /(?:https:\/\/[^\s]+\?[^\s]+|(?:gh[pousr]_|github_pat_|nmk_)[A-Za-z0-9_]+)/g,
    '[redacted]',
  ) || 'Read failed';
const array = (x) => (Array.isArray(x) ? x : []);
function branchKind(event, branch, defaultBranch, headRepo, repo) {
  const queue = event === 'merge_group' || /^gh-readonly-queue\//.test(branch || '');
  return {
    branchScope: queue
      ? 'queue'
      : branch === defaultBranch && (!headRepo || headRepo.toLowerCase() === repo?.toLowerCase())
        ? 'main'
        : 'other',
    queueTarget: queue ? branch?.match(/^gh-readonly-queue\/(.+)\/pr-\d+-[a-f0-9]+$/)?.[1] || null : null,
  };
}
function testCounts(tests) {
  const counts = { passed: 0, failed: 0, skipped: 0, unknown: 0, total: tests.length, executions: 0 };
  for (const t of tests) {
    counts[
      t.outcome === 'Passed'
        ? 'passed'
        : t.outcome === 'Failed'
          ? 'failed'
          : t.outcome === 'Skipped'
            ? 'skipped'
            : 'unknown'
    ]++;
    counts.executions += t.executions || 1;
  }
  return counts;
}
const testResult = (counts) =>
  !counts.total
    ? 'Unknown'
    : counts.failed
      ? 'Failed'
      : counts.unknown
        ? 'Unknown'
        : counts.passed
          ? 'Passed'
          : 'Skipped';
const isMacLabel = (label) => label === 'nomac' || /^macos(?:-|$)/i.test(label) || /^mac(?:-|$)/i.test(label);
function jobsMetadata(raw, rates) {
  const seen = new Set(),
    jobs = [];
  for (const j of raw) {
    const id = requireId(j.id, 'job');
    if (seen.has(id)) continue;
    seen.add(id);
    const labels = array(j.labels)
        .map((x) => clean(x, 100)?.toLowerCase())
        .filter(Boolean),
      duration = elapsed(j.started_at, j.completed_at);
    const rateKey = Object.keys(rates).find((k) => labels.includes(k.toLowerCase())),
      rate = rateKey ? finite(rates[rateKey]) : null;
    jobs.push({
      id,
      name: clean(j.name),
      labels,
      startedAt: timestamp(j.started_at),
      completedAt: timestamp(j.completed_at),
      durationSeconds: duration,
      conclusion: clean(j.conclusion),
      status: clean(j.status),
      ...(Array.isArray(j.steps)
        ? {
            steps: j.steps.slice(0, 200).map((step) => ({
              name: clean(step.name),
              status: clean(step.status),
              conclusion: clean(step.conclusion),
              startedAt: timestamp(step.started_at),
              completedAt: timestamp(step.completed_at),
            })),
          }
        : {}),
      estimatedCostUsd: duration === null || rate === null ? null : (duration * rate) / 3600,
      estimatedRateUsdPerHour: rate,
      rateLabel: rateKey || null,
    });
  }
  const durations = jobs.filter((j) => j.durationSeconds !== null);
  const priced = durations.filter((j) => j.estimatedCostUsd !== null);
  const start = durations.map((j) => j.startedAt).sort()[0],
    end = durations
      .map((j) => j.completedAt)
      .sort()
      .at(-1);
  const total = durations.length ? durations.reduce((s, j) => s + j.durationSeconds, 0) / 60 : null;
  const mac = durations.filter((j) => j.labels.some(isMacLabel));
  return {
    jobs,
    jobStart: start || null,
    jobEnd: end || null,
    jobWindowSeconds: elapsed(start, end),
    runnerMinutes: total,
    runnerMinutesBasis: total !== null ? 'measured job duration' : null,
    macRunnerMinutes: durations.length ? mac.reduce((s, j) => s + j.durationSeconds, 0) / 60 : null,
    estimatedCostUsd: priced.length ? priced.reduce((s, j) => s + j.estimatedCostUsd, 0) : null,
    costComplete: jobs.length > 0 && priced.length === jobs.length,
    costBasis: priced.length
      ? 'Estimated sum from measured job durations and configured runner hourly rates; excludes unknown runner rates and billing adjustments.'
      : null,
  };
}
function artifactAttempt(a, run, repoId) {
  const identity = a.workflow_run;
  if (
    identity &&
    ((identity.id != null && Number(identity.id) !== Number(run.id)) ||
      (identity.repository_id != null &&
        repoId != null &&
        Number(identity.repository_id) !== Number(repoId)) ||
      (identity.head_sha && identity.head_sha.toLowerCase() !== run.head_sha.toLowerCase()))
  )
    return false;
  const named = a.name?.match(/(?:^|[-_])attempt[-_](\d+)(?:$|[-_])/i);
  if (named && Number(named[1]) !== Number(run.run_attempt)) return false;
  const created = Date.parse(a.created_at),
    start = Date.parse(run.run_started_at || run.created_at),
    end = Date.parse(run.updated_at);
  // Artifact list is per workflow run, not per attempt. Never attach an
  // unlabeled result outside the requested attempt's verified time window.
  if (Number.isFinite(created) && Number.isFinite(start) && Number.isFinite(end) && end >= start) {
    return created >= start && created <= end;
  }
  return !!named && Number(named[1]) === Number(run.run_attempt) && !Number.isFinite(created);
}
function artifactInfo(a, status) {
  return {
    id: requireId(a.id, 'artifact'),
    name: clean(a.name, 300),
    sizeBytes: finite(a.size_in_bytes),
    createdAt: timestamp(a.created_at),
    expiresAt: timestamp(a.expires_at),
    status,
  };
}
function mergedReports(reports) {
  const tests = [],
    phases = [],
    warnings = [],
    unique = new Set(),
    coverage = [],
    env = [];
  let kind = null,
    selectionScope = 'unknown',
    summaryDurationSeconds = null;
  for (const { report, id } of reports) {
    if (unique.has(report.reportHash)) {
      warnings.push('Duplicate report artifact (identical test content)');
      continue;
    }
    unique.add(report.reportHash);
    tests.push(...report.tests.map((t) => ({ ...t, artifactId: id })));
    phases.push(...report.phases.map((p) => ({ ...p, artifactId: id })));
    warnings.push(...report.warnings);
    if (report.coverage) coverage.push(report.coverage);
    if (report.tests.length) {
      env.push(report.environment);
      kind = kind && kind !== report.kind ? 'mixed' : report.kind;
      selectionScope =
        env.length === 1
          ? report.selectionScope
          : selectionScope === report.selectionScope
            ? selectionScope
            : 'unknown';
      summaryDurationSeconds = env.length === 1 ? report.summaryDurationSeconds : null;
    }
  }
  const all = mergeTestCases(tests);
  if (all.some((t) => t.executions > 1))
    warnings.push(
      'Repeated IDs across reports; retained execution count, not treated as comparable individual times',
    );
  if (env.length > 1 && env.some((e) => JSON.stringify(e) !== JSON.stringify(env[0])))
    warnings.push('Multiple report environments; timing comparability unavailable');
  const same =
    coverage.length &&
    coverage.every(
      (c) =>
        c.scope === coverage[0].scope && c.covered === coverage[0].covered && c.total === coverage[0].total,
    );
  if (coverage.length > 1 && !same)
    warnings.push('Coverage scopes or totals differ; no aggregate coverage inferred');
  return {
    tests: all,
    phases,
    warnings,
    reportKind: kind || (coverage.length ? 'coverage-only' : null),
    coverage: same ? coverage[0] : null,
    environment:
      env.length === 1 || env.every((e) => JSON.stringify(e) === JSON.stringify(env[0]))
        ? env[0] || {}
        : { mixed: true },
    selectionScope,
    summaryDurationSeconds,
  };
}

const DEFAULT_RATES = { nomac: 0.9 }; // Explicit illustrative rate; actual invoice can differ.
const DEFAULT_THRESHOLDS = {
  window: 20,
  minSamples: 5,
  regressionPct: 25,
  regressionSeconds: 3,
  expensivePercentile: 0.95,
  expensiveMinSeconds: 5,
};
const runKey = (repo, id, attempt) => [repo, id, attempt].join('#');
const orderTime = (r) => Date.parse(r.startedAt || r.createdAt || r.completedAt) || 0;
const sortRuns = (a, b) => orderTime(b) - orderTime(a) || b.runId - a.runId || b.attempt - a.attempt;
const eligibleScope = (r, scope) => scope === 'all' || scope === r.branchScope;
const hasReport = (r) => ['available', 'partial'].includes(r.reportStatus);
const success = (r) =>
  r.reportStatus === 'available' &&
  r.testResult === 'Passed' &&
  (r.conclusion === 'success' ||
    (r.source === 'ledger-baseline' &&
      r.conclusion === null &&
      r.jobs?.some((j) => j.conclusion === 'success')));
function envKey(run) {
  // Worker count, toolchain, runner class and test selection all affect timings.
  // Unknown resource class (no labels whatsoever for a generic report) is not
  // comparable. A preserved Xcode baseline carries verified device/toolchain.
  const env = run.environment || {};
  if (env.mixed || !run.workflow || (!env.xcode && !env.runnerLabels?.length)) return null;
  return JSON.stringify([
    run.workflowPath ? ['path', run.workflowPath] : ['name', run.workflow],
    run.event,
    run.reportKind,
    run.coverageScope,
    run.selectionScope,
    env.architecture || null,
    env.modelName || null,
    env.osBuildNumber || null,
    env.runtime || null,
    env.xcode || null,
    env.buildOS || null,
    env.configuration || null,
    env.workers || null,
    env.runnerLabels || [],
  ]);
}
function percentile(values, q) {
  if (!values.length) return null;
  const xs = [...values].sort((a, b) => a - b);
  if (q === 0.5) return (xs[Math.floor((xs.length - 1) / 2)] + xs[Math.ceil((xs.length - 1) / 2)]) / 2;
  return xs[Math.max(0, Math.ceil(q * xs.length) - 1)];
}
function comparisonRuns(run, runs, thresholds) {
  const settings = { ...DEFAULT_THRESHOLDS, ...thresholds },
    key = envKey(run),
    seen = new Set([run.runId]);
  const baseline = [];
  if (key)
    for (const previous of [...runs].sort(sortRuns)) {
      if (
        sortRuns(previous, run) <= 0 ||
        seen.has(previous.runId) ||
        !success(previous) ||
        envKey(previous) !== key
      )
        continue;
      seen.add(previous.runId);
      baseline.push(previous);
      if (baseline.length >= settings.window) break;
    }
  return baseline;
}
export function assessTests(
  run,
  runs,
  thresholds = DEFAULT_THRESHOLDS,
  baseline = comparisonRuns(run, runs, thresholds),
) {
  const settings = { ...DEFAULT_THRESHOLDS, ...thresholds },
    key = envKey(run);
  const measurements = new Map(),
    kindDurations = new Map();
  for (const previous of baseline)
    for (const t of previous.tests || []) {
      if (t.outcome !== 'Passed' || t.executions !== 1 || finite(t.durationSeconds) === null) continue;
      if (!measurements.has(t.id)) measurements.set(t.id, []);
      measurements.get(t.id).push(t.durationSeconds);
    }
  for (const t of run.tests || [])
    if (t.outcome === 'Passed' && t.executions === 1 && finite(t.durationSeconds) !== null) {
      const kind = run.reportKind === 'junit' ? 'junit' : t.kind || run.reportKind;
      if (!kindDurations.has(kind)) kindDurations.set(kind, []);
      kindDurations.get(kind).push(t.durationSeconds);
    }
  return (run.tests || []).map((t) => {
    const times = measurements.get(t.id) || [],
      median = percentile(times, 0.5),
      p95 = percentile(times, 0.95),
      enough = times.length >= settings.minSamples && median !== null;
    const seconds = finite(t.durationSeconds),
      delta = seconds !== null && median !== null ? seconds - median : null,
      deltaPct = delta !== null && median > 0 ? (100 * delta) / median : null;
    const kind = run.reportKind === 'junit' ? 'junit' : t.kind || run.reportKind,
      group = kindDurations.get(kind) || [],
      groupP95 = percentile(group, settings.expensivePercentile),
      comparable = t.outcome === 'Passed' && t.executions === 1 && seconds !== null;
    const regression =
      comparable &&
      enough &&
      delta >= settings.regressionSeconds &&
      deltaPct !== null &&
      deltaPct >= settings.regressionPct &&
      seconds > p95;
    const expensive =
      comparable && group.length >= 5 && seconds >= settings.expensiveMinSeconds && seconds >= groupP95;
    const status = regression || expensive ? 'unhealthy' : comparable && enough ? 'healthy' : 'unknown';
    const actionable =
      status === 'unhealthy' && baseline.length > 0 && !!key && run.reportStatus === 'available';
    const actionReason = actionable
      ? null
      : status !== 'unhealthy'
        ? 'No flagged slow test for this case.'
        : run.reportStatus !== 'available'
          ? 'The report is incomplete or unavailable.'
          : !key
            ? 'Execution environment is not comparable.'
            : `At least one verified prior comparable successful run is required before starting a paid test action (${baseline.length} recorded).`;
    const reason = !comparable
      ? 'Failed/skipped/repeated or unmeasured case; excluded from timing baseline.'
      : regression
        ? `Above historical p95 and +${Math.round(deltaPct)}% / +${delta.toFixed(1)}s versus comparable median.`
        : expensive
          ? `At or above this run's comparable test-group p95 (${groupP95.toFixed(1)}s).`
          : enough
            ? 'Within comparable timing baseline.'
            : `Only ${times.length} comparable successful observations; need ${settings.minSamples}.`;
    return {
      ...t,
      health: {
        status,
        reason,
        baselineMedianSeconds: median,
        baselineP95Seconds: p95,
        baselineSamples: times.length,
        deltaSeconds: delta,
        deltaPct,
        estimatedRecoverableSeconds: regression ? delta : null,
        hypotheticalSeconds: expensive && !regression ? seconds * 0.1 : null,
        hypotheticalPercent: expensive && !regression ? 10 : null,
        actionable,
        actionReason,
        expensive,
        regression,
      },
    };
  });
}
// Group by parser-defined identity rather than a display name. JUnit class
// names may include package separators; parameterized case names may contain /.
export function suiteIdForCase(t, reportKind) {
  if (reportKind === 'junit') return t.kind || 'Unknown suite';
  const segments = String(t.id || '').split('/');
  return segments.length > 1 ? segments.slice(0, -1).join('/') : t.kind || 'Unknown suite';
}
function groupedSuites(run) {
  const suites = new Map();
  for (const t of run.tests || []) {
    const id = suiteIdForCase(t, run.reportKind),
      g = suites.get(id) || [];
    g.push(t);
    suites.set(id, g);
  }
  return suites;
}
const caseSignature = (cases) =>
  JSON.stringify(
    cases
      .map((t) => [t.id, t.outcome, t.executions, finite(t.durationSeconds) !== null])
      .sort((a, b) => a[0].localeCompare(b[0])),
  );
const reliableCases = (cases) =>
  cases.length > 0 &&
  cases.some((t) => t.outcome === 'Passed') &&
  cases.every(
    (t) =>
      t.executions === 1 &&
      (t.outcome === 'Skipped' || (t.outcome === 'Passed' && finite(t.durationSeconds) !== null)),
  );
const caseWork = (cases) => cases.reduce((n, t) => n + (finite(t.durationSeconds) ?? 0), 0);
export function assessSuites(run, runs, thresholds = DEFAULT_THRESHOLDS) {
  const settings = { ...DEFAULT_THRESHOLDS, ...thresholds },
    key = envKey(run),
    suites = groupedSuites(run),
    total = caseWork(run.tests || []),
    past = [],
    seen = new Set([run.runId]);
  if (key)
    for (const prev of [...runs].sort(sortRuns)) {
      if (sortRuns(prev, run) <= 0 || seen.has(prev.runId) || !success(prev) || envKey(prev) !== key)
        continue;
      seen.add(prev.runId);
      past.push({ run: prev, suites: groupedSuites(prev) });
      if (past.length >= settings.window) break;
    }
  const ranked = [...suites].sort((a, b) => caseWork(b[1]) - caseWork(a[1]) || a[0].localeCompare(b[0]));
  return ranked.map(([id, cases], rank) => {
    const measured = cases.filter((t) => finite(t.durationSeconds) !== null).length,
      seconds = measured ? caseWork(cases) : null,
      share = seconds !== null && total > 0 ? (100 * seconds) / total : null,
      signature = caseSignature(cases);
    const comparable = !!key && success(run) && reliableCases(cases);
    const historical = past.filter((p) => p.suites.has(id));
    const matches = comparable
      ? historical.filter(
          (p) =>
            reliableCases(p.suites.get(id)) &&
            caseSignature(p.suites.get(id)) === signature &&
            (run.selectionScope === 'full' ||
              caseSignature(p.run.tests || []) === caseSignature(run.tests || [])),
        )
      : [];
    const times = matches.map((p) => caseWork(p.suites.get(id))),
      median = percentile(times, 0.5),
      p95 = percentile(times, 0.95),
      enough = times.length >= settings.minSamples,
      delta = seconds !== null && median !== null ? seconds - median : null,
      deltaPct = delta !== null && median > 0 ? (100 * delta) / median : null;
    const regression =
      comparable &&
      enough &&
      delta >= settings.regressionSeconds &&
      deltaPct !== null &&
      deltaPct >= settings.regressionPct &&
      seconds > p95;
    // Show the largest measured work contributors, not a percentile of individual cases.
    const expensive =
      seconds !== null && seconds >= settings.expensiveMinSeconds && (rank < 3 || share >= 10);
    const status = regression || expensive ? 'unhealthy' : comparable && enough ? 'healthy' : 'unknown';
    const changedInventory =
      !!historical.length &&
      matches.length === 0 &&
      comparable &&
      historical.some((p) => caseSignature(p.suites.get(id)) !== signature);
    const actionable = status === 'unhealthy' && matches.length > 0 && id.length <= 400;
    const actionReason = actionable
      ? null
      : !comparable
        ? 'Complete successful reports with comparable execution environments and single, measured passing cases are required.'
        : changedInventory
          ? 'Suite inventory or outcomes changed; an exact matching baseline is required.'
          : 'At least one verified prior run with identical suite case inventory and outcomes is required.';
    const reason = regression
      ? `Above historical p95 and +${Math.round(deltaPct)}% / +${delta.toFixed(1)}s versus comparable median.`
      : changedInventory
        ? 'Suite inventory or outcomes changed; growth is not a timing regression.'
        : expensive
          ? 'One of the largest contributors to this run’s measured test work.'
          : enough
            ? 'Within comparable suite timing baseline.'
            : `Only ${times.length} comparable successful suite observations; need ${settings.minSamples}.`;
    return {
      id,
      caseCount: cases.length,
      measuredCount: measured,
      latestSeconds: seconds,
      sharePct: share,
      status,
      reason,
      baselineMedianSeconds: median,
      baselineP95Seconds: p95,
      baselineSamples: times.length,
      deltaSeconds: delta,
      deltaPct,
      estimatedRecoverableSeconds: regression ? delta : null,
      hypotheticalSeconds: expensive && !regression ? seconds * 0.1 : null,
      hypotheticalPercent: expensive && !regression ? 10 : null,
      actionable,
      actionReason,
      expensive,
      regression,
      changedInventory,
      baselineRuns: matches.map((p) => ({ runId: p.run.runId, attempt: p.run.attempt })),
    };
  });
}
function bucketStart(time, period) {
  const d = new Date(time);
  d.setUTCHours(0, 0, 0, 0);
  if (period === 'week') d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
  if (period === 'month') d.setUTCDate(1);
  return d;
}
function shiftBucket(d, period, n) {
  const shifted = new Date(d);
  if (period === 'month') shifted.setUTCMonth(shifted.getUTCMonth() + n);
  else shifted.setUTCDate(shifted.getUTCDate() + n * (period === 'week' ? 7 : 1));
  return shifted;
}
export const testHealthCohortKey = envKey;
function compactRun(run) {
  const { tests, ...small } = presentedRun(run);
  return { ...small, cohortKey: envKey(run) };
}
function healthRunAction(run, tests) {
  const regression = tests.find((t) => t.health.regression && t.health.actionable);
  return {
    actionable: !!regression,
    reason: regression
      ? regression.health.reason
      : 'No actionable case regression; comparatively expensive cases alone do not justify a run-wide investigation.',
  };
}
function coverageOf(rows) {
  let covered = rows.filter((r) => finite(r.coveragePct) !== null);
  if (!covered.length) return null;
  // A failed run may only export raw target coverage. Keep that distinct
  // and prefer the complete application denominator where available.
  const app = covered.filter((r) => r.coverageScope === 'application-full-denominator');
  if (app.length) {
    const full = app.filter((r) => r.selectionScope === 'full');
    covered = full.length ? full : app;
  }
  const key = (r) => [r.coverageScope, r.selectionScope].join('|');
  if (covered.some((r) => key(r) !== key(covered[0]))) return null;
  return covered[0];
}
// Compare adjacent observed calendar buckets within the same execution cohort.
// Mean spend per attempt separates a cost regression from increased run volume.
export function trendAlerts(rows, period) {
  const cohorts = new Map();
  for (const r of rows) {
    if (classifyRunLane(r).lane !== 'suite') continue;
    const key = envKey(r);
    if (!key) continue;
    const g = cohorts.get(key) || [];
    g.push(r);
    cohorts.set(key, g);
  }
  const result = [];
  const specs = [
    {
      key: 'coveragePct',
      label: 'Coverage',
      unit: 'pp',
      direction: -1,
      absolute: 2,
      relative: 0,
      eligible: (r) => success(r) && r.selectionScope === 'full',
    },
    {
      key: 'durationSeconds',
      label: 'Workflow duration',
      unit: 's',
      direction: 1,
      absolute: 120,
      relative: 0.1,
      eligible: success,
    },
    {
      key: 'runnerMinutes',
      label: 'Runner occupancy',
      unit: 'min',
      direction: 1,
      absolute: 2,
      relative: 0.1,
      eligible: (r) => r.reportStatus === 'available',
    },
    {
      key: 'estimatedCostUsd',
      label: 'Estimated cost per attempt',
      unit: 'USD',
      direction: 1,
      absolute: 0.1,
      relative: 0.2,
      eligible: (r) => r.estimatedCostUsd !== null,
    },
  ];
  for (const [cohort, group] of cohorts) {
    const byPeriod = new Map();
    for (const row of group) {
      const time = orderTime(row);
      if (!Number.isFinite(time)) continue;
      const date = bucketStart(time, period).toISOString().slice(0, 10),
        bucket = byPeriod.get(date) || [];
      bucket.push(row);
      byPeriod.set(date, bucket);
    }
    const dates = [...byPeriod.keys()].sort(),
      current = dates.at(-1);
    if (!current) continue;
    const previous = shiftBucket(new Date(current + 'T00:00:00Z'), period, -1)
      .toISOString()
      .slice(0, 10);
    if (!byPeriod.has(previous)) continue;
    for (const m of specs) {
      const latest = byPeriod
          .get(current)
          .filter((r) => m.eligible(r) && finite(r[m.key]) !== null)
          .sort(sortRuns),
        prior = byPeriod.get(previous).filter((r) => m.eligible(r) && finite(r[m.key]) !== null);
      // Two observations per bucket is a conservative floor, not statistical certainty.
      if (latest.length < 2 || prior.length < 2) continue;
      if (m.key === 'estimatedCostUsd' || m.key === 'runnerMinutes') {
        const basis = (r) => (m.key === 'estimatedCostUsd' ? r.costBasis : r.runnerMinutesBasis);
        if (new Set([...latest, ...prior].map(basis)).size !== 1) continue;
      }
      const mean = (list) => list.reduce((sum, r) => sum + r[m.key], 0) / list.length,
        a = mean(latest),
        b = mean(prior),
        delta = (a - b) * m.direction;
      if (delta < m.absolute || (m.relative && (b <= 0 || delta / b < m.relative))) continue;
      const run = latest[0],
        pct = new Intl.NumberFormat('en-US', { maximumFractionDigits: 1 }).format(Math.abs(a - b));
      const message =
        m.label +
        (m.direction === 1 ? ' increased ' : ' fell ') +
        pct +
        ' ' +
        m.unit +
        ' (' +
        prior.length +
        ' → ' +
        latest.length +
        ' comparable runs).';
      result.push({
        id: createHash('sha256')
          .update(JSON.stringify([m.key, cohort, current, previous, a, b]))
          .digest('hex')
          .slice(0, 24),
        metric: m.key,
        message,
        runId: run.runId,
        attempt: run.attempt,
        previousValue: b,
        currentValue: a,
        previousSamples: prior.length,
        currentSamples: latest.length,
        period,
        previousDate: previous,
        currentDate: current,
      });
    }
  }
  return result;
}
export function costBucket(rows) {
  const costs = rows.map((r) => finite(r.estimatedCostUsd)).filter((x) => x !== null),
    sum = costs.length ? costs.reduce((a, b) => a + b, 0) : null;
  return {
    estimatedCostUsd: sum,
    averageEstimatedCostUsd: costs.length ? sum / costs.length : null,
    costKnownCount: costs.length,
    costPartialCount: rows.filter((r) => finite(r.estimatedCostUsd) !== null && r.costComplete !== true)
      .length,
  };
}
function summarize(repo, runs, period, limit, scope, branch, lane, now, thresholds, metadata) {
  const all = runs.map(presentedRun),
    withinBranch = all.filter((r) => eligibleScope(r, scope) && (!branch || r.branch === branch)),
    filtered = withinBranch.filter((r) => inLane(r, lane)).sort(sortRuns);
  const laneCounts = { suite: 0, checks: 0, metadata: 0, all: withinBranch.length };
  for (const r of withinBranch) laneCounts[classifyRunLane(r).lane]++;
  const branchCounts = new Map();
  if (metadata?.defaultBranch)
    branchCounts.set(metadata.defaultBranch, { name: metadata.defaultBranch, count: 0, scope: 'main' });
  for (const r of all) {
    if (!r.branch) continue;
    const entry = branchCounts.get(r.branch) || { name: r.branch, count: 0, scope: r.branchScope };
    if (entry.count && entry.scope !== r.branchScope) entry.scope = 'mixed';
    else if (!entry.count) entry.scope = r.branchScope;
    entry.count++;
    branchCounts.set(r.branch, entry);
  }
  const branches = [...branchCounts.values()].sort((a, b) =>
    a.name === metadata?.defaultBranch
      ? -1
      : b.name === metadata?.defaultBranch
        ? 1
        : b.count - a.count || a.name.localeCompare(b.name),
  );
  const latest = filtered[0] || null,
    latestReport = filtered.find((r) => r.tests?.length);
  const suites = latestReport ? assessSuites(latestReport, all, thresholds) : [];
  const slow = suites.filter((t) => t.status === 'unhealthy');
  const grouped = new Map();
  for (const r of filtered) {
    const day = bucketStart(orderTime(r), period).toISOString().slice(0, 10);
    if (!grouped.has(day)) grouped.set(day, []);
    grouped.get(day).push(r);
  }
  const current = bucketStart(now, period),
    buckets = [];
  for (let i = limit - 1; i >= 0; i--) {
    const date = shiftBucket(current, period, -i).toISOString().slice(0, 10),
      rows = grouped.get(date) || [];
    const durations = rows.map((r) => finite(r.durationSeconds)).filter((x) => x !== null),
      coverage = coverageOf(rows);
    const occupancy = rows.map((r) => finite(r.runnerMinutes)).filter((x) => x !== null),
      macOccupancy = rows.map((r) => finite(r.macRunnerMinutes)).filter((x) => x !== null);
    const occupancyBasis = [
      ...new Set(
        rows
          .filter((r) => finite(r.runnerMinutes) !== null)
          .map((r) => r.runnerMinutesBasis || 'measured job duration'),
      ),
    ];
    buckets.push({
      date,
      workflowCount: rows.length,
      reportCount: rows.filter(hasReport).length,
      passingCount: rows.filter((r) => r.testResult === 'Passed').length,
      coveragePct: coverage?.coveragePct ?? null,
      coverageScope: coverage?.coverageScope ?? null,
      selectionScope: coverage?.selectionScope ?? null,
      durationSeconds: durations.length ? durations.reduce((a, b) => a + b, 0) / durations.length : null,
      p50DurationSeconds: percentile(durations, 0.5),
      p90DurationSeconds: percentile(durations, 0.9),
      runnerMinutes: occupancy.length ? occupancy.reduce((a, b) => a + b, 0) / occupancy.length : null,
      macRunnerMinutes: macOccupancy.length
        ? macOccupancy.reduce((a, b) => a + b, 0) / macOccupancy.length
        : null,
      runnerMinutesKnownCount: occupancy.length,
      runnerMinutesBasis:
        occupancyBasis.length === 1
          ? occupancyBasis[0]
          : occupancyBasis.length > 1
            ? 'mixed measured duration and timestamped log proxy'
            : null,
      ...costBucket(rows),
      slowCount: rows.some((r) => r.tests?.length)
        ? assessSuites(
            rows.find((r) => r.tests?.length),
            all,
            thresholds,
          ).filter((t) => t.status === 'unhealthy').length
        : 0,
    });
  }
  const counts = {
    runs: filtered.length,
    reports: filtered.filter(hasReport).length,
    missing: filtered.filter((r) => r.reportStatus === 'missing').length,
    expired: filtered.filter((r) => r.reportStatus === 'expired').length,
    invalid: filtered.filter((r) => r.reportStatus === 'invalid').length,
    partial: filtered.filter((r) => r.reportStatus === 'partial').length,
    queue: all.filter((r) => r.branchScope === 'queue').length,
    main: all.filter((r) => r.branchScope === 'main').length,
    costKnown: filtered.filter((r) => r.estimatedCostUsd !== null).length,
  };
  const warnings = [];
  if (lane === 'suite' && (laneCounts.checks || laneCounts.metadata))
    warnings.push(
      `Excluded ${laneCounts.checks} check-only and ${laneCounts.metadata} metadata-only runs from suite trends. Choose Checks or All to include them.`,
    );
  if (lane === 'all' && laneCounts.checks + laneCounts.metadata)
    warnings.push(
      'All runs mixes different workflow lanes; averages may hide changes in test-suite duration.',
    );
  if (!filtered.length) warnings.push('No imported runs match this branch and workflow lane.');
  if (counts.queue && scope === 'main')
    warnings.push(
      'Merge queue candidates are excluded from actual default-branch runs; use All or Queue to see them.',
    );
  if (filtered.some((r) => r.estimatedCostUsd === null || !r.costComplete))
    warnings.push('Cost is an estimate for runners with configured rates only. Unknown costs are not zero.');
  if (counts.missing + counts.expired + counts.invalid + counts.partial)
    warnings.push(
      'Some test-related runs have missing, expired, invalid or partial reports; test metrics are incomplete.',
    );
  if (
    filtered.some((r) => r.coverageScope === 'xccov-report') &&
    filtered.some((r) => r.coverageScope === 'application-full-denominator')
  )
    warnings.push(
      'Raw Xcode target coverage is not the application gate; chart prefers the complete application denominator where available.',
    );
  if (filtered.some((r) => r.source === 'ledger-baseline' && !r.startedAt))
    warnings.push(
      'Historical seed dates come from artifact creation; workflow durations and billed minutes require GitHub job metadata.',
    );
  if (latestReport && slow.some((t) => t.baselineSamples < thresholds.minSamples))
    warnings.push(
      'Largest suites can be ranked with limited comparable history; timing regressions require matching cases and outcomes.',
    );
  return {
    repo,
    scope,
    branch: branch || null,
    lane,
    laneCounts,
    period,
    metadata,
    branches,
    thresholds,
    buckets,
    latest: latest ? compactRun(latest) : null,
    slowRun: latestReport ? { runId: latestReport.runId, attempt: latestReport.attempt } : null,
    slowSuites: slow,
    alerts: trendAlerts(filtered, period),
    warnings,
    counts,
  };
}

export function createTestHealthStore(
  dir,
  {
    client = githubActionsClient(),
    now = () => Date.now(),
    runnerRates = DEFAULT_RATES,
    thresholds = DEFAULT_THRESHOLDS,
    artifactNames = [],
  } = {},
) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = path.join(dir, 'test-health.json');
  const state = existsSync(file)
    ? JSON.parse(readFileSync(file, 'utf8'))
    : { version: 1, repositories: {}, runs: {} };
  if (state.version !== 1 || !state.repositories || !state.runs)
    throw Error('Unrecognized test-health storage');
  const rates = { ...runnerRates },
    settings = { ...DEFAULT_THRESHOLDS, ...thresholds };
  const pending = new Map(),
    backfills = new Map();
  function save() {
    const tmp = file + '.' + randomUUID() + '.tmp';
    writeFileSync(tmp, JSON.stringify(state), { mode: 0o600 });
    renameSync(tmp, file);
  }
  function add(run) {
    const key = runKey(run.repo, run.runId, run.attempt);
    const existing = Object.values(state.runs).filter((r) => r.repo === run.repo);
    const count = existing.length,
      caseCount =
        existing.reduce((n, r) => n + (r.tests?.length || 0), 0) -
        (state.runs[key]?.tests?.length || 0) +
        (run.tests?.length || 0);
    if ((!state.runs[key] && count >= MAX_RUNS) || caseCount > MAX_REPO_CASES)
      throw Error('Repository test-health storage limit reached');
    state.runs[key] = run;
    save();
    return run;
  }
  const repoRuns = (repo) => Object.values(state.runs).filter((r) => r.repo === repo);
  async function metadata(repo, signal) {
    const previous = state.repositories[repo];
    if (previous?.checkedAt && now() - Date.parse(previous.checkedAt) < 15 * 60 * 1000) return previous;
    const raw = await client.metadata(repo, { signal });
    if (
      (raw.full_name && raw.full_name.toLowerCase() !== repo) ||
      typeof raw.default_branch !== 'string' ||
      !raw.default_branch
    )
      throw Error('GitHub repository identity or default branch is unavailable');
    const info = {
      repo,
      id: positiveId(raw.id) ? Number(raw.id) : null,
      defaultBranch: raw.default_branch,
      visibility: clean(raw.visibility),
      checkedAt: new Date(now()).toISOString(),
      runnerRates: rates,
    };
    state.repositories[repo] = info;
    save();
    return info;
  }
  async function loadAttempt(repo, id, attempt, signal) {
    const meta = await metadata(repo, signal);
    let raw = await client.getRun(repo, id, { attempt, signal });
    const actualAttempt = requireId(raw.run_attempt, 'run attempt');
    if (
      requireId(raw.id, 'run') !== id ||
      (attempt && actualAttempt !== attempt) ||
      (raw.repository?.full_name && raw.repository.full_name.toLowerCase() !== repo)
    )
      throw Error('GitHub run identity or attempt mismatch');
    if (raw.status !== 'completed') throw Error('Workflow run is not completed');
    if (!/^[a-f0-9]{40}$/i.test(raw.head_sha || '')) throw Error('Missing workflow run head commit');
    const key = runKey(repo, id, actualAttempt),
      existing = state.runs[key];
    if (existing && existing.sha !== raw.head_sha) throw Error('Stored run head differs from GitHub');
    if (
      existing?.reportStatus === 'available' &&
      existing.source !== 'ledger-baseline' &&
      existing.metadataComplete
    )
      return existing;
    const warnings = [];
    let jobs = [];
    try {
      jobs = await client.listJobs(repo, id, actualAttempt, { signal });
    } catch (e) {
      warnings.push('Workflow job timings unavailable: ' + safeError(e));
    }
    const jobData = jobsMetadata(jobs, rates);
    const { branchScope, queueTarget } = branchKind(
      raw.event,
      raw.head_branch,
      meta.defaultBranch,
      raw.head_repository?.full_name,
      repo,
    );
    let contains = existing?.defaultBranchContains || 'unverified',
      ancestryCheckedAt = existing?.ancestryCheckedAt || null;
    if (
      branchScope === 'queue' &&
      queueTarget === meta.defaultBranch &&
      client.defaultBranchContains &&
      contains !== 'verified-ancestor'
    ) {
      ancestryCheckedAt = new Date(now()).toISOString();
      try {
        if (await client.defaultBranchContains(repo, raw.head_sha, meta.defaultBranch, { signal }))
          contains = 'verified-ancestor';
      } catch {
        /* No evidence, not proof of non-merge. */
      }
    }
    const startedAt = timestamp(raw.run_started_at) || jobData.jobStart,
      completedAt = jobData.jobEnd || timestamp(raw.updated_at);
    const timing =
      jobData.jobWindowSeconds !== null ? jobData.jobWindowSeconds : elapsed(startedAt, completedAt);
    const timingBasis =
      jobData.jobWindowSeconds !== null
        ? 'job-window'
        : timing !== null
          ? 'run-timestamps-approximate'
          : null;
    const common = {
      repo,
      runId: id,
      attempt: actualAttempt,
      sha: raw.head_sha,
      branch: clean(raw.head_branch),
      event: clean(raw.event),
      workflow: clean(raw.name) || clean(raw.path) || 'GitHub Actions',
      workflowPath: clean(raw.path),
      url: clean(raw.html_url, 500),
      status: 'completed',
      conclusion: clean(raw.conclusion),
      createdAt: timestamp(raw.created_at),
      startedAt,
      completedAt,
      reportedAt: existing?.reportedAt || null,
      durationSeconds: timing,
      durationBasis: timingBasis,
      branchScope,
      queueTarget,
      defaultBranchContains: contains,
      ancestryCheckedAt,
      defaultBranch: meta.defaultBranch,
      metadataComplete:
        jobData.jobs.length > 0 &&
        jobData.jobs.every((j) => j.conclusion === 'skipped' || (j.startedAt && j.completedAt)),
      source: 'github-actions',
      lastCheckedAt: new Date(now()).toISOString(),
      ...jobData,
    };
    // The preserved seed already carries verified report data. Enrich its exact
    // identity with GitHub metadata, without downloading the same artifact again.
    if (existing?.reportStatus === 'available') {
      const environment = { ...existing.environment };
      if (jobs.length)
        environment.runnerLabels = [
          ...new Set(jobs.flatMap((j) => array(j.labels).map((x) => String(x).toLowerCase()))),
        ].sort();
      const preserved = {};
      // A temporarily unavailable GitHub metadata response cannot erase
      // independently verified historical evidence. Keep the proxy's basis;
      // actual workflow wall remains null if no valid fresh timing exists.
      if (common.runnerMinutes === null && existing.runnerMinutes !== null) {
        preserved.runnerMinutes = existing.runnerMinutes;
        preserved.runnerMinutesBasis = existing.runnerMinutesBasis;
        preserved.macRunnerMinutes = existing.macRunnerMinutes;
      }
      if (common.estimatedCostUsd === null && existing.estimatedCostUsd !== null) {
        preserved.estimatedCostUsd = existing.estimatedCostUsd;
        preserved.costBasis = existing.costBasis;
        preserved.costComplete = existing.costComplete;
      }
      if (!jobs.length && existing.jobs?.length) preserved.jobs = existing.jobs;
      return add({
        ...existing,
        ...common,
        ...preserved,
        source: existing.source,
        environment,
        warnings: [...new Set([...(existing.warnings || []), ...warnings])],
      });
    }
    let rawArtifacts = [];
    try {
      rawArtifacts = await client.listArtifacts(repo, id, { signal });
    } catch (e) {
      warnings.push('Artifact listing unavailable: ' + safeError(e));
    }
    const artifacts = [],
      reports = [],
      seenIds = new Set(),
      seenHashes = new Set();
    let invalid = 0,
      expired = 0,
      matched = 0;
    for (const a of rawArtifacts) {
      if (!positiveId(a.id) || seenIds.has(Number(a.id)) || !artifactAttempt(a, raw, meta.id)) continue;
      if (
        !reportLike(a.name || '') &&
        !artifactNames.includes(a.name) &&
        !(
          !excludedReport(a.name || '') &&
          /(?:^|[-_])(?:ios|android|swift|xcode|simulator|ui|unit|e2e|integration)[-_](?:test[-_])?attempt[-_]\d+/i.test(
            a.name || '',
          )
        ) &&
        !(
          executionEvidence(jobData.jobs).suite.length &&
          !excludedReport(a.name || '') &&
          /\battempt[-_]\d+\b/i.test(a.name || '')
        )
      )
        continue;
      seenIds.add(Number(a.id));
      matched++;
      const entry = {
        ...artifactInfo(a, 'pending'),
        declaredTestReport: declaredTestReport(a.name) || artifactNames.includes(a.name),
      };
      artifacts.push(entry);
      if (a.expired || (entry.expiresAt && Date.parse(entry.expiresAt) <= now())) {
        entry.status = 'expired';
        expired++;
        continue;
      }
      if (matched > MAX_ARTIFACTS || (entry.sizeBytes !== null && entry.sizeBytes > MAX_ZIP)) {
        entry.status = 'invalid';
        entry.reason = 'Report artifact exceeds configured import bounds';
        invalid++;
        continue;
      }
      try {
        const body = await client.downloadArtifact(repo, entry.id, { signal });
        if (signal?.aborted) throw Error('Import canceled');
        const report = parseReportArchive(body, { name: entry.name });
        if (!report) {
          entry.status = 'unrecognized';
          continue;
        }
        if (seenHashes.has(report.reportHash)) {
          entry.status = 'duplicate';
          continue;
        }
        seenHashes.add(report.reportHash);
        entry.status = 'available';
        entry.kind = report.kind;
        reports.push({ report, id: entry.id });
      } catch (e) {
        entry.status = 'invalid';
        entry.reason = safeError(e);
        invalid++;
      }
    }
    if (signal?.aborted) throw Error('Import canceled');
    const merged = mergedReports(reports),
      has = reports.length > 0;
    if (existing?.reportStatus === 'partial') {
      const currentIds = new Set(merged.tests.map((t) => t.id));
      if (
        !has ||
        array(existing.tests).some((t) => !currentIds.has(t.id)) ||
        (existing.coveragePct !== null && merged.coverage === null)
      ) {
        const environment = { ...existing.environment };
        if (jobs.length)
          environment.runnerLabels = [...new Set(jobData.jobs.flatMap((j) => j.labels))].sort();
        const preserved = {};
        if (common.runnerMinutes === null && existing.runnerMinutes !== null) {
          preserved.runnerMinutes = existing.runnerMinutes;
          preserved.runnerMinutesBasis = existing.runnerMinutesBasis;
          preserved.macRunnerMinutes = existing.macRunnerMinutes;
        }
        if (common.estimatedCostUsd === null && existing.estimatedCostUsd !== null) {
          preserved.estimatedCostUsd = existing.estimatedCostUsd;
          preserved.costBasis = existing.costBasis;
          preserved.costComplete = existing.costComplete;
        }
        if (!jobs.length && existing.jobs?.length) preserved.jobs = existing.jobs;
        return add({
          ...existing,
          ...common,
          ...preserved,
          source: existing.source,
          environment,
          warnings: [
            ...new Set([
              ...(existing.warnings || []),
              ...warnings,
              'A later artifact read did not reproduce the existing partial evidence. Preserved the earlier imported report.',
            ]),
          ],
        });
      }
    }
    const lane = classifyRunLane({
      ...common,
      tests: merged.tests,
      reportKind: merged.reportKind,
      reportStatus: has ? 'available' : 'missing',
      artifacts,
    });
    const testRelated = lane.lane !== 'metadata';
    const reportStatus = has
      ? invalid ||
        expired ||
        merged.warnings.some((w) => /differ|multiple Xcode|Multiple report environments/i.test(w))
        ? 'partial'
        : 'available'
      : lane.lane === 'suite'
        ? invalid
          ? 'invalid'
          : expired
            ? 'expired'
            : 'missing'
        : 'not-applicable';
    const counts = testCounts(merged.tests),
      environment = {
        ...merged.environment,
        runnerLabels: [...new Set(jobData.jobs.flatMap((j) => j.labels))].sort(),
      };
    return add({
      ...common,
      ...lane,
      testRelated,
      artifacts,
      reportStatus,
      reportKind: merged.reportKind,
      reportIssue: !has
        ? reportStatus === 'expired'
          ? 'Relevant artifact has expired'
          : reportStatus === 'invalid'
            ? 'Report could not be read'
            : reportStatus === 'missing'
              ? 'No recognized test report for this exact attempt'
              : null
        : null,
      coveragePct: merged.coverage?.pct ?? null,
      coverageScope: merged.coverage?.scope ?? null,
      coverage: merged.coverage,
      selectionScope: merged.selectionScope,
      environment,
      summaryDurationSeconds: merged.summaryDurationSeconds,
      tests: merged.tests,
      testCounts: counts,
      testResult: testResult(counts),
      phases: merged.phases,
      warnings: [...warnings, ...merged.warnings],
    });
  }
  async function ingestRun(repo, id, { attempt, signal } = {}) {
    repo = requireRepo(repo);
    id = requireId(id, 'run');
    if (attempt !== undefined) attempt = requireId(attempt, 'attempt');
    const key = runKey(repo, id, attempt ?? 'latest');
    if (pending.has(key)) return pending.get(key);
    const promise = loadAttempt(repo, id, attempt, signal).finally(() => pending.delete(key));
    pending.set(key, promise);
    return promise;
  }
  async function doBackfill(repo, { limit = 30, since, before, signal } = {}) {
    limit = Math.min(100, Math.max(1, Number.isSafeInteger(limit) ? limit : 30));
    const start = since === undefined ? undefined : timestamp(since);
    if (since !== undefined && !start) throw Error('Invalid historical import start date');
    const end = before === undefined ? undefined : timestamp(before);
    if (before !== undefined && !end) throw Error('Invalid historical import end date');
    const meta = await metadata(repo, signal);
    let scanned = 0,
      imported = 0,
      skipped = 0,
      attempts = 0,
      ancestryChecks = 0,
      rechecked = 0;
    const errors = [],
      checked = new Set();
    const incomplete = repoRuns(repo)
      .filter(
        (r) =>
          r.reportStatus === 'available' &&
          !r.metadataComplete &&
          (!r.lastCheckedAt || now() - Date.parse(r.lastCheckedAt) >= 5 * 60 * 1000),
      )
      .sort(
        (a, b) => (Date.parse(a.lastCheckedAt) || 0) - (Date.parse(b.lastCheckedAt) || 0) || sortRuns(b, a),
      )
      .slice(0, 8);
    for (const r of incomplete) {
      if (signal?.aborted) break;
      checked.add(runKey(repo, r.runId, r.attempt));
      rechecked++;
      try {
        await ingestRun(repo, r.runId, { attempt: r.attempt, signal });
        imported++;
      } catch (e) {
        errors.push({ runId: r.runId, attempt: r.attempt, error: safeError(e) });
        add({ ...r, lastCheckedAt: new Date(now()).toISOString() });
      }
    }
    for (let page = 1; scanned < limit && page <= 5; page++) {
      if (signal?.aborted) break;
      const perPage = Math.min(limit, 30),
        result = await client.listRuns(repo, { page, perPage, since: start, before: end, signal });
      if (!Array.isArray(result.workflow_runs)) throw Error('Incomplete GitHub workflow run list');
      const rows = result.workflow_runs;
      if (!rows.length) break;
      for (const raw of rows) {
        if (scanned >= limit || signal?.aborted) break;
        scanned++;
        if (!positiveId(raw.id) || !positiveId(raw.run_attempt)) continue;
        // Scan exact past attempts, latest first; bounded across all runs.
        for (
          let attempt = Number(raw.run_attempt);
          attempt >= 1 && attempt > Number(raw.run_attempt) - 10 && attempts < 100;
          attempt--
        ) {
          if (signal?.aborted) break;
          const attemptKey = runKey(repo, raw.id, attempt);
          if (checked.has(attemptKey)) {
            skipped++;
            continue;
          }
          checked.add(attemptKey);
          const existing = state.runs[attemptKey];
          if (existing?.reportStatus === 'available' && existing.metadataComplete) {
            if (
              ancestryChecks < 10 &&
              existing.branchScope === 'queue' &&
              existing.queueTarget === meta.defaultBranch &&
              existing.defaultBranchContains !== 'verified-ancestor' &&
              client.defaultBranchContains &&
              (!existing.ancestryCheckedAt || now() - Date.parse(existing.ancestryCheckedAt) > 30 * 60 * 1000)
            ) {
              ancestryChecks++;
              let contains = 'unverified';
              try {
                if (await client.defaultBranchContains(repo, existing.sha, meta.defaultBranch, { signal }))
                  contains = 'verified-ancestor';
              } catch {}
              add({
                ...existing,
                defaultBranchContains: contains,
                ancestryCheckedAt: new Date(now()).toISOString(),
              });
            }
            skipped++;
            continue;
          }
          if (
            existing?.lastCheckedAt &&
            now() - Date.parse(existing.lastCheckedAt) < 5 * 60 * 1000 &&
            existing.source !== 'ledger-baseline'
          ) {
            skipped++;
            continue;
          }
          attempts++;
          try {
            await ingestRun(repo, Number(raw.id), { attempt, signal });
            imported++;
          } catch (e) {
            errors.push({ runId: raw.id, attempt, error: safeError(e) });
          }
        }
      }
      if (rows.length < perPage || attempts >= 100) break;
    }
    return {
      repo,
      requested: limit,
      scanned,
      imported,
      skipped,
      rechecked,
      errors,
      complete: !signal?.aborted,
    };
  }
  async function backfill(repo, options = {}) {
    repo = requireRepo(repo);
    if (backfills.has(repo)) return backfills.get(repo);
    const task = doBackfill(repo, options).finally(() => backfills.delete(repo));
    backfills.set(repo, task);
    return task;
  }
  function importLedgerBaseline(source) {
    const input = typeof source === 'string' ? JSON.parse(readFileSync(source, 'utf8')) : source;
    if (
      input?.schema_version !== 1 ||
      requireRepo(input.repo) !== 'tabletop-ledger/tabletop-ledger' ||
      JSON.stringify(input.case_columns) !== JSON.stringify(['duration_seconds', 'result']) ||
      !Array.isArray(input.test_ids) ||
      !input.test_ids.length ||
      input.test_ids.length > MAX_TESTS ||
      new Set(input.test_ids).size !== input.test_ids.length ||
      input.test_ids.some((id) => typeof id !== 'string' || !id || id.length > 600) ||
      !Array.isArray(input.runs) ||
      input.runs.length > MAX_RUNS
    )
      throw Error('Unrecognized Ledger baseline schema');
    const repo = input.repo.toLowerCase(),
      records = [],
      seen = new Set();
    for (const r of input.runs) {
      const runId = requireId(r.run, 'run'),
        attempt = requireId(r.attempt, 'attempt'),
        artifact = requireId(r.artifact, 'artifact'),
        job = requireId(r.job?.id, 'job');
      const key = runKey(repo, runId, attempt);
      if (seen.has(key)) throw Error('Duplicate baseline run attempt');
      seen.add(key);
      if (
        !/^[a-f0-9]{40}$/i.test(r.sha || '') ||
        !/^gh-readonly-queue\//.test(r.branch || '') ||
        !timestamp(r.created) ||
        r.name !== `ledger-ios-attempt-${attempt}` ||
        !Array.isArray(r.cases) ||
        r.cases.length !== input.test_ids.length
      )
        throw Error('Invalid Ledger baseline provenance');
      const tests = [];
      for (let i = 0; i < r.cases.length; i++) {
        const value = r.cases[i];
        if (value === null) continue;
        if (
          !Array.isArray(value) ||
          value.length !== 2 ||
          finite(value[0]) === null ||
          !['Passed', 'Failed', 'Skipped'].includes(value[1])
        )
          throw Error('Invalid baseline testcase');
        tests.push({
          id: input.test_ids[i],
          kind: input.test_ids[i].split('/')[0],
          durationSeconds: value[0],
          outcome: value[1],
          executions: 1,
          artifactId: artifact,
        });
      }
      const counts = testCounts(tests);
      if (
        !tests.length ||
        r.counts?.Passed !== counts.passed ||
        r.counts?.Failed !== counts.failed ||
        r.counts?.Skipped !== counts.skipped ||
        r.test_result !== testResult(counts)
      )
        throw Error('Baseline result counts do not reconcile');
      const coverage =
        parseCoverageMarkdown(r.application_gate || '') ||
        (r.raw_xccov_coverage && parseXccov(r.raw_xccov_coverage)) ||
        null;
      const phases = Object.entries(r.phases || {}).map(([name, value]) => {
        if (
          !/^[\w.-]{1,80}$/.test(name) ||
          !Array.isArray(value) ||
          finite(value[0]) === null ||
          !Number.isSafeInteger(value[1])
        )
          throw Error('Invalid baseline phase');
        return { name, durationSeconds: value[0], statusCode: value[1], artifactId: artifact };
      });
      const environment = Object.fromEntries(
        Object.entries(r.environment || {})
          .filter(([k]) =>
            [
              'architecture',
              'modelName',
              'osBuildNumber',
              'osVersion',
              'platform',
              'xcode',
              'runtime',
              'build_os',
            ].includes(k),
          )
          .map(([key, value]) => [key === 'build_os' ? 'buildOS' : key, clean(value)]),
      );
      const { branchScope, queueTarget } = branchKind('merge_group', r.branch, 'main');
      const logBasis = 'timestamped job logs (runner occupancy proxy)';
      const hasLogs =
        r.job.logged_start !== undefined ||
        r.job.logged_end !== undefined ||
        r.job.duration_basis !== undefined;
      const loggedStart = timestamp(r.job.logged_start),
        loggedEnd = timestamp(r.job.logged_end);
      const logSeconds = hasLogs ? elapsed(loggedStart, loggedEnd) : null;
      if (hasLogs && (r.job.duration_basis !== logBasis || !loggedStart || !loggedEnd || logSeconds === null))
        throw Error('Invalid baseline job log span');
      const logRate = finite(rates.nomac),
        logCost = logSeconds !== null && logRate !== null ? (logSeconds * logRate) / 3600 : null;
      const logCostBasis =
        logCost !== null
          ? `NoMac estimate at $${logRate.toFixed(2)}/hour × actual job log span (runner occupancy proxy); not invoice, excludes time outside logs and other jobs.`
          : null;
      records.push({
        repo,
        runId,
        attempt,
        sha: r.sha,
        branch: r.branch,
        event: 'merge_group',
        branchScope,
        queueTarget,
        defaultBranch: 'main',
        defaultBranchContains: 'unverified',
        workflow: 'PR tests',
        status: 'completed',
        conclusion: null,
        testRelated: true,
        source: 'ledger-baseline',
        metadataComplete: false,
        createdAt: timestamp(r.created),
        reportedAt: timestamp(r.created),
        startedAt: null,
        completedAt: null,
        durationSeconds: null,
        durationBasis: null,
        runnerMinutes: logSeconds === null ? null : logSeconds / 60,
        macRunnerMinutes: logSeconds === null ? null : logSeconds / 60,
        runnerMinutesBasis: hasLogs ? logBasis : null,
        estimatedCostUsd: logCost,
        costComplete: false,
        costBasis: logCostBasis,
        reportStatus: 'available',
        reportKind: 'xcode',
        reportIssue: null,
        coveragePct: coverage?.pct ?? null,
        coverageScope: coverage?.scope ?? null,
        coverage,
        selectionScope: 'full',
        tests,
        testCounts: counts,
        testResult: r.test_result,
        environment,
        summaryDurationSeconds: finite(r.test_summary_duration_s),
        phases,
        jobs: [
          {
            id: job,
            name: clean(r.job.name),
            conclusion: clean(r.job.conclusion),
            status: 'completed',
            labels: hasLogs ? ['nomac'] : [],
            startedAt: null,
            completedAt: null,
            loggedStart,
            loggedEnd,
            durationSeconds: logSeconds,
            durationBasis: hasLogs ? logBasis : null,
            estimatedCostUsd: logCost,
            estimatedRateUsdPerHour: logCost !== null ? logRate : null,
            rateLabel: logCost !== null ? 'nomac' : null,
          },
        ],
        artifacts: [
          {
            id: artifact,
            name: r.name,
            createdAt: timestamp(r.created),
            expiresAt: timestamp(r.expires),
            sizeBytes: null,
            status: 'available',
            kind: 'xcode',
          },
        ],
        warnings: [
          hasLogs
            ? 'Preserved report; NoMac cost uses job log span as an occupancy proxy, not actual billing or workflow wall time.'
            : 'Preserved report; workflow conclusion, wall duration and billing metadata not yet fetched.',
        ],
      });
    }
    // Validate the complete input before mutating storage; never overwrite a
    // directly imported report or mismatch existing run/artifact identity.
    for (const r of records) {
      const old = state.runs[runKey(repo, r.runId, r.attempt)];
      if (old && (old.sha !== r.sha || !old.artifacts?.some((a) => a.id === r.artifacts[0].id)))
        throw Error('Baseline conflicts with stored run identity');
    }
    let imported = 0,
      skipped = 0,
      enriched = 0;
    for (const r of records) {
      const existing = state.runs[runKey(repo, r.runId, r.attempt)];
      if (!existing) {
        add(r);
        imported++;
      } else if (
        existing.source === 'ledger-baseline' &&
        !existing.metadataComplete &&
        existing.runnerMinutes === null &&
        r.runnerMinutes !== null
      ) {
        add({
          ...existing,
          runnerMinutes: r.runnerMinutes,
          macRunnerMinutes: r.macRunnerMinutes,
          runnerMinutesBasis: r.runnerMinutesBasis,
          estimatedCostUsd: r.estimatedCostUsd,
          costBasis: r.costBasis,
          jobs: r.jobs,
          warnings: r.warnings,
        });
        enriched++;
      } else skipped++;
    }
    if (!state.repositories[repo]) {
      state.repositories[repo] = {
        repo,
        defaultBranch: 'main',
        visibility: null,
        runnerRates: rates,
        checkedAt: null,
      };
      save();
    }
    return { repo, imported, skipped, enriched };
  }
  function queryScope(scope) {
    if (!['main', 'queue', 'other', 'all'].includes(scope)) throw Error('Invalid test-health branch scope');
    return scope;
  }
  function queryLane(lane) {
    if (!['suite', 'checks', 'all'].includes(lane)) throw Error('Invalid test-health workflow lane');
    return lane;
  }
  function queryBranch(branch) {
    if (branch !== undefined && branch !== null && (typeof branch !== 'string' || branch.length > 300))
      throw Error('Invalid test-health branch');
    return branch || null;
  }
  function summary(repo, { period = 'day', limit = 30, scope = 'all', branch, lane = 'suite' } = {}) {
    repo = requireRepo(repo);
    queryScope(scope);
    queryLane(lane);
    branch = queryBranch(branch);
    if (!['day', 'week', 'month'].includes(period)) throw Error('Invalid trend period');
    limit = Math.min(90, Math.max(1, Number.isSafeInteger(limit) ? limit : 30));
    return summarize(
      repo,
      repoRuns(repo),
      period,
      limit,
      scope,
      branch,
      lane,
      now(),
      settings,
      state.repositories[repo] || null,
    );
  }
  function runs(repo, { page = 1, pageSize = 20, scope = 'all', branch, lane = 'suite' } = {}) {
    repo = requireRepo(repo);
    queryScope(scope);
    queryLane(lane);
    branch = queryBranch(branch);
    page = Math.min(1000, Math.max(1, Number.isSafeInteger(page) ? page : 1));
    pageSize = Math.min(100, Math.max(1, Number.isSafeInteger(pageSize) ? pageSize : 20));
    const values = repoRuns(repo)
        .filter((r) => inLane(r, lane) && eligibleScope(r, scope) && (!branch || r.branch === branch))
        .sort(sortRuns),
      start = (page - 1) * pageSize;
    return {
      items: values.slice(start, start + pageSize).map(compactRun),
      page,
      pageSize,
      total: values.length,
      hasMore: start + pageSize < values.length,
    };
  }
  function detail(repo, id, attempt) {
    repo = requireRepo(repo);
    id = requireId(id, 'run');
    attempt = requireId(attempt, 'attempt');
    const r = state.runs[runKey(repo, id, attempt)];
    if (!r) return null;
    const history = repoRuns(repo),
      baseline = comparisonRuns(r, history, settings),
      tests = assessTests(r, history, settings, baseline);
    return {
      ...presentedRun(r),
      cohortKey: envKey(r),
      baselineRuns: baseline.map(({ runId, attempt }) => ({ runId, attempt })),
      tests,
      suites: assessSuites(r, history, settings),
      healthAction: healthRunAction(r, tests),
    };
  }
  return { backfill, ingestRun, importLedgerBaseline, summary, runs, detail };
}
