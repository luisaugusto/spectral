const l = (name, color = '7E60CA') => ({ name, color });
const p = (number, title, opts = {}) => ({
  number,
  title,
  state: 'OPEN',
  queued: false,
  sha: 'example',
  mergeable: 'MERGEABLE',
  mergeState: 'CLEAN',
  rollup: 'SUCCESS',
  ...opts,
});
const i = (number, title, status, type, labels = [], etc = {}) => ({
  number,
  title,
  state: status === 'Done' ? 'closed' : 'open',
  status: { name: status },
  type,
  labels: labels.map((s) => (typeof s === 'string' ? l(s) : s)),
  blockKnown: true,
  blockers: [],
  prs: [],
  ...etc,
});
export function sample() {
  return {
    repo: 'demo/spectral',
    visibility: 'demo',
    auto: true,
    default: 'main',
    standalonePullRequests: [
      p(97, 'Prepare the next workspace update', { draft: true, auto: false }),
      p(92, 'Update the developer documentation', { rollup: 'SUCCESS', mergedAt: null }),
      p(93, 'Improve the workflow error messages', {
        queued: true,
        queueEnabled: true,
        queue: { position: 3, state: 'AWAITING_CHECKS' },
        rollup: 'PENDING',
      }),
      p(94, 'Fix the standalone build', {
        mergeable: 'CONFLICTING',
        mergeState: 'DIRTY',
        rollup: 'FAILURE',
        feedbackCount: 1,
      }),
      p(95, 'Refresh dependency metadata', { state: 'MERGED', mergedAt: '2026-12-23T12:00:00Z' }),
      p(96, 'Add weekly release notes', { state: 'MERGED', mergedAt: '2026-12-22T12:00:00Z' }),
    ],
    issues: [
      i(42, 'Add an activity timeline to the workspace', 'Backlog', 'Feature', [
        'enhancement',
        l('ui', '379580'),
      ]),
      i(45, 'Send a recap when a project ships', 'Backlog', 'Feature', ['notifications'], {
        blockers: [{ number: 38, title: 'Finish the notification preferences' }],
      }),
      i(36, 'Make keyboard shortcuts discoverable', 'Todo', 'Feature', [l('ui', '379580')]),
      i(38, 'Finish the notification preferences', 'In progress', 'Task', ['design ready']),
      i(41, 'Save the last-used board filter', 'In progress', 'Bug', [l('Automation Error', 'D85D68')]),
      i(28, 'Add a compact board layout', 'In review', 'Feature', ['enhancement'], {
        prs: [
          p(81, 'Add compact density controls', { feedbackCount: 2 }),
          p(82, 'Tighten snapshot assertions', {
            feedbackCount: 3,
            rollup: 'FAILURE',
            mergeable: 'CONFLICTING',
            mergeState: 'DIRTY',
          }),
        ],
      }),
      i(30, 'Keep the settings panel in sync', 'In review', 'Bug', [], {
        prs: [
          p(85, 'Refresh saved preferences', {
            queued: true,
            queueEnabled: true,
            queue: { position: 2, state: 'AWAITING_CHECKS' },
            rollup: 'PENDING',
            mergeState: 'BLOCKED',
          }),
        ],
      }),
      i(32, 'Improve empty-state illustrations', 'In review', 'Feature', ['design'], {
        prs: [
          p(88, 'Illustrate the empty backlog', { auto: true, rollup: 'PENDING', mergeState: 'BLOCKED' }),
        ],
      }),
      i(19, 'Add repository switching', 'Done', 'Feature'),
    ],
  };
}
