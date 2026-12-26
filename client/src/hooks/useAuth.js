import { useCallback, useState } from 'react';
import { apiFetch } from '../lib/api.js';

const STORAGE_KEY = 'krikbuzz_auth';

function loadStoredAuth() {
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { token: null, user: null };
    const parsed = JSON.parse(raw);
    if (parsed?.token && parsed?.user) {
      return { token: parsed.token, user: parsed.user };
    }
  } catch {
    // Ignore storage errors
  }
  return { token: null, user: null };
}

export function useAuth() {
  const [auth, setAuth] = useState(loadStoredAuth);

  const persist = useCallback((next) => {
    setAuth(next);
    try {
      if (next.token && next.user) {
        localStorage.setItem(STORAGE_KEY, JSON.stringify(next));
      } else {
        localStorage.removeItem(STORAGE_KEY);
      }
    } catch {
      // Ignore storage errors
    }
  }, []);

  const login = useCallback(
    async ({ email, password }) => {
      const data = await apiFetch('/api/auth/login', {
        method: 'POST',
        body: { email, password },
      });
      persist({ token: data.token, user: data.user });
      return data.user;
    },
    [persist]
  );

  const signup = useCallback(
    async ({ email, password, name }) => {
      const data = await apiFetch('/api/auth/signup', {
        method: 'POST',
        body: { email, password, name },
      });
      persist({ token: data.token, user: data.user });
      return data.user;
    },
    [persist]
  );

  const logout = useCallback(() => {
    persist({ token: null, user: null });
  }, [persist]);

  return {
    token: auth.token,
    user: auth.user,
    isAuthenticated: Boolean(auth.token && auth.user),
    login,
    signup,
    logout,
  };
}
