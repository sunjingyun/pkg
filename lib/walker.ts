import assert from 'assert';
import fs from 'fs/promises';
import path from 'path';
import module, { builtinModules } from 'module';
import picomatch from 'picomatch';
import { globSync } from 'tinyglobby';

import {
  ALIAS_AS_RELATIVE,
  ALIAS_AS_RESOLVABLE,
  STORE_BLOB,
  STORE_CONTENT,
  STORE_LINKS,
  STORE_STAT,
  isDotJS,
  isDotJSON,
  isDotNODE,
  isPackageJson,
  unlikelyJavascript,
  normalizePath,
  toNormalizedRealPath,
  isESMFile,
} from './common';

import { pc } from './colors';
import {
  allowSources,
  alternateDistribution,
  isDevelopmentFile,
  isScript,
} from './source-policy';
import { follow } from './follow';
import { log, wasReported } from './log';
import * as detector from './detector';
import {
  prepareImports,
  transformESMtoCJS,
  rewriteMjsRequirePaths,
} from './esm-transformer';
import {
  ConfigDictionary,
  FileRecord,
  FileRecords,
  Marker,
  Patches,
  PackageJson,
  SymLinks,
  WalkerParams,
} from './types';
import pkgOptions from './options';

export type { Marker, WalkerParams };

interface Task {
  file: string;
  data?: unknown;
  reason?: string;
  marker?: Marker;
  store: number;
}

interface Derivative {
  alias: string;
  mayExclude?: boolean;
  mustExclude?: boolean;
  aliasType: number;
  fromDependencies?: boolean;
  kind?: 'import' | 'dynamic-import' | 'include';
}

// Note: as a developer, you can set the PKG_STRICT_VER variable.
//       this will turn on some assertion in the walker code below
//       to assert that each file content/state that we appending
//       to the virtual file system applies to  a real file,
//       not a symlink.
//       By default assertion are disabled as they can have a
//       performance hit.
const strictVerify = Boolean(process.env.PKG_STRICT_VER);

const win32 = process.platform === 'win32';

// Extensions to try when resolving modules
// Includes .mjs to support ESM files that get transformed to .js
const MODULE_RESOLVE_EXTENSIONS = ['.js', '.json', '.node', '.mjs'];

/**
 * Checks if a module is a core module
 * module.isBuiltin is available in Node.js 16.17.0 or later. Use that if available
 * as prefix-only modules (those starting with 'node:') can only be checked that way.
 */
function isBuiltin(moduleName: string) {
  if (
    Reflect.has(module, 'isBuiltin') &&
    typeof module.isBuiltin === 'function'
  ) {
    return module.isBuiltin(moduleName);
  }

  const moduleNameWithoutPrefix = moduleName.startsWith('node:')
    ? moduleName.slice(5)
    : moduleName;

  return builtinModules.includes(moduleNameWithoutPrefix);
}

function upon(p: string, base: string) {
  if (typeof p !== 'string') {
    throw wasReported('Config items must be strings. See examples');
  }

  let negate = false;

  if (p[0] === '!') {
    p = p.slice(1);
    negate = true;
  }

  p = path.join(base, p);

  if (win32) {
    p = p.replace(/\\/g, '/');
  }

  if (negate) {
    p = `!${p}`;
  }

  return p;
}

function collect(ps: string[]) {
  return globSync(ps, { absolute: true, dot: true });
}

function expandFiles(efs: string | string[], base: string) {
  if (!Array.isArray(efs)) {
    efs = [efs];
  }

  efs = collect(efs.map((p) => upon(p, base)));

  return efs;
}

async function stepRead(record: FileRecord) {
  if (strictVerify) {
    assert(record.file === toNormalizedRealPath(record.file));
  }

  let body;

  try {
    body = await fs.readFile(record.file);
  } catch (error) {
    const exception = error as NodeJS.ErrnoException;
    log.error(`Cannot read file, ${exception.code}`, record.file);
    throw wasReported(exception.message);
  }

  record.body = body;
}

// Strip BOM and shebang from the file body.
//
// IMPORTANT: leave `record.body` untouched on no-op. Reassigning it (e.g.
// `record.body = body.toString('utf8')`) would convert Buffer → string even
// when nothing was stripped, defeating the in-memory body reuse optimization
// in `sea-assets.ts`: the SEA archive writer trusts that an unmodified body
// equals the disk content byte-for-byte, so we must not silently retype it.
function stepStrip(record: FileRecord) {
  const original = (record.body || '').toString('utf8');
  let body = original;

  if (/^\ufeff/.test(body)) {
    body = body.replace(/^\ufeff/, '');
  }

  if (/^#!/.test(body)) {
    body = body.replace(/^#![^\n]*\n/, '\n');
  }

  if (body !== original) {
    record.body = body;
  }
}

function stepDetect(
  record: FileRecord,
  marker: Marker,
  derivatives: Derivative[],
  params: WalkerParams,
) {
  let { body = '' } = record;

  if (body instanceof Buffer) {
    body = body.toString();
  }

  try {
    detector.detect(
      body,
      (node, trying, requireAliases) => {
        const { toplevel } = marker;
        let d = detector.visitorSuccessful(
          node,
          false,
          requireAliases,
        ) as unknown as Derivative;

        if (d) {
          if (d.mustExclude) {
            return false;
          }

          d.mayExclude = d.mayExclude || trying;
          derivatives.push(d);

          return false;
        }

        d = detector.visitorNonLiteral(
          node,
          requireAliases,
        ) as unknown as Derivative;

        if (d) {
          if (typeof d === 'object' && d.mustExclude) {
            return false;
          }

          params.report?.edges.push({
            importer: record.file,
            specifier: d.alias,
            kind: 'dynamic',
            optional: Boolean(d.mayExclude || trying),
          });
          const debug = !toplevel || d.mayExclude || trying;
          const level = debug ? 'debug' : 'warn';
          log[level](`Cannot resolve '${d.alias}'`, [
            record.file,
            'Dynamic require may fail at run time, because the requested file',
            'is unknown at compilation time and not included into executable.',
            "Use a string literal as an argument for 'require', or leave it",
            "as is and specify the resolved file name in 'scripts' option.",
          ]);
          return false;
        }

        d = detector.visitorMalformed(
          node,
          requireAliases,
        ) as unknown as Derivative;

        if (d) {
          // there is no 'mustExclude'
          const debug = !toplevel || trying;
          const level = debug ? 'debug' : 'warn'; // there is no 'mayExclude'
          log[level](`Malformed requirement for '${d.alias}'`, [record.file]);
          return false;
        }

        d = detector.visitorUseSCWD(node) as unknown as Derivative;

        if (d) {
          // there is no 'mustExclude'
          const level = 'debug'; // there is no 'mayExclude'
          log[level](`Path.resolve(${d.alias}) is ambiguous`, [
            record.file,
            "It resolves relatively to 'process.cwd' by default, however",
            "you may want to use 'path.dirname(require.main.filename)'",
          ]);

          return false;
        }

        return true; // can i go inside?
      },
      record.file,
      isESMFile(record.file),
      params.strictBytecode,
    );
  } catch (error) {
    log.error((error as Error).message, record.file);
    throw wasReported((error as Error).message);
  }
}

/**
 * Find a common junction point between a symlink and the real file path.
 *
 * @param {string} file The file path, including symlink(s).
 * @param {string} realFile The real path to the file.
 *
 * @throws {Error} If no common junction point is found prior to hitting the
 *                 filesystem root.
 */
async function findCommonJunctionPoint(file: string, realFile: string) {
  // find common denominator => where the link changes
  while (true) {
    const stats = await fs.lstat(file);

    if (stats.isSymbolicLink()) {
      return { file, realFile };
    }

    file = path.dirname(file);
    realFile = path.dirname(realFile);

    // If the directory is /, break out of the loop and log an error.
    if (
      file === path.parse(file).root ||
      realFile === path.parse(realFile).root
    ) {
      throw new Error(
        'Reached root directory without finding a common junction point',
      );
    }
  }
}

class Walker {
  private includedImports = new Map<string, Set<string>>();

  private async importTargets(importer: string) {
    const targets: [string, string][] = [];
    const basedir = path.dirname(importer);
    for (const [alias, files] of this.includedImports) {
      let resolved;
      try {
        resolved = await follow(alias, {
          basedir,
          kind: 'dynamic-import',
          extensions: MODULE_RESOLVE_EXTENSIONS,
          conditions: this.params.conditions,
          moduleSync: this.params.moduleSync,
        });
      } catch {
        continue;
      }
      if (!files.has(resolved)) continue;
      const relative = path
        .relative(basedir, resolved)
        .split(path.sep)
        .join('/');
      if (!path.isAbsolute(relative))
        targets.push([
          alias,
          relative.startsWith('../') ? relative : './' + relative,
        ]);
    }
    return targets;
  }

  private params: WalkerParams;

  private symLinks: SymLinks;

  private patches: Patches;

  private tasks: Task[];

  private records: FileRecords;

  private dictionary: ConfigDictionary;

  private assetFiles = new Map<string, FileRecord['disclosure']>();
  private builtinAssets = new WeakSet<object>();
  private allowedSource = (_file: string) => false;
  private protectedBuild = false;

  constructor() {
    this.tasks = [];
    this.records = {};
    this.dictionary = {};
    this.patches = {};
    this.params = {};
    this.symLinks = {};
  }

  private bytecodeEnabled() {
    return this.params.bytecode !== false && !this.params.seaMode;
  }

  private isAssetFile(file: string) {
    return (
      this.assetFiles.has(file) ||
      this.assetFiles.has(toNormalizedRealPath(file))
    );
  }

  private assetDisposition(file: string, marker: Marker, exact: boolean) {
    if (!this.protectedBuild) return 'legacy';
    if (!isScript(file)) return 'asset';
    const real = toNormalizedRealPath(file);
    if (this.allowedSource(file) && this.allowedSource(real))
      return 'allowlist';
    const config = marker.config?.pkg;
    if (config && this.builtinAssets.has(config)) {
      const relative = path.relative(toNormalizedRealPath(marker.base), real);
      if (!relative.startsWith('..' + path.sep) && !path.isAbsolute(relative))
        return 'dictionary';
    }
    const dependency = path
      .relative(marker.base, file)
      .split(path.sep)
      .includes('node_modules');
    if (marker.toplevel && dependency && !exact) return 'defer';
    if (marker.toplevel && !dependency && exact && file === real)
      return 'asset';
    return 'compile';
  }

  private resolveFileStore(file: string) {
    if (this.bytecodeEnabled() && isScript(file) && !this.isAssetFile(file)) {
      return STORE_BLOB;
    }
    return STORE_CONTENT;
  }

  appendRecord({ file, store, reason }: Task) {
    if (this.records[file]) {
      return;
    }

    if (
      store === STORE_BLOB ||
      store === STORE_CONTENT ||
      store === STORE_LINKS
    ) {
      // make sure we have a real file
      if (strictVerify) {
        assert(file === toNormalizedRealPath(file));
      }
    }

    this.records[file] = { file, reason };
  }

  private append(task: Task) {
    if (strictVerify) {
      assert(typeof task.file === 'string');
      assert(task.file === normalizePath(task.file));
    }

    this.appendRecord(task);
    this.tasks.push(task);

    const what = {
      [STORE_BLOB]: 'Bytecode of',
      [STORE_CONTENT]: 'Content of',
      [STORE_LINKS]: 'Directory',
      [STORE_STAT]: 'Stat info of',
    }[task.store];

    if (task.reason) {
      log.debug(
        `${what} ${task.file} is added to queue. It was required from ${task.reason}`,
      );
    } else {
      log.debug(`${what} ${task.file} is added to queue.`);
    }
  }

  async appendSymlink(file: string, realFile: string) {
    const a = await findCommonJunctionPoint(file, realFile);
    file = a.file;
    realFile = a.realFile;

    if (!this.symLinks[file]) {
      const dn = path.dirname(file);
      this.appendFileInFolder({
        file: dn,
        store: STORE_LINKS,
        data: path.basename(file),
      });

      log.debug(`adding symlink ${file}  => ${path.relative(file, realFile)}`);
      this.symLinks[file] = realFile;

      this.appendStat({
        file: realFile,
        store: STORE_STAT,
      });
      this.appendStat({
        file: dn,
        store: STORE_STAT,
      });
      this.appendStat({
        file,
        store: STORE_STAT,
      });
    }
  }

  appendStat(task: Task) {
    assert(task.store === STORE_STAT);
    this.append(task);
  }

  appendFileInFolder(task: Task) {
    if (strictVerify) {
      assert(task.store === STORE_LINKS);
      assert(typeof task.file === 'string');
    }
    const realFile = toNormalizedRealPath(task.file);
    if (realFile === task.file) {
      this.append(task);
      return;
    }
    this.append({ ...task, file: realFile });
    this.appendStat({
      file: task.file,
      store: STORE_STAT,
    });
    this.appendStat({
      file: path.dirname(task.file),
      store: STORE_STAT,
    });
  }

  private ignored(file: string) {
    const { ignore } = pkgOptions.get();
    return ignore && picomatch.isMatch(file, ignore, { windows: win32 });
  }

  async appendBlobOrContent(task: Task) {
    if (strictVerify) {
      assert(task.file === normalizePath(task.file));
    }

    assert(task.store === STORE_BLOB || task.store === STORE_CONTENT);

    // In SEA mode, always store as content (no V8 bytecode compilation)
    if (this.params.seaMode && task.store === STORE_BLOB) {
      task.store = STORE_CONTENT;
    }

    assert(typeof task.file === 'string');
    const realFile = toNormalizedRealPath(task.file);

    if (
      this.protectedBuild &&
      (isDevelopmentFile(task.file) || isDevelopmentFile(realFile))
    ) {
      this.params.report?.filtered.push({
        file: task.file,
        reason: 'development',
      });
      return;
    }
    if (this.ignored(realFile)) {
      this.params.report?.ignored.push(realFile);
      log.debug(
        `Ignoring file: ${realFile} due to top level config ignore pattern`,
      );
      return;
    }

    if (
      this.protectedBuild &&
      isScript(realFile) &&
      !isScript(task.file) &&
      task.store === STORE_CONTENT
    ) {
      throw new Error(`Non-script asset points to JavaScript: ${task.file}`);
    }
    if (realFile === task.file) {
      this.append(task);
      return;
    }

    this.append({ ...task, file: realFile });
    await this.appendSymlink(task.file, realFile);
    this.appendStat({
      file: task.file,
      store: STORE_STAT,
    });
  }

  private packageRoots = new Map<string, Set<string>>();

  private async collectPackageAssets(marker: Marker) {
    if (!this.params.report && !this.params.moduleAssets) return;
    const name = marker.config?.name;
    if (marker.toplevel || !name) return;
    const root = toNormalizedRealPath(marker.base);
    const roots = this.packageRoots.get(name) ?? new Set<string>();
    if (roots.has(root)) return;
    roots.add(root);
    this.packageRoots.set(name, roots);
    const assets: string[] = [];
    this.params.report?.packages.push({
      name, version: marker.config?.version, root, assets,
    });
    const rules = this.params.moduleAssets;
    if (!rules || !Object.prototype.hasOwnProperty.call(rules, name)) return;
    const seen = new Set<string>();
    for (const pattern of rules[name]) {
      const matches = globSync(pattern, { cwd: root, absolute: true, dot: true, followSymbolicLinks: false });
      let found = false;
      for (const match of matches) {
        const file = toNormalizedRealPath(match);
        const relative = path.relative(root, file);
        if (relative.startsWith('..' + path.sep) || path.isAbsolute(relative) ||
            relative.split(path.sep).includes('node_modules') ||
            isScript(file) || isDevelopmentFile(file) || this.ignored(file)) continue;
        found = true;
        if (seen.has(relative)) continue;
        seen.add(relative);
        assets.push(relative);
        await this.appendBlobOrContent({
          file, marker, store: STORE_CONTENT, reason: marker.configPath,
        });
      }
      if (!found) throw new Error(`Missing module asset ${name}/${pattern} in ${root}`);
    }
  }

  async appendFilesFromConfig(marker: Marker) {
    const { config, configPath, base } = marker;
    const pkgConfig = config?.pkg;

    if (pkgConfig) {
      let { scripts } = pkgConfig;

      if (scripts) {
        scripts = expandFiles(scripts, base);

        for (const script of scripts) {
          const stat = await fs.stat(script);

          if (stat.isFile()) {
            if (!isScript(script) && !isDotJSON(script) && !isDotNODE(script)) {
              log.warn("Non-javascript file is specified in 'scripts'.", [
                'Pkg will probably fail to parse. Specify *.js in glob.',
                script,
              ]);
            }

            await this.appendBlobOrContent({
              file: normalizePath(script),
              marker,
              store: STORE_BLOB,
              reason: configPath,
            });
          }
        }
      }

      let { assets } = pkgConfig;

      if (assets) {
        const literal = new Set(
          [assets].flat().map((item) => normalizePath(path.join(base, item))),
        );
        assets = expandFiles(assets, base);

        for (const asset of assets) {
          log.debug(' Adding asset : .... ', asset);
          const stat = await fs.stat(asset);

          if (stat.isFile()) {
            const assetFile = normalizePath(asset);
            const action = this.assetDisposition(
              assetFile,
              marker,
              literal.has(assetFile),
            );
            if (action === 'defer') {
              this.params.report?.filtered.push({
                file: assetFile,
                reason: 'dependency-asset',
              });
              continue;
            }
            if (action !== 'compile') {
              this.assetFiles.set(assetFile, action);
              this.assetFiles.set(toNormalizedRealPath(assetFile), action);
            }
            await this.appendBlobOrContent({
              file: assetFile,
              marker,
              store: action === 'compile' ? STORE_BLOB : STORE_CONTENT,
              reason: configPath,
            });
          }
        }
      }
    } else if (config) {
      let { files } = config;

      if (files) {
        files = expandFiles(files, base);
        const skipAlternate =
          this.protectedBuild && !marker.toplevel
            ? alternateDistribution(base, config, files)
            : undefined;

        for (let file of files) {
          file = normalizePath(file);
          if (isScript(file) && skipAlternate?.(file)) {
            this.params.report?.filtered.push({
              file,
              reason: 'alternate-distribution',
            });
            continue;
          }
          const stat = await fs.stat(file);

          if (stat.isFile()) {
            await this.appendBlobOrContent({
              file,
              marker,
              store: this.resolveFileStore(file),
              reason: configPath,
            });
          }
        }
      }
    }
  }

  async stepActivate(marker: Marker, derivatives: Derivative[]) {
    if (!marker) {
      assert(false);
    }

    if (marker.activated) {
      return;
    }

    const { config, base } = marker;

    if (!config) {
      assert(false);
    }

    const { name } = config;

    if (name) {
      const d = this.dictionary[name];

      if (d) {
        if (
          typeof config.dependencies === 'object' &&
          typeof d.dependencies === 'object'
        ) {
          Object.assign(config.dependencies, d.dependencies);
          delete d.dependencies;
        }

        Object.assign(config, d);
      }
    }

    const { dependencies } = config;

    if (typeof dependencies === 'object') {
      for (const dependency in dependencies) {
        // it may be `undefined` - overridden
        // in dictionary (see publicsuffixlist)
        if (dependencies[dependency]) {
          derivatives.push({
            alias: dependency,
            aliasType: ALIAS_AS_RESOLVABLE,
            fromDependencies: true,
          });

          derivatives.push({
            alias: `${dependency}/package.json`,
            aliasType: ALIAS_AS_RESOLVABLE,
            fromDependencies: true,
          });
        }
      }
    }

    const pkgConfig = config.pkg;

    if (pkgConfig) {
      const { patches } = pkgConfig;

      if (patches) {
        for (const key in patches) {
          if (patches[key]) {
            const p = normalizePath(path.join(base, key));
            this.patches[p] = patches[key];

            // Assets / earlier walks may have already loaded the file before
            // this package's dictionary activated. Re-apply the patch now.
            const existing = this.records[p];
            if (existing?.body) {
              this.stepPatch(existing);
            }
          }
        }
      }

      const { deployFiles } = pkgConfig;

      if (deployFiles) {
        marker.hasDeployFiles = true;

        for (const deployFile of deployFiles) {
          const type = deployFile[2] || 'file';
          log.warn(`Cannot include ${type} %1 into executable.`, [
            `The ${type} must be distributed with executable as %2.`,
            `%1: ${path.relative(
              process.cwd(),
              path.join(base, deployFile[0]),
            )}`,
            `%2: path-to-executable/${deployFile[1]}`,
          ]);
        }
      }

      if (pkgConfig.log) {
        pkgConfig.log(log, { packagePath: base });
      }
    }

    await this.collectPackageAssets(marker);
    await this.appendFilesFromConfig(marker);
    marker.public = false;

    if (marker.toplevel) {
      marker.public = this.params.publicToplevel;
    }

    if (!marker.public && !marker.toplevel && this.params.publicPackages) {
      marker.public =
        this.params.publicPackages[0] === '*' ||
        (!!name && this.params.publicPackages.indexOf(name) !== -1);
    }

    marker.activated = true;
    // assert no further work with config
    delete marker.config;
  }

  hasPatch(record: FileRecord) {
    const patch = this.patches[record.file];

    if (!patch) {
      return;
    }

    return true;
  }

  needsSeaRead(record: FileRecord): boolean {
    return (
      !!this.params.seaMode && (isDotJS(record.file) || isESMFile(record.file))
    );
  }

  stepPatch(record: FileRecord) {
    const patch = this.patches[record.file];

    if (!patch) {
      return;
    }

    let body = (record.body || '').toString('utf8');

    for (let i = 0; i < patch.length; i += 2) {
      if (typeof patch[i] === 'object') {
        if (patch[i].do === 'erase') {
          body = patch[i + 1];
        } else if (patch[i].do === 'prepend') {
          body = patch[i + 1] + body;
        } else if (patch[i].do === 'append') {
          body += patch[i + 1];
        }
      } else if (typeof patch[i] === 'string') {
        // https://developer.mozilla.org/en-US/docs/Web/JavaScript/Guide/Regular_Expressions
        // function escapeRegExp
        const esc = patch[i].replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
        const regexp = new RegExp(esc, 'g');
        body = body.replace(regexp, patch[i + 1]);
      }
    }

    record.body = body;
  }

  async stepDerivatives_ALIAS_AS_RELATIVE(
    record: FileRecord,
    marker: Marker,
    derivative: Derivative,
  ) {
    const file = normalizePath(
      path.join(path.dirname(record.file), derivative.alias),
    );

    let stat;

    try {
      stat = await fs.stat(file);
    } catch (error) {
      const { toplevel } = marker;
      const exception = error as NodeJS.ErrnoException;
      const debug = !toplevel && exception.code === 'ENOENT';
      const level = debug ? 'debug' : 'warn';
      log[level](`Cannot stat, ${exception.code}`, [
        file,
        `The file was required from '${record.file}'`,
      ]);
    }

    this.params.report?.edges.push({
      importer: record.file,
      specifier: derivative.alias,
      kind: 'relative',
      resolved: stat?.isFile() ? file : undefined,
    });
    if (stat && stat.isFile()) {
      await this.appendBlobOrContent({
        file,
        marker,
        store: this.resolveFileStore(file),
        reason: record.file,
      });
    }
  }

  async stepDerivatives_ALIAS_AS_RESOLVABLE(
    record: FileRecord,
    marker: Marker,
    derivative: Derivative,
    includeAlternative = false,
  ) {
    const newPackages: { packageJson: string; marker?: Marker }[] = [];

    const catchReadFile = (file: string) => {
      assert(isPackageJson(file), `walker: ${file} must be package.json`);
      newPackages.push({ packageJson: file });
    };

    const catchPackageFilter = (config: PackageJson, base: string) => {
      const newPackage = newPackages[newPackages.length - 1];
      if (newPackage.packageJson === marker.configPath) {
        newPackage.marker = marker;
        return;
      }
      newPackage.marker = {
        config,
        configPath: newPackage.packageJson,
        base,
      };
    };

    let newFile = '';
    let failure: Error | undefined;

    const basedir = path.dirname(record.file);
    const context = {
      basedir,
      kind: derivative.kind === 'include' ? undefined : derivative.kind,
      moduleSync: this.params.moduleSync,
      conditions: this.params.conditions,
    };
    try {
      newFile = await follow(derivative.alias, {
        ...context,
        // default is extensions: ['.js'], but
        // it is not enough because 'typos.json'
        // is not taken in require('./typos')
        // in 'normalize-package-data/lib/fixer.js'
        // Also include .mjs to support ESM files that get transformed to .js
        extensions: MODULE_RESOLVE_EXTENSIONS,
        catchReadFile,
        catchPackageFilter,
      });
    } catch (error) {
      failure = error as Error;
    }

    this.params.report?.edges.push({
      importer: record.file,
      specifier: derivative.alias,
      kind:
        derivative.kind ??
        (derivative.fromDependencies ? 'dependency' : 'require'),
      resolved: newFile || undefined,
      optional: includeAlternative && failure ? true : derivative.mayExclude,
      error: failure?.message,
    });

    const required =
      derivative.kind === 'include' ||
      includeAlternative ||
      (this.params.strictBytecode &&
        !derivative.mayExclude &&
        !derivative.fromDependencies);
    if (failure) {
      if (includeAlternative) return;
      if (required) {
        throw new Error(
          `Cannot resolve ${derivative.alias} from ${record.file}: ${failure.message}`,
        );
      }
      const { toplevel } = marker;
      const mainNotFound =
        newPackages.length > 0 && !newPackages[0].marker?.config?.main;
      const debug =
        !toplevel ||
        derivative.mayExclude ||
        (derivative.fromDependencies &&
          (mainNotFound || derivative.alias.endsWith('/package.json')));
      const level = debug ? 'debug' : 'warn';

      if (mainNotFound) {
        const message = "Entry 'main' not found in %1";
        log[level](message, [
          `%1: ${newPackages[0].packageJson}`,
          `%2: ${record.file}`,
        ]);
      } else {
        log[level](`${pc.yellow(failure.message)}  in ${record.file}`);
      }

      return;
    }

    if (isBuiltin(newFile)) return newFile;
    if (
      this.protectedBuild &&
      isDevelopmentFile(newFile) &&
      !derivative.mayExclude &&
      !derivative.fromDependencies
    ) {
      throw new Error(
        `Required development file ${newFile} from ${record.file} is excluded`,
      );
    }
    if (required && this.ignored(toNormalizedRealPath(newFile))) {
      throw new Error(
        `Required module ${newFile} from ${record.file} is ignored`,
      );
    }
    let newPackageForNewRecords;

    for (const newPackage of newPackages) {
      let newFile2;

      try {
        newFile2 = await follow(derivative.alias, {
          ...context,
          extensions: MODULE_RESOLVE_EXTENSIONS,
          ignoreFile: newPackage.packageJson,
        });
        if (strictVerify) {
          assert(newFile2 === normalizePath(newFile2));
        }
      } catch (_) {
        // not setting is enough
      }

      if (newFile2 !== newFile || derivative.alias.startsWith('#')) {
        newPackageForNewRecords = newPackage;
        break;
      }
    }

    // Add all discovered package.json files, not just the one determined by the double-resolution logic
    // This is necessary because ESM resolution may bypass the standard packageFilter mechanism
    // However, only include package.json files that are either:
    // 1. Inside node_modules (dependencies)
    // 2. Inside the base directory of the current marker (application being packaged)
    // This prevents including pkg's own package.json when used from source
    for (const newPackage of newPackages) {
      if (newPackage.marker) {
        const file = newPackage.packageJson;
        const isInNodeModules = file.includes(
          `${path.sep}node_modules${path.sep}`,
        );
        const isInMarkerBase = marker.base && file.startsWith(marker.base);

        if (
          isInNodeModules ||
          isInMarkerBase ||
          newPackage === newPackageForNewRecords
        ) {
          await this.appendBlobOrContent({
            file,
            marker: newPackage.marker,
            store: STORE_CONTENT,
            reason: record.file,
          });
        }
      }
    }

    // Keep the original logic for determining the marker for the resolved file
    if (newPackageForNewRecords) {
      if (strictVerify) {
        assert(
          newPackageForNewRecords.packageJson ===
            normalizePath(newPackageForNewRecords.packageJson),
        );
      }
    }

    await this.appendBlobOrContent({
      file: newFile,
      marker: newPackageForNewRecords ? newPackageForNewRecords.marker : marker,
      store: STORE_BLOB,
      reason: record.file,
    });
    return newFile;
  }

  async stepDerivatives(
    record: FileRecord,
    marker: Marker,
    derivatives: Derivative[],
  ) {
    for (const derivative of derivatives) {
      // TODO: actually use the target node version
      if (isBuiltin(derivative.alias)) continue;

      switch (derivative.aliasType) {
        case ALIAS_AS_RELATIVE:
          await this.stepDerivatives_ALIAS_AS_RELATIVE(
            record,
            marker,
            derivative,
          );
          break;
        case ALIAS_AS_RESOLVABLE:
          await this.stepDerivatives_ALIAS_AS_RESOLVABLE(
            record,
            marker,
            derivative,
          );
          break;
        default:
          assert(false, `walker: unknown aliasType ${derivative.aliasType}`);
      }
    }
  }

  async step_STORE_ANY(record: FileRecord, marker: Marker, store: number) {
    if (strictVerify) {
      assert(record.file === toNormalizedRealPath(record.file));
    }
    if (record[store] !== undefined) return;
    record[store] = false; // default is discard

    this.appendStat({
      file: record.file,
      store: STORE_STAT,
    });

    const derivatives1: Derivative[] = [];
    await this.stepActivate(marker, derivatives1);
    await this.stepDerivatives(record, marker, derivatives1);

    if (store === STORE_BLOB) {
      if (unlikelyJavascript(record.file) || isDotNODE(record.file)) {
        await this.appendBlobOrContent({
          file: record.file,
          marker,
          store: STORE_CONTENT,
        });
        return; // discard
      }

      if (marker.public || this.params.bytecode === false) {
        await this.appendBlobOrContent({
          file: record.file,
          marker,
          store: STORE_CONTENT,
        });
      }
    }

    if (store === STORE_CONTENT) {
      if (this.assetFiles.has(record.file))
        record.disclosure = this.assetFiles.get(record.file);
      else if (marker.public) record.disclosure = 'public';
      else if (this.params.bytecode === false)
        record.disclosure = 'no-bytecode';
    }
    const needsSeaRead = this.needsSeaRead(record);

    if (
      store === STORE_BLOB ||
      needsSeaRead ||
      (store === STORE_CONTENT && isPackageJson(record.file)) ||
      this.hasPatch(record)
    ) {
      if (!record.body) {
        await stepRead(record);

        if (store === STORE_BLOB || needsSeaRead) {
          stepStrip(record);
        }
      }

      // Always apply dictionary patches once body is available. Previously
      // stepPatch ran only inside `if (!record.body)`, so files already loaded
      // as assets (e.g. generator-function/package.json) never got patched.
      this.stepPatch(record);

      // Patch package.json files to add synthetic main field if needed
      if (
        store === STORE_CONTENT &&
        isPackageJson(record.file) &&
        record.body
      ) {
        try {
          const pkgContent = JSON.parse(record.body.toString('utf8'));
          let modified = false;

          // If package has exports but no main, add a synthetic main field
          if (pkgContent.exports && !pkgContent.main) {
            // Try to get main from marker.config first (set by catchPackageFilter in follow.ts)
            if (marker.config?.main) {
              pkgContent.main = marker.config.main;
              modified = true;
            } else {
              // Fallback: try to infer main from exports field
              const { exports } = pkgContent;
              if (typeof exports === 'string') {
                pkgContent.main = exports;
                modified = true;
              } else if (exports && typeof exports === 'object') {
                // Handle conditional exports
                if (exports['.']) {
                  if (typeof exports['.'] === 'string') {
                    pkgContent.main = exports['.'];
                    modified = true;
                  } else if (typeof exports['.'] === 'object') {
                    // Try to get the best entry point for CJS
                    // Prefer: require > node > default
                    let mainEntry: string | undefined;

                    if (
                      typeof exports['.'].require === 'string' &&
                      exports['.'].require
                    ) {
                      mainEntry = exports['.'].require;
                    } else if (
                      typeof exports['.'].node === 'string' &&
                      exports['.'].node
                    ) {
                      mainEntry = exports['.'].node;
                    } else if (
                      typeof exports['.'].default === 'string' &&
                      exports['.'].default
                    ) {
                      mainEntry = exports['.'].default;
                    }

                    if (mainEntry) {
                      pkgContent.main = mainEntry;
                      modified = true;
                    }
                  }
                }
              }
            }
          }

          // If package has "type": "module", we need to change it to "commonjs"
          // because we transform all ESM files to CJS before bytecode compilation
          if (pkgContent.type === 'module' && !this.params.seaMode) {
            pkgContent.type = 'commonjs';
            modified = true;
          }

          // Only rewrite if we made changes
          if (modified) {
            record.body = Buffer.from(
              JSON.stringify(pkgContent, null, 2),
              'utf8',
            );
          }
        } catch (_error) {
          // Ignore JSON parsing errors
        }
      }

      let preparedReferences: Set<string> | undefined;
      // Transform ESM to CJS before bytecode compilation
      // Check all JS-like files (.js, .mjs, .cjs) but only transform ESM ones
      if (
        store === STORE_BLOB &&
        !this.params.seaMode &&
        record.body &&
        (isDotJS(record.file) || record.file.endsWith('.mjs'))
      ) {
        const esm = isESMFile(record.file);
        const source = record.body.toString('utf8');
        const prepared = await prepareImports(
          source,
          esm,
          async (alias, kind, mayExclude) => {
            const file = await this.stepDerivatives_ALIAS_AS_RESOLVABLE(
              record,
              marker,
              {
                alias,
                kind,
                mayExclude,
                aliasType: ALIAS_AS_RESOLVABLE,
              },
            );
            if (file && isBuiltin(file)) return file;
            preparedReferences ??= new Set();
            if (!file) return;
            if (alias.startsWith('.')) {
              preparedReferences.add(alias);
              return;
            }
            const relative = path
              .relative(path.dirname(record.file), file)
              .split(path.sep)
              .join('/');
            if (path.isAbsolute(relative)) return;
            const specifier = relative.startsWith('../')
              ? relative
              : './' + relative;
            preparedReferences.add(specifier);
            return specifier;
          },
          () =>
            this.params.report?.edges.push({
              importer: record.file,
              kind: 'dynamic',
              specifier: 'import(...)',
            }),
          () => this.importTargets(record.file),
          Boolean(this.params.strictBytecode || this.params.strictEsm),
          record.file,
        );
        if (prepared !== source) {
          record.body = Buffer.from(prepared);
          if (!esm) this.params.report?.transformations.push(record.file);
        }
        if (esm) {
          try {
            const result = transformESMtoCJS(
              prepared,
              record.file,
              this.params.strictEsm || this.params.strictBytecode,
            );
            if (
              !result.isTransformed &&
              (this.params.strictEsm || this.params.strictBytecode)
            ) {
              throw new Error('ESM transformation failed');
            }
            if (result.isTransformed) {
              this.params.report?.transformations.push(record.file);
              record.body = Buffer.from(result.code, 'utf8');
              // Mark .mjs files as transformed so packer can rename them to .js
              if (record.file.endsWith('.mjs')) {
                record.wasTransformed = true;
              }
            }
          } catch (error) {
            const message =
              error instanceof Error ? error.message : String(error);
            throw new Error(
              `Failed to transform ESM module to CJS for file "${record.file}": ${message}`,
            );
          }
        }
      }

      if (store === STORE_BLOB || needsSeaRead) {
        const derivatives2: Derivative[] = [];
        stepDetect(record, marker, derivatives2, this.params);
        const references = preparedReferences
          ? derivatives2.filter(
              (edge) =>
                edge.aliasType !== ALIAS_AS_RESOLVABLE ||
                !preparedReferences?.has(edge.alias),
            )
          : derivatives2;
        await this.stepDerivatives(record, marker, references);

        // After dependencies are resolved, rewrite .mjs require paths to .js
        // since the packer renames .mjs files to .js in the snapshot.
        // Skip in SEA mode — ESM-to-CJS transform is not applied there.
        if (!this.params.seaMode && record.wasTransformed && record.body) {
          record.body = Buffer.from(
            rewriteMjsRequirePaths(record.body.toString('utf8'), record.file),
            'utf8',
          );
        }
      }
    }

    record[store] = true;
  }

  step_STORE_LINKS(record: FileRecord, data: unknown) {
    if (strictVerify) {
      assert(
        record.file === toNormalizedRealPath(record.file),
        ' expecting real file !!!',
      );
    }

    if (record[STORE_LINKS]) {
      record[STORE_LINKS].push(data);
      return;
    }

    record[STORE_LINKS] = [data];

    if (record[STORE_STAT]) {
      return;
    }
    this.appendStat({
      file: record.file,
      store: STORE_STAT,
    });
  }

  async step_STORE_STAT(record: FileRecord) {
    if (record[STORE_STAT]) return;

    const realPath = toNormalizedRealPath(record.file);
    if (realPath !== record.file) {
      this.appendStat({
        file: realPath,
        store: STORE_STAT,
      });
    }

    try {
      const valueStat = await fs.stat(record.file);

      const value = {
        mode: valueStat.mode,
        size: valueStat.isFile() ? valueStat.size : 0,
        isFileValue: valueStat.isFile(),
        isDirectoryValue: valueStat.isDirectory(),
        isSocketValue: valueStat.isSocket(),
        isSymbolicLinkValue: valueStat.isSymbolicLink(),
      };
      record[STORE_STAT] = value;
    } catch (error) {
      const exception = error as NodeJS.ErrnoException;
      log.error(`Cannot stat, ${exception.code}`, record.file);
      throw wasReported(exception.message);
    }

    if (path.dirname(record.file) !== record.file) {
      // root directory
      this.appendFileInFolder({
        file: path.dirname(record.file),
        store: STORE_LINKS,
        data: path.basename(record.file),
      });
    }
  }

  async step(task: Task) {
    const { file, store, data } = task;
    const record = this.records[file];

    switch (store) {
      case STORE_BLOB:
      case STORE_CONTENT:
        await this.step_STORE_ANY(record, task.marker!, store);
        break;
      case STORE_LINKS:
        this.step_STORE_LINKS(record, data);
        break;
      case STORE_STAT:
        await this.step_STORE_STAT(record);
        break;
      default:
        assert(false, `walker: unknown store ${store}`);
    }
  }

  async readDictionary(marker: Marker) {
    if (this.params.noDictionary?.[0] === '*') {
      return;
    }
    const dd = path.join(__dirname, '../dictionary');
    const files = await fs.readdir(dd);

    for (const file of files) {
      if (/\.js$/.test(file)) {
        const name = file.slice(0, -3);

        if (this.params.noDictionary?.includes(file)) {
          continue;
        }
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const config = require(path.join(dd, file));
        if (config.pkg?.assets) this.builtinAssets.add(config.pkg);
        this.dictionary[name] = config;
      }
    }

    const pkgConfig = marker.config?.pkg;

    if (pkgConfig) {
      const { dictionary } = pkgConfig;

      if (dictionary) {
        for (const name in dictionary) {
          if (dictionary[name]) {
            this.dictionary[name] = { pkg: dictionary[name] };
          }
        }
      }
    }
  }

  async start(
    marker: Marker,
    entrypoint: string,
    addition: string | undefined,
    params: WalkerParams,
  ) {
    this.params = params;
    marker = {
      ...marker,
      base: toNormalizedRealPath(marker.base),
      configPath: toNormalizedRealPath(marker.configPath),
    };
    entrypoint = toNormalizedRealPath(entrypoint);
    this.protectedBuild =
      this.bytecodeEnabled() && params.protectSources !== false;
    const rules =
      params.sourceAllowlist ?? marker.config?.pkg?.sourceAllowlist ?? [];
    this.allowedSource = allowSources(
      marker.base,
      Array.isArray(rules) ? rules : [rules],
    );
    if (params.report) params.report.entrypoint = entrypoint;
    this.symLinks = {};

    await this.readDictionary(marker);

    if (this.protectedBuild && isDevelopmentFile(entrypoint)) {
      throw new Error(`Unsupported development entry: ${entrypoint}`);
    }
    if (params.strictBytecode && this.ignored(entrypoint)) {
      throw new Error(`Entry point is ignored: ${entrypoint}`);
    }

    await this.appendBlobOrContent({
      file: entrypoint,
      marker,
      store: STORE_BLOB,
    });

    if (addition) {
      addition = toNormalizedRealPath(addition);
      await this.appendBlobOrContent({
        file: addition,
        marker,
        store: STORE_CONTENT,
      });
    }

    for (const include of params.includeModules ?? []) {
      const context =
        typeof include === 'string'
          ? entrypoint
          : toNormalizedRealPath(
              await follow(include.from, {
                basedir: path.dirname(entrypoint),
                extensions: MODULE_RESOLVE_EXTENSIONS,
                moduleSync: params.moduleSync,
                conditions: params.conditions,
              }),
            );
      for (const alias of typeof include === 'string'
        ? [include]
        : include.modules) {
        if (isBuiltin(alias)) continue;
        const imported = await this.stepDerivatives_ALIAS_AS_RESOLVABLE(
          { file: context },
          marker,
          { alias, kind: 'dynamic-import', aliasType: ALIAS_AS_RESOLVABLE },
          true,
        );
        if (imported && !isBuiltin(imported)) {
          const files = this.includedImports.get(alias) ?? new Set<string>();
          files.add(imported);
          this.includedImports.set(alias, files);
        }
        await this.stepDerivatives_ALIAS_AS_RESOLVABLE(
          { file: context },
          marker,
          {
            alias,
            kind: 'include',
            aliasType: ALIAS_AS_RESOLVABLE,
          },
          Boolean(imported),
        );
      }
    }

    const { tasks } = this;

    for (let i = 0; i < tasks.length; i += 1) {
      // NO MULTIPLE WORKERS! THIS WILL LEAD TO NON-DETERMINISTIC
      // ORDER. one-by-one fifo is the only way to iterate tasks
      await this.step(tasks[i]);
    }

    for (const name of Object.keys(params.moduleAssets ?? {})) {
      if (!this.packageRoots.has(name))
        throw new Error(`No resolved dependency for moduleAssets: ${name}`);
    }
    return {
      symLinks: this.symLinks,
      records: this.records,
      entrypoint: normalizePath(entrypoint),
    };
  }
}

export default async function walker(...args: Parameters<Walker['start']>) {
  const w = new Walker();
  return w.start(...args);
}
