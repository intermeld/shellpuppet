import type { PromptShape } from '../types.js';
import { reading } from './reading.js';

export const selectedOption = /^\s*(?:│\s*)?❯\s*(\d+)\.\s+\S/;

export const prompts: PromptShape[] = [{
  kind: 'rows', numbered: selectedOption, marker: /❯/,
  composer: new RegExp(reading.composer.text!),
}];
