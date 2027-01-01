'use strict';

// Contract and helper tests for the Work inbox UX changes. They are isolated:
// they read the shipped browser assets, execute the pure filename/date helpers
// in a VM and make no network, account, Gateway or browser dependency.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const root = path.resolve(__dirname, '..');
const source = fs.readFileSync(path.join(root, 'public/work-inbox.js'), 'utf8');
const css = fs.readFileSync(path.join(root, 'public/work-inbox.css'), 'utf8');

function functionSource(name) {
  const start = source.indexOf('function ' + name + '(');
  assert.ok(start >= 0, 'missing function ' + name);
  const open = source.indexOf('{', start);
  let depth = 0;
  for (let i = open; i < source.length; i++) {
    if (source[i] === '{') depth++;
    else if (source[i] === '}' && --depth === 0) return source.slice(start, i + 1);
  }
  throw new Error('unclosed function ' + name);
}

function helpers(...names) {
  const code = names.map(functionSource).join('\n') +
    '\nthis.exports={' + names.join(',') + '};';
  const context = {};
  vm.runInNewContext(code, context);
  return context.exports;
}

test('openFile is exposed and revalidates through the native reader without touching chat or tracking', () => {
  assert.match(source, /open,\s*openFile\b/);
  const body = functionSource('openFile');
  assert.match(body, /callbacks\.readPreview/);
  assert.match(body, /readFile\(value,0\)/);
  assert.match(body, /allowedAgents\.has\(item\.agent\)/);
  assert.match(body, /hadOverview/);
  assert.doesNotMatch(body, /callbacks\.openItem|follow\(|selectAgent|selectSession|state\./);
  assert.match(source, /items:\[delivery\],index:0/);
});

test('incoming questions never switch the current tab automatically', () => {
  const start = source.indexOf('questions(items){');
  assert.ok(start >= 0);
  const end = source.indexOf('\n    },', start);
  const body = source.slice(start, end);
  assert.match(body, /questionItems=items/);
  assert.doesNotMatch(body, /current=|tab\(|seekPosition|savePosition/);
});

test('question visibility outside the agent filter appears before every tab branch', () => {
  const render = functionSource('render');
  const call = render.indexOf('updateOutside(outside)');
  const agenda = render.indexOf("if(current==='agenda')");
  assert.ok(call >= 0 && agenda > call);
  assert.match(source, /tabOutside\.hidden=count<1/);
  assert.match(source, /revealOutside/);
  assert.match(source, /restoreFilter/);
});

test('filename helpers preserve real suffixes and only report explicit versions', () => {
  const { fileVersion, nameParts } = helpers('fileVersion', 'nameParts');
  assert.equal(fileVersion('Informe-proveedores-primavera-revision-03.pdf'), 'rev. 03');
  assert.equal(fileVersion('Informe-proveedores-primavera-revision-02.pdf'), 'rev. 02');
  assert.equal(fileVersion('informe_v2.pdf'), 'v2');
  assert.equal(fileVersion('version 2.1 final.docx'), 'v2.1');
  assert.equal(fileVersion('Plan-trimestral-de-compras.xlsx'), '');
  assert.equal(fileVersion('Acta-de-reunion.docx'), '');
  assert.equal(fileVersion('informe final.pdf'), '');

  for (const name of [
    'Informe-proveedores-primavera-revision-03.pdf',
    'Informe-semana-20.pdf',
    'Acta-de-reunion.docx',
    'un-nombre-muy-largo-sin-extension-clara',
  ]) {
    const [head, tail] = nameParts(name);
    assert.equal(head + tail, name);
    if (name.length > 20) {
      assert.ok(tail.length >= 7 && tail.length <= 20, name + ' tail=' + tail);
      assert.ok(head.length > 0);
    } else {
      assert.equal(tail, '');
    }
  }
  const [, longTail] = nameParts('Informe-proveedores-primavera-revision-03.pdf');
  assert.match(longTail, /-?03\.pdf$/);
});

test('delivery date uses the file timestamp first and never invents one', () => {
  const { deliveryDate, validTime } = helpers('validTime', 'deliveryDate');
  assert.equal(validTime('2026-12-31T12:00:00Z'), Date.parse('2026-12-31T12:00:00Z'));
  assert.equal(validTime(''), 0);
  assert.deepEqual(
    { ...deliveryDate({ file: { createdAt: 1000 }, updatedAt: 9000 }) },
    { value: 1000, fromFile: true },
  );
  assert.deepEqual(
    { ...deliveryDate({ file: { at: 2000, createdAt: 1000 }, updatedAt: 9000 }) },
    { value: 2000, fromFile: true },
  );
  assert.deepEqual(
    { ...deliveryDate({ file: {}, updatedAt: 9000 }) },
    { value: 9000, fromFile: false },
  );
  assert.equal(deliveryDate({ file: {} }), null);
});

test('review and active groups match the native contract without inferring success', () => {
  assert.match(source, /'Archivos recientes'/);
  assert.match(source, /'Chats ejecutándose'/);
  assert.match(source, /'Encargos seguidos'/);
  assert.match(source, /'Terminados con entrega'/);
  assert.match(source, /finished=tracks\.filter\(item=>item\.status==='delivered'\)/);
  assert.match(source, /following=tracks\.filter\(item=>item\.status!=='delivered'\)/);
  assert.doesNotMatch(source, /aprobad[ao]|más reciente/i);
});

test('new controls keep 44px targets and the suffix stays visible while the name truncates', () => {
  assert.match(css, /\.work-outside \.work-action\{[^}]*min-height:44px/);
  assert.match(css, /\.work-tab-outside\{/);
  assert.match(css, /\.work-file-name\{[^}]*white-space:nowrap/);
  assert.match(css, /\.work-file-name-head\{[^}]*overflow:hidden[^}]*text-overflow:ellipsis/);
  assert.match(css, /\.work-file-name-tail\{[^}]*flex:none/);
  assert.match(css, /\.work-file-date\{/);
  assert.match(css, /\.work-file-version\{/);
});
