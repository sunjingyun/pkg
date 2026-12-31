import path from 'path';
import type { PackageJson } from './types';
import picomatch from 'picomatch';
import { parse } from '@babel/parser';

export function isScript(file: string) {
  return /\.[cm]?js$/i.test(file);
}

export function isDevelopmentFile(file: string) {
  return /\.(?:[cm]?tsx?|jsx|map|tsbuildinfo|flow)$/i.test(file);
}

export function alternateDistribution(
  base: string,
  pkg: PackageJson,
  files: string[],
) {
  const relative = (file: string) =>
    path.relative(base, file).split(path.sep).join('/');
  const entries = new Set(files.map(relative));
  const main =
    typeof pkg.main === 'string' ? pkg.main.replace(/^\.\//, '') : 'index.js';
  const moduleEntry =
    typeof pkg.module === 'string'
      ? pkg.module.replace(/^\.\//, '')
      : undefined;
  const hasLib = [...entries].some((file) => file.startsWith('lib/'));
  const esmRoot = moduleEntry?.includes('/')
    ? moduleEntry.split('/')[0]
    : undefined;
  return (file: string) => {
    const name = relative(file);
    if (name === main) return false;
    if (name === moduleEntry) return true;
    if (
      name.startsWith('src/') &&
      (/^(dist|lib|build)\//.test(main) || esmRoot === 'src')
    )
      return true;
    if (name.startsWith('lib/') && entries.has('dist/cjs/' + name.slice(4)))
      return true;
    if (hasLib && !main.startsWith('dist/') && /^dist\/[^/]+\.js$/i.test(name))
      return true;
    if (
      /^(?:gulpfile|gruntfile|rollup\.config|webpack\.config|karma\.conf)\.[cm]?js$/i.test(
        name,
      )
    )
      return true;
    return (
      /(^|\/)(?:dist[-.]es(?:m|\d+)?|esm\d*|es\d*|esnext|esm-node|esm-browser|bundles|browser|umd|amd|__tests__|tests?|examples?|coverage|benchmarks?)(\/|$)/i.test(
        name,
      ) ||
      /(?:^|[./-])(?:browser|esm|es\d*|umd|min|bundle|tests?|spec)(?:\.[^.\/]+)*\.[cm]?js$/i.test(
        name,
      )
    );
  };
}

export function allowSources(base: string, rules: string[]) {
  const matches = rules.map((rule) => {
    if (
      path.isAbsolute(rule) ||
      rule.startsWith('!') ||
      rule.split(/[\\/]/).includes('..')
    ) {
      throw new Error(`Invalid sourceAllowlist rule: ${rule}`);
    }
    return picomatch(rule.replace(/^\.\//, ''), { dot: true, nonegate: true });
  });
  return (file: string) => {
    const relative = path.relative(base, file).split(path.sep).join('/');
    return (
      !relative.startsWith('../') &&
      !path.isAbsolute(relative) &&
      matches.some((match) => match(relative))
    );
  };
}

export function stripInlineMaps(body: string | Buffer, file: string) {
  const text = body.toString();
  if (!/sourceMappingURL\s*=\s*data:/i.test(text)) return body;
  if (/\.css$/i.test(file)) {
    return text.replace(
      /\/\*[#@]\s*sourceMappingURL\s*=\s*data:[\s\S]*?\*\//gi,
      '',
    );
  }
  const { comments } = parse(text, {
    sourceType: 'unambiguous',
    allowReturnOutsideFunction: true,
    plugins: ['decorators-legacy'],
  });
  let result = text;
  for (const comment of (comments ?? []).reverse()) {
    if (/^\s*[#@]\s*sourceMappingURL\s*=\s*data:/i.test(comment.value)) {
      const separator =
        comment.type === 'CommentBlock' && comment.end !== text.length
          ? ' '
          : '';
      result =
        result.slice(0, comment.start) + separator + result.slice(comment.end);
    }
  }
  return result;
}
