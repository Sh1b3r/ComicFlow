const fs = require('fs');
const path = require('path');

const dir = path.join(__dirname, '..', 'images', 'ultron', 'webtoon');
const files = fs.readdirSync(dir).filter(f => f.endsWith('.jpg') || f.endsWith('.png'));

console.log('Total webtoon panels:', files.length);

// Let's inspect comicflow.js or wherever panel manifests or lists are defined
const comicflowJs = fs.readFileSync(path.join(__dirname, '..', 'comicflow.js'), 'utf8');
const panelCountMatch = comicflowJs.match(/totalPanels\s*=\s*(\d+)/i) || comicflowJs.match(/panels\s*=\s*\[([^\]]+)\]/);
console.log('Match in comicflow.js:', panelCountMatch ? panelCountMatch[0].slice(0, 100) : 'not found');
