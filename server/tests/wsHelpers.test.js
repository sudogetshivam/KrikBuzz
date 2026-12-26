import { describe, expect, it } from 'vitest';
import {
  computeBackoffMs,
  formatScreenReaderAnnouncement,
  mergeBallsDescending,
} from '../../client/src/lib/wsHelpers.js';

describe('client wsHelpers', () => {
  it('deduplicates and merges balls in descending seq order', () => {
    const existing = [
      { seq: 3, runsBat: 1 },
      { seq: 1, runsBat: 0 },
    ];
    const incoming = [
      { seq: 2, runsBat: 4 },
      { seq: 3, runsBat: 1, commentary: { text: 'Single.', source: 'template' } },
      { seq: 4, runsBat: 6 },
    ];

    const { balls, addedCount } = mergeBallsDescending(existing, incoming);
    expect(addedCount).toBe(2);
    expect(balls.map((b) => b.seq)).toEqual([4, 3, 2, 1]);
    expect(balls.find((b) => b.seq === 3).commentary.text).toBe('Single.');
  });

  it('announces only wickets, boundaries, and over ends for screen readers', () => {
    expect(formatScreenReaderAnnouncement({ runsBat: 0, ball: 2 })).toBeNull();
    expect(formatScreenReaderAnnouncement({ runsBat: 1, ball: 3 })).toBeNull();
    expect(formatScreenReaderAnnouncement({ runsBat: 4, batter: 'Aarav', ball: 1 })).toContain(
      'Four runs'
    );
    expect(formatScreenReaderAnnouncement({ runsBat: 6, batter: 'Aarav', ball: 4 })).toContain(
      'Six runs'
    );
    expect(
      formatScreenReaderAnnouncement({
        wicket: { kind: 'bowled', playerOut: 'Aarav' },
        ball: 5,
      })
    ).toContain('Wicket');
    expect(formatScreenReaderAnnouncement({ runsBat: 0, over: 3, ball: 6 })).toBe(
      'End of over 3.'
    );
    // Wide on 6th slot is NOT an over end
    expect(
      formatScreenReaderAnnouncement({ runsBat: 0, extraType: 'wide', over: 3, ball: 6 })
    ).toBeNull();
  });

  it('computes bounded exponential backoff with jitter', () => {
    expect(computeBackoffMs(0, () => 0)).toBe(1000);
    expect(computeBackoffMs(2, () => 0.5)).toBe(4250);
    expect(computeBackoffMs(10, () => 0)).toBe(15000);
  });
});
