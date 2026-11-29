/**
 * `node:v8` 的替身。真正会被用到的是 `serialize`/`deserialize`（缓存键、跨进程传输）：
 * 用带类型标签的 JSON 往返，支持 Uint8Array/Buffer、Map、Set、Date、BigInt 与普通对象/数组。
 * 堆统计类 API 返回全零 —— 调用方只用它们写日志/诊断，不参与逻辑判断。
 */

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };

interface Tagged {
  __dshweb_v8: string;
  value?: Json;
  entries?: Json[];
  bytes?: number[];
}

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function encodeValue(value: unknown): Json {
  if (value === undefined) return { __dshweb_v8: "undefined" };
  if (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  )
    return value;
  if (typeof value === "bigint") return { __dshweb_v8: "bigint", value: value.toString() };
  if (typeof value === "symbol" || typeof value === "function") {
    throw Object.assign(new TypeError(`v8.serialize: unsupported type ${typeof value}`), {
      code: "ERR_INVALID_ARG_TYPE",
    });
  }
  if (value instanceof Uint8Array) {
    return { __dshweb_v8: "bytes", bytes: [...value] };
  }
  if (value instanceof Date) return { __dshweb_v8: "date", value: value.toISOString() };
  if (value instanceof Map) {
    const entries: Json[] = [];
    for (const [key, item] of value) entries.push([encodeValue(key), encodeValue(item)]);
    return { __dshweb_v8: "map", entries };
  }
  if (value instanceof Set) {
    const entries: Json[] = [];
    for (const item of value) entries.push(encodeValue(item));
    return { __dshweb_v8: "set", entries };
  }
  if (Array.isArray(value)) return value.map((item) => encodeValue(item));
  const record: { [key: string]: Json } = {};
  for (const [key, item] of Object.entries(value as Record<string, unknown>))
    record[key] = encodeValue(item);
  return record;
}

function decodeValue(raw: Json): unknown {
  if (raw === null || typeof raw !== "object") return raw;
  if (Array.isArray(raw)) return raw.map((item) => decodeValue(item));
  const tagged = raw as unknown as Tagged;
  switch (tagged.__dshweb_v8) {
    case "undefined":
      return undefined;
    case "bigint":
      return BigInt(tagged.value as string);
    case "bytes":
      return Uint8Array.from(tagged.bytes ?? []);
    case "date":
      return new Date(tagged.value as string);
    case "map": {
      const map = new Map<unknown, unknown>();
      for (const entry of tagged.entries ?? []) {
        const pair = entry as Json[];
        map.set(decodeValue(pair[0]), decodeValue(pair[1]));
      }
      return map;
    }
    case "set": {
      const set = new Set<unknown>();
      for (const entry of tagged.entries ?? []) set.add(decodeValue(entry));
      return set;
    }
    default: {
      const record: Record<string, unknown> = {};
      for (const [key, item] of Object.entries(raw)) record[key] = decodeValue(item);
      return record;
    }
  }
}

export function createV8Shim(): Record<string, unknown> {
  const serialize = (value: unknown): ArrayBuffer =>
    encoder.encode(JSON.stringify(encodeValue(value))).buffer;
  const deserialize = (buffer: ArrayBuffer | Uint8Array): unknown => {
    const bytes = buffer instanceof Uint8Array ? buffer : new Uint8Array(buffer);
    return decodeValue(JSON.parse(decoder.decode(bytes)) as Json);
  };

  const zeroHeap = {
    total_heap_size: 0,
    total_heap_size_executable: 0,
    total_physical_size: 0,
    total_available_size: 0,
    used_heap_size: 0,
    heap_size_limit: 0,
    malloced_memory: 0,
    peak_malloced_memory: 0,
    does_zap_garbage: 0,
    number_of_native_contexts: 1,
    number_of_detached_contexts: 0,
    total_global_handles_size: 0,
    used_global_handles_size: 0,
    external_memory: 0,
  };

  return {
    serialize,
    deserialize,
    getHeapStatistics: () => ({ ...zeroHeap }),
    getHeapSpaceStatistics: () => [],
    getHeapCodeStatistics: () => ({
      code_and_metadata_size: 0,
      bytecode_and_metadata_size: 0,
      external_script_source_size: 0,
      cpu_profiler_metadata_size: 0,
    }),
    cachedDataVersionTag: () => 0,
    setFlagsFromString: () => {},
    getFlags: () => [],
    writeHeapSnapshot: () => {
      throw Object.assign(new Error("v8.writeHeapSnapshot is not available in this runtime"), {
        code: "ERR_FEATURE_UNAVAILABLE_ON_PLATFORM",
      });
    },
    Serializer: class Serializer {
      #value: unknown;
      writeValue(value: unknown): void {
        this.#value = value;
      }
      releaseBuffer(): ArrayBuffer {
        return serialize(this.#value);
      }
      transferArrayBuffer(): void {}
    },
    Deserializer: class Deserializer {
      #value: unknown;
      constructor(buffer: ArrayBuffer | Uint8Array) {
        this.#value = deserialize(buffer);
      }
      readValue(): unknown {
        const value = this.#value;
        this.#value = undefined;
        return value;
      }
      readHeader(): boolean {
        return true;
      }
      getWireFormatVersion(): number {
        return 15;
      }
      transferArrayBuffer(): void {}
    },
  };
}
