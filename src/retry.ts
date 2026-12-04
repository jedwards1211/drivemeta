/**
 * Retry with truncated exponential backoff for Google API calls.
 *
 * googleapis' built-in retries (via gaxios) don't cover what we need: they
 * don't retry PATCH or 403 rate limit errors, and they're bypassed entirely
 * when the experimental `http2` option is used.
 */

export interface HttpErrorInfo {
  status?: number
  data?: unknown
}

/**
 * Gets the HTTP status and response body from an error thrown by googleapis,
 * whether it came from gaxios (`err.response`) or from googleapis-common's
 * http2 client (`err.cause`).
 */
export function httpErrorInfo(err: unknown): HttpErrorInfo {
  if (!(err instanceof Error)) return {}
  const { response, cause } = err as {
    response?: HttpErrorInfo
    cause?: unknown
  }
  if (response && typeof response.status === 'number') return response
  if (
    cause &&
    typeof cause === 'object' &&
    typeof (cause as HttpErrorInfo).status === 'number'
  ) {
    return cause
  }
  return {}
}

/** Gets the `error` object from a Google API error response body. */
export function googleApiError(
  data: unknown
): { message?: string; errors?: { reason?: string }[] } | undefined {
  if (!data || typeof data !== 'object') return undefined
  return (data as { error?: ReturnType<typeof googleApiError> }).error
}

const RATE_LIMIT_REASONS = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
])

export function isRetryable(err: unknown): boolean {
  const { status, data } = httpErrorInfo(err)
  if (status === undefined) {
    // no HTTP response: retry network errors (ECONNRESET, ETIMEDOUT,
    // ERR_HTTP2_GOAWAY_SESSION, etc.), which have a code, but not bugs
    return typeof (err as { code?: unknown } | undefined)?.code === 'string'
  }
  if (status === 408 || status === 429 || status >= 500) return true
  if (status === 403) {
    return (
      googleApiError(data)?.errors?.some(
        (e) => e.reason !== undefined && RATE_LIMIT_REASONS.has(e.reason)
      ) ?? false
    )
  }
  return false
}

export interface RetryOptions {
  /** total attempts, including the first (default 6) */
  maxAttempts?: number
  /** cap on the delay between attempts, in ms (default 32000) */
  maxDelayMs?: number
  onRetry?: (err: unknown, attempt: number, delayMs: number) => void
}

/**
 * Calls `fn`, retrying it with truncated exponential backoff and jitter while
 * it throws {@link isRetryable} errors. Only use this for idempotent calls.
 */
export async function withRetry<T>(
  fn: () => Promise<T>,
  { maxAttempts = 6, maxDelayMs = 32000, onRetry }: RetryOptions = {}
): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn()
    } catch (err) {
      if (attempt >= maxAttempts || !isRetryable(err)) throw err
      const delayMs = Math.min(
        2 ** (attempt - 1) * 1000 + Math.random() * 1000,
        maxDelayMs
      )
      onRetry?.(err, attempt, delayMs)
      await new Promise((resolve) => setTimeout(resolve, delayMs))
    }
  }
}
