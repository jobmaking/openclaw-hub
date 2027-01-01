'use strict';
// Stable, presentation-only tokens. Unknown agents use their initials and a
// deterministic accessible tone; the chosen color never depends on a name.
const palette = [
  '#57DFCA', '#FFAC76', '#83B3FF', '#C3A4FF', '#7FDCF9', '#88DB95', '#FAD06F',
  '#F898C9', '#B9DD72', '#FF9690', '#74B8F4', '#F7A3AA', '#98CBFF', '#F6BD72',
  '#8FE1DB', '#9DABFF', '#FFD88F', '#AFDDF3', '#DDADF8',
];
function agentDesign(id) {
  let hash = 0;
  for (const ch of String(id)) hash = (Math.imul(hash, 31) + ch.codePointAt(0)) >>> 0;
  return { glyph: 'initials', tone: palette[hash % palette.length] };
}
module.exports = { agentDesign };
