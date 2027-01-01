// Read structure only. We never insert the input markup, attributes or styles
// into the app, or navigate a frame to it. The template lives in an inert document.
const HTML = 'http://www.w3.org/1999/xhtml';
const visible = new Set(('article section header footer nav main aside div span p h1 h2 h3 h4 h5 h6 ' +
  'b strong em i u s del ins small sub sup mark br hr blockquote q cite abbr time bdi wbr ' +
  'ul ol li dl dt dd pre code kbd samp figure figcaption table caption thead tbody tfoot tr th td').split(' '));
const omit = new Set(('head title base meta link style script noscript template iframe frame frameset object embed ' +
  'form input button select option textarea datalist canvas video audio source track').split(' '));

function decode(bytes) {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return new TextDecoder('utf-16le').decode(bytes);
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return new TextDecoder('utf-16be').decode(bytes);
  try { return new TextDecoder('utf-8', { fatal: true }).decode(bytes); }
  catch { return new TextDecoder('windows-1252').decode(bytes); }
}

function embeddedRaster(raw) {
  const prefix = /^data:image[/](png|jpeg|gif|webp);base64,/i.exec(raw || '');
  if (!prefix) return false;
  const body = raw.slice(prefix[0].length);
  if (body.length > 350000 || body.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(body)) return false;
  try {
    const head = atob(body.slice(0, 20));
    switch (prefix[1].toLowerCase()) {
      case 'png': return head.startsWith(String.fromCharCode(137,80,78,71,13,10,26,10));
      case 'jpeg': return head.startsWith(String.fromCharCode(255,216,255));
      case 'gif': return head.startsWith('GIF87a') || head.startsWith('GIF89a');
      case 'webp': return head.startsWith('RIFF') && head.slice(8, 12) === 'WEBP';
      default: return false;
    }
  } catch { return false; }
}

export function readHtml(bytes, document) {
  const template = document.implementation.createHTMLDocument('').createElement('template');
  template.innerHTML = decode(bytes);
  const output = document.createElement('article');
  output.className = 'av-html';
  let visited = 0, images = 0;
  function project(node, into, depth) {
    if (++visited > 12000 || depth > 80) throw new RangeError('HTML preview too complex');
    if (node.nodeType === 3) { into.append(document.createTextNode(node.data)); return; }
    if (node.nodeType !== 1 || node.namespaceURI !== HTML || node.hasAttribute('hidden')) return;
    const tag = node.localName;
    if (omit.has(tag)) return;
    if (tag === 'img') {
      const src = node.getAttribute('src'), alt = (node.getAttribute('alt') || '').slice(0,180);
      if (images < 8 && embeddedRaster(src)) {
        images++;
        const image = document.createElement('img');
        image.alt = alt; image.loading = 'lazy'; image.decoding = 'async'; image.src = src;
        into.append(image);
      } else if (alt) {
        const label = document.createElement('span');
        label.className = 'av-html-image-label'; label.textContent = '[Imagen: ' + alt + ']'; into.append(label);
      }
      return;
    }
    const mapped = { a:'span', details:'section', summary:'strong', center:'div' };
    const safeTag = Object.hasOwn(mapped, tag) ? mapped[tag] : visible.has(tag) ? tag : null;
    let child = into;
    if (safeTag) {
      child = document.createElement(safeTag);
      if (tag === 'a') child.className = 'av-html-link';
      if (tag === 'td' || tag === 'th') for (const attr of ['colspan', 'rowspan']) {
        const val = node.getAttribute(attr);
        if (val && /^[1-9][0-9]?$/.test(val)) child.setAttribute(attr, String(Math.min(25, Number(val))));
      }
      if (tag === 'th' && ['row','col','rowgroup','colgroup'].includes(node.getAttribute('scope'))) child.scope = node.getAttribute('scope');
      const dir = node.getAttribute('dir');
      if (['ltr','rtl','auto'].includes(dir)) child.dir = dir;
      if (tag === 'table') {
        const lane = document.createElement('div'); lane.className = 'av-html-table'; lane.tabIndex = 0;
        lane.setAttribute('role','region'); lane.setAttribute('aria-label','Tabla desplazable');
        lane.append(child); into.append(lane);
      } else into.append(child);
    }
    for (const next of node.childNodes) project(next, child, depth + 1);
  }
  for (const node of template.content.childNodes) project(node, output, 0);
  return output.textContent.trim() || images ? output : null;
}
