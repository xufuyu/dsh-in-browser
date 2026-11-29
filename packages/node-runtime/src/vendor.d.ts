/** `fzstd` 没有自带类型声明：只声明 node-runtime 真正调用的面。 */
declare module "fzstd" {
  export function decompress(data: Uint8Array, buf?: Uint8Array): Uint8Array;
  export class Decompress {
    constructor(ondata?: (data: Uint8Array, final?: boolean) => unknown);
    push(chunk: Uint8Array, final?: boolean): unknown;
    ondata: (data: Uint8Array, final?: boolean) => unknown;
  }
}
