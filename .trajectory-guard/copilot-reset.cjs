const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const stateFile = path.join(os.tmpdir(), 'trajectory-guard-' + crypto.createHash('sha1').update(process.cwd()).digest('hex') + '.json');
fs.writeFileSync(stateFile, JSON.stringify({ paths: [] }));
process.stdout.write('{}');
