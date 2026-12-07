import test from 'node:test';
import assert from 'node:assert/strict';
import { diffSchemas, discoverFields, inferFieldType, parseCheckpoint, schemaVersion, serializeCheckpoint } from '../src/connectors/sdk';

test('checkpoints round-trip and reject malformed state', () => {
  const checkpoint = { cursor: 'abc', watermark: '2026-07-12T12:00:00.000Z', pages: 3 };
  assert.deepEqual(parseCheckpoint(serializeCheckpoint(checkpoint)), checkpoint);
  assert.equal(parseCheckpoint('{not json'), null);
  assert.equal(parseCheckpoint({ watermark: 'yesterday' }), null);
  assert.equal(parseCheckpoint(null), null);
  // serialising a malformed checkpoint must fail loudly rather than write corrupt state
  assert.throws(() => serializeCheckpoint({ watermark: 'not-a-date' } as never));
});

test('schema version is stable across field ordering and changes with type', () => {
  const a = [
    { name: 'id', type: 'string' as const, nullable: false },
    { name: 'updated', type: 'timestamp' as const, nullable: true },
  ];
  const b = [...a].reverse();
  assert.equal(schemaVersion(a), schemaVersion(b));
  assert.notEqual(schemaVersion(a), schemaVersion([{ ...a[0]!, type: 'number' as const }, a[1]!]));
});

test('discovery records unknown fields and nullability instead of dropping them', () => {
  const fields = discoverFields([{ name: 'id', type: 'string', nullable: false }], [
    { id: '1', surprise: 4, when: '2026-07-12T12:00:00.000Z' },
    { id: '2', surprise: null },
  ]);
  const byName = new Map(fields.map((field) => [field.name, field]));
  assert.equal(byName.get('surprise')?.nullable, true);
  assert.equal(byName.get('when')?.type, 'timestamp');
  assert.equal(byName.get('id')?.nullable, false);
});

test('inferred field types cover provider payload shapes', () => {
  assert.equal(inferFieldType(1), 'number');
  assert.equal(inferFieldType(true), 'boolean');
  assert.equal(inferFieldType([1]), 'object');
  assert.equal(inferFieldType({}), 'object');
  assert.equal(inferFieldType('2026-07-12T12:00:00Z'), 'timestamp');
  assert.equal(inferFieldType('hello'), 'string');
});

test('schema diff reports additions, removals and type changes', () => {
  const changes = diffSchemas(
    [
      { name: 'id', type: 'string', nullable: false },
      { name: 'amount', type: 'string', nullable: true },
    ],
    [
      { name: 'id', type: 'string', nullable: false },
      { name: 'amount', type: 'number', nullable: true },
      { name: 'currency', type: 'string', nullable: true },
    ],
  );
  assert.ok(changes.some((change) => change.change === 'type_changed' && change.field === 'amount'));
  assert.ok(changes.some((change) => change.change === 'added' && change.field === 'currency'));
});
