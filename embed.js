const fs = require('fs');
const b64 = fs.readFileSync('b64.txt', 'utf16le').trim();
let html = fs.readFileSync('index.html', 'utf8');
html = html.replace('src="logo.png"', `src="data:image/png;base64,${b64}"`);
fs.writeFileSync('index.html', html);
console.log("Embedded base64 into HTML.");
