// Short-lived local receipts let a disconnected tab recover without replaying
// a mutation or caching any privileged response (especially a review diff).
export function actionReceipts() {
  const records = new Map();
  function status(id) {
    return records.get(id) ?? { state: 'missing' };
  }
  async function run(input, perform) {
    const id = input.operationId;
    if (id === undefined) return perform(input);
    if (typeof id !== 'string' || !/^[0-9a-f-]{36}$/i.test(id)) throw Error('Invalid operation ID.');
    for (const [key, row] of records) if (row.until < Date.now()) records.delete(key);
    if (records.has(id))
      throw Object.assign(Error('Already submitted. Checking status.'), { uncertain: true });
    records.set(id, { state: 'pending' });
    const until = Date.now() + 86400000;
    try {
      const result = await perform(input);
      records.set(id, { state: result.needsReview ? 'review' : 'accepted', job: result.run?.id, until });
      return result;
    } catch (error) {
      const uncertain =
        error.uncertain ||
        error.killed ||
        error.signal ||
        error.code === 'ETIMEDOUT' ||
        /timed? ?out|timeout|network|connection|socket|ECONN|fetch failed|unknown outcome|could not confirm|\b5\d\d\b/i.test(
          error.message,
        );
      records.set(id, { state: uncertain ? 'uncertain' : 'failed', until });
      if (uncertain) error.uncertain = true;
      throw error;
    }
  }
  return { run, status };
}
