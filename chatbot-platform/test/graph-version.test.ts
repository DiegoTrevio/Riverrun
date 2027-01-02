import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CURRENT_GRAPH_VERSION, usableGraphVersion } from '../src/graph-version.js';

test('una versión de Meta retirada o mal escrita se cambia por la vigente; una viva se respeta', () => {
  for (const v of ['v21.0', 'v24.0', '21.0', '', undefined, 'latest', 'v25.0/../me']) assert.equal(usableGraphVersion(v), CURRENT_GRAPH_VERSION, String(v));
  assert.equal(usableGraphVersion('v25.0'), 'v25.0');
  assert.equal(usableGraphVersion('v30.0'), 'v30.0');
  assert.equal(usableGraphVersion('26.0'), 'v26.0');
});
