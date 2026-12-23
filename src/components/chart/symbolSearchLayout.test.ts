import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// Guards the modal layout: in a max-height flex column, any section without
// shrink-0 gets squeezed and the tabs row is clipped under the search input.
const src = readFileSync(new URL('./SymbolSearchModal.tsx', import.meta.url), 'utf8');

function classOf(marker: string): string {
  const i = src.indexOf(marker);
  assert.ok(i >= 0, `missing ${marker}`);
  const m = /className="([^"]*)"/.exec(src.slice(i));
  assert.ok(m);
  return m[1];
}

test('symbol search header, input and tabs rows never shrink', () => {
  assert.match(classOf('{/* Header */}'), /\bshrink-0\b/);
  assert.match(classOf('{/* Search Input */}'), /\bshrink-0\b/);
  assert.match(classOf('data-testid="symbol-search-tabs"'), /\bshrink-0\b/);
});

test('symbol search result list is the only scrolling, shrinking section', () => {
  const list = classOf('ref={listRef}');
  assert.match(list, /\bmin-h-0\b/);
  assert.match(list, /\boverflow-y-auto\b/);
});

test('symbol search uses only theme tokens for colors', () => {
  assert.doesNotMatch(src, /#[0-9a-fA-F]{3,8}\b(?![^"]*\))/);
});
