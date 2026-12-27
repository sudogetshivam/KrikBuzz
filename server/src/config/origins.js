/**
 * Normalize a browser origin so trailing slashes and default ports compare
 * predictably. Invalid entries fall back to a trimmed string (never thrown).
 */
export function normalizeOrigin(value) {
  const raw = String(value ?? '').trim();
  if (!raw) return '';
  try {
    return new URL(raw).origin;
  } catch {
    return raw.replace(/\/+$/, '');
  }
}

/**
 * Parse a comma-separated origin list (CLIENT_ORIGIN, or legacy CORS_ORIGIN)
 * into a normalized Set.
 */
export function parseAllowedOrigins(value) {
  const entries = Array.isArray(value) ? value : String(value ?? '').split(',');
  const origins = new Set();
  for (const entry of entries) {
    const normalized = normalizeOrigin(entry);
    if (normalized) origins.add(normalized);
  }
  return origins;
}

export function resolveAllowedOrigins(env = {}) {
  const source = env?.CLIENT_ORIGIN || env?.CORS_ORIGIN || '';
  return parseAllowedOrigins(source);
}

/**
 * Requests without an Origin header (tests, curl, same-origin server-to-server)
 * are always allowed. When no origin list is configured, all origins are
 * allowed so the single-service Render deployment keeps working; once
 * CLIENT_ORIGIN is set, only listed origins pass.
 */
export function isOriginAllowed(origin, allowedOrigins) {
  if (!origin) return true;
  if (!allowedOrigins || allowedOrigins.size === 0) return true;
  return allowedOrigins.has(normalizeOrigin(origin));
}
