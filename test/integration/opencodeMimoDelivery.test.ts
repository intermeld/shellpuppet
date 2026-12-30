import { expect, it } from 'vitest';
import { recordedSession, recordedMailbox, batch, runRecordedInput } from './recorded-nudge.js';
import { barFrame, colours, completed, ink, type BarOptions } from '../fixtures/opencodeMimoFrames.js';

it('withholds the first queued OpenCode mail key until the focused editor echoes the entire line', async () => {
  const fixture = recordedSession('opencode', { cols: 155, rows: 24 });
  fixture.bytes(barFrame('opencode', { busy: true }).bytes);
  await fixture.session.snapshot();
  fixture.session.nudgeState(fixture.session.lastChangeAt(), undefined, true);
  fixture.observed.write = data => {
    if (data === batch.line) fixture.bytes(barFrame('opencode', { busy: true }).bytes);
  };
  await fixture.session.deliverMailNudge(batch, () => fixture.session.lastChangeAt() + 3200);
  expect(fixture.writes).toEqual([batch.line]);
});

it.each(['opencode', 'mimo'] as const)('%s submits the exact mail line with its painted word separator', async agent => {
  const fixture = recordedSession(agent, { cols: 80, rows: 24 });
  const idle = barFrame(agent, { cols: 80 }).bytes;
  fixture.bytes(idle);
  await fixture.settle();
  const split = batch.line.indexOf('session_inbox');
  const body = [batch.line.slice(0, split), batch.line.slice(split)];
  fixture.observed.write = data => {
    fixture.bytes(data === batch.line ? barFrame(agent, { cols: 80, body }).bytes : idle);
  };
  const result = await runRecordedInput(fixture.deliver);
  expect(fixture.writes, JSON.stringify(result)).toEqual([batch.line, '\r']);
});

it.each(['mail', 'scheduled'])('delivers MiMo %s after a subsecond turn without a usage meter', async route => {
  const fixture = recordedSession('mimo', { cols: 155, rows: 24 });
  const line = route === 'mail' ? batch.line : 'scheduled reminder';
  const paint = (body = '') => fixture.bytes(barFrame('mimo', { body,
    prior: ['     ▣  Build · Local · 480ms', ''], footer: '   tab switch mode  ctrl+p settings' }).bytes);
  paint();
  await fixture.session.snapshot();
  fixture.session.nudgeState(fixture.session.lastChangeAt(), undefined, route === 'mail');
  fixture.observed.write = data => paint(data === line ? data : '');
  const result = route === 'mail' ? await runRecordedInput(fixture.deliver)
    : await runRecordedInput(() => recordedMailbox(fixture.session).due('skip'));
  expect(fixture.writes, JSON.stringify(result)).toEqual([line, '\r']);
});

const idleScreens = (['mail', 'scheduled', 'direct'] as const).flatMap(route =>
  (['recovery', 'suggestion', 'welcome', 'padded', 'padded suggestion'] as const).map(screen => ({ route, screen })));

it.each(idleScreens)('submits MiMo $route once from the $screen screen', async ({ route, screen }) => {
  const fixture = recordedSession('mimo', { cols: 180, rows: 24 });
  const line = route === 'scheduled' ? 'scheduled reminder' : route === 'mail' ? batch.line : 'green '.repeat(11) + 'tea leaves';
  const paint = (options: BarOptions) => fixture.bytes(barFrame('mimo', { cols: 180, ...options }).bytes);
  const welcome = { prior: [], indent: 52, end: 127 };
  const base = screen === 'welcome' ? welcome : screen === 'recovery'
    ? { prior: ['     ▣  Build · Local      ↻ /recover    ⎘ copy', ''] } : {};
  if (screen === 'padded') {
    paint({ body: ' '.repeat(70), x: 5 });
  } else if (screen === 'padded suggestion') {
    paint({ body: ink(colours.grey, 'ok  (Tab to accept)') + ink(colours.typed, ' '.repeat(47)), x: 5 });
  } else if (screen === 'suggestion') {
    paint({ body: ink(colours.grey, 'Review the notebook') + '  ' + ink(colours.grey, '(Tab to accept)'), x: 4 });
  } else if (screen === 'welcome') {
    paint({ ...welcome, margin: [' ✧', '  ✦', '', '   ✶', ' ✧'], x: 55,
      body: 'Type your message... (type / for commands)', bodyInk: colours.grey });
  } else paint(base);
  await fixture.session.snapshot();
  const start = fixture.session.lastChangeAt();
  const state = (now: number) => fixture.session.nudgeState(now, 'skip', route === 'mail');
  state(start);
  if (screen === 'welcome') {
    paint({ ...welcome, margin: ['  ✧', '✦', '     ✦', '', '     ✶'], x: 55,
      body: 'Type your message... (type / for commands)', bodyInk: colours.grey });
    await fixture.session.snapshot();
  }
  const now = () => start + 3200;
  fixture.observed.write = data => {
    if (data === '\r') return paint({ prior: ['  ┃  ' + line, '', '     ▣  Build · Local', ''], busy: true });
    const split = line.lastIndexOf(' ', 69) + 1;
    const body = screen === 'welcome' && line.length > 72 ? [line.slice(0, split), line.slice(split)] : line;
    paint({ ...base, body, margin: screen === 'welcome' ? ['✦', '   ✶', ' ✧', '     ✦', '  ✧'] : [] });
  };
  const result = await runRecordedInput(async () => {
    if (route === 'mail') return fixture.session.deliverMailNudge(batch, now);
    if (route === 'scheduled') return recordedMailbox(fixture.session, now).due('skip');
    expect(state(now())).toMatchObject({ ready: true });
    return fixture.session.writeWithResult(line, { submitMode: 'on' });
  });
  if (route === 'direct') expect(result).toMatchObject({ submitted: true });
  expect(fixture.writes, JSON.stringify(result)).toEqual([line, '\r']);
});

const welcomeStars = (['mail', 'scheduled', 'direct'] as const).flatMap(route => [
  ...[1, 3, 10].map(distance => ({ route, distance, landing: 'outside' })),
  { route, distance: 1, landing: 'inside' },
]);

it.each(welcomeStars)('MiMo $route with stars at distance $distance landing $landing the welcome editor',
  async ({ route, distance, landing }) => {
    const fixture = recordedSession('mimo', { cols: 200, rows: 24 });
    const line = route === 'mail' ? batch.line : route === 'scheduled' ? 'scheduled reminder' : 'Review the notebook';
    const end = 150;
    const paint = (body: string, starColumns?: number[]) => fixture.bytes(barFrame('mimo', {
      cols: 200, prior: [], indent: 50, end, body, starColumns,
    }).bytes);
    paint('');
    await fixture.session.snapshot();
    const start = fixture.session.lastChangeAt();
    const state = (now: number) => fixture.session.nudgeState(now, 'skip', route === 'mail');
    expect(state(start)).toMatchObject({ ready: false, reason: 'quiet' });
    const outside = end - 1 + distance;
    const stars = [outside, outside, outside, outside, outside];
    const inside = landing === 'inside';
    paint('', stars);
    await fixture.session.snapshot();
    const now = () => start + 3200;
    fixture.observed.write = data => {
      if (data === '\r') {
        fixture.bytes(barFrame('mimo', { cols: 200, prior: ['  ┃  ' + line, '', '     ▣  Build · Local', ''], busy: true }).bytes);
      } else {
        if (inside) stars[1] = end - 1;
        paint(data, stars);
      }
    };
    const result = await runRecordedInput(async () => {
      if (route === 'mail') return fixture.session.deliverMailNudge(batch, now);
      if (route === 'scheduled') return recordedMailbox(fixture.session, now).due('skip');
      expect(state(now())).toMatchObject({ ready: true });
      return fixture.session.writeWithResult(line, { submitMode: 'on' });
    });
    if (route === 'direct') expect(result).toMatchObject({ submitted: !inside });
    expect(fixture.writes, JSON.stringify(result)).toEqual(inside ? [line] : [line, '\r']);
  });

const cases = (['opencode', 'mimo'] as const).flatMap(agent =>
  (['mail', 'scheduled'] as const).flatMap(route =>
    (['partial edge', 'trailing spaces', 'grey suggestion', 'later reply', 'Plan reply', 'subsecond reply'] as const).map(scenario =>
      ({ agent, route, scenario }))));

it.each(cases)('$agent $route holds $scenario after staging', async ({ agent, route, scenario }) => {
  const fixture = recordedSession(agent, { cols: 155, rows: 24 });
  const line = route === 'mail' ? batch.line : 'scheduled reminder';
  fixture.bytes(barFrame(agent).bytes);
  await fixture.session.snapshot();
  const start = fixture.session.lastChangeAt();
  fixture.session.nudgeState(start, undefined, route === 'mail');
  fixture.observed.write = data => {
    if (data !== line) return;
    const footer = scenario === 'Plan reply' ? completed(agent).replace('Build', 'Plan')
      : scenario === 'subsecond reply' ? completed(agent).replace('4s', '480ms') : completed(agent);
    const options = scenario === 'partial edge'
      ? { body: line.padEnd(105) + 'keep for later', end: 102, x: 5 + line.length }
      : scenario === 'trailing spaces' ? { body: line + '   ', x: 5 + line.length }
      : scenario === 'grey suggestion' ? { body: line, bodyInk: colours.grey }
      : { body: line, after: ['', '     Notes updated.', footer] };
    fixture.bytes(barFrame(agent, options).bytes);
  };
  if (route === 'mail') await fixture.session.deliverMailNudge(batch, () => start + 3200);
  else await recordedMailbox(fixture.session, () => start + 3200).due('skip');
  expect(fixture.writes).toEqual([line]);
});
