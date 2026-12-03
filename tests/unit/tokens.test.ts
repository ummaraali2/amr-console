import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { color, font, layout, spacingUnitPx, typeScale } from '../../src/design/tokens';

const css = readFileSync(new URL('../../src/index.css', import.meta.url), 'utf8');

const kebab = (key: string): string => key.replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);

/** Value of `--name: value;` inside the @theme block, or undefined. */
function themeVar(name: string): string | undefined {
  const theme = /@theme\s*\{([\s\S]*?)\n\}/.exec(css)?.[1] ?? '';
  const escaped = name.replace(/[-]/g, '\\-');
  return new RegExp(`^\\s*${escaped}:\\s*([^;]+);`, 'm').exec(theme)?.[1]?.trim();
}

describe('index.css mirrors design/tokens.ts', () => {
  it.each(Object.entries(color))('color %s', (key, value) => {
    expect(themeVar(`--color-${kebab(key)}`)?.toLowerCase()).toBe(value.toLowerCase());
  });

  it.each(Object.entries(typeScale))('type %s', (key, { size, lineHeight }) => {
    expect(themeVar(`--text-${key}`)).toBe(`${size}px`);
    expect(themeVar(`--text-${key}--line-height`)).toBe(`${lineHeight}px`);
  });

  it.each(Object.entries(layout))('layout %s', (key, px) => {
    expect(themeVar(`--spacing-${kebab(key)}`)).toBe(`${px}px`);
  });

  it('spacing unit', () => {
    expect(themeVar('--spacing')).toBe(`${spacingUnitPx}px`);
  });

  it.each(Object.entries(font))('font %s', (key, stack) => {
    expect(themeVar(`--font-${key}`)).toBe(stack);
  });

  it('defines no color outside the token set', () => {
    const defined = [...css.matchAll(/^\s*--color-([a-z-]+):\s*(?!initial)/gm)].map((m) => m[1]);
    expect(defined.sort()).toEqual(Object.keys(color).map(kebab).sort());
  });
});
