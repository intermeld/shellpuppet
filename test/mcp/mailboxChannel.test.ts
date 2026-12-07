import { describe, expect, it } from 'vitest';
import { channelCapabilities } from '../../src/mcp/mailboxFeed.js';
import { parseLauncher } from '../../src/daemon/launchProfiles.js';
import { buildSessionEnv } from '../../src/core/session.js';

describe('mailbox channel opt-in', () => {
  it('advertises the channel capability only when enabled', () => {
    expect(channelCapabilities(false)).toEqual({});
    expect(channelCapabilities(true)).toEqual({ experimental: { 'claude/channel': {} } });
  });

  const profile = (options: Record<string, unknown>) => parseLauncher({ profiles: [
    { name: 'reader', command: 'claude', agent: 'claude', args: ['--verbose'], ...options },
  ] }, new Set(['claude', 'codex']));

  it('adds the chosen channel flags to a launcher profile', () => {
    expect(profile({}).launcher.profiles[0]?.args).toEqual(['--verbose']);
    expect(profile({ mailboxChannel: 'development' }).launcher.profiles[0]?.args).toEqual(
      ['--dangerously-load-development-channels', 'server:shellpuppet', '--verbose']);
    expect(profile({ mailboxChannel: 'plugin' }).launcher.profiles[0]?.args).toEqual(
      ['--channels', 'plugin:shellpuppet@intermeld', '--verbose']);
    expect(profile({ mailboxChannel: 'development', agent: 'codex' }).launcher.profiles).toEqual([]);
  });

  it('places channel options before the option terminator and preserves the literal prompt', () => {
    const args = ['--', '-p'];
    expect(profile({ mailboxChannel: 'development', args }).launcher.profiles[0]?.args).toEqual(
      ['--dangerously-load-development-channels', 'server:shellpuppet', ...args]);
  });

  it.each(['-p', '--print', '-cp', '--init-only', '--help', '--version'])('rejects a non-interactive channel launch with %s', flag => {
    for (const options of [{ args: [flag, 'hello'] }, { resume: ['--resume', '{id}', flag] }]) {
      const parsed = profile({ mailboxChannel: 'development', ...options });
      expect(parsed.launcher.profiles).toEqual([]);
      expect(parsed.problems.join(' ')).toContain(flag);
      expect(parsed.problems.join(' ')).toContain('interactive');
    }
    expect(profile({ args: [flag] }).launcher.profiles).toHaveLength(1);
    expect(profile({ args: [flag], mailboxChannel: 'plugin' }).launcher.profiles).toHaveLength(0);
  });

  it('keeps a daemon started by a channel client from opting later sessions in', () => {
    const key = 'SHELLPUPPET_MAILBOX_CHANNEL';
    expect(buildSessionEnv('passthrough', 'win32', { [key]: '1' })[key]).toBeUndefined();
    expect(buildSessionEnv('clean', 'win32', {}, { [key]: '1' })[key]).toBe('1');
  });
});
