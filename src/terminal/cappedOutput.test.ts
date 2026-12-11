import { describe, it, expect } from 'vitest';
import { CappedOutput } from './cappedOutput.js';

describe('CappedOutput', () => {
  it('returns everything under the cap', () => {
    const o = new CappedOutput(100);
    o.append('hello ');
    o.append('world');
    expect(o.result(0)).toBe('hello world');
    expect(o.result(1)).toBe('hello world');
  });

  it('keeps the head and the true tail however many times it is cut', () => {
    const o = new CappedOutput(1000);
    for (let i = 0; i < 500; i++) o.append(`line ${i}\n`);
    const out = o.result(0);
    expect(out.startsWith('line 0\n')).toBe(true);
    expect(out.endsWith('line 499\n')).toBe(true);
    expect(out).toContain('output truncated');
    expect(out.length).toBeLessThan(1000 + 200);
  });

  it('shows the tail of a failed command that was cut', () => {
    const o = new CappedOutput(1000);
    for (let i = 0; i < 500; i++) o.append(`line ${i}\n`);
    o.append('Error: boom\n');
    const out = o.result(2);
    expect(out.startsWith('... (command exited 2; head dropped')).toBe(true);
    expect(out.endsWith('Error: boom\n')).toBe(true);
    expect(out).not.toContain('line 0\n');
  });

  it('stays bounded under an endless stream', () => {
    const o = new CappedOutput(10_000);
    for (let i = 0; i < 20_000; i++) o.append('y\n');
    expect(o.result(0).length).toBeLessThan(10_200);
  });
});
