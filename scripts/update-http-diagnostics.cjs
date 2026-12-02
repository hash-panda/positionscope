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
module.exports = { publicUpdateDiagnostics };
