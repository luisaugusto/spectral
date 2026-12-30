import { createInterface } from 'node:readline';
import { mac, remote, sessionPath, readRemote, waitJob } from './nomac.mjs';
import { safeOutputPath } from './core.mjs';
import { createCommandTracker } from './job-progress.mjs';
import { githubTools, githubReader } from './github-read.mjs';
import { createHealthMeasurer } from './health-measure.mjs';
const id = process.env.SPECTRAL_NOMAC_SESSION;
const github = process.env.SPECTRAL_JOB_REPO
  ? githubReader({
      repo: process.env.SPECTRAL_JOB_REPO,
      issue: Number(process.env.SPECTRAL_JOB_ISSUE) || null,
      pull: Number(process.env.SPECTRAL_JOB_PR) || null,
      head: process.env.SPECTRAL_JOB_HEAD,
    })
  : null;
const checkout = /^\/tmp\/spectral-checkout(?:-[1-3])?$/.test(process.env.SPECTRAL_JOB_CHECKOUT || '')
  ? process.env.SPECTRAL_JOB_CHECKOUT
  : '/tmp/spectral-checkout';
const progress = createCommandTracker((event) => {
  if (process.connected) process.send(event, () => {});
});
const str = { type: 'string' },
  num = { type: 'integer' };
const healthMeasure =
  process.env.SPECTRAL_HEALTH_TEST_ID && /^[a-f0-9]{40}$/.test(process.env.SPECTRAL_HEALTH_HEAD || '')
    ? createHealthMeasurer({
        testId: process.env.SPECTRAL_HEALTH_TEST_ID,
        head: process.env.SPECTRAL_HEALTH_HEAD,
        run: async (argv) => waitJob(id, await remote(id, argv, { cwd: checkout, timeout: 60 })),
        wait: (d) => waitJob(id, d),
        execute: (argv, timeout) => remote(id, argv, { cwd: checkout, timeout }),
        send: (proof) => {
          if (process.connected) process.send({ kind: 'healthMeasurement', proof }, () => {});
        },
      })
    : null;
const specs = [
  [
    'exec',
    'Run a command only on this job’s disposable remote Mac. CWD defaults to the repository. Long commands return a job ID.',
    { argv: { type: 'array', items: str, minItems: 1, maxItems: 100 }, timeout_seconds: num },
    ['argv'],
  ],
  ['job', 'Wait for a previously started command on this job’s remote Mac.', { id: str }, ['id']],
  [
    'write',
    'Write a UTF-8 repository file on the remote Mac, relative to the checkout.',
    { path: str, content: str },
    ['path', 'content'],
  ],
  [
    'view_screenshot',
    'View a PNG or JPG already captured under .spectral on the remote Mac. Use simctl io booted screenshot or another trusted screenshot tool.',
    { path: str },
    ['path'],
  ],
  ...(healthMeasure
    ? [
        [
          'measure_test',
          'Measure the selected test in one matched baseline/candidate pair. Stage candidate changes and use identical verbose focused test arguments; long commands return a job ID to poll.',
          {
            phase: { enum: ['baseline', 'candidate'] },
            argv: { type: 'array', items: str, minItems: 2, maxItems: 40 },
            timeout_seconds: { type: 'integer', minimum: 1, maximum: 900 },
          },
          ['phase', 'argv', 'timeout_seconds'],
        ],
      ]
    : []),
].map(([name, description, properties, required]) => ({
  name,
  description,
  inputSchema: { type: 'object', properties, required, additionalProperties: false },
}));
const asText = (v) => ({ content: [{ type: 'text', text: JSON.stringify(v) }] });
const asJob = (d) =>
  asText({
    id: d.job_id || d.job?.id || d.id,
    state: d.state || d.job?.state,
    exit_code: d.exit_code ?? d.job?.exit_code,
    stdout: String(d.stdout ?? d.job?.stdout ?? '').slice(-32000),
    stderr: String(d.stderr ?? d.job?.stderr ?? '').slice(-12000),
  });
async function call(name, a) {
  if (github && githubTools.some((t) => t.name === name)) return asText(await github(name, a));
  if (
    name === 'exec' &&
    Array.isArray(a.argv) &&
    a.argv.length &&
    a.argv.every((x) => typeof x === 'string')
  ) {
    const command = progress.started(a.argv);
    try {
      const d = await remote(id, a.argv, {
        cwd: checkout,
        timeout: Math.max(1, Math.min(3600, a.timeout_seconds || 300)),
      });
      progress.received(d, command);
      return asJob(d);
    } catch (e) {
      progress.failed(command, e);
      throw e;
    }
  }
  if (name === 'measure_test' && healthMeasure) {
    const command = progress.started(a.argv);
    try {
      const d = await healthMeasure.start(a.phase, a.argv, a.timeout_seconds);
      progress.received(d, command);
      return asJob(d);
    } catch (e) {
      progress.failed(command, e);
      throw e;
    }
  }
  if (name === 'job' && typeof a.id === 'string' && /^[\w-]{6,150}$/.test(a.id)) {
    const d = await mac(sessionPath(id) + '/jobs/' + a.id + '?wait=35');
    progress.received({ ...d, job_id: a.id });
    if (healthMeasure) await healthMeasure.observe({ ...d, job_id: a.id });
    return asJob(d);
  }
  if (
    name === 'write' &&
    typeof a.path === 'string' &&
    a.path.length < 400 &&
    !a.path.startsWith('/') &&
    !a.path.split('/').some((x) => ['', '.', '..', '.git'].includes(x)) &&
    typeof a.content === 'string' &&
    a.content.length < 500000
  ) {
    await mac(sessionPath(id) + '/files', {
      method: 'POST',
      body: { path: checkout + '/' + a.path, content: a.content },
    });
    return asText({ written: a.path });
  }
  if (name === 'view_screenshot' && safeOutputPath(a.path) && /\.(png|jpg)$/.test(a.path)) {
    const b = await readRemote(id, checkout + '/' + a.path);
    const png = b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex')),
      jpg = b[0] === 255 && b[1] === 216;
    if (!png && !jpg) throw Error('Not an image.');
    return {
      content: [{ type: 'image', data: b.toString('base64'), mimeType: png ? 'image/png' : 'image/jpeg' }],
    };
  }
  throw Error('Unsupported tool or invalid arguments.');
}
const send = (id, result) => {
  process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, result }) + '\n');
};
createInterface({ input: process.stdin }).on('line', async (line) => {
  let m;
  try {
    m = JSON.parse(line);
    if (m.id === undefined) return;
    if (m.method === 'initialize')
      return send(m.id, {
        protocolVersion: m.params?.protocolVersion || '2024-11-05',
        capabilities: { tools: {} },
        serverInfo: { name: 'spectral-nomac', version: '0.1.0' },
      });
    if (m.method === 'ping') return send(m.id, {});
    if (m.method === 'tools/list') return send(m.id, { tools: github ? [...specs, ...githubTools] : specs });
    if (m.method === 'tools/call') return send(m.id, await call(m.params.name, m.params.arguments || {}));
    process.stdout.write(
      JSON.stringify({ jsonrpc: '2.0', id: m.id, error: { code: -32601, message: 'Method not found' } }) +
        '\n',
    );
  } catch (e) {
    if (m?.id !== undefined)
      send(m.id, { isError: true, content: [{ type: 'text', text: String(e.message).slice(0, 800) }] });
  }
});
