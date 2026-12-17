# Wallet and chat regression tests

Use Node.js 24 and MongoDB Community Server 8.0 with mongod on PATH.
Alternatively set MONGOD_BIN to the local mongod executable. No MongoDB
service, Firebase key, hosted URI or root npm install is needed.

From the repository root run

```sh
cd backend
npm ci
node run-tests.cjs
```

The runner starts a dedicated loopback replica set, checks its process ID,
runs all backend tests and stops the process. It leaves its new database
and log in the OS temporary directory under qeluno-regression-*.
Expect 24 passes including four nested cases, with zero skips. Running
node --test directly without the replica set would skip database coverage.

## Separate frontend checkout

Only in the frontend workspace containing tests/frontend, from its root run

```sh
npm ci
node --test tests/frontend/*.test.js
```

Expect 12 passes. These tests compile the actual frontend sources and
simulate native APIs and network responses. They are not device tests.
The backend checkout does not need the frontend files or TypeScript.

## Original 36 cases

| Original test file | Backend | Frontend |
| --- | ---: | ---: |
| wallet-cutover | 3 | 0 |
| wallet-friend-request-client | 0 | 1 |
| wallet-gender-match | 10 | 0 |
| wallet-migration | 3 | 0 |
| wallet-rewards | 5 | 3 |
| wallet-sync | 0 | 8 |
| wallet | 3 | 0 |

The three moved rewards cases cover SDK configuration, SSV request data
and the cancellation, timeout and retry lifecycle. Signature, callback,
inbox and ledger tests stay on the backend.
