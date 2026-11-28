import { AsyncLocalStorage } from 'node:async_hooks';
import type { CompiledDialog } from './dialogs.js';
import type { CompiledSignature } from './reasoning.js';

/** Timers, terminal callbacks and requests read the owning daemon's current rules. */
export const readingContext = new AsyncLocalStorage<{
  agents(): readonly CompiledSignature[];
  dialogs(): readonly CompiledDialog[];
  overBudget(kind: 'agent' | 'dialog', name: string, builtIn: boolean): void;
}>();
