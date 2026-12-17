/* global __dirname:readonly */
// Run with Node 24 and a local mongod. Never accept a database URI from the environment.
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtempSync, readdirSync } = require('node:fs');
const { createServer } = require('node:net');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const { MongoClient } = require('mongodb');

async function main() {
  const listener = createServer().listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const host = '127.0.0.1:' + listener.address().port;
  await new Promise(resolve => listener.close(resolve));

  const dbpath = mkdtempSync(join(tmpdir(), 'qeluno-regression-'));
  const replicaSet = 'qelunoPhase1';
  const uri = 'mongodb://' + host + '/?replicaSet=' + replicaSet;
  const server = spawn(process.env.MONGOD_BIN || 'mongod', [
    '--bind_ip', '127.0.0.1', '--port', host.split(':')[1], '--dbpath', dbpath,
    '--replSet', replicaSet, '--logpath', join(dbpath, 'mongod.log'),
  ], { windowsHide: true, stdio: 'inherit' });
  await once(server, 'spawn');
  const direct = new MongoClient('mongodb://' + host + '/?directConnection=true',
    { serverSelectionTimeoutMS: 20000 });
  const primary = new MongoClient(uri, { serverSelectionTimeoutMS: 20000 });
  try {
    const admin = direct.db('admin');
    const status = await admin.command({ serverStatus: 1 });
    if (status.pid !== server.pid) throw new Error('Unexpected MongoDB process');
    await admin.command({ replSetInitiate: { _id: replicaSet, members: [{ _id: 0, host }] } });
    await primary.db('admin').command({ ping: 1 });
    const files = readdirSync(join(__dirname, 'test')).filter(f => f.endsWith('.test.js')).sort();
    if (!files.length) throw new Error('No test files found');
    const tests = spawn(process.execPath, ['--test', '--test-isolation=none',
      ...files.map(f => join('test', f))], {
      cwd: __dirname, stdio: 'inherit', windowsHide: true,
      env: { ...process.env, QELUNO_WALLET_TEST_URI: uri },
    });
    const [code] = await once(tests, 'exit');
    process.exitCode = code ?? 1;
  } finally {
    await Promise.all([direct.close(), primary.close()]);
    if (server.exitCode === null && server.signalCode === null) {
      const exited = once(server, 'exit');
      server.kill();
      await exited;
    }
  }
}

main().catch(error => {
  console.error(error.message);
  process.exitCode = 1;
});
