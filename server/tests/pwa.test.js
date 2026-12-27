import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearOfflineScorecard,
  formatOfflineSavedAt,
  loadOfflineScorecard,
  offlineScorecardKey,
  saveOfflineScorecard,
} from '../../client/src/lib/offlineSnapshot.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '../..');
const clientDir = path.join(rootDir, 'client');
const publicDir = path.join(clientDir, 'public');

function createMemoryStorage() {
  const store = new Map();
  return {
    getItem: (key) => (store.has(key) ? store.get(key) : null),
    setItem: (key, value) => {
      store.set(key, String(value));
    },
    removeItem: (key) => {
      store.delete(key);
    },
    clear: () => store.clear(),
    key: (index) => Array.from(store.keys())[index] ?? null,
    get length() {
      return store.size;
    },
    _store: store,
  };
}

describe('offline scorecard snapshot', () => {
  let storage;

  beforeEach(() => {
    storage = createMemoryStorage();
    vi.stubGlobal('localStorage', storage);
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('saves and loads only the public snapshot/scorecard with a timestamp', () => {
    vi.spyOn(Date, 'now').mockReturnValue(1_700_000_000_000);
    const snapshot = { seq: 42, runs: 87, wickets: 3, battingTeam: 'Comets' };
    const scorecard = { innings: [{ number: 1, runs: 87, wickets: 3 }] };

    const savedAt = saveOfflineScorecard('demo', {
      snapshot,
      scorecard,
      token: 'must-not-be-stored',
      user: { email: 'fan@example.com' },
    });

    expect(savedAt).toBe(1_700_000_000_000);
    const raw = storage.getItem(offlineScorecardKey('demo'));
    expect(raw).not.toContain('must-not-be-stored');
    expect(raw).not.toContain('fan@example.com');

    expect(loadOfflineScorecard('demo')).toEqual({
      matchId: 'demo',
      savedAt: 1_700_000_000_000,
      snapshot,
      scorecard,
    });
  });

  it('returns null for missing, malformed, version-mismatched, or wrong-match entries', () => {
    expect(loadOfflineScorecard('demo')).toBeNull();

    storage.setItem(offlineScorecardKey('demo'), '{not-json');
    expect(loadOfflineScorecard('demo')).toBeNull();

    storage.setItem(
      offlineScorecardKey('demo'),
      JSON.stringify({
        version: 99,
        matchId: 'demo',
        savedAt: 1,
        snapshot: { seq: 1 },
        scorecard: null,
      })
    );
    expect(loadOfflineScorecard('demo')).toBeNull();

    storage.setItem(
      offlineScorecardKey('demo'),
      JSON.stringify({
        version: 1,
        matchId: 'other',
        savedAt: 1,
        snapshot: { seq: 1 },
        scorecard: null,
      })
    );
    expect(loadOfflineScorecard('demo')).toBeNull();

    storage.setItem(
      offlineScorecardKey('demo'),
      JSON.stringify({
        version: 1,
        matchId: 'demo',
        savedAt: 'not-a-number',
        snapshot: { seq: 1 },
        scorecard: null,
      })
    );
    expect(loadOfflineScorecard('demo')).toBeNull();
  });

  it('does not overwrite an existing snapshot with empty data and clears on request', () => {
    saveOfflineScorecard('demo', { snapshot: { seq: 5 }, scorecard: null });
    const before = loadOfflineScorecard('demo');

    expect(saveOfflineScorecard('demo', { snapshot: null, scorecard: null })).toBeNull();
    expect(loadOfflineScorecard('demo')).toEqual(before);

    clearOfflineScorecard('demo');
    expect(loadOfflineScorecard('demo')).toBeNull();
  });

  it('guards formatting of invalid timestamps', () => {
    expect(formatOfflineSavedAt(null)).toBe('unknown time');
    expect(formatOfflineSavedAt(undefined)).toBe('unknown time');
    expect(formatOfflineSavedAt(Number.NaN)).toBe('unknown time');
    expect(typeof formatOfflineSavedAt(1_700_000_000_000)).toBe('string');
    expect(formatOfflineSavedAt(1_700_000_000_000)).not.toBe('unknown time');
  });
});

describe('PWA assets contract', () => {
  it('ships a manifest with valid 192/512 PNG icons', () => {
    const manifest = JSON.parse(
      fs.readFileSync(path.join(publicDir, 'manifest.webmanifest'), 'utf8')
    );
    expect(manifest.name).toBe('Krikbuzz Live');
    expect(manifest.start_url).toBe('/');
    expect(manifest.display).toBe('standalone');

    const sizes = new Set();
    for (const icon of manifest.icons) {
      const iconPath = path.join(publicDir, icon.src.replace(/^\//, ''));
      expect(fs.existsSync(iconPath)).toBe(true);
      const png = fs.readFileSync(iconPath);
      expect(png.subarray(0, 8).toString('hex')).toBe('89504e470d0a1a0a');
      const width = png.readUInt32BE(16);
      const height = png.readUInt32BE(20);
      expect(`${width}x${height}`).toBe(icon.sizes);
      sizes.add(icon.sizes);
    }
    expect(sizes.has('192x192')).toBe(true);
    expect(sizes.has('512x512')).toBe(true);
  });

  it('links the manifest and registers the service worker from the HTML entry', () => {
    const html = fs.readFileSync(path.join(clientDir, 'index.html'), 'utf8');
    expect(html).toContain('rel="manifest"');
    expect(html).toContain('/manifest.webmanifest');
    expect(html).toContain('name="theme-color"');

    const entry = fs.readFileSync(path.join(clientDir, 'src/main.jsx'), 'utf8');
    expect(entry).toContain('registerServiceWorker');
  });

  it('keeps API and authenticated traffic network-only in the service worker', () => {
    const sw = fs.readFileSync(path.join(publicDir, 'sw.js'), 'utf8');
    expect(sw).toContain("url.pathname.startsWith('/api/')");
    expect(sw).toContain('request.headers.has(\'authorization\')');
    expect(sw).toContain("request.method !== 'GET'");
    expect(sw).toContain('caches.open(CACHE_NAME)');
    // No API endpoint should be added to the static precache list.
    expect(sw).not.toMatch(/STATIC_PATHS\s*=\s*\[[^\]]*\/api\//s);
  });
});
