/** Synthetic idle Claude Code screen, with explicitly drawn continuation rows. */
export function claudeDraft(cols: number, draft: readonly string[], named = false): string[] {
  const rule = '─'.repeat(cols);
  const title = ' sample ─';
  return [named ? '─'.repeat(cols - title.length) + title : rule,
    '❯\u00a0' + (draft[0] ?? ''), ...draft.slice(1).map(line => '  ' + line), rule,
    '  Sample 2.4 ██░░░░░░░░ 20%', '  ⏵⏵ auto mode on (shift+tab to cycle)'];
}

export function completedClaudeTurn(cols: number, draft: readonly string[], named = false): string[] {
  return ['● The garden plan is ready.', '  Shall I sketch the next section?', '', '✻ Cooked for 3s · done 10:00',
    'new task? /clear to save tokens'.padStart(cols - 2), ...claudeDraft(cols, draft, named)];
}
