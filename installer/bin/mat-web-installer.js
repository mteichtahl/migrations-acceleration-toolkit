#!/usr/bin/env node
// Starts the MAT web installer on this computer and opens it in your browser.
//   npx github:<owner>/<repo>            or   node bin/mat-web-installer.js
// Options: --port <n>   --no-open

import { spawn } from 'node:child_process';
import { createServer } from '../src/server.js';

const args = process.argv.slice(2);
if (args.includes('--help') || args.includes('-h')) {
  console.log('Usage: mat-web-installer [--port <number>] [--no-open]');
  process.exit(0);
}
const portArg = args.indexOf('--port');
const port = portArg >= 0 ? Number(args[portArg + 1]) : 0;
const open = !args.includes('--no-open');

const [major] = process.versions.node.split('.').map(Number);
if (major < 20) {
  console.error(`The MAT web installer needs Node.js 20 or newer. You have ${process.versions.node}.`);
  process.exit(1);
}

const app = createServer();
const { url } = await app.listen(port);

console.log('\n  MAT web installer is running on this computer.\n');
console.log(`  Open: ${url}\n`);
console.log('  It uses the AWS credentials already set up here (SSO, profiles or environment variables).');
console.log('  Keep this window open while MAT installs. Press Ctrl+C to stop.\n');

if (open) {
  const cmd = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url.replace(/&/g, '^&')]]
    : ['xdg-open', [url]];
  try {
    const child = spawn(cmd[0], cmd[1], { stdio: 'ignore', detached: true });
    child.on('error', () => {});
    child.unref();
  } catch {
    // The URL is printed above.
  }
}

const stop = async () => { await app.close(); process.exit(0); };
process.on('SIGINT', stop);
process.on('SIGTERM', stop);
