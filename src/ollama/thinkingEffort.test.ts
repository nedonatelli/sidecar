import { describe, it, expect, beforeEach } from 'vitest';
import {
  EFFORT_REJECTED,
  __resetEffortRefusedForTests,
  __resetThinkingEffortLogForTests,
  effectiveThinkingEffort,
  effortRefusedFor,
  ollamaPickerLevels,
  parseThinkingEffort,
  readOllamaThinkingValues,
  recordEffortRefused,
  resolveAnthropicEffort,
  resolveOllamaThink,
  resolveReasoningEffort,
} from './thinkingEffort.js';

beforeEach(() => {
  __resetThinkingEffortLogForTests();
  __resetEffortRefusedForTests();
});

describe('parseThinkingEffort', () => {
  it('keeps a known level and turns anything else into default', () => {
    expect(parseThinkingEffort('xhigh')).toBe('xhigh');
    expect(parseThinkingEffort('off')).toBe('off');
    expect(parseThinkingEffort('HIGH')).toBe('default');
    expect(parseThinkingEffort('')).toBe('default');
    expect(parseThinkingEffort(undefined)).toBe('default');
    expect(parseThinkingEffort(3)).toBe('default');
  });
});

describe('effectiveThinkingEffort', () => {
  it('reads the older on/off setting as off only while no level is set', () => {
    expect(effectiveThinkingEffort({})).toBe('default');
    expect(effectiveThinkingEffort({ ollamaDisableThinking: true })).toBe('off');
    expect(effectiveThinkingEffort({ thinkingEffort: 'high', ollamaDisableThinking: true })).toBe('high');
    expect(effectiveThinkingEffort({ thinkingEffort: 'low', ollamaDisableThinking: false })).toBe('low');
  });
});

describe('readOllamaThinkingValues', () => {
  it('reads booleans and level names from /api/show', () => {
    expect(readOllamaThinkingValues({ thinking: { values: [false, true], default: true } })).toEqual([false, true]);
    expect(readOllamaThinkingValues({ thinking: { values: ['low', 'medium', 'high', 'xhigh'] } })).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
    ]);
    expect(readOllamaThinkingValues({ thinking: { values: ['false', 'none', 'max'] } })).toEqual([
      false,
      'none',
      'max',
    ]);
  });

  it('is null when Ollama reports no levels', () => {
    expect(readOllamaThinkingValues({})).toBeNull();
    expect(readOllamaThinkingValues({ thinking: null })).toBeNull();
    expect(readOllamaThinkingValues(null)).toBeNull();
  });
});

describe('resolveOllamaThink', () => {
  const ONOFF = [false, true];
  const MUSE15 = ['low', 'medium', 'high', 'xhigh'];
  const MUSE10 = [false, 'none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'ultra', 'max'];

  it('default sends nothing, whatever the model', () => {
    expect(resolveOllamaThink('default', ONOFF, 'm')).toBeUndefined();
    expect(resolveOllamaThink('default', null, 'm')).toBeUndefined();
  });

  it('off sends false where the model accepts it, or when its levels are unknown', () => {
    expect(resolveOllamaThink('off', ONOFF, 'm')).toBe(false);
    expect(resolveOllamaThink('off', MUSE10, 'm')).toBe(false);
    expect(resolveOllamaThink('off', null, 'm')).toBe(false);
  });

  it('off on a model that cannot stop thinking sends none if listed, else its lowest level', () => {
    expect(resolveOllamaThink('off', ['none', 'low'], 'm')).toBe('none');
    expect(resolveOllamaThink('off', MUSE15, 'm')).toBe('low');
    expect(resolveOllamaThink('off', [], 'm')).toBeUndefined();
  });

  it('a level is sent only when the model lists it', () => {
    expect(resolveOllamaThink('medium', MUSE15, 'm')).toBe('medium');
    expect(resolveOllamaThink('ultra', MUSE10, 'm')).toBe('ultra');
    expect(resolveOllamaThink('max', MUSE15, 'm')).toBeUndefined();
    expect(resolveOllamaThink('high', ONOFF, 'm')).toBeUndefined();
    expect(resolveOllamaThink('high', null, 'm')).toBeUndefined();
  });
});

describe('ollamaPickerLevels', () => {
  it('offers default, off where the model has it, then its levels in order', () => {
    expect(ollamaPickerLevels([false, true])).toEqual(['default', 'off']);
    expect(ollamaPickerLevels(['low', 'medium', 'high', 'xhigh'])).toEqual([
      'default',
      'low',
      'medium',
      'high',
      'xhigh',
    ]);
    expect(ollamaPickerLevels([false, 'low', 'medium', 'xhigh'])).toEqual(['default', 'off', 'low', 'medium', 'xhigh']);
  });

  it('offers the old switch choices when the levels are unknown', () => {
    expect(ollamaPickerLevels(null)).toEqual(['default', 'off']);
  });
});

describe('resolveReasoningEffort (OpenAI-compatible)', () => {
  it('maps off to none and passes levels through', () => {
    expect(resolveReasoningEffort('default', 'gpt-x')).toBeUndefined();
    expect(resolveReasoningEffort('off', 'gpt-x')).toBe('none');
    expect(resolveReasoningEffort('minimal', 'gpt-x')).toBe('minimal');
    expect(resolveReasoningEffort('xhigh', 'gpt-x')).toBe('xhigh');
  });

  it('does not send the Ollama-only ultra', () => {
    expect(resolveReasoningEffort('ultra', 'gpt-x')).toBeUndefined();
  });
});

describe('resolveAnthropicEffort', () => {
  it('sends low for off, none and minimal, since low is the lowest effort', () => {
    expect(resolveAnthropicEffort('off', 'claude-x')).toBe('low');
    expect(resolveAnthropicEffort('none', 'claude-x')).toBe('low');
    expect(resolveAnthropicEffort('minimal', 'claude-x')).toBe('low');
  });

  it('passes low through max, and sends nothing for default or ultra', () => {
    for (const level of ['low', 'medium', 'high', 'xhigh', 'max'] as const) {
      expect(resolveAnthropicEffort(level, 'claude-x')).toBe(level);
    }
    expect(resolveAnthropicEffort('default', 'claude-x')).toBeUndefined();
    expect(resolveAnthropicEffort('ultra', 'claude-x')).toBeUndefined();
  });
});

describe('effort refusals', () => {
  it('are remembered per host and model', () => {
    expect(effortRefusedFor('h1', 'm')).toBe(false);
    recordEffortRefused('h1', 'm', 'reasoning_effort');
    expect(effortRefusedFor('h1', 'm')).toBe(true);
    expect(effortRefusedFor('h2', 'm')).toBe(false);
    expect(effortRefusedFor('h1', 'other')).toBe(false);
  });

  it('are recognized from error bodies that name the field', () => {
    expect(EFFORT_REJECTED.test('Unrecognized request argument supplied: reasoning_effort')).toBe(true);
    expect(EFFORT_REJECTED.test('output_config.effort: Extra inputs are not permitted')).toBe(true);
    expect(EFFORT_REJECTED.test('This model does not support the effort parameter')).toBe(true);
    expect(EFFORT_REJECTED.test('prompt is too long: 250000 tokens')).toBe(false);
  });
});
