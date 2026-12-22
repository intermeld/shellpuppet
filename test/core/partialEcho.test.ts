import { expect, it } from 'vitest';
import { frame, modules, type Module } from '../integration/nudge-frame.js';
import { recordedSession } from '../integration/recorded-nudge.js';

async function editor(agent: Module) {
  const f = recordedSession(agent, { cols: 128, rows: 24 });
  Reflect.set(f.session, 'command', agent);
  const draw = (text: string, move = '') => f.bytes(frame(agent, 128, 'word', text) + move);
  const paint = async (text: string, move = '') => {
    draw(text, move);
    await f.session.snapshot();
  };
  const type = (text: string) => f.session.writeWithResult(text, { submitMode: 'off' });
  await paint('');
  await type('One');
  return { ...f, draw, paint, type };
}

it.each(modules)('extends %s text when the first echo stays on screen for two more writes', async agent => {
  const f = await editor(agent);
  await f.paint('One');
  await f.type(' two');
  const last = await f.type(' three');
  await f.session.writeEnter();
  expect(f.writes).toEqual(['One', ' two', ' three', '\r']);
  expect(last.inputBytes).toBe(6);
});

it.each(modules)('extends %s text when the first echo arrives after the second write', async agent => {
  const f = await editor(agent);
  await f.type(' two');
  await f.paint('One');
  await f.type(' three');
  await f.paint('One two');
  await f.type(' four');
  expect(f.writes).toEqual(['One', ' two', ' three', ' four']);
});

it.each(modules)('waits for the complete %s echo after appending to an earlier stage', async agent => {
  const f = await editor(agent);
  await f.type(' two');
  await f.paint('One');
  f.observed.write = text => f.draw(text === '\r' ? '' : 'One two' + text);
  await f.session.writeWithResult(' three', { submitMode: 'on' });
  expect(f.writes).toEqual(['One', ' two', ' three', '\r']);
}, 10_000);

for (const change of ['partial word', 'moved caret', 'lost focus', 'viewer key', 'raw write'] as const) {
  it.each(modules)('protects the %s editor (' + change + ')', async agent => {
    const f = await editor(agent);
    await f.type(' two');
    if (change === 'viewer key') await f.session.write('\x1b[D', { humanInput: true });
    if (change === 'raw write') await f.session.write('!');
    const move = change === 'moved caret' ? '\x1b[D' : change === 'lost focus' ? '\x1b[20;1H' : '';
    await f.paint(change === 'partial word' ? 'One t' : 'One', move);
    expect((await f.type(' three')).writeWithheld).toBe('draft');
    expect(f.writes).not.toContain(' three');
  });
}

it('does not regain ownership after an unrecognised draft disappears', async () => {
  const f = await editor('claude');
  await f.type(' two');
  await f.paint('Other');
  expect((await f.type(' three')).writeWithheld).toBe('draft');
  await f.paint('One');
  expect((await f.type(' three')).writeWithheld).toBe('draft');
});

it('does not accept a shorter draft after the longer echo was confirmed', async () => {
  const f = await editor('claude');
  await f.type(' two');
  await f.paint('One two');
  await f.type(' three');
  await f.paint('One');
  expect((await f.type(' four')).writeWithheld).toBe('draft');
});

it('holds bare automatic Enter on an earlier echo', async () => {
  const f = await editor('claude');
  await f.type(' two');
  await f.paint('One');
  await f.session.writeWithResult('', { submitMode: 'auto' });
  expect(f.writes).toEqual(['One', ' two']);
});

it.each(['earlier echo', 'missing middle', 'short caret'])('holds Enter after an addition (%s)', async state => {
  const f = await editor('claude');
  await f.type(' two');
  await f.paint('One');
  f.observed.write = () => {
    if (state === 'missing middle') f.draw('One three');
    if (state === 'short caret') f.draw('One two three', '\x1b[D');
  };
  const result = await f.session.writeWithResult(' three', { submitMode: 'auto' });
  expect(f.writes).toEqual(['One', ' two', ' three']);
  expect(result.submitted).toBe(false);
}, 10_000);

it('holds Enter when the combined Muse echo has a short caret', async () => {
  const f = await editor('muse');
  await f.type(' two');
  await f.paint('One');
  f.observed.write = () => f.draw('One two three', '\x1b[D');
  await f.session.writeWithResult(' three', { submitMode: 'on' });
  expect(f.writes).toEqual(['One', ' two', ' three']);
}, 10_000);
