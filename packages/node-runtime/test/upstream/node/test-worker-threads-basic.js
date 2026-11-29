'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-worker-basic.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: 只保留最小用例；**默认不跑**（manifest tier=unsupported）。
//
// 为什么 unsupported：浏览器 Worker 里没有嵌套 Worker / 线程模型，node:worker_threads
// 也没有可用的宿主能力。这个文件留给"以后接上 Worker 子运行时"时启用。

const assert = require('node:assert');
const { Worker } = require('node:worker_threads');

const worker = new Worker('setImmediate(() => process.exit(0));', { eval: true });
worker.on('exit', (code) => {
  assert.strictEqual(code, 0);
});
