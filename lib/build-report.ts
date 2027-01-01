import { execFileSync } from 'child_process';
import { realpathSync } from 'fs';
import { mkdir, rename, rm, writeFile } from 'fs/promises';
import { randomUUID } from 'crypto';
import path from 'path';
import { isBuiltin } from 'module';
import { STORE_BLOB, STORE_CONTENT } from './common';
import type { ReferenceKind } from './resolver';
import { isDevelopmentFile, isScript } from './source-policy';
import type { FileRecord, FileRecords } from './types';

export interface Edge {
  importer: string;
  specifier: string;
  kind: ReferenceKind | 'relative' | 'dependency' | 'include' | 'dynamic';
  resolved?: string;
  optional?: boolean;
  error?: string;
}

const probe = `
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { readFileSync, realpathSync } from 'node:fs';
const edges = JSON.parse(readFileSync(0, 'utf8'));
const results = edges.map(({ importer, specifier, kind }) => {
  try {
    const value = kind === 'require' || kind === 'include'
      ? createRequire(importer).resolve(specifier)
      : import.meta.resolve(specifier, pathToFileURL(importer).href);
    if (value.startsWith('node:')) return value;
    return realpathSync(value.startsWith('file:') ? fileURLToPath(value) : value);
  } catch (error) {
    return { error: error.code || error.message };
  }
});
console.log(JSON.stringify({ version: process.version, results }));
`;

export function verifyResolution(
  binary: string,
  edges: Edge[],
  conditions: string[] = [],
) {
  const requests = edges.filter(
    (edge) =>
      ['require', 'include', 'import', 'dynamic-import'].includes(edge.kind) &&
      !isBuiltin(edge.specifier),
  );
  const output = execFileSync(
    binary,
    [
      '--experimental-import-meta-resolve',
      '--input-type=module',
      ...conditions.map((condition) => '--conditions=' + condition),
      '-e',
      probe,
    ],
    {
      env: {
        ...process.env,
        NODE_OPTIONS: '',
        NODE_PATH: '',
        PKG_EXECPATH: 'PKG_INVOKE_NODEJS',
      },
      input: JSON.stringify(requests),
      encoding: 'utf8',
      maxBuffer: 64 * 1024 * 1024,
    },
  );
  const {
    version,
    results,
  }: {
    version: string;
    results: (string | { error: string })[];
  } = JSON.parse(output);
  const differences = requests.flatMap((edge, index) => {
    const native = results[index];
    const actual =
      edge.resolved && !isBuiltin(edge.resolved)
        ? realpathSync(edge.resolved)
        : edge.resolved;
    if (typeof native === 'string' ? native === actual : !actual) return [];
    return [{ ...edge, native }];
  });
  const unresolved = results.filter(
    (result) => typeof result !== 'string',
  ).length;
  return { binary, version, checked: requests.length, unresolved, differences };
}

export class BuildReport {
  packages: { name: string; version?: string; root: string; assets: string[] }[] = [];
  edges: Edge[] = [];
  transformations: string[] = [];
  ignored: string[] = [];
  filtered: {
    file: string;
    reason: 'development' | 'alternate-distribution' | 'dependency-asset';
  }[] = [];
  sourceAudit: {
    target: string;
    snap: string;
    disclosure: FileRecord['disclosure'] | 'unexpected';
  }[] = [];
  entrypoint?: string;
  error?: string;
  modules: {
    file: string;
    snap: string;
    disclosure?: string;
    reason?: string;
  }[] = [];
  verification: ReturnType<typeof verifyResolution>[] = [];
  outputs: {
    target: string;
    snap: string;
    store: 'bytecode' | 'content';
    bytes: number;
  }[] = [];
  failures: { target: string; snap: string; action: string; reason: string }[] =
    [];

  collect(records: FileRecords, strict: boolean) {
    for (const [snap, record] of Object.entries(records)) {
      if (!record[STORE_BLOB] && !record[STORE_CONTENT]) continue;
      const file = record.file;
      const disclosure =
        record[STORE_CONTENT] && (isScript(file) || isDevelopmentFile(file))
          ? record.disclosure || 'unexpected'
          : undefined;
      this.modules.push({ file, snap, disclosure, reason: record.reason });
    }
    const unexpected = this.modules.filter(
      (item) => item.disclosure === 'unexpected',
    );
    if (strict && unexpected.length) {
      throw new Error(
        `Unexpected source files: ${unexpected
          .map((item) => item.file)
          .join(', ')}`,
      );
    }
  }

  async save(file: string) {
    await mkdir(path.dirname(file), { recursive: true });
    const tmp = file + '.' + randomUUID() + '.tmp';
    try {
      await writeFile(tmp, JSON.stringify(this, null, 2) + '\n', {
        flag: 'wx',
        mode: 0o600,
      });
      await rename(tmp, file);
    } finally {
      await rm(tmp, { force: true });
    }
  }
}
