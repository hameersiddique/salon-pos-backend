// The business rules live in frontend/src/core; the backend keeps an identical copy so it can be deployed alone.
// Run `npm run sync-core` after changing them. A test fails if the two differ.
const fs = require('fs');
const path = require('path');
const from = path.resolve(__dirname, '../../frontend/src/core');
const to = path.resolve(__dirname, '../src/core');
fs.mkdirSync(to, { recursive: true });
for (const file of fs.readdirSync(from)) fs.copyFileSync(path.join(from, file), path.join(to, file));
console.log('core copied');
