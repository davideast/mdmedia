import { expect, test } from 'bun:test';
import config from '../../studio/firestore.indexes.json';

// The queries in studio/src/lib/retention-sweep.ts. Pyric and Firestore refuse
// them without these indexes, and then nothing expires.
test.each([
  ['narrations', ['ownerUid', 'createdAt']],
  ['narrations', ['ownerUid', 'expiresAt']],
  ['mediaItems', ['ownerUid', 'type', 'createdAt']],
  ['mediaItems', ['ownerUid', 'expiresAt']],
])('indexes the retention query on %s by %p', (collection, paths) => {
  const ascending = paths.map((fieldPath) => ({ fieldPath, order: 'ASCENDING' }));
  const matches = config.indexes.filter((index) => index.collectionGroup === collection && JSON.stringify(index.fields) === JSON.stringify(ascending));
  expect(matches).toHaveLength(1);
});
