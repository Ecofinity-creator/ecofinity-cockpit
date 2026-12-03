const assert = require('assert');
const { iconsFromHtml, rootDomain, isPrivateIp } = require('../src/links/iconFinder');

const html = `<html><head>
<link rel="icon" type="image/png" sizes="32x32" href="/favicon-32.png">
<link rel="apple-touch-icon" href="https://cdn.example.com/apple.png">
<link rel="mask-icon" href="/mask.svg">
<link rel="shortcut icon" href="favicon.ico">
</head></html>`;
const icons = iconsFromHtml(html, 'https://app.example.com/login/');
assert.equal(icons[0].url, 'https://cdn.example.com/apple.png');
assert.ok(icons.some((i) => i.url === 'https://app.example.com/favicon-32.png'));
assert.ok(icons.some((i) => i.url === 'https://app.example.com/login/favicon.ico'));
assert.ok(!icons.some((i) => /mask/.test(i.url)));

assert.equal(rootDomain('app.smartgridone.com'), 'smartgridone.com');
assert.equal(rootDomain('geoportail.wallonie.be'), 'wallonie.be');
assert.equal(rootDomain('geopunt.be'), 'geopunt.be');

assert.ok(isPrivateIp('127.0.0.1')); assert.ok(isPrivateIp('192.168.1.5')); assert.ok(isPrivateIp('10.0.0.1')); assert.ok(isPrivateIp('::1'));
assert.ok(!isPrivateIp('8.8.8.8'));
console.log('ICONFINDER OK');
