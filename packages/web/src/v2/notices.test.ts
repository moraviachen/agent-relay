import { describe, expect, it } from 'vitest';
import { noticesToShow } from './notices';

describe('security notices', () => {
  const notices = {
    signIns: [{ sessionId: 'S1', browser: 'Chrome on Windows', at: 100 }],
    jobs: [{ jobId: 'J1', prompt: 'Add a README', sessionId: 'S1', browser: 'Chrome on Windows', at: 200 }],
  };

  it('shows the newest first, with what happened and where', () => {
    expect(noticesToShow(notices, new Set()).map((n) => n.text)).toEqual([
      'A job was started from Chrome on Windows: “Add a README”',
      'New sign-in: Chrome on Windows.',
    ]);
  });

  it('puts a job from another browser before newer sign-ins', () => {
    const later = { ...notices, signIns: [{ sessionId: 'S2', browser: 'Safari on Mac', at: 900 }] };
    expect(noticesToShow(later, new Set())[0]!.key).toBe('job:J1');
  });

  it('leaves out the ones you said were you', () => {
    expect(noticesToShow(notices, new Set(['job:J1'])).map((n) => n.key)).toEqual(['signin:S1']);
  });
});
