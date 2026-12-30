// Only retry known, temporary startup conditions. A policy, schema or
// checkpoint refusal needs operator attention, not another write attempt.
const transient = new Set([
  'EHOSTDOWN', 'EHOSTUNREACH', 'ENETUNREACH', 'ECONNREFUSED', 'ECONNRESET',
  'ETIMEDOUT', 'ECONNABORTED', 'EAI_AGAIN', 'ESTALE', 'CORE_INITIAL_DOWNLOAD',
]);

function startWithRetry(start, logger) {
  let stopped = false;
  let timer;
  let pending;
  async function attempt() {
    try {
      pending = start();
      await pending;
    } catch (error) {
      if (stopped) return;
      // Core reports RPC_IN_WARMUP as JSON-RPC -28, often wrapped by
      // Axios in HTTP 500. Unrelated HTTP errors are not retryable here.
      const retry = transient.has(error.code) || transient.has(error.cause?.code) ||
        error.rpcCode === -28 || error.response?.data?.error?.code === -28;
      logger.error('Failed to start background sync service', { code: error.code, retry });
      if (retry) timer = setTimeout(attempt, 30000);
    }
  }
  void attempt();
  return () => {
    stopped = true;
    clearTimeout(timer);
    return Promise.allSettled([pending]);
  };
}

module.exports = { startWithRetry };
