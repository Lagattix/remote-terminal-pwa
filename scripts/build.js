const fs = require('node:fs');
const path = require('node:path');
const root = path.resolve(__dirname, '..');
const out = path.join(root, 'dist');
fs.mkdirSync(out, { recursive: true });
fs.cpSync(path.join(root, 'public'), out, { recursive: true });
fs.mkdirSync(path.join(out, 'vendor'), { recursive: true });
for (const [source, target] of [
  ['@xterm/xterm/lib/xterm.js', 'xterm.js'],
  ['@xterm/xterm/css/xterm.css', 'xterm.css'],
  ['@xterm/addon-fit/lib/addon-fit.js', 'addon-fit.js'],
  ['@xterm/xterm/LICENSE', 'xterm-LICENSE.txt'],
  ['@xterm/addon-fit/LICENSE', 'addon-fit-LICENSE.txt'],
]) fs.copyFileSync(path.join(root, 'node_modules', source), path.join(out, 'vendor', target));
fs.writeFileSync(path.join(out, '.nojekyll'), '');
console.log('PWA statica pronta in dist/');
