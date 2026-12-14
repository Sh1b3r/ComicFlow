const fs = require('fs');
const path = require('path');

const comicflowJs = fs.readFileSync(path.join(__dirname, '..', 'comicflow.js'), 'utf8');
const lines = comicflowJs.split('\n');
console.log('Total lines in comicflow.js:', lines.length);

for (let i = 0; i < Math.min(lines.length, 100); i++) {
    if (lines[i].includes('panel') || lines[i].includes('images/')) {
        console.log(`L${i+1}: ${lines[i]}`);
    }
}
