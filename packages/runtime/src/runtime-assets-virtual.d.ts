declare module "virtual:runtime-assets" {
  export interface RuntimeAssetEntry {
    readonly path: string;
    readonly bytes: number;
    readonly sha256: string;
  }

  export interface RuntimeAssets {
    readonly tlsWasm: RuntimeAssetEntry;
    readonly index: RuntimeAssetEntry;
    readonly nodeLib: RuntimeAssetEntry;
    readonly nodeLibGz: RuntimeAssetEntry;
    readonly tree: RuntimeAssetEntry;
    readonly distro: RuntimeAssetEntry;
  }

  export const BUILD_ID: string;
  export const RUNTIME_ASSETS: RuntimeAssets;
  const assets: RuntimeAssets;
  export default assets;
}
