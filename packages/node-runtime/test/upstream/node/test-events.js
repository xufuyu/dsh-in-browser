'use strict';

// Vendored for DSHWeb's offline upstream-test harness.
// Upstream: nodejs/node test/parallel/test-events.js (Node.js v24.22.3)
// License: MIT — Copyright Node.js contributors (https://github.com/nodejs/node/blob/main/LICENSE)
// Adapted: upstream assertions kept；去掉依赖子进程/警告输出的部分。

const assert = require('node:assert');
const common = require('../common');
const EventEmitter = require('node:events');

// on / emit / 参数透传 / this 绑定
{
  const emitter = new EventEmitter();
  const calls = [];
  const onFoo = common.mustCall(function onFoo(...args) {
    assert.strictEqual(this, emitter);
    calls.push(args);
  }, 2);
  emitter.on('foo', onFoo);
  assert.strictEqual(emitter.listenerCount('foo'), 1);
  assert.strictEqual(emitter.emit('foo', 1, 2), true);
  assert.strictEqual(emitter.emit('foo', 'x'), true);
  assert.deepStrictEqual(calls, [[1, 2], ['x']]);
  assert.strictEqual(emitter.emit('nobody-listens'), false);
}

// once 只触发一次并自动移除
{
  const emitter = new EventEmitter();
  const onOnce = common.mustCall((value) => {
    assert.strictEqual(value, 42);
  });
  emitter.once('event', onOnce);
  emitter.emit('event', 42);
  emitter.emit('event', 42);
  assert.strictEqual(emitter.listenerCount('event'), 0);
}

// removeListener / off / removeAllListeners
{
  const emitter = new EventEmitter();
  const listener = () => {};
  emitter.on('x', listener);
  emitter.on('x', common.mustNotCall('被移除的监听器'));
  emitter.removeListener('x', listener);
  assert.strictEqual(emitter.listenerCount('x'), 1);
  emitter.off('x', emitter.listeners('x')[0]);
  assert.strictEqual(emitter.listenerCount('x'), 0);
  emitter.on('y', () => {});
  emitter.on('y', () => {});
  emitter.removeAllListeners();
  assert.strictEqual(emitter.listenerCount('y'), 0);
}

// prependListener 顺序
{
  const emitter = new EventEmitter();
  const calls = [];
  emitter.on('x', () => calls.push('on'));
  emitter.prependListener('x', () => calls.push('prepend'));
  emitter.emit('x');
  assert.deepStrictEqual(calls, ['prepend', 'on']);
}

// eventNames
{
  const emitter = new EventEmitter();
  emitter.on('a', () => {});
  emitter.once('b', () => {});
  assert.deepStrictEqual(emitter.eventNames().sort(), ['a', 'b']);
}

// 'newListener' 先于添加触发；'removeListener' 在移除后触发。
// 注意：注册 removeListener 监听器本身也会触发一次 newListener。
{
  const emitter = new EventEmitter();
  const seen = [];
  emitter.on('newListener', (event) => seen.push(`new:${event}`));
  emitter.on('removeListener', (event) => seen.push(`removed:${event}`));
  const listener = () => {};
  emitter.on('custom', listener);
  emitter.removeListener('custom', listener);
  assert.deepStrictEqual(seen, ['new:removeListener', 'new:custom', 'removed:custom']);
}

// 没有监听器的 'error' 事件必须抛错（Node 语义，不能静默吞掉）
{
  const emitter = new EventEmitter();
  const error = new Error('boom');
  assert.throws(() => emitter.emit('error', error), (thrown) => thrown === error);
  emitter.on('error', common.mustCall((caught) => assert.strictEqual(caught, error)));
  emitter.emit('error', error);
}

// 静态 listenerCount / defaultMaxListeners
{
  const emitter = new EventEmitter();
  emitter.on('z', () => {});
  assert.strictEqual(EventEmitter.listenerCount(emitter, 'z'), 1);
  assert.strictEqual(typeof EventEmitter.defaultMaxListeners, 'number');
}
