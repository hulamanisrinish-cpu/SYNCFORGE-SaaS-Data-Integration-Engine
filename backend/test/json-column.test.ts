import test from 'node:test';
import assert from 'node:assert/strict';
import { parseJsonColumn } from '../src/utils/json';

test('returns objects from already-parsed JSON columns unchanged', () => {
  const checkpoint = { cursor: 'abc', pages: 3 };
  assert.equal(parseJsonColumn(checkpoint, null), checkpoint);
  assert.deepEqual(parseJsonColumn([{ name: 'id' }], []), [{ name: 'id' }]);
});

test('parses JSON text and JSON-encoded objects', () => {
  assert.deepEqual(parseJsonColumn('{"cursor":"abc"}', null), { cursor: 'abc' });
  assert.deepEqual(parseJsonColumn('[1,2]', []), [1, 2]);
});

test('falls back instead of throwing on the legacy "[object Object]" value', () => {
  // The exact failure seen in the console: unstringified object written to a text column.
  assert.equal(parseJsonColumn('[object Object]', null), null);
  assert.deepEqual(parseJsonColumn('[object Object]', []), []);
});

test('falls back on malformed JSON, empty strings and nullish values', () => {
  assert.equal(parseJsonColumn('{"broken":', null), null);
  assert.equal(parseJsonColumn('   ', null), null);
  assert.equal(parseJsonColumn(null, null), null);
  assert.equal(parseJsonColumn(undefined, null), null);
  assert.equal(parseJsonColumn(0, null), 0);
  assert.equal(parseJsonColumn(false, null), false);
});
