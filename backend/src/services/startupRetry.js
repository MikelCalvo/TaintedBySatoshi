// Only retry known, temporary startup conditions. A policy, schema or
// checkpoint refusal needs operator attention, not another write attempt.
const transient = new Set([
  'EHOSTDOWN', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNREFUSED', 'ECONNRESET',
  'ETIMEDOUT', 'ECONNABORTED', 'EAI_AGAIN', 'ESTALE', 'CORE_INITIAL_DOWNLOAD',
]);

function startWithRetry(start, logger) {
  let stopped = false;
  let timer;
  async function attempt() {
    try {
      await start();
    } catch (error) {
      if (stopped) return;
      const retry = transient.has(error.code) || transient.has(error.cause?.code);
      logger.error('Failed to start background sync service', { code: error.code, retry });
      if (retry) timer = setTimeout(attempt, 30000);
    }
  }
  void attempt();
  return () => { stopped = true; clearTimeout(timer); };
}

module.exports = { startWithRetry };
