import { sync as resolveSync } from 'resolve';
import {
  exports as resolveExports,
  imports as resolveImports,
} from 'resolve.exports';
import { isBuiltin } from 'module';
import fs from 'fs';
import path from 'path';
import { isESMFile, toNormalizedRealPath } from './common';

export type ReferenceKind = 'require' | 'import' | 'dynamic-import';

interface ResolveOptions {
  basedir: string;
  extensions?: string[];
  conditions?: string[];
  kind?: ReferenceKind;
  moduleSync?: boolean;
}

function scope(basedir: string) {
  let dir = path.resolve(basedir);
  while (path.basename(dir) !== 'node_modules') {
    const file = path.join(dir, 'package.json');
    if (fs.existsSync(file)) return file;
    const parent = path.dirname(dir);
    if (parent === dir) break;
    dir = parent;
  }
}

function readPackage(file: string) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

function conditions(options: ResolveOptions) {
  return {
    require: !options.kind || options.kind === 'require',
    conditions: [
      'node-addons',
      ...(options.moduleSync === false ? [] : ['module-sync']),
      ...(options.conditions ?? []),
    ],
  };
}

function packageTarget(file: string, target: string) {
  if (
    !target.startsWith('./') ||
    target.includes('\\') ||
    target.split('/').some((part) => part === '..' || part === 'node_modules')
  ) {
    throw new Error(`Invalid target ${target} in ${file}`);
  }
  const resolved = toNormalizedRealPath(
    path.resolve(path.dirname(file), target),
  );
  if (!fs.statSync(resolved).isFile())
    throw new Error(`Invalid module ${resolved}`);
  return { resolved, packageJson: file, isESM: isESMFile(resolved) };
}

interface Resolution {
  resolved: string;
  packageJson?: string;
  isESM: boolean;
}

export function resolveMappedModule(
  specifier: string,
  options: ResolveOptions,
): Resolution | undefined {
  const { basedir } = options;
  const local = specifier.startsWith('.') || path.isAbsolute(specifier);
  if (!local && !isBuiltin(specifier)) {
    const own = scope(basedir);
    const pkg = own && readPackage(own);
    if (specifier.startsWith('#')) {
      const target =
        own && resolveImports(pkg, specifier, conditions(options))?.[0];
      if (!target || !own || target.startsWith('#')) {
        throw new Error(`Cannot resolve ${specifier} from ${basedir}`);
      }
      if (target.startsWith('.')) return packageTarget(own, target);
      if (path.isAbsolute(target))
        throw new Error(`Invalid import target ${target}`);
      const result = resolveModule(target, {
        ...options,
        basedir: path.dirname(own),
      });
      if (!result.packageJson && !isBuiltin(result.resolved)) {
        result.packageJson = scope(path.dirname(result.resolved));
      }
      return result;
    }

    const parts = specifier.split('/');
    const name = parts.slice(0, specifier.startsWith('@') ? 2 : 1).join('/');
    let file = own && pkg.name === name && pkg.exports ? own : undefined;
    if (!file) {
      try {
        file = resolveSync(name + '/package.json', {
          basedir,
        });
      } catch {
        file = undefined;
      }
    }
    if (file) {
      const manifest = readPackage(file);
      if (manifest.exports != null) {
        const target = resolveExports(
          { ...manifest, name },
          specifier,
          conditions(options),
        )?.[0];
        if (target) return packageTarget(file, target);
        throw new Error(`No export for ${specifier} in ${file}`);
      }
    }
  }
}

export function resolveModule(
  specifier: string,
  options: ResolveOptions,
): Resolution {
  if (isBuiltin(specifier)) return { resolved: specifier, isESM: false };
  const mapped = resolveMappedModule(specifier, options);
  if (mapped) return mapped;
  const { basedir, extensions = ['.js', '.json', '.node'] } = options;
  const resolved = resolveSync(specifier, {
    basedir,
    extensions,
    preserveSymlinks: false,
  });
  return { resolved, isESM: isESMFile(resolved), packageJson: undefined };
}
