// CI public-update smoke diagnostics. Never copy response bodies or arbitrary headers.
function publicUpdateDiagnostics(response) {
  const headers = response.headers || {};
  const integerHeader = (name, maximum) => {
    const value = headers[name];
    if (typeof value !== 'string' || !/^\d{1,12}$/.test(value)) return null;
    const number = Number(value);
    return Number.isSafeInteger(number) && number <= maximum ? number : null;
  };
  const status = Number.isInteger(response.statusCode) && response.statusCode >= 100 && response.statusCode <= 599
    ? response.statusCode : null;
  const remaining = integerHeader('x-ratelimit-remaining', 1000000);
  return {
    status,
    rate_limit_remaining: remaining,
    rate_limit_reset_unix: integerHeader('x-ratelimit-reset', 99999999999),
    retry_after_seconds: integerHeader('retry-after', 604800),
    // Only an explicit exhaustion header supports this diagnosis. A plain 403 does not.
    primary_rate_limit_exhausted: (status === 403 || status === 429) && remaining === 0,
  };
}
// One bounded retry of metadata only; signature/parse/download failures never retry.
async function readAfterPublicRateReset(read, diagnostics, now = Date.now,
  sleep = ms => new Promise(resolve => setTimeout(resolve, ms))) {
  try { return await read(); }
  catch (error) {
    const info = diagnostics(), at = now();
    if (!info || ![403, 429].includes(error?.status) || info.status !== error.status ||
        info.rate_limit_remaining !== 0 || !Number.isSafeInteger(info.rate_limit_reset_unix) ||
        info.rate_limit_reset_unix <= 0 || !Number.isSafeInteger(at)) throw error;
    const resetAt = info.rate_limit_reset_unix * 1000;
    if (!Number.isSafeInteger(resetAt) || resetAt <= at) throw error;
    const retry = info.retry_after_seconds;
    if (retry !== null && (!Number.isSafeInteger(retry) || retry < 0)) throw error;
    const wait = Math.max(resetAt - at + 1000, (retry || 0) * 1000);
    if (wait > 60000) throw error;
    await sleep(wait);
    if (now() < at + wait) throw error; // Honor reset, retry-after and safety margin even on early wake.
    return read(); // A second failure escapes; no retry loop.
  }
}
module.exports = { publicUpdateDiagnostics, readAfterPublicRateReset };
