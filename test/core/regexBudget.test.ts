/**
 * A caller's pattern gets a time budget (`src/core/regexBudget.ts`).
 *
 * The daemon is one event loop. A regular expression that backtracks
 * catastrophically holds it for longer than any timeout the waiter can
 * enforce, because the poll timer that would give up cannot run while the
 * evaluation is running, so `/health`, every other session and the wait's
 * own deadline all stop with it.
 */

import { Script } from 'node:vm';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { findOnScreen } from '../../src/core/find.js';
import { compilePolicy, evaluateCommand } from '../../src/core/policy.js';
import { RegexBudgetError, setDefaultRegexBudgetForTests, withRegexBudget, withSignatureBudget } from '../../src/core/regexBudget.js';
import { REGEX_BUDGET_MS } from '../../src/core/types.js';
import { WaitConditionError, waitFor } from '../../src/core/waiter.js';
import type { WaitTarget } from '../../src/core/waiter.js';
import { TEST_REGEX_BUDGET_MS } from '../regex-budget-setup.js';

/** Exponential backtracking on a string that cannot match. */
const HOSTILE = '^(a+)+$';
const HOSTILE_SCREEN = `${'a'.repeat(30)}!`;

function targetShowing(screen: string): WaitTarget {
  return {
    getScreen: () => screen,
    lastChangeAt: () => Date.now(),
    isExited: () => false,
    hasPainted: () => true,
    lastInput: () => null,
    observePrompt: () => undefined,
    isStalePrompt: () => false,
  };
}

describe('withRegexBudget', () => {
  it('abandons a pattern that overruns, and names it', () => {
    const regex = new RegExp(HOSTILE);
    const startedAt = Date.now();
    expect(() =>
      withRegexBudget(HOSTILE, () => regex.exec(HOSTILE_SCREEN), 200),
    ).toThrow(RegexBudgetError);
    // Abandoned near its budget, not run to completion: this pattern against
    // this string takes minutes.
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  it('returns what an ordinary pattern found, and costs next to nothing', () => {
    const regex = /wor(l)d/;
    const startedAt = Date.now();
    const found = withRegexBudget('wor(l)d', () => regex.exec('hello world'));
    expect(found?.[1]).toBe('l');
    expect(Date.now() - startedAt).toBeLessThan(250);
  });

  it('lets anything else the body throws through unchanged', () => {
    expect(() =>
      withRegexBudget('x', () => {
        throw new TypeError('not a budget problem');
      }),
    ).toThrow(TypeError);
  });
});

describe('the budget at each caller', () => {
  // The product's budget, not the one the suite gives patterns
  // (`test/regex-budget-setup.ts`): these show that each caller abandons a
  // runaway pattern in time with the figure the daemon runs with.
  beforeAll(() => setDefaultRegexBudgetForTests(REGEX_BUDGET_MS));
  afterAll(() => setDefaultRegexBudgetForTests(TEST_REGEX_BUDGET_MS));

  it('limits the retry timeout to the budget left after charging user and system CPU time', () => {
    // Simulate a timeout after 80.001 ms of CPU time without depending on the host clock.
    const cpu = vi.spyOn(process, typeof process.threadCpuUsage === 'function' ? 'threadCpuUsage' : 'cpuUsage')
      .mockReturnValueOnce({ user: 0, system: 0 })
      .mockReturnValueOnce({ user: 70_000, system: 10_001 });
    const run = vi.spyOn(Script.prototype, 'runInContext').mockImplementationOnce(() => {
      throw Object.assign(new Error('Timed out'), { code: 'ERR_SCRIPT_EXECUTION_TIMEOUT' });
    });
    try {
      expect(withSignatureBudget('sample', () => 'read')).toBe('read');
      expect(run.mock.calls.map(([, options]) => options?.timeout)).toEqual([REGEX_BUDGET_MS, REGEX_BUDGET_MS - 81]);
    } finally {
      run.mockRestore();
      cpu.mockRestore();
    }
  });

  it('a wait on a hostile pattern is refused, rather than freezing everything', async () => {
    const startedAt = Date.now();
    const refused = waitFor(targetShowing(HOSTILE_SCREEN), { regex: HOSTILE }, { timeout: 5_000 });
    await expect(refused).rejects.toThrow(WaitConditionError);
    // Abandoned at the product's figure, which the refusal names.
    await expect(refused).rejects.toThrow(`took longer than ${String(REGEX_BUDGET_MS)} ms`);
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  it('the refusal names the pattern, so the caller can fix the right thing', async () => {
    await expect(
      waitFor(targetShowing(HOSTILE_SCREEN), { regex: HOSTILE }, { timeout: 5_000 }),
    ).rejects.toThrow(/\^\(a\+\)\+\$/);
  });

  it('a find on a hostile pattern is refused once, not once per line', () => {
    const startedAt = Date.now();
    expect(() => findOnScreen(Array<string>(40).fill(HOSTILE_SCREEN), HOSTILE)).toThrow(
      expect.objectContaining({ name: 'RegexBudgetError', budgetMs: REGEX_BUDGET_MS }),
    );
    // Forty lines, one budget: a per-line budget would be forty times this.
    expect(Date.now() - startedAt).toBeLessThan(3_000);
  });

  it('a policy rule that will not finish refuses the command rather than hanging', () => {
    const policy = compilePolicy({ mode: 'denylist', deny: [HOSTILE] });
    const startedAt = Date.now();
    const decision = evaluateCommand(policy, HOSTILE_SCREEN);
    expect(decision.allowed).toBe(false);
    expect(decision.reason).toBe('policy.deny[0] did not finish evaluating within its budget.');
    // The refusal does not name the budget, so the time shows it: under the
    // suite's budget the rule could not be abandoned this soon.
    expect(Date.now() - startedAt).toBeLessThan(TEST_REGEX_BUDGET_MS);
  });
});
