const { JSDOM } = require('jsdom');
const fs = require('fs');
const { marked } = require('marked');

const html = fs.readFileSync('./index.html', 'utf8');
const dom = new JSDOM(html, {
  runScripts: 'dangerously',
  url: 'http://localhost',
  // jsdom implements neither matchMedia (used by the theme toggle) nor fetch;
  // the page must be able to boot in the harness.
  beforeParse(window) {
    window.matchMedia = window.matchMedia || ((query) => ({
      matches: false, media: query, onchange: null,
      addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent() { return false; }
    }));
  }
});
const win = dom.window;

// Mock requestAnimationFrame for Node.js
if (!win.requestAnimationFrame) win.requestAnimationFrame = (cb) => setTimeout(cb, 0);
if (!win.cancelAnimationFrame) win.cancelAnimationFrame = (id) => clearTimeout(id);

// Inject marked into window context
win.marked = marked;

let passed = 0, failed = 0;
function assert(name, condition, detail) {
  if (condition) { passed++; console.log(`  ✓ ${name}`); }
  else { failed++; console.log(`  ✗ ${name}`); if (detail) console.log(`    ${detail}`); }
}

// Functions are in IIFE, need to extract and eval in window context
const scriptMatch = html.match(/<script>\s*\(function\(\)\s*\{([\s\S]*?)\}\)\(\);\s*<\/script>/);
const scriptBody = scriptMatch[1];

// Re-eval the IIFE body in jsdom context so functions attach to window
try {
  // The suite asserts the zh-CN UI strings; jsdom reports navigator.language
  // as en-US, so pin the language before the body is evaluated.
  win.localStorage.setItem('flatchat_lang', 'zh-CN');
  const testPatch = `
    window.__test = {};
    (function() {
      ${scriptBody}
      window.__test.renderMarkdown = renderMarkdown;
      window.__test.escapeHtml = escapeHtml;
      window.__test.uid = uid;
      window.__test.ServerIO = ServerIO;
      window.__test.detectDataRoot = detectDataRoot;
      window.__test.normalizeDataRoot = normalizeDataRoot;
    })();
  `;
  win.eval(testPatch);
} catch (err) {
  console.error('Script eval error:', err.message);
  process.exit(1);
}

const { renderMarkdown } = win.__test;

// ==================== Tests ====================

console.log('\n=== Inline Formatting ===');
assert('bold **text**', renderMarkdown('**bold**').includes('<strong>bold</strong>'));
assert('bold __text__', renderMarkdown('__bold__').includes('<strong>bold</strong>'));
assert('italic *text*', renderMarkdown('*italic*').includes('<em>italic</em>'));
assert('strikethrough ~~', renderMarkdown('~~deleted~~').includes('<del>deleted</del>'));
assert('inline `code`', renderMarkdown('`code`').includes('<code>code</code>'));

console.log('\n=== Code Blocks ===');
const cb = renderMarkdown('```\nconsole.log("hi")\n```');
assert('code block has <pre>', cb.includes('<pre'));
assert('code block has copy button', cb.includes('复制'));
const lb = renderMarkdown('```js\nconst x = 1;\n```');
assert('code block with language label', lb.includes('<span>js</span>'));

console.log('\n=== Headings ===');
assert('h1', renderMarkdown('# Title').includes('<h1>'));
assert('h2', renderMarkdown('## Sub').includes('<h2>'));
assert('h3', renderMarkdown('### Sec').includes('<h3>'));
assert('h4', renderMarkdown('#### Sub').includes('<h4>'));

console.log('\n=== Block Elements ===');
assert('blockquote', renderMarkdown('> quote').includes('<blockquote>'));
assert('hr', renderMarkdown('---').includes('<hr>'));
assert('link', renderMarkdown('[t](http://e.com)').includes('href="http://e.com"'));

console.log('\n=== Lists ===');
const ul = renderMarkdown('- a\n- b');
assert('ul wraps in <ul>', ul.includes('<ul>'));
assert('ul has <li>', ul.includes('<li>'));
const ol = renderMarkdown('1. a\n2. b');
assert('ol wraps in <ol>', ol.includes('<ol>'));

console.log('\n=== Task Lists ===');
assert('task checked', renderMarkdown('- [x] done').includes('checked'));
assert('task unchecked', renderMarkdown('- [ ] todo').includes('type="checkbox"'));

console.log('\n=== Tables ===');
const tbl = renderMarkdown('| A | B |\n|---|---|\n| 1 | 2 |');
assert('table element', tbl.includes('<table>'));
assert('th element', tbl.includes('<th'));
assert('td element', tbl.includes('<td'));

console.log('\n=== LaTeX ===');
assert('inline math $...$', renderMarkdown('x = $a^2$').includes('math-inline'));
assert('display math $$...$$', renderMarkdown('$$E=mc^2$$').includes('math-display'));

console.log('\n=== HTML Safety ===');
assert('escapes <script> in code', !renderMarkdown('`<script>x</script>`').includes('<script>'));
assert('escapes raw <script> tag', !renderMarkdown('<script>alert(1)</script>').includes('<script>'));

console.log('\n=== Edge Cases ===');
assert('plain text', renderMarkdown('hello').includes('hello'));
assert('empty', renderMarkdown('') === '' || renderMarkdown('').length < 20);

console.log('\n=== No extra <br> in lists ===');
const listHtml = renderMarkdown('- a\n- b\n- c');
const liCount = (listHtml.match(/<li/g) || []).length;
assert('3 list items', liCount === 3, `found ${liCount}`);

console.log(`\n=== Results: ${passed} passed, ${failed} failed ===`);
process.exit(failed > 0 ? 1 : 0);
