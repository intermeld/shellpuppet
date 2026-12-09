import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { execFileSync } from 'node:child_process';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { desktopEntry, installDesktopShortcut, parseShellLink, shellLink, uninstallDesktopShortcut } from '../../src/cli/desktopShortcut.js';

vi.mock('node:fs', async importOriginal => {
  const actual = await importOriginal<typeof import('node:fs')>();
  return { ...actual, statSync: vi.fn(actual.statSync) };
});

const folders: string[] = [];
afterEach(() => { for (const folder of folders.splice(0)) fs.rmSync(folder, { recursive: true, force: true }); });
function folder(): string { const value = fs.mkdtempSync(path.join(os.tmpdir(), 'sp-shortcut-')); folders.push(value); return value; }

describe('desktop shortcut', () => {
  it('round trips the published Shell Link fields', () => {
    const fields = { target: 'C:\\Program Files\\nodejs\\node.exe', arguments: '"C:\\Apps\\ShellPuppet\\dist\\cli\\index.js" desktop', workingDirectory: 'C:\\Users\\Example', icon: 'C:\\Apps\\ShellPuppet\\icon.ico', description: 'Start ShellPuppet', showCommand: 7 };
    expect(parseShellLink(shellLink(fields))).toEqual(fields);
  });

  it('installs, updates and removes only its Start menu link', () => {
    const dir = folder();
    const fields = { target: 'C:\\node.exe', arguments: '"C:\\pkg\\cli.js" desktop', workingDirectory: 'C:\\Users\\Example', icon: 'C:\\pkg\\icon.ico', description: 'Start ShellPuppet', showCommand: 7 };
    fs.writeFileSync(path.join(dir, 'Someone Else.lnk'), 'keep');
    installDesktopShortcut({ platform: 'win32', applicationsDir: dir, fields });
    const link = path.join(dir, 'ShellPuppet.lnk');
    expect(parseShellLink(fs.readFileSync(link))).toEqual(fields);
    const updated = { ...fields, arguments: '"C:\\pkg-new\\cli.js" desktop' };
    installDesktopShortcut({ platform: 'win32', applicationsDir: dir, fields: updated });
    expect(parseShellLink(fs.readFileSync(link))).toEqual(updated);
    uninstallDesktopShortcut({ platform: 'win32', applicationsDir: dir });
    expect(fs.existsSync(link)).toBe(false);
    expect(fs.readFileSync(path.join(dir, 'Someone Else.lnk'), 'utf8')).toBe('keep');
  });

  it('writes a Linux desktop launcher with an icon and no terminal', () => {
    const dir = folder();
    const fields = { target: '/usr/bin/node', arguments: '"/opt/shellpuppet/dist/cli/index.js" desktop', workingDirectory: '/home/example', icon: '/opt/shellpuppet/icon-512.png', description: 'Start ShellPuppet', showCommand: 7 };
    installDesktopShortcut({ platform: 'linux', applicationsDir: dir, fields });
    expect(fs.readFileSync(path.join(dir, 'shellpuppet.desktop'), 'utf8')).toBe(desktopEntry(fields));
    expect(desktopEntry(fields)).toContain('Terminal=false');
    expect(desktopEntry(fields)).toContain('Exec=/usr/bin/node "/opt/shellpuppet/dist/cli/index.js" desktop');
    uninstallDesktopShortcut({ platform: 'linux', applicationsDir: dir });
    expect(fs.existsSync(path.join(dir, 'shellpuppet.desktop'))).toBe(false);
  });

  it('escapes desktop entry strings and reserved Exec characters', () => {
    const fields = { target: '/opt/100% $bin\\node', arguments: '"/opt/a%f/cli.js" desktop',
      workingDirectory: '/home/a\\b\nnext\tpart\rend', icon: '/opt/a\\b\nicon.png',
      description: 'First\\second\nthird\tfourth\rfifth', showCommand: 7 };
    const entry = desktopEntry(fields);
    expect(entry).toContain(String.raw`Exec="/opt/100%% \\$bin\\\\node" "/opt/a%%f/cli.js" desktop`);
    expect(entry).toContain('Path=/home/a\\\\b\\nnext\\tpart\\rend\n');
    expect(entry).toContain('Icon=/opt/a\\\\b\\nicon.png\n');
    expect(entry).toContain('Comment=First\\\\second\\nthird\\tfourth\\rfifth\n');
    expect(entry).toContain('Name=ShellPuppet\n');
  });
  it('keeps boundary spaces in desktop entry strings', () => {
    const entry = desktopEntry({ target: '/opt/node', arguments: 'desktop', workingDirectory: ' /tmp/name ', icon: '/tmp/icon ', description: 'Start', showCommand: 7 });
    expect(entry).toContain(String.raw`Path=\s/tmp/name\s` + '\n');
    expect(entry).toContain(String.raw`Icon=/tmp/icon\s` + '\n');
  });
  it('refuses Windows targets it cannot express before querying the volume', () => {
    const base = { arguments: 'desktop', workingDirectory: String.raw`C:\work\example`, icon: String.raw`C:\icon.ico`, description: 'Start', showCommand: 7 };
    const long = 'C:' + String.fromCharCode(92) + Array.from({ length: 130 }, () => 'a'.repeat(250)).join(String.fromCharCode(92)) + String.fromCharCode(92) + 'node.exe';
    const stat = vi.mocked(fs.statSync).mockClear().mockImplementation(() => { throw new Error('unexpected volume query'); });
    try {
      expect(() => shellLink({ ...base, target: String.raw`\\long-server-name\long-share-name\node.exe` })).toThrow(/local drive letter/);
      expect(() => shellLink({ ...base, target: long })).toThrow(/too long/);
      expect(stat).not.toHaveBeenCalled();
    } finally {
      stat.mockRestore();
    }
  });

  it.runIf(process.platform === 'win32')('resolves Windows targets through both Shell Link readers', () => {
    const root = folder();
    const cases = ['Plain', 'Müller', '雪'].map(name => {
      const dir = path.join(root, name);
      fs.mkdirSync(dir);
      const target = path.join(dir, 'Made Up.exe');
      fs.writeFileSync(target, 'test target');
      const link = path.join(dir, 'ShellPuppet.lnk');
      const fields = { target, arguments: 'desktop', workingDirectory: dir,
        icon: target, description: 'Start ShellPuppet', showCommand: 7 };
      installDesktopShortcut({ platform: 'win32', applicationsDir: dir, fields });
      return { name, link, target };
    });
    // One interpreter can check every link with the same two native readers.
    const paths = JSON.stringify(cases.map(item => item.link));
    const encoded = Buffer.from(paths, 'utf16le').toString('base64');
    const script = `
      $ErrorActionPreference = 'Stop'
      [Console]::OutputEncoding = [Text.Encoding]::UTF8
      $paths = [Text.Encoding]::Unicode.GetString([Convert]::FromBase64String('${encoded}')) | ConvertFrom-Json
      $shell = New-Object -ComObject Shell.Application
      $wscript = New-Object -ComObject WScript.Shell
      $results = foreach ($p in $paths) {
        $item = $shell.NameSpace([IO.Path]::GetDirectoryName($p)).ParseName([IO.Path]::GetFileName($p))
        [pscustomobject]@{ shell = $item.GetLink.Path; wscript = $wscript.CreateShortcut($p).TargetPath }
      }
      ConvertTo-Json -InputObject @($results) -Compress`;
    const results = JSON.parse(execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script],
      { windowsHide: true, encoding: 'utf8' })) as { shell: string; wscript: string }[];
    expect(results).toHaveLength(cases.length);
    for (const [i, item] of cases.entries()) {
      expect(results[i]?.shell).toBe(item.target);
      if (item.name !== '雪') expect(results[i]?.wscript).toBe(item.target);
    }
  }, 60_000);
});
