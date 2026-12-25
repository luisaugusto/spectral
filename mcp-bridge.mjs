import { connect } from 'node:net';
const s = connect(process.argv[2]);
s.on('error', () => process.exit(1));
process.stdin.pipe(s);
s.pipe(process.stdout);
s.on('close', () => process.exit());
