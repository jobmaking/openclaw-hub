'use strict';
const test = require('node:test'), assert = require('node:assert/strict');
const { agentDesign } = require('../lib/agent-design');

const luminance = hex => hex.slice(1).match(/../g).reduce((sum, c, i) => {
  const n = parseInt(c, 16) / 255;
  return sum + [.2126, .7152, .0722][i] * (n <= .04045 ? n / 12.92 : Math.pow((n + .055) / 1.055, 2.4));
}, 0);

test('New and existing assignments receive stable initials and accessible tones', () => {
  for (const id of ['unknown', '__proto__', '<span>', 'assistant', 'second']) {
    const { tone, glyph } = agentDesign(id);
    assert.equal(glyph, 'initials');
    assert.match(tone, /^#[0-9A-F]{6}$/);
    for (const bg of ['#0A1922', '#11161F', '#141B26', '#1B2533']) {
      assert.ok((luminance(tone) + .05) / (luminance(bg) + .05) >= 4.5, id);
    }
  }
});

test('Identity is order-independent and returns only presentation fields', () => {
  const ids = ['one', 'two', 'three', 'four'];
  const before = ids.map(agentDesign);
  assert.deepEqual([...ids].reverse().map(agentDesign).reverse(), before);
  for (const value of before) assert.deepEqual(Object.keys(value).sort(), ['glyph', 'tone']);
  const first = agentDesign('one'); first.tone = 'untrusted';
  assert.deepEqual(agentDesign('one'), before[0]);
});
