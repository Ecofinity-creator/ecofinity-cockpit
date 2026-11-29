// Vangt syntaxfouten in de cockpit-pagina op: één fout = volledig leeg scherm voor de gebruiker.
const fs = require('fs');
const path = require('path');
const html = fs.readFileSync(path.join(__dirname, '../../frontend/ecofinity-cockpit.html'), 'utf8');
const js = [...html.matchAll(/<script>([\s\S]*?)<\/script>/g)].map((m) => m[1]).join('\n');
// eslint-disable-next-line no-new-func
new Function(js);
console.log('FRONTEND SYNTAX OK');
