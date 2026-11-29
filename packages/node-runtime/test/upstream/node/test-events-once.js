'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-events-once.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: upstream assertions kept, 改用 node:test 风格。

const assert = require('node:assert');
const { describe, test } = require('node:test');
const EventEmitter = require('node:events');

describe('EventEmitter#once', () => {
  test('只调用一次', () => {
    const emitter = new EventEmitter();
    let calls = 0;
    emitter.once('x', () => {
      calls += 1;
    });
    assert.strictEqual(emitter.emit('x'), true);
    assert.strictEqual(emitter.emit('x'), false);
    assert.strictEqual(calls, 1);
    assert.strictEqual(emitter.listenerCount('x'), 0);
  });

  test('与 on 的触发顺序', () => {
    const emitter = new EventEmitter();
    const calls = [];
    emitter.on('x', () => calls.push('on'));
    emitter.once('x', () => calls.push('once'));
    emitter.emit('x');
    assert.deepStrictEqual(calls, ['on', 'once']);
  });

  test('prependOnceListener 最先触发', () => {
    const emitter = new EventEmitter();
    const calls = [];
    emitter.on('x', () => calls.push('on'));
    emitter.prependOnceListener('x', () => calls.push('prepend-once'));
    emitter.emit('x');
    assert.deepStrictEqual(calls, ['prepend-once', 'on']);
  });

  test('removeListener 能用原函数移除 once 包装', () => {
    const emitter = new EventEmitter();
    const listener = () => {
      throw new Error('不应该被调用');
    };
    emitter.once('x', listener);
    assert.strictEqual(emitter.listenerCount('x'), 1);
    emitter.removeListener('x', listener);
    assert.strictEqual(emitter.listenerCount('x'), 0);
    assert.strictEqual(emitter.emit('x'), false);
  });

  test('once 支持 error 事件', () => {
    const emitter = new EventEmitter();
    const error = new Error('boom');
    emitter.once('error', (caught) => {
      assert.strictEqual(caught, error);
    });
    emitter.emit('error', error);
    assert.strictEqual(emitter.listenerCount('error'), 0);
  });

  test('listeners() 返回原函数而不是包装', () => {
    const emitter = new EventEmitter();
    const listener = () => {};
    emitter.once('x', listener);
    assert.deepStrictEqual(emitter.listeners('x'), [listener]);
  });

  test('rawListeners() 拿到包装（带 listener 属性）', () => {
    const emitter = new EventEmitter();
    const listener = () => {};
    emitter.once('x', listener);
    const raw = emitter.rawListeners('x');
    assert.strictEqual(raw.length, 1);
    assert.strictEqual(raw[0].listener, listener);
  });
});
