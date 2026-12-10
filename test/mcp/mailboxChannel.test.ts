import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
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

  const script = 'C:/example/claude-wrapper.ps1';
  const wrapped = { command: 'pwsh', mailboxChannel: 'plugin', mailboxChannelAfter: script };

  it('requires literal shell words in forwarded options, including on resume', () => {
    for (const options of [{ args: [script, '--verbose --help'] }, { args: [script], resume: ['--verbose --help', '{id}'] }]) {
      expect(profile({ ...wrapped, ...options, shell: true }).problems.join(' ')).toContain('literal shell arguments');
      expect(profile({ ...wrapped, ...options, shell: false }).problems).toEqual([]);
      expect(profile({ ...wrapped, ...options }).problems.length > 0).toBe(process.platform === 'win32');
    }
    expect(profile({ ...wrapped, shell: true, args: ['wrapper text', script, '--', 'literal prompt'] }).problems).toEqual([]);
  });

  it('lists both mailbox settings and the wrapper example in the launcher reference table', () => {
    const reference = readFileSync(new URL('../../docs/reference/configuration.md', import.meta.url), 'utf8');
    const table = reference.split('Each entry has these keys.')[1]?.split('Launch profiles and dashboard launches')[0];
    expect(table).toMatch(/\| `command` \| yes \| [^\n]*executable or wrapper/);
    for (const key of ['mailboxChannel', 'mailboxChannelAfter']) {
      expect(table?.split('\n').find(row => row.startsWith('| `' + key + '` |'))).toContain('#mailbox-channel-launch-profiles');
    }
  });

  it('inserts the flags after the script and honours the forwarded option terminator', () => {
    const prefix = ['--print', '-File', script];
    const suffix = ['--verbose', '--', '--version'];
    const parsed = profile({ ...wrapped, args: [...prefix, ...suffix] });
    expect(parsed.problems).toEqual([]);
    expect(parsed.launcher.profiles[0]?.args).toEqual([...prefix, '--channels', 'plugin:shellpuppet@intermeld', ...suffix]);
  });

  it.each([
    [{ mailboxChannel: undefined, args: [script] }, 'requires mailboxChannel'],
    [{ mailboxChannelAfter: 2, args: [script] }, 'must be a string'],
    [{ args: [script.toUpperCase()], resume: [script, '{id}'] }, 'must match exactly one argument in args'],
    [{ args: [script, script] }, 'must match exactly one argument in args'],
  ] as const)('reports an invalid wrapper configuration %j', (options, reason) => {
    const parsed = profile({ ...wrapped, ...options });
    expect(parsed.launcher.profiles).toEqual([]);
    expect(parsed.problems.join(' ')).toContain('mailboxChannelAfter ' + reason);
  });

  it.each(['--print', '--help', '--version', '--init-only', '-cp', '-ch', '-cv'])(
    'rejects %s in forwarded profile or resume arguments even after a wrapper terminator', flag => {
      const prefix = ['--', script];
      for (const options of [{ args: [...prefix, flag] }, { args: prefix, resume: ['{id}', flag] }]) {
        const parsed = profile({ ...wrapped, ...options });
        expect(parsed.launcher.profiles).toEqual([]);
        expect(parsed.problems.join(' ')).toContain('interactive launch and cannot be used with ' + flag);
      }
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
