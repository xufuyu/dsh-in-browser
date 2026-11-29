/**
 * Client for the guest capability server, used by the image probe.
 *
 * The transport is injected (the probe passes `vm.fetch()` directly); file bodies
 * stay binary, only metadata crosses JSON.
 */

export interface CapabilityTransport {
  fetch(input: string, init?: RequestInit): Promise<Response>;
}

export class CapabilityError extends Error {
  readonly code: string;
  readonly status: number;
  readonly path: string | undefined;
  readonly syscall: string | undefined;

  constructor(
    message: string,
    options: { code: string; status: number; path?: string; syscall?: string },
  ) {
    super(message);
    this.name = "CapabilityError";
    this.code = options.code;
    this.status = options.status;
    this.path = options.path;
    this.syscall = options.syscall;
  }
}

export interface CapabilityStats {
  readonly size: bigint;
  readonly mode: bigint;
  readonly dev: bigint;
  readonly ino: bigint;
  readonly nlink: bigint;
  readonly mtimeMs: bigint;
  readonly mtimeNs: bigint;
  readonly ctimeMs: bigint;
  readonly ctimeNs: bigint;
  readonly atimeMs: bigint;
  readonly atimeNs: bigint;
  readonly birthtimeMs: bigint;
  readonly birthtimeNs: bigint;
  readonly file: boolean;
  readonly directory: boolean;
  readonly symlink: boolean;
  readonly fifo: boolean;
  readonly socket: boolean;
  readonly block: boolean;
  readonly character: boolean;
}

export interface CapabilityDirent {
  readonly name: string;
  readonly file: boolean;
  readonly directory: boolean;
  readonly symlink: boolean;
}

export interface CapabilityExecResult {
  readonly stdout: Uint8Array;
  readonly stderr: Uint8Array;
  readonly code: number | null;
  readonly signal: string | null;
}

const query = (values: Record<string, string | number | boolean | undefined>): string => {
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(values)) {
    if (value !== undefined) params.set(key, String(value));
  }
  return params.toString();
};

const bytesOf = (base64: string): Uint8Array => {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let index = 0; index < binary.length; index += 1) bytes[index] = binary.charCodeAt(index);
  return bytes;
};

const bigintOf = (value: string | number): bigint => BigInt(value);

export class GuestCapabilityClient {
  private readonly base: string;
  private readonly transport: CapabilityTransport;

  constructor(base: string, transport: CapabilityTransport) {
    this.base = base.replace(/\/+$/u, "");
    this.transport = transport;
  }

  private async request(path: string, init?: RequestInit): Promise<Response> {
    const response = await this.transport.fetch(`${this.base}${path}`, init);
    if (response.ok) return response;
    let detail: { code?: string; message?: string; path?: string; syscall?: string } = {};
    try {
      detail = (await response.json()) as typeof detail;
    } catch {
      // The status and status text still name the failure.
    }
    throw new CapabilityError(
      detail.message ?? `capability request failed (${String(response.status)})`,
      {
        code: detail.code ?? `E${String(response.status)}`,
        status: response.status,
        ...(detail.path === undefined ? {} : { path: detail.path }),
        ...(detail.syscall === undefined ? {} : { syscall: detail.syscall }),
      },
    );
  }

  async ping(): Promise<string> {
    return await (await this.request("/ping")).text();
  }

  async readFile(path: string): Promise<Uint8Array> {
    return new Uint8Array(await (await this.request(`/read?${query({ path })}`)).arrayBuffer());
  }

  async readRange(path: string, offset: number, length: number): Promise<Uint8Array> {
    return new Uint8Array(
      await (await this.request(`/read-range?${query({ path, offset, length })}`)).arrayBuffer(),
    );
  }

  async writeFile(path: string, data: Uint8Array): Promise<void> {
    await this.request(`/write?${query({ path })}`, {
      method: "POST",
      body: data as unknown as RequestInit["body"],
    });
  }

  async writeRange(path: string, offset: number, data: Uint8Array, create = true): Promise<number> {
    const response = (await (
      await this.request(`/write-range?${query({ path, offset, create })}`, {
        method: "POST",
        body: data as unknown as RequestInit["body"],
      })
    ).json()) as { bytesWritten: number };
    return response.bytesWritten;
  }

  async appendFile(path: string, data: Uint8Array): Promise<void> {
    await this.request(`/append?${query({ path })}`, {
      method: "POST",
      body: data as unknown as RequestInit["body"],
    });
  }

  async stat(path: string, follow = true): Promise<CapabilityStats> {
    const raw = (await (
      await this.request(`/${follow ? "stat" : "lstat"}?${query({ path })}`)
    ).json()) as Record<string, string | boolean>;
    return {
      size: bigintOf(raw.size as string),
      mode: bigintOf(raw.mode as string),
      dev: bigintOf(raw.dev as string),
      ino: bigintOf(raw.ino as string),
      nlink: bigintOf(raw.nlink as string),
      mtimeMs: bigintOf(raw.mtimeMs as string),
      mtimeNs: bigintOf(raw.mtimeNs as string),
      ctimeMs: bigintOf(raw.ctimeMs as string),
      ctimeNs: bigintOf(raw.ctimeNs as string),
      atimeMs: bigintOf(raw.atimeMs as string),
      atimeNs: bigintOf(raw.atimeNs as string),
      birthtimeMs: bigintOf(raw.birthtimeMs as string),
      birthtimeNs: bigintOf(raw.birthtimeNs as string),
      file: raw.file as boolean,
      directory: raw.directory as boolean,
      symlink: raw.symlink as boolean,
      fifo: raw.fifo as boolean,
      socket: raw.socket as boolean,
      block: raw.block as boolean,
      character: raw.character as boolean,
    };
  }

  async readdir(path: string): Promise<CapabilityDirent[]> {
    return (await (await this.request(`/readdir?${query({ path })}`)).json()) as CapabilityDirent[];
  }

  async mkdir(path: string, options: { recursive?: boolean; mode?: number } = {}): Promise<void> {
    await this.request(
      `/mkdir?${query({ path, recursive: options.recursive === true, mode: options.mode })}`,
    );
  }

  async rm(path: string, options: { recursive?: boolean; force?: boolean } = {}): Promise<void> {
    await this.request(
      `/rm?${query({ path, recursive: options.recursive === true, force: options.force === true })}`,
    );
  }

  async rename(from: string, to: string): Promise<void> {
    await this.request(`/rename?${query({ from, to })}`);
  }

  async linkFile(existing: string, next: string): Promise<void> {
    await this.request(`/link?${query({ existing, next })}`);
  }

  async chmod(path: string, mode: number): Promise<void> {
    await this.request(`/chmod?${query({ path, mode })}`);
  }

  async truncate(path: string, length: number): Promise<void> {
    await this.request(`/truncate?${query({ path, length })}`);
  }

  async realpath(path: string): Promise<string> {
    return ((await (await this.request(`/realpath?${query({ path })}`)).json()) as { path: string })
      .path;
  }

  async access(path: string): Promise<void> {
    await this.request(`/access?${query({ path })}`);
  }

  async exec(body: {
    file: string;
    args?: readonly string[];
    cwd?: string;
    env?: Record<string, string>;
    stdin?: string;
    timeoutMs?: number;
  }): Promise<CapabilityExecResult> {
    const response = (await (
      await this.request("/exec", {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
      })
    ).json()) as { stdout: string; stderr: string; code: number | null; signal: string | null };
    return {
      stdout: bytesOf(response.stdout),
      stderr: bytesOf(response.stderr),
      code: response.code,
      signal: response.signal,
    };
  }
}
