/**
 * ALS 运行时：`aw`/`awIter` 在挂起点保存并恢复"当前帧"。
 */
import assert from "node:assert/strict";
import test from "node:test";
import { createAmbientStore, createFrameSlot } from "../src/als.ts";

const tick = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

test("aw 恢复发起时刻的帧", async () => {
  const slot = createFrameSlot();
  const store = createAmbientStore(slot);

  const task = async (value, delay) => {
    slot.set(value);
    await store.aw(tick(delay));
    return slot.get();
  };

  const [first, second] = await Promise.all([task("A", 10), task("B", 1)]);
  assert.equal(first, "A");
  assert.equal(second, "B");
});

test("awIter 在每个产出点恢复帧", async () => {
  const slot = createFrameSlot();
  const store = createAmbientStore(slot);

  async function* source() {
    yield 1;
    await tick(1);
    yield 2;
  }

  slot.set("frame");
  const seen = [];
  for await (const value of store.awIter(source())) {
    seen.push([value, slot.get()]);
    slot.set("changed"); // 模拟循环体里切换上下文
  }
  assert.deepEqual(seen, [
    [1, "frame"],
    [2, "frame"],
  ]);
});
test("aw 恢复后的帧只活到本续体结束（微任务清理）", async () => {
  const slot = createFrameSlot();
  const als = createAmbientStore(slot);
  slot.set("A");
  let inside;
  const task = (async () => {
    await als.aw(Promise.resolve());
    inside = slot.get();
  })();
  await task;
  assert.equal(inside, "A");
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.equal(slot.get(), undefined);
});
