'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { release, isNewer } = require('../workspace.cjs');

test('Community interface versions participate in the manual update check', () => {
  for (const value of ['1.10.3-community.1', '2.0.0-community.12', '1.10.3']) assert.equal(release(value), value);
  for (const value of ['v1.10.3', '1.10', '1.10.3-beta', '../1.10.3-community.1', null, {}]) assert.equal(release(value), '');
  assert(isNewer('1.11.0-community.1', '1.10.3-community.1'));
  assert(isNewer('1.10.3-community.2', '1.10.3-community.1'));
  assert(!isNewer('1.10.3-community.1', '1.10.3-community.1'));
  assert(!isNewer('1.10.2-community.9', '1.10.3-community.1'));
  assert(!isNewer('invalid', '1.10.3-community.1'));
});
