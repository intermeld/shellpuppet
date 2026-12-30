import { expect, it } from 'vitest';
import { ScreenRenderer } from '../../src/core/renderer.js';
import { nudgeVerdict } from '../../src/core/nudge.js';
import { latestResult, compileSignatures, signatureFor } from '../../src/core/reasoning.js';
import { detectPrompt } from '../../src/core/promptDetector.js';
import { barComposerGeometry, readBarInput } from '../../src/agents/barNudge.js';
import { opencode } from '../../src/agents/opencode/index.js';
import { mimo } from '../../src/agents/mimo/index.js';
import { suggestionBeforeEdit } from '../../src/agents/mimo/nudge.js';
import type { NudgeView } from '../../src/agents/types.js';
import { barFrame, colours, completed, ink, mimoWelcome, question, type BarAgent, type BarOptions } from '../fixtures/opencodeMimoFrames.js';

async function capture(agent: BarAgent, options: BarOptions = {}) {
  const frame = barFrame(agent, options);
  const renderer = new ScreenRenderer({ agent, cols: frame.cols, rows: 24 });
  try {
    await renderer.write(frame.bytes);
    const styled = renderer.styledLines().lines;
    const physical = styled.map((_, row) => renderer.untrimmedRow(row));
    return { rows: styled.map(line => line.text), styled,
      cursor: renderer.cursor, viewportCols: frame.cols, viewportRows: 24,
      untrimmedRow: (row: number) => physical[row], unchangedMs: 3100, composerUnchangedMs: 3100 };
  } finally { await renderer.dispose(); }
}

function ready(agent: BarAgent, view: NudgeView): boolean {
  return (agent === 'opencode' ? opencode : mimo).nudge!.readiness(view) === 'ready';
}

const line = 'Review the notebook';

// The first row fills exactly with harbour. Counting the following space
// sends harbour to the second row. Each later row begins with a long word.
function visibleProse(width: number, count: number) {
  const sentence = (length: number, index: number) => ('Strawberries grow in ' + index +
    ' beds near the garden wall and the quiet orchard '.repeat(3)).slice(0, length).trimEnd().padEnd(length, 's');
  const head = sentence(width - 8, count);
  const second = sentence(width - 9, width);
  const rest = Array.from({ length: count - 2 }, (_, i) => sentence(width - 6, i));
  const words = [head + ' harbour', second, ...rest];
  const breaks = [head, 'harbour ' + second, ...rest];
  return { body: words.join(' '), words, breaks };
}

function visibleBar(pieces: string[], width: number, margin: number, expectedDraft: string): NudgeView {
  const end = width + 5 + margin;
  const rows = ['  ┃', ...pieces.map(piece => '  ┃  ' + piece), '  ┃', '  ┃  Build · Local',
    '  ╹' + '▀'.repeat(end - 3)];
  return { rows, viewportCols: end + 2, cursor: { x: 5 + pieces.at(-1)!.length, y: pieces.length },
    expectedDraft, mailbox: true, proveDraft: true, requireDraftEnd: true };
}

for (const [module, margin] of [[mimo, 0], [mimo, 2], [opencode, 2]] as const) {
  for (const layout of ['words', 'breaks'] as const) {
    it.each([2, 3, 4, 5, 6])(module.name + ' reads %i visible rows at widths 40 to 130 (' + layout +
      ', margin ' + margin + ')', count => {
      for (let width = 40; width <= 130; width++) {
        const sample = visibleProse(width, count);
        const [first, ...rest] = sample[layout];
        const read = (pieces: string[]) => module.nudge!.readiness(visibleBar(pieces, width, margin, sample.body));
        expect(read(sample[layout]), String(width)).toBe('ready');
        for (const changed of [first!.replace('S', 'X'), first!.replace('grow ', ''), first!.replace(' ', '')]) {
          expect(read([changed, ...rest]), String(width)).toBe('draft');
        }
        const extra = sample[layout].map((row, i) => i === (layout === 'words' ? 1 : 0) ? row.replace(' ', '  ') : row);
        expect(read(extra), String(width)).toBe('draft');
        expect(read(rest), String(width)).toBe('draft');
      }
    });
  }
  it(module.name + ' requires one layout for the entire visible draft (margin ' + margin + ')', () => {
    const { words, breaks, body } = visibleProse(70, 2);
    const mixed = visibleBar([...words, ...breaks], 70, margin, body + ' ' + body);
    expect(module.nudge!.readiness(mixed)).toBe('draft');
  });
}

it.each([
  { agent: 'opencode', screen: 'welcome', indent: 58, end: 134, body: 'Ask anything… "Review the notebook"' },
  { agent: 'opencode', screen: 'conversation', indent: 2, end: 148, body: '' },
  { agent: 'mimo', screen: 'welcome', indent: 58, end: 134, body: 'Type your message... (type / for commands)' },
  { agent: 'mimo', screen: 'conversation', indent: 2, end: 148, body: 'Review the notebook  (Tab to accept)' },
] as const)('finds the $agent $screen editor on full-width repaints', async ({ agent, screen, indent, end, body }) => {
  const view = await capture(agent, { cols: 192, indent, end, body, bodyInk: colours.grey, x: indent + 3,
    prior: screen === 'welcome' ? [] : ['     Ready.', completed(agent), ''] });
  const styled = view.styled.map(row => ({ ...row, wrapped: true, wrapPadding: 192 - row.text.length }));
  const module = agent === 'opencode' ? opencode : mimo;
  expect(nudgeVerdict(module, { ...view, styled })).toEqual({ ready: true });
  expect(barComposerGeometry(view.rows, styled)?.first).toBe(view.cursor.y);
  if (body) expect(ready(agent, { ...view, styled, expectedDraft: body, requireDraftEnd: true,
    cursor: { ...view.cursor, x: view.cursor.x + body.length } })).toBe(false);
});

it.each(['opencode', 'mimo'] as const)('%s counts a painted space only at a word wrap', async agent => {
  const first = 'green '.repeat(11) + 'tea ';
  const last = 'leaves';
  const expectedDraft = first + last;
  const view = await capture(agent, { cols: 80, body: [first, last] });
  expect(ready(agent, { ...view, expectedDraft, requireDraftEnd: true })).toBe(true);
  expect(ready(agent, { ...view, expectedDraft, requireDraftEnd: true,
    cursor: { ...view.cursor, x: view.cursor.x - 1 } })).toBe(false);
  if (agent === 'opencode') expect(opencode.input!.submit!.matchBox!(view, expectedDraft, null)).toBe(true);
  for (const body of [[first + ' ', last], [first, last + ' '], [first, last + ' personal']]) {
    const changed = await capture(agent, { cols: 80, body, x: view.cursor.x });
    expect(ready(agent, { ...changed, expectedDraft, requireDraftEnd: true })).toBe(false);
  }
});

const replies = (['opencode', 'mimo'] as const).flatMap(agent => [
  { agent, mode: 'Plan', duration: '4s', indented: false },
  { agent, mode: 'Build', duration: '480ms', indented: false },
  { agent, mode: 'Code review', duration: '2.5min', indented: false },
  { agent, mode: 'Build', duration: '4s', indented: true },
]);

it.each(replies)('$agent retires an old editor after $mode lasting $duration', async ({ agent, mode, duration, indented }) => {
  const footer = completed(agent).replace('Build', mode).replace('4s', duration);
  const later = indented ? ['     Notes updated.', '         example'] : ['     Notes updated.'];
  const view = await capture(agent, { body: line, after: ['', ...later, footer] });
  expect(ready(agent, { ...view, expectedDraft: line, requireDraftEnd: true })).toBe(false);
  expect(latestResult(view.styled, signatureFor(agent)!)).toMatchObject({ found: true, answer: later, trailer: [footer] });
});

it.each(['480ms', '1.5min'])('accepts a finished MiMo turn lasting %s without a usage meter', async duration => {
  const view = await capture('mimo', { prior: [completed('mimo').replace('4s', duration), ''],
    footer: '   tab switch mode  ctrl+p settings' });
  expect(mimo.nudge!.readiness({ ...view, whenBusy: 'skip' })).toBe('ready');
});

it('uses the current MiMo interrupt control even when the last mode has no duration', async () => {
  const prior = ['     ▣  Build · Local', '     ▣  Plan · Local · 480ms', ''];
  expect(ready('mimo', { ...await capture('mimo', { prior }), whenBusy: 'skip' })).toBe(true);
  const idle = await capture('mimo', { prior: [completed('mimo'), '     ▣  Plan · Local', ''] });
  expect(mimo.nudge!.readiness({ ...idle, whenBusy: 'skip' })).toBe('ready');
  const active = await capture('mimo', { prior, busy: true });
  expect(mimo.nudge!.readiness({ ...active, whenBusy: 'skip' })).toBe('busy');
  expect(latestResult(active.styled, signatureFor('mimo')!)).toMatchObject({ found: false, reason: 'busy' });
});

it('holds MiMo input when a repaint leaves an extra letter against the interrupt key', async () => {
  const footer = '   ∙˙   ' + ink(colours.typed, 'eesc ') + ink(colours.grey, 'interrupt') +
    '     1K/800K (1%) · $0.01  tab switch mode  ctrl+p settings';
  const view = await capture('mimo', { footer, prior: ['     ▣  Build · Local', ''], body: line });
  const styled = view.styled.map(row => ({ ...row, wrapped: true }));
  expect(mimo.nudge!.inputProof!({ ...view, styled }).busy).toBe(true);
  expect(latestResult(styled, signatureFor('mimo')!)).toMatchObject({ found: false, reason: 'busy' });
  expect(nudgeVerdict(mimo, { ...view, styled, mailbox: true })).toEqual({ ready: false, reason: 'busy' });
  expect(ready('mimo', { ...view, styled, expectedDraft: line })).toBe(false);
});

it.each(['', '    ↻ /recover    ⎘ copy'])('reads a finished MiMo reply without a duration "%s"', async controls => {
  const footer = '     ▣  Build · Local' + controls;
  const answer = '     Notes updated.';
  const view = await capture('mimo', { prior: [answer, footer, ''] });
  expect(latestResult(view.styled, signatureFor('mimo')!)).toMatchObject({ found: true, answer: [answer] });
  expect(nudgeVerdict(mimo, view)).toEqual({ ready: true });
  const old = await capture('mimo', { body: line, after: ['', answer, footer] });
  expect(ready('mimo', { ...old, expectedDraft: line })).toBe(false);
  expect(latestResult(old.styled, signatureFor('mimo')!)).toMatchObject({ found: true, answer: [answer] });
});

it('ignores an old MiMo spinner above an idle editor', async () => {
  const view = await capture('mimo', { prior: ['   ⠋ Working', '     Notes updated.', completed('mimo'), ''] });
  expect(mimo.nudge!.inputProof!(view).busy).toBe(false);
  expect(ready('mimo', view)).toBe(true);
});

const accept = '(Tab to accept)';
const grey = (text: string) => ink(colours.grey, text);

it.each([
  { caret: 4, gap: grey('  ') },
  { caret: 5, gap: '  ' },
])('recognises the grey MiMo follow-up with the caret at column $caret', async ({ caret, gap }) => {
  const body = grey(line) + gap + grey(accept);
  const view = await capture('mimo', { body, x: caret });
  expect(nudgeVerdict(mimo, view)).toEqual({ ready: true });
  expect(ready('mimo', { ...view, cursor: { ...view.cursor, x: 6 } })).toBe(false);
  expect(ready('mimo', { ...view, cursorHidden: true })).toBe(false);
  const expectedDraft = line + '  ' + accept;
  expect(ready('mimo', { ...view, expectedDraft, cursor: { ...view.cursor, x: 5 + expectedDraft.length } })).toBe(false);
  for (const typed of [expectedDraft, 'R' + grey(expectedDraft.slice(1)),
    grey(line) + '  ' + ink(colours.typed, accept), line + '  ' + grey(accept)]) {
    expect(ready('mimo', await capture('mimo', { body: typed, x: caret }))).toBe(false);
  }
  const busy = await capture('mimo', { body, x: caret, busy: true });
  expect(nudgeVerdict(mimo, { ...busy, whenBusy: 'queue' }).ready).toBe(false);
});

const shortHint = 'ok  (Tab to accept)';
const hintPadding = ink(colours.typed, ' '.repeat(47));

it.each([
  { text: shortHint, x: 5, spaces: 47 },
  { text: shortHint, x: 4, spaces: 47 },
  { text: 'Check the indigo flowers in the next row before counting them', x: 5, spaces: 6 },
])('recognises only the grey MiMo suggestion before painted spaces (%#)', async ({ text, x, spaces }) => {
  const options = { cols: 80, x, body: grey(text) + ink(colours.typed, ' '.repeat(spaces)) };
  const view = await capture('mimo', options);
  expect(nudgeVerdict(mimo, view)).toEqual({ ready: true });
  expect(suggestionBeforeEdit(view)).toBe(text);
  expect(mimo.nudge!.readiness({ ...view, exactEmpty: true })).toBe('ready');
  expect(mimo.nudge!.readiness({ ...view, proveDraft: true, whenBusy: 'queue' })).toBe('unknown');
  expect(ready('mimo', { ...view, expectedDraft: text })).toBe(false);
  const active = await capture('mimo', { ...options, busy: true });
  expect(mimo.nudge!.readiness({ ...active, whenBusy: 'queue' })).toBe('draft');
  expect(mimo.nudge!.readiness({ ...active, whenBusy: 'queue', reminderDisplacement: true })).toBe('busy');
});

it.each([
  { body: shortHint + hintPadding },
  { body: 'o' + grey(shortHint.slice(1)) + hintPadding },
  { body: grey(shortHint) + hintPadding + 'x' },
  { body: grey(shortHint) + hintPadding + '\u00a0' },
  { body: grey(shortHint) + hintPadding, x: 6 },
  { body: [grey(shortHint) + hintPadding, ''] },
])('protects ambiguous MiMo text beside painted spaces (%#)', async ({ body, x }) => {
  const options = { cols: 80, body, x: x ?? 5 };
  const view = await capture('mimo', options);
  expect(suggestionBeforeEdit(view)).toBeUndefined();
  expect(mimo.nudge!.readiness(view)).toBe('draft');
  expect(mimo.nudge!.readiness({ ...view, proveDraft: true, whenBusy: 'queue' })).toBe('draft');
  const active = await capture('mimo', { ...options, busy: true });
  expect(mimo.nudge!.readiness({ ...active, whenBusy: 'queue', reminderDisplacement: true })).toBe('draft');
});

it('keeps painted spaces behind an OpenCode suggestion', async () => {
  const body = grey('Ask anything… "Review the notebook"') + hintPadding;
  const view = await capture('opencode', { body, x: 5 });
  expect(opencode.nudge!.readiness(view)).toBe('draft');
});

const welcome = 'Type your message... (type / for commands)';
const wrapped = ['Type your message... (type /', 'for commands)'];

it.each([46, 48, 50, 54, 56, 58, 60, 64])('reads the grey MiMo welcome hint at %i columns', async cols => {
  const parts = cols === 46 ? ['Type your message... (type', '/ for commands)'] :
    cols <= 50 ? wrapped : cols < 64 ? ['Type your message... (type / for', 'commands)'] : [welcome];
  const view = await capture('mimo', { ...mimoWelcome(cols, parts), bodyInk: colours.grey });
  expect(mimo.nudge!.inputProof!(view).span?.marker).toEqual({ row: 1, column: 11 });
  expect(nudgeVerdict(mimo, view)).toEqual({ ready: true });
  expect(mimo.nudge!.readiness({ ...view, exactEmpty: true })).toBe('ready');
  expect(mimo.nudge!.readiness({ ...view, proveDraft: true, whenBusy: 'queue' })).toBe('unknown');
  expect(suggestionBeforeEdit(view)).toBe(parts.join('\n'));
  expect(suggestionBeforeEdit({ ...view, viewerEchoPending: true })).toBeUndefined();
});

it('keeps the narrow edge exception specific to a complete inset MiMo welcome box', async () => {
  const start = mimoWelcome(46, '');
  const view = await capture('mimo', start);
  expect(ready('mimo', view)).toBe(true);
  expect(ready('opencode', view)).toBe(false);
  expect(barComposerGeometry(view.rows, view.styled, 'mimo')).toBeUndefined();
  for (const options of [mimoWelcome(45, ''), { ...start, cols: 50 }, { ...start, indent: 7 },
    { ...start, indent: 2, x: 5, end: 39, margin: [] }]) {
    expect(mimo.input!.composerVisible!(await capture('mimo', options))).toBe(false);
  }
});

it.each([
  wrapped, [grey(wrapped[0]!), wrapped[1]!], [wrapped[0]!, grey(wrapped[1]!)],
  [grey(wrapped[0]!), grey('for ') + 'c' + grey('ommands)')],
  [grey('Type your message... (typ'), grey('e / for commands)')],
  [grey(wrapped[0]!), grey('for commands)!')], [grey(wrapped[0]!), grey(wrapped[1]!), ''],
  [grey('Try the other route'), grey('tomorrow  (Tab to accept)')],
])('protects a personal or unrecognised wrapped MiMo draft (%#)', async (...parts) => {
  const view = await capture('mimo', mimoWelcome(50, parts));
  expect(mimo.nudge!.readiness(view)).toBe('draft');
  expect(suggestionBeforeEdit(view)).toBeUndefined();
});

it('ignores a blank second row only after the wrapped hint was proved', async () => {
  const view = await capture('mimo', mimoWelcome(50, ['Indigo   ', '   '], 17));
  const check = { ...view, expectedDraft: 'Indigo', requireDraftEnd: true };
  expect(ready('mimo', { ...check, suggestionBeforePaste: wrapped.join('\n') })).toBe(true);
  for (const suggestionBeforePaste of [undefined, null, welcome, shortHint, 'some\nother hint']) {
    expect(ready('mimo', { ...check, suggestionBeforePaste })).toBe(false);
  }
  for (const after of [['Indigo!', '   '], ['Indigo', 'x'], ['Indigo', '  ', ' ']]) {
    expect(ready('mimo', { ...check, ...await capture('mimo', mimoWelcome(50, after, 17)),
      suggestionBeforePaste: wrapped.join('\n') })).toBe(false);
  }
});

it('requires the visible caret on the first cell of the wrapped MiMo hint', async () => {
  const view = await capture('mimo', { ...mimoWelcome(50, wrapped), bodyInk: colours.grey });
  for (const altered of [{ cursor: { x: 10, y: 1 } }, { cursor: { x: 12, y: 1 } },
    { cursor: { x: 11, y: 2 } }, { cursorHidden: true }, { cursor: undefined }, { styled: undefined }]) {
    const changed = { ...view, ...altered };
    expect(ready('mimo', changed)).toBe(false);
    expect(suggestionBeforeEdit(changed)).toBeUndefined();
  }
});

it('finds the MiMo welcome editor by column with moving cells to its left', async () => {
  const options = { cols: 180, indent: 52, end: 127, prior: [], x: 55,
    margin: ['  ✦', '    界 ✧', '✶', '   ✦', '         ✧'],
    body: 'Type your message... (type / for commands)', bodyInk: colours.grey };
  const view = await capture('mimo', options);
  expect(mimo.nudge!.inputProof!(view).span?.marker).toEqual({ row: 1, column: 55 });
  expect(mimo.input!.composerVisible!(view)).toBe(true);
  expect(nudgeVerdict(mimo, view)).toEqual({ ready: true });
  expect(ready('mimo', { ...view, cursor: { x: 54, y: 1 } })).toBe(false);
  expect(opencode.input!.composerVisible!(view)).toBe(false);
  for (const moved of [0, 1, 2, 3, 4]) {
    const rows = view.rows.map((row, i) => i === moved ? ' ' + row : row);
    expect(mimo.input!.composerVisible!({ rows, cursor: view.cursor })).toBe(false);
  }
});

it.each(['key gap', 'caption gap', 'padding'])('reads both MiMo shortcut rows through a moving %s', async state => {
  const footer = ' '.repeat(9) + 'tab change modectrl+p         @ insert     $ examples /';
  const labels = ' '.repeat(24) + 'settings       item                    commands';
  const pieces = ['a'.repeat(54), 'Done'];
  const view = await capture('mimo', { cols: 80, indent: 8, end: 72, body: pieces,
    footer: state === 'key gap' ? footer.replace('tab ', 'tab⠖') : footer,
    after: [state === 'caption gap' ? labels.replace(' item', '✶item') : labels + (state === 'padding' ? '    ⠉' : '')] });
  expect(mimo.input!.submit!.matchBox!(view, pieces.join(' '), null)).toBe('visible');
});

it.each(['shortcut', 'spacer'])('recognises a full MiMo editor with decoration in the %s', async state => {
  const pieces = ['a'.repeat(70), 'b'.repeat(70), 'Finish'];
  const body = 'x'.repeat(100) + pieces.join('');
  const view = await capture('mimo', { cols: 120, indent: 23, end: 98, prior: [], body: pieces,
    footer: '   tab select mode  ctrl+p' + (state === 'shortcut' ? '⠈' : ' ') + 'settings',
    after: state === 'spacer' ? ['  ✦'] : [] });
  expect(mimo.input!.submit!.matchBox!({ ...view, viewportRows: 9 }, body, new Set())).toBe('folded');
});

it('reads MiMo interrupt controls across a painted space', async () => {
  const view = await capture('mimo', { footer: '   ·  esc⠉interrupt  tab switch mode  ctrl+p settings' });
  expect(mimo.nudge!.readiness({ ...view, whenBusy: 'skip' })).toBe('busy');
  expect(latestResult(view.styled, signatureFor('mimo')!)).toMatchObject({ found: false, reason: 'busy' });
});

it('recognises the MiMo shortcuts between a grey hint and a decorated blank row', async () => {
  const view = await capture('mimo', { ...mimoWelcome(80, 'Try a sample'), bodyInk: colours.grey,
    footer: '   tab switch✧mode  ctrl+p settings', after: ['   ⠈'] });
  expect(ready('mimo', { ...view, cursor: undefined })).toBe(true);
});

it('ignores both margins of the inset MiMo block', async () => {
  const key = mimo.nudge!.composerBlock!;
  const options = { cols: 80, indent: 8, end: 72, body: line };
  const plain = await capture('mimo', options);
  const painted = await capture('mimo', { ...options, margin: [' ✦', '  界', '   ✧', ' ✦', '  界'],
    starColumns: [75, 76, 77, 78, 79] });
  expect(key(painted.rows)).toBe(key(plain.rows));
});

it.each([line, 'Build · MiMo-Local'])('keeps a change inside the MiMo block in %s', async text => {
  const key = mimo.nudge!.composerBlock!;
  const { rows } = await capture('mimo', { cols: 80, indent: 8, end: 72, body: line });
  const changed = rows.map(row => row.replace(text, text.replace(' ', '⠖')));
  expect(key(changed)).not.toBe(key(rows));
});

it('keeps side text beside the MiMo conversation block', async () => {
  const key = mimo.nudge!.composerBlock!;
  const plain = await capture('mimo', { cols: 80, indent: 2, end: 65 });
  const panel = plain.rows.map(row => row.includes('Build ·') ? row.padEnd(70) + 'Project' : row);
  expect(key(panel)).not.toBe(key(plain.rows));
});

it('ignores painted gaps and trailing artwork below the MiMo block but keeps changes to controls', async () => {
  const key = mimo.nudge!.composerBlock!;
  const { rows } = await capture('mimo', { footer: '   tab switch mode  ctrl+p settings' });
  expect(key(rows.map(row => row.replace('ctrl+p settings', 'ctrl+p⠖settings')))).toBe(key(rows));
  expect(key([...rows, '', '   ✧'])).toBe(key(rows));
  expect(key(rows.map(row => row.replace('settings', 'se✧tings')))).not.toBe(key(rows));
  expect(key([...rows, '  Choose a file'])).not.toBe(key(rows));
});

it('recognises a busy MiMo block through a painted gap while its spinner changes', async () => {
  const key = mimo.nudge!.composerBlock!;
  const { rows } = await capture('mimo', { busy: true });
  const repaint = rows.map(row => row.replace('·∙  esc interrupt', '∙   esc⠖interrupt'));
  expect(key(repaint)).toBe(key(rows));
  expect(key(repaint)).toContain('esc interrupt');
});

it('reads a MiMo reply when the decorated editor edge is at the reply indent', async () => {
  const answer = '     The garden is ready.';
  const view = await capture('mimo', { cols: 80, indent: 5, end: 75, prior: [answer, completed('mimo'), ''],
    margin: [' ✦', ' ⠖', ' ✧', '  ✦'] });
  expect(latestResult(view.styled, signatureFor('mimo')!)).toMatchObject({ found: true, answer: [answer] });
});

it('distinguishes a MiMo welcome star at the answer indent from a star in a reply', async () => {
  const box = mimoWelcome(80, '');
  const margin = '     ✧';
  const welcome = await capture('mimo', { ...box, prior: [margin + '    Sample editor'], margin: [margin, margin] });
  const signature = signatureFor('mimo')!;
  expect(latestResult(welcome.styled, signature)).toMatchObject({ found: false, reason: 'no-answer' });
  const answer = margin + ' A sample result.';
  const reply = await capture('mimo', { ...box, prior: [answer, completed('mimo'), ''] });
  expect(latestResult(reply.styled, signature)).toMatchObject({ found: true, answer: [answer] });
});

it('keeps the MiMo welcome editor quiet when a distant star appears beside the top row', async () => {
  const options = { cols: 180, indent: 52, end: 127, prior: [] };
  const clear = await capture('mimo', options);
  const stars = await capture('mimo', { ...options, starColumns: [options.end + 9] });
  expect(ready('mimo', stars)).toBe(true);
  expect(mimo.nudge!.idlePane!(stars)).toBe(mimo.nudge!.idlePane!(clear));
});

it('ignores a star past the last input cell only on the MiMo welcome screen', async () => {
  const end = 127;
  const options = { cols: 180, indent: 52, end, prior: [], starColumns: [end + 9, end] };
  const inside = await capture('mimo', { ...options, starColumns: [end + 9, end - 1] });
  expect(nudgeVerdict(mimo, inside)).toEqual({ ready: false, reason: 'draft' });
  expect(ready('mimo', await capture('mimo', { ...options, indent: 2 }))).toBe(false);
  expect(ready('opencode', await capture('opencode', options))).toBe(false);
  const outside = await capture('mimo', options);
  expect(nudgeVerdict(mimo, outside)).toEqual({ ready: true });
  expect(mimo.nudge!.idlePane!(inside)).not.toBe(mimo.nudge!.idlePane!(outside));
});

it.each(['opencode', 'mimo'] as const)('%s requires the complete visible editor line inside a proved pane', async agent => {
  expect(ready(agent, { ...await capture(agent, { body: line }), expectedDraft: line,
    requireDraftEnd: true })).toBe(true);
  const suffix = line.padEnd(105) + 'keep for later';
  const partial = await capture(agent, { body: suffix, end: 102, x: 5 + line.length });
  expect(ready(agent, { ...partial, expectedDraft: line, requireDraftEnd: true })).toBe(false);
  expect(readBarInput(partial).span).toBeUndefined();
  const foot = partial.rows.findIndex(row => row.startsWith('  ╹▀'));
  const wrapped = partial.styled.map((row, index) => ({ ...row,
    wrapped: [foot - 4, foot - 2, foot - 1, foot, foot + 1].includes(index),
    wrapPadding: [foot, foot + 1].includes(index) ? 53 : 0 }));
  expect(ready(agent, { ...partial, styled: wrapped, expectedDraft: line, requireDraftEnd: true })).toBe(false);
});

const padding = ' '.repeat(70);

it('treats one painted MiMo row as empty at its start, including during a turn', async () => {
  const options = { cols: 80, body: padding, x: 5 };
  const idle = await capture('mimo', options);
  expect(mimo.nudge!.inputProof!(idle).span?.occupied).toBe(false);
  expect(mimo.nudge!.readiness({ ...idle, exactEmpty: true })).toBe('ready');
  expect(mimo.nudge!.readiness({ ...idle, expectedDraft: line })).toBe('draft');
  expect(mimo.nudge!.readiness({ ...idle, cursorHidden: true })).toBe('unknown');
  const active = await capture('mimo', { ...options, busy: true });
  expect(mimo.nudge!.readiness({ ...active, whenBusy: 'queue' })).toBe('queue');
  expect(mimo.nudge!.readiness({ ...active, whenBusy: 'skip' })).toBe('busy');
  expect(mimo.nudge!.readiness({ ...active, exactEmpty: true })).toBe('busy');
  const wrapped = await capture('mimo', { ...options, footer: '   · esc 2K/800K (1%) · $0.01 tab switch ctrl+p',
    after: ['   interrupt  mode  settings'] });
  expect(mimo.nudge!.readiness(wrapped)).toBe('busy');
});

it.each([
  { body: padding, x: 4 }, { body: padding, x: 6 }, { body: padding, x: 75 },
  { body: [padding, padding], x: 5 }, { body: padding + 'x', x: 5 }, { body: padding + '\u00a0', x: 5 },
])('preserves a MiMo draft with a displaced caret, extra row or non-space (%#)', async options => {
  const view = await capture('mimo', { cols: 80, ...options });
  expect(mimo.nudge!.inputProof!(view).span?.occupied).toBe(true);
  expect(mimo.nudge!.readiness({ ...view, proveDraft: true, whenBusy: 'queue' })).toBe('draft');
  expect(nudgeVerdict(mimo, { ...view, mailbox: true })).toEqual({ ready: false, reason: 'draft' });
});

it('keeps a painted row of spaces in OpenCode even at the first column', async () => {
  const view = await capture('opencode', { cols: 80, body: padding, x: 5 });
  expect(opencode.nudge!.inputProof!(view).span?.occupied).toBe(true);
  expect(opencode.nudge!.readiness(view)).toBe('draft');
});

it.each(['opencode', 'mimo'] as const)('%s holds an ambiguous trailing typed space', async agent => {
  const view = await capture(agent, { body: line + '   ', x: 5 + line.length });
  expect(ready(agent, { ...view, expectedDraft: line, requireDraftEnd: true })).toBe(false);
});

it.each(['opencode', 'mimo'] as const)('%s does not treat a grey suggestion as a pasted echo', async agent => {
  const view = await capture(agent, { body: line, bodyInk: colours.grey, x: 5 + line.length });
  expect(ready(agent, { ...view, expectedDraft: line, requireDraftEnd: true })).toBe(false);
});

it.each(['opencode', 'mimo'] as const)('%s rejects an old editor after a later completed reply', async agent => {
  const view = await capture(agent, { body: line,
    prior: ['  ┃  Prior request', '     Earlier answer.', completed(agent), ''],
    after: ['', '     Notes updated.', completed(agent)] });
  expect(ready(agent, { ...view, expectedDraft: line, requireDraftEnd: true })).toBe(false);
  const result = latestResult(view.styled, signatureFor(agent)!);
  expect(result.found && result.answer.join('\n').includes('Notes updated.')).toBe(true);
});

it('judges the latest MiMo build regardless of its model label', async () => {
  const current = await capture('mimo', { prior: ['     ▣  Build · Local', ''], mode: 'Build · Local', busy: true });
  expect(mimo.nudge!.readiness({ ...current, whenBusy: 'skip' })).toBe('busy');
  const historical = await capture('mimo', { prior: ['     ▣  Build · MiMo-Local', '',
    '  ┃  The next request', '     Done.', completed('mimo'), ''] });
  expect(mimo.nudge!.readiness({ ...historical, whenBusy: 'skip' })).toBe('ready');
});

it('requires the whole MiMo queue control within the editor pane', async () => {
  const prior = ['     ▣  Build · MiMo-Local', ''];
  const entirelyOutside = '   ·'.padEnd(98) + ink(colours.typed, 'esc') + ' ' +
    ink(colours.grey, 'interrupt') + '  tab switch mode  ctrl+p settings';
  const split = '   ·  ' + ink(colours.typed, 'esc') + ' ' + ink(colours.grey, 'interrupt') +
    ' '.repeat(79) + 'tab switch mode  ctrl+p settings';
  const pane = (footer: string) => capture('mimo', { cols: 170, end: 94, prior, footer });
  expect(mimo.nudge!.readiness({ ...await pane(entirelyOutside), whenBusy: 'queue' })).toBe('ready');
  expect(mimo.nudge!.readiness({ ...await pane(split), whenBusy: 'queue' })).toBe('busy');
});

it.each(['opencode', 'mimo'] as const)('%s keeps a fitting question below a punctuated notice', agent => {
  for (const notice of ['Workspace saved.', '     Workspace saved.']) {
    expect(detectPrompt([...question, notice].join('\n'), agent)?.options).toEqual([
      'Small', 'Large', 'Type your own answer']);
  }
});

it.each(['opencode', 'mimo'] as const)('%s uses a configured replacement composer despite old bar history', async agent => {
  const old = await capture(agent, { end: 47, after: ['Note for tomorrow',
    'Write a note'.padEnd(53) + 'Enter to send'] });
  const signature = compileSignatures([{ name: agent,
    composer: { text: '^Write a note +Enter to send$' }, answer: { start: { text: '^Note ' } } }]).signatures[0]!;
  const replacement = old.styled.findIndex(row => row.text === 'Note for tomorrow');
  expect(replacement).toBeGreaterThan(0);
  expect(latestResult(old.styled.slice(replacement, replacement + 2), signature)).toMatchObject({ found: true });
  expect(latestResult(old.styled, signature)).toMatchObject({ found: true, answer: ['Note for tomorrow'] });
});

it.each(['opencode', 'mimo'] as const)('%s keeps the full answer under a configured short composer', async agent => {
  const answer = 'Note ' + 'a'.repeat(42) + '     final words';
  const view = await capture(agent, { end: 47, after: [answer, 'Write a note'] });
  const signature = compileSignatures([{ name: agent,
    composer: { text: '^Write a note$' }, answer: { start: { text: '^Note ' } } }]).signatures[0]!;
  expect(latestResult(view.styled, signature)).toMatchObject({ found: true, answer: [answer] });
});

it.each([
  { agent: 'mimo', name: 'a blank box with the caret one cell off', options: { x: 4 }, draft: false },
  { agent: 'mimo', name: 'a blank box of two rows', options: { body: ['', ''] }, draft: false },
  { agent: 'mimo', name: 'a grey suggestion during a turn',
    options: { body: grey(line) + '  ' + grey(accept), x: 5, busy: true }, draft: false },
  { agent: 'mimo', name: 'typed text during a turn', options: { body: line, busy: true }, draft: true },
  { agent: 'mimo', name: 'typed text while idle', options: { body: line }, draft: true },
  { agent: 'mimo', name: 'the suggestion typed out', options: { body: `${line}  ${accept}`, x: 5 }, draft: true },
  { agent: 'opencode', name: 'a blank box with the caret one cell off', options: { x: 6 }, draft: false },
  { agent: 'opencode', name: 'a blank box of two rows', options: { body: ['', ''] }, draft: false },
  { agent: 'opencode', name: 'typed text during a turn', options: { body: line, busy: true }, draft: true },
  { agent: 'opencode', name: 'typed text while idle', options: { body: line }, draft: true },
] as { agent: BarAgent; name: string; options: BarOptions; draft: boolean }[])(
  'tells a personal draft from $name in $agent', async ({ agent, options, draft }) => {
    const view = await capture(agent, options);
    const module = agent === 'opencode' ? opencode : mimo;
    const reading = module.nudge!.readiness({ ...view, whenBusy: 'queue', proveDraft: true });
    expect(reading === 'draft').toBe(draft);
  });
