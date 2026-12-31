import { describe, expect, it } from 'vitest';
import { NULL_LOGGER, howSessionEnded, listedState, sessionEndLine, startReadyLine } from '../../src/core/types.js';

describe('NULL_LOGGER', () => {
  it('accepts every level and discards silently', () => {
    expect(NULL_LOGGER.debug('x')).toBeUndefined();
    expect(NULL_LOGGER.info('x', { meta: 1 })).toBeUndefined();
    expect(NULL_LOGGER.warn('x')).toBeUndefined();
    expect(NULL_LOGGER.error('x')).toBeUndefined();
  });
});

describe("how a session's end reads", () => {
  it('uses the same words for an unknown code at start, in lists and after a read', () => {
    const ended = { exited: true, exitCode: null, exitCodeUnknown: true } as const;
    expect(listedState(ended)).toBe('ended(exit code unknown)');
    expect(howSessionEnded(null, ended)).toBe('exit code unknown');
    expect(startReadyLine({ reason: 'exited', waitedMs: 0 }, null, undefined, ended))
      .toBe('Started, then ended (exit code unknown).');
    expect(sessionEndLine(ended)).toBe('Session ended (exit code unknown).');
    expect(sessionEndLine({ exited: true, exitCode: null })).toBe('Session ended (its output failed).');
    expect(sessionEndLine({ exited: true, exitCode: 0 })).toBe('');
    expect(sessionEndLine({ exited: true, exitCode: 3 })).toBe('');
    expect(sessionEndLine({ exited: false, exitCode: null })).toBe('');
  });

  it('names an exit by its code, and an end with no code by its failed output', () => {
    expect(howSessionEnded(0)).toBe('code 0');
    expect(howSessionEnded(3)).toBe('code 3');
    expect(howSessionEnded(null)).toBe('its output failed');
  });

  it('lists a session as live, exited with its code, or ended because its output failed', () => {
    expect(listedState({ exited: false, exitCode: null })).toBe('live');
    expect(listedState({ exited: true, exitCode: 7 })).toBe('exited(7)');
    expect(listedState({ exited: true, exitCode: null })).toBe('ended(output failed)');
  });
});
