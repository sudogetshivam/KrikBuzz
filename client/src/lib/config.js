function readEnv(env) {
  if (env !== undefined) return env || {};
  return import.meta.env || {};
}

function trimString(value) {
  return typeof value === 'string' ? value.trim() : '';
}

export function getApiBaseUrl(env) {
  return trimString(readEnv(env).VITE_API_URL).replace(/\/+$/, '');
}

/**
 * Resolve an API path against VITE_API_URL. When the variable is unset (or the
 * path is already absolute) the original path is returned so the browser uses
 * the page's own origin.
 */
export function resolveApiUrl(path, env) {
  const target = String(path ?? '');
  if (/^[a-z][a-z0-9+.-]*:/i.test(target)) return target;

  const base = getApiBaseUrl(env);
  if (!base) return target;
  return `${base}/${target.replace(/^\/+/, '')}`;
}

/**
 * Build the WebSocket base URL from VITE_WS_URL, falling back to the page's
 * own origin + `/ws`. Accepts `wss://host`, `https://host`, `ws://host:port`,
 * or a full websocket path such as `wss://host/ws`.
 */
export function resolveWsBaseUrl(locationObj, env) {
  const configured = trimString(readEnv(env).VITE_WS_URL);

  if (configured) {
    let raw = configured;
    const schemeMatch = /^([a-z][a-z0-9+.-]*):\/\//i.exec(raw);
    if (!schemeMatch) {
      const fallbackProtocol =
        locationObj?.protocol === 'https:' ? 'wss://' : 'ws://';
      raw = `${fallbackProtocol}${raw.replace(/^\/+/, '')}`;
    } else {
      const scheme = schemeMatch[1].toLowerCase();
      if (scheme === 'https') raw = `wss://${raw.slice(schemeMatch[0].length)}`;
      else if (scheme === 'http') raw = `ws://${raw.slice(schemeMatch[0].length)}`;
    }

    const url = new URL(raw);
    if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
      throw new Error(`VITE_WS_URL must use ws, wss, http, or https (got ${url.protocol})`);
    }
    if (!url.pathname || url.pathname === '/') {
      url.pathname = '/ws';
    } else {
      url.pathname = url.pathname.replace(/\/+$/, '') || '/ws';
    }
    url.hash = '';
    return url;
  }

  const protocol = locationObj?.protocol === 'https:' ? 'wss:' : 'ws:';
  const host = locationObj?.host || 'localhost';
  return new URL(`${protocol}//${host}/ws`);
}
