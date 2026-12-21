#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

export const EXPECTED_PACKAGE_COUNT = 13;
export const REQUIRED_REPOSITORY_URL = 'https://github.com/vibress/studio.git';
export const STUDIO_SCOPE_PREFIX = '@vibress/studio-';
export const MANIFEST_FILENAME = 'studio-manifest.json';
export const SHA256_FILENAME = 'SHA256SUMS.txt';
export const SRI_FILENAME = 'SRI-SHA512.txt';

/**
 * Default synchronous process runner without shell interpolation.
 */
export function defaultRunCommand(command, args, options = {}) {
  const result = spawnSync(command, args, {
    cwd: options.cwd,
    env: options.env ?? process.env,
    encoding: 'utf8',
    stdio: options.inheritStdio ? 'inherit' : 'pipe',
  });

  if (result.error) {
    throw new Error(`Failed to execute ${command} ${args.join(' ')}: ${result.error.message}`);
  }

  return {
    status: result.status ?? 1,
    stdout: result.stdout ?? '',
    stderr: result.stderr ?? '',
  };
}

export function defaultSleep(ms) {
  if (ms <= 0) {
    return;
  }
  const shared = new SharedArrayBuffer(4);
  const view = new Int32Array(shared);
  Atomics.wait(view, 0, 0, ms);
}

export function computeHashes(buffer) {
  const sha256 = createHash('sha256').update(buffer).digest('hex');
  const integrity = `sha512-${createHash('sha512').update(buffer).digest('base64')}`;
  return {
    bytes: buffer.length,
    sha256,
    integrity,
  };
}

/**
 * Discover and validate all publishable @vibress/studio-* workspace packages.
 */
export function discoverStudioPackages(packagesDir, options = {}) {
  const expectedCount = options.expectedCount === undefined ? EXPECTED_PACKAGE_COUNT : options.expectedCount;
  const resolvedDir = path.resolve(packagesDir);

  if (!fs.existsSync(resolvedDir)) {
    throw new Error(`Packages directory does not exist: ${resolvedDir}`);
  }

  const dirs = fs
    .readdirSync(resolvedDir)
    .filter((entry) => fs.existsSync(path.join(resolvedDir, entry, 'package.json')))
    .sort();

  if (expectedCount !== null && dirs.length !== expectedCount) {
    throw new Error(`Expected ${expectedCount} Studio packages, found ${dirs.length} in ${resolvedDir}`);
  }

  const seenNames = new Set();
  const packages = [];

  for (const dir of dirs) {
    const pkgDir = path.join(resolvedDir, dir);
    const pkgPath = path.join(pkgDir, 'package.json');
    const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));

    if (typeof pkg.name !== 'string' || !pkg.name.startsWith(STUDIO_SCOPE_PREFIX)) {
      throw new Error(`Unexpected package name in packages/${dir}: ${String(pkg.name)}`);
    }
    if (seenNames.has(pkg.name)) {
      throw new Error(`Duplicate Studio package name detected: ${pkg.name}`);
    }
    seenNames.add(pkg.name);

    if (typeof pkg.version !== 'string' || pkg.version.trim().length === 0) {
      throw new Error(`${pkg.name} must declare a valid non-empty version`);
    }
    if (pkg.private === true) {
      throw new Error(`${pkg.name} is still marked "private": true`);
    }
    if (pkg.publishConfig?.access !== 'public') {
      throw new Error(`${pkg.name} must declare publishConfig.access = "public"`);
    }
    if (pkg.repository?.url !== REQUIRED_REPOSITORY_URL) {
      throw new Error(
        `${pkg.name} must declare repository.url = "${REQUIRED_REPOSITORY_URL}" for npm provenance`,
      );
    }

    packages.push({
      dir,
      pkgDir,
      name: pkg.name,
      version: pkg.version,
      dependencies: pkg.dependencies ?? {},
      optionalDependencies: pkg.optionalDependencies ?? {},
      peerDependencies: pkg.peerDependencies ?? {},
      pkg,
    });
  }

  return packages;
}

/**
 * Compute deterministic strict topological publish order (dependencies before dependents).
 * Fails closed on cycles, self-dependencies, duplicate package names, or missing workspace packages.
 */
export function computePublishOrder(packages) {
  if (!Array.isArray(packages) || packages.length === 0) {
    throw new Error('Cannot compute publish order for an empty package list');
  }

  const byName = new Map();
  for (const item of packages) {
    const name = item?.name ?? item?.pkg?.name;
    if (typeof name !== 'string' || name.length === 0) {
      throw new Error('Every package entry must define a non-empty name');
    }
    if (byName.has(name)) {
      throw new Error(`Duplicate package name in dependency graph: ${name}`);
    }
    byName.set(name, item);
  }

  const inDegree = new Map();
  const dependents = new Map();
  for (const name of byName.keys()) {
    inDegree.set(name, 0);
    dependents.set(name, new Set());
  }

  for (const [name, item] of byName.entries()) {
    const depMaps = [
      item.dependencies ?? item.pkg?.dependencies ?? {},
      item.optionalDependencies ?? item.pkg?.optionalDependencies ?? {},
      item.peerDependencies ?? item.pkg?.peerDependencies ?? {},
    ];

    const internalDeps = new Set();
    for (const depMap of depMaps) {
      for (const [depName, rawSpec] of Object.entries(depMap)) {
        const spec = typeof rawSpec === 'string' ? rawSpec : '';
        const isWorkspaceRef =
          depName.startsWith(STUDIO_SCOPE_PREFIX) || spec.startsWith('workspace:') || byName.has(depName);

        if (!isWorkspaceRef) {
          continue;
        }
        if (!byName.has(depName)) {
          throw new Error(
            `Missing workspace package dependency: "${depName}" (spec "${spec}") required by "${name}"`,
          );
        }
        if (depName === name) {
          throw new Error(`Cyclic workspace dependency detected: "${name}" depends on itself`);
        }
        internalDeps.add(depName);
      }
    }

    for (const depName of internalDeps) {
      dependents.get(depName).add(name);
      inDegree.set(name, inDegree.get(name) + 1);
    }
  }

  const ready = [];
  for (const [name, deg] of inDegree.entries()) {
    if (deg === 0) {
      ready.push(name);
    }
  }
  ready.sort();

  const publishOrder = [];
  while (ready.length > 0) {
    const current = ready.shift();
    publishOrder.push(current);

    const nextNodes = Array.from(dependents.get(current)).sort();
    for (const dependent of nextNodes) {
      const nextDegree = inDegree.get(dependent) - 1;
      inDegree.set(dependent, nextDegree);
      if (nextDegree === 0) {
        ready.push(dependent);
      }
    }
    ready.sort();
  }

  if (publishOrder.length !== byName.size) {
    const remaining = Array.from(inDegree.entries())
      .filter(([, deg]) => deg > 0)
      .map(([name]) => name)
      .sort();
    throw new Error(`Cyclic workspace dependency detected among: ${remaining.join(', ')}`);
  }

  const orderedPackages = publishOrder.map((name) => byName.get(name));
  return { publishOrder, orderedPackages };
}

/**
 * Pack all Studio packages in topological order and write manifest + SHA-256 + SRI SHA-512 files.
 */
export function packStudioPackages(options = {}) {
  const packagesDir = path.resolve(options.packagesDir ?? 'packages');
  const outDir = path.resolve(options.outDir ?? 'release-artifacts');
  const expectedCount = options.expectedCount === undefined ? EXPECTED_PACKAGE_COUNT : options.expectedCount;
  const runCommand = options.runCommand ?? defaultRunCommand;
  const commit = options.commit ?? process.env.GITHUB_SHA_VAL ?? process.env.GITHUB_SHA ?? 'local';
  const workflowRunUrl = options.workflowRunUrl ?? process.env.GITHUB_RUN_URL ?? 'local';
  const dryRun =
    options.dryRun !== undefined ? Boolean(options.dryRun) : process.env.DRY_RUN_VAL !== 'false';

  const discovered = discoverStudioPackages(packagesDir, { expectedCount });
  const { publishOrder, orderedPackages } = computePublishOrder(discovered);

  fs.mkdirSync(outDir, { recursive: true });

  const entries = [];
  const sha256Lines = [];
  const sriLines = [];

  for (const item of orderedPackages) {
    const filename = `${item.dir}-${item.version}.tgz`;
    const target = path.join(outDir, filename);

    const packResult = runCommand('pnpm', ['pack', '--out', target], {
      cwd: item.pkgDir,
      inheritStdio: options.inheritStdio ?? true,
    });
    if (packResult.status !== 0) {
      throw new Error(
        `pnpm pack failed for ${item.name} (exit ${packResult.status}): ${packResult.stderr || packResult.stdout}`,
      );
    }

    const bytes = fs.readFileSync(target);
    const hashes = computeHashes(bytes);

    entries.push({
      name: item.name,
      version: item.version,
      directory: `packages/${item.dir}`,
      filename,
      bytes: hashes.bytes,
      sha256: hashes.sha256,
      integrity: hashes.integrity,
    });
    sha256Lines.push(`${hashes.sha256}  ${filename}`);
    sriLines.push(`${hashes.integrity}  ${filename}`);
  }

  const manifest = {
    schemaVersion: 2,
    repository: 'vibress/studio',
    commit,
    workflowRunUrl,
    dryRun,
    packageCount: entries.length,
    publishOrder,
    packages: entries,
  };

  fs.writeFileSync(path.join(outDir, MANIFEST_FILENAME), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(outDir, SHA256_FILENAME), `${sha256Lines.join('\n')}\n`);
  fs.writeFileSync(path.join(outDir, SRI_FILENAME), `${sriLines.join('\n')}\n`);

  return { manifest, outDir };
}

export function parseChecksumFile(content, label) {
  const map = new Map();
  const lines = content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);

  for (const line of lines) {
    const match = /^(\S+)\s{2}(.+)$/.exec(line);
    if (!match) {
      throw new Error(`Malformed line in ${label}: "${line}"`);
    }
    const [, digest, filename] = match;
    if (map.has(filename)) {
      throw new Error(`Duplicate filename "${filename}" in ${label}`);
    }
    map.set(filename, digest);
  }

  return map;
}

function assertSafeTarballFilename(filename) {
  if (
    typeof filename !== 'string' ||
    filename.length === 0 ||
    path.basename(filename) !== filename ||
    filename.includes('..') ||
    !filename.endsWith('.tgz')
  ) {
    throw new Error(`Unsafe or invalid tarball filename in manifest: "${String(filename)}"`);
  }
}

export function readAndValidateManifest(outDir) {
  const resolvedDir = path.resolve(outDir);
  const manifestPath = path.join(resolvedDir, MANIFEST_FILENAME);
  if (!fs.existsSync(manifestPath)) {
    throw new Error(`Missing manifest file: ${manifestPath}`);
  }

  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  if (!Array.isArray(manifest.packages) || manifest.packages.length === 0) {
    throw new Error('Manifest "packages" must be a non-empty array');
  }
  if (manifest.packageCount !== manifest.packages.length) {
    throw new Error(
      `Manifest packageCount (${manifest.packageCount}) does not match packages.length (${manifest.packages.length})`,
    );
  }
  if (!Array.isArray(manifest.publishOrder) || manifest.publishOrder.length !== manifest.packages.length) {
    throw new Error('Manifest "publishOrder" must match packages length');
  }

  const seenNames = new Set();
  for (let i = 0; i < manifest.packages.length; i += 1) {
    const entry = manifest.packages[i];
    if (entry.name !== manifest.publishOrder[i]) {
      throw new Error(
        `Manifest packages[${i}] (${entry.name}) does not match publishOrder[${i}] (${manifest.publishOrder[i]})`,
      );
    }
    if (seenNames.has(entry.name)) {
      throw new Error(`Duplicate package in manifest: ${entry.name}`);
    }
    seenNames.add(entry.name);
    assertSafeTarballFilename(entry.filename);
  }

  return { resolvedDir, manifest };
}

/**
 * Verify every tarball in outDir against studio-manifest.json, SHA256SUMS.txt, and SRI-SHA512.txt.
 */
export function verifyArtifacts(outDir) {
  const { resolvedDir, manifest } = readAndValidateManifest(outDir);

  const sha256Path = path.join(resolvedDir, SHA256_FILENAME);
  const sriPath = path.join(resolvedDir, SRI_FILENAME);
  if (!fs.existsSync(sha256Path)) {
    throw new Error(`Missing checksum file: ${sha256Path}`);
  }
  if (!fs.existsSync(sriPath)) {
    throw new Error(`Missing SRI file: ${sriPath}`);
  }

  const sha256Map = parseChecksumFile(fs.readFileSync(sha256Path, 'utf8'), SHA256_FILENAME);
  const sriMap = parseChecksumFile(fs.readFileSync(sriPath, 'utf8'), SRI_FILENAME);

  if (sha256Map.size !== manifest.packages.length) {
    throw new Error(
      `${SHA256_FILENAME} entry count (${sha256Map.size}) does not match manifest (${manifest.packages.length})`,
    );
  }
  if (sriMap.size !== manifest.packages.length) {
    throw new Error(
      `${SRI_FILENAME} entry count (${sriMap.size}) does not match manifest (${manifest.packages.length})`,
    );
  }

  for (const entry of manifest.packages) {
    const tarballPath = path.join(resolvedDir, entry.filename);
    if (!fs.existsSync(tarballPath)) {
      throw new Error(`Missing packed tarball: ${tarballPath}`);
    }

    const expectedSha256FromFile = sha256Map.get(entry.filename);
    if (expectedSha256FromFile !== entry.sha256) {
      throw new Error(
        `SHA-256 manifest mismatch for ${entry.filename}: ${SHA256_FILENAME} has ${expectedSha256FromFile}, manifest has ${entry.sha256}`,
      );
    }

    const expectedSriFromFile = sriMap.get(entry.filename);
    if (expectedSriFromFile !== entry.integrity) {
      throw new Error(
        `SRI manifest mismatch for ${entry.filename}: ${SRI_FILENAME} has ${expectedSriFromFile}, manifest has ${entry.integrity}`,
      );
    }

    const bytes = fs.readFileSync(tarballPath);
    const actual = computeHashes(bytes);

    if (actual.bytes !== entry.bytes) {
      throw new Error(
        `Tarball byte length mismatch for ${entry.filename}: expected ${entry.bytes}, got ${actual.bytes}`,
      );
    }
    if (actual.sha256 !== entry.sha256) {
      throw new Error(
        `Tarball SHA-256 mismatch for ${entry.filename}: expected ${entry.sha256}, got ${actual.sha256}`,
      );
    }
    if (actual.integrity !== entry.integrity) {
      throw new Error(
        `Tarball SRI SHA-512 mismatch for ${entry.filename}: expected ${entry.integrity}, got ${actual.integrity}`,
      );
    }
  }

  return { manifest, verifiedCount: manifest.packages.length };
}

export function isNpmNotFoundError(result) {
  const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  try {
    const parsed = JSON.parse((result.stdout ?? '').trim());
    if (parsed?.error?.code === 'E404') {
      return true;
    }
  } catch {
    // Non-JSON output; fall back to explicit E404 token check.
  }
  return /\bE404\b/.test(combined);
}

/**
 * Explicit npm authorization/permission failures. E404 is intentionally not
 * classified here: npm uses E404 both for registry propagation not-found and
 * for scoped-package access denials, and the propagation case must get a bounded
 * retry. E404 is retried and fails closed if it persists; E401/E403 fail fast.
 */
export function isNpmAuthOrPermissionError(result) {
  const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  return /\bE40[13]\b/.test(combined);
}

/**
 * Transient registry propagation/network failures that deserve a bounded retry.
 * E404 is included because a freshly published version can be temporarily
 * absent from a registry edge before metadata/attestation ingestion completes.
 */
export function isTransientRegistryError(result) {
  const combined = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  if (/\bE404\b/.test(combined)) {
    return true;
  }
  if (/\bE5\d{2}\b/.test(combined) || /\bHTTP\/?[0-9.]*\s+5[0-9]{2}\b/i.test(combined)) {
    return true;
  }
  return /\b(?:ECONNRESET|ETIMEDOUT|EAI_AGAIN|EPIPE|ENOTFOUND|ESOCKETTIMEDOUT|ERR_NETWORK|ERR_READING_PACKAGE_METADATA)\b/.test(
    combined,
  );
}

/**
 * Query npm registry for dist.integrity of <name>@<version>.
 * Returns { status: 'not_found' } ONLY on explicit E404; fails closed on all other errors.
 */
export function queryRegistryIntegrity(spec, options = {}) {
  const runCommand = options.runCommand ?? defaultRunCommand;
  const result = runCommand('npm', ['view', spec, 'dist.integrity', '--json']);

  if (result.status !== 0) {
    if (isNpmNotFoundError(result)) {
      return { status: 'not_found' };
    }
    throw new Error(
      `Failed to query npm registry integrity for ${spec} (exit ${result.status}): ${result.stderr || result.stdout}`,
    );
  }

  const trimmed = (result.stdout ?? '').trim();
  if (!trimmed) {
    throw new Error(`npm registry returned empty dist.integrity for existing package ${spec}`);
  }

  let parsed;
  try {
    parsed = JSON.parse(trimmed);
  } catch (error) {
    throw new Error(`Failed to parse npm dist.integrity JSON for ${spec}: ${error.message}`);
  }

  let integrity;
  try {
    integrity = normalizeSingleDocument(parsed, spec, 'dist.integrity value');
  } catch (error) {
    throw new Error(`Unexpected npm dist.integrity response for ${spec}: ${error.message}`);
  }

  if (typeof integrity !== 'string' || !integrity.startsWith('sha512-')) {
    throw new Error(`Invalid dist.integrity returned by npm for ${spec}: ${JSON.stringify(integrity)}`);
  }

  return { status: 'found', integrity };
}

/**
 * Publish exact verified tarballs in topological order.
 * - Verifies all tarballs before publishing anything.
 * - Skips already-published versions ONLY when remote dist.integrity === entry.integrity.
 * - Fails closed immediately if remote dist.integrity !== entry.integrity.
 * - Never repacks tarballs.
 */
export function publishVerifiedTarballs(options = {}) {
  const outDir = path.resolve(options.outDir ?? 'release-artifacts');
  const dryRun = Boolean(options.dryRun);
  const runCommand = options.runCommand ?? defaultRunCommand;
  const logger = options.logger ?? console;

  const { manifest } = verifyArtifacts(outDir);
  const results = [];

  for (const entry of manifest.packages) {
    const spec = `${entry.name}@${entry.version}`;
    const tarballPath = path.join(outDir, entry.filename);

    const existing = queryRegistryIntegrity(spec, { runCommand });
    if (existing.status === 'found') {
      if (existing.integrity === entry.integrity) {
        logger.log(
          `[skip] ${spec} already published with matching integrity (${entry.integrity})`,
        );
        results.push({
          name: entry.name,
          version: entry.version,
          filename: entry.filename,
          action: 'skipped',
          integrity: entry.integrity,
        });
        continue;
      }

      throw new Error(
        `Integrity mismatch for already-published ${spec}: expected ${entry.integrity}, registry has ${existing.integrity}. Refusing to continue.`,
      );
    }

    const publishArgs = dryRun
      ? ['publish', tarballPath, '--access', 'public', '--dry-run']
      : ['publish', tarballPath, '--access', 'public', '--provenance'];

    const publishResult = runCommand('npm', publishArgs, {
      inheritStdio: options.inheritStdio ?? true,
    });
    if (publishResult.status !== 0) {
      throw new Error(
        `npm publish failed for ${spec} (${entry.filename}, exit ${publishResult.status}): ${publishResult.stderr || publishResult.stdout}`,
      );
    }

    const action = dryRun ? 'dry_run' : 'published';
    logger.log(`[${action}] ${spec} from exact verified tarball ${entry.filename} (${entry.integrity})`);
    results.push({
      name: entry.name,
      version: entry.version,
      filename: entry.filename,
      action,
      integrity: entry.integrity,
    });
  }

  return { manifest, results };
}

export function hasValidProvenanceAttestation(dist) {
  if (!dist || typeof dist !== 'object') {
    return false;
  }
  const attestations = dist.attestations;
  if (!attestations || typeof attestations !== 'object') {
    return false;
  }
  if (typeof attestations.url !== 'string' || attestations.url.trim().length === 0) {
    return false;
  }
  if (!attestations.provenance || typeof attestations.provenance !== 'object') {
    return false;
  }
  return true;
}

/**
 * Normalize `npm view <exact-spec> <field> --json` output. npm has returned both
 * a single value and a one-element array depending on version; never guess when
 * more than one document is returned.
 */
function normalizeSingleDocument(parsed, spec, label) {
  if (Array.isArray(parsed)) {
    if (parsed.length !== 1) {
      throw new Error(
        `Expected exactly one ${label} for ${spec} from npm view, received ${parsed.length}; refusing to guess`,
      );
    }
    return parsed[0];
  }
  return parsed;
}

function normalizeDistDocument(parsed, spec) {
  return normalizeSingleDocument(parsed, spec, 'dist document');
}

/**
 * Post-publish verification against npm registry:
 * Verifies dist.integrity === entry.integrity and provenance attestation presence (dist.attestations)
 * for every package in studio-manifest.json.
 *
 * A freshly published version can be temporarily absent (E404) or unreachable
 * (network/5xx) at a registry edge while metadata and provenance attestations
 * propagate. That gets a bounded retry window. Integrity mismatches, explicit
 * auth/permission failures (E401/E403), and persistent not-found/unreachable
 * responses still fail closed.
 */
export function verifyRegistryPostPublish(options = {}) {
  const outDir = path.resolve(options.outDir ?? 'release-artifacts');
  const runCommand = options.runCommand ?? defaultRunCommand;
  // Bounded read-after-write propagation window: 15 attempts with capped linear
  // backoff is roughly 3.7 minutes of retries, enough for registry metadata and
  // attestation ingestion without turning a persistent failure into an unbounded one.
  const maxAttempts = options.maxAttempts ?? 15;
  const retryDelayMs = options.retryDelayMs ?? 2000;
  const maxRetryDelayMs = options.maxRetryDelayMs ?? 30000;
  const sleep = options.sleep ?? defaultSleep;
  const logger = options.logger ?? console;

  const { manifest } = readAndValidateManifest(outDir);
  const verified = [];

  for (const entry of manifest.packages) {
    const spec = `${entry.name}@${entry.version}`;
    let lastError = null;
    let lastResult = null;
    let verifiedDist = null;

    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      const result = runCommand('npm', ['view', spec, 'dist', '--json']);
      lastResult = result;

      if (result.status !== 0) {
        if (isNpmAuthOrPermissionError(result)) {
          throw new Error(
            `Post-publish registry authorization/permission failure for ${spec} (exit ${result.status}); refusing to continue: ${result.stderr || result.stdout}`,
          );
        }

        lastError = new Error(
          `Registry query failed for ${spec} (attempt ${attempt}/${maxAttempts}, exit ${result.status}): ${result.stderr || result.stdout}`,
        );
      } else {
        let dist;
        try {
          const parsed = JSON.parse((result.stdout ?? '').trim());
          dist = normalizeDistDocument(parsed, spec);
          if (
            !dist ||
            typeof dist !== 'object' ||
            Array.isArray(dist) ||
            typeof dist.integrity !== 'string'
          ) {
            throw new Error(
              `unexpected dist document shape: ${JSON.stringify(dist)?.slice(0, 500) ?? String(dist)}`,
            );
          }
        } catch (error) {
          lastError = new Error(`Invalid dist JSON from registry for ${spec} (attempt ${attempt}/${maxAttempts}): ${error.message}`);
          dist = null;
        }

        if (dist) {
          if (dist.integrity !== entry.integrity) {
            // Hard security failure: never retry an integrity mismatch.
            throw new Error(
              `Post-publish integrity mismatch for ${spec}: expected ${entry.integrity}, registry has ${String(dist.integrity)}`,
            );
          }

          if (!hasValidProvenanceAttestation(dist)) {
            lastError = new Error(
              `Post-publish provenance attestation missing for ${spec} (attempt ${attempt}/${maxAttempts}, dist.attestations=${JSON.stringify(dist.attestations ?? null)})`,
            );
          } else {
            verifiedDist = dist;
            break;
          }
        }
      }

      if (attempt < maxAttempts) {
        sleep(Math.min(retryDelayMs * attempt, maxRetryDelayMs));
      }
    }

    if (!verifiedDist) {
      if (lastResult && isTransientRegistryError(lastResult)) {
        throw new Error(
          `Post-publish verification failed for ${spec} after ${maxAttempts} bounded attempts: registry still returned E404/transient propagation or remained unreachable. Refusing to treat ${spec} as published/verified. Last error: ${lastError?.message ?? 'unknown'}`,
        );
      }

      throw new Error(
        `Post-publish verification failed for ${spec} after ${maxAttempts} attempts. Last error: ${lastError?.message ?? 'unknown'}`,
      );
    }

    logger.log(
      `[verified] ${spec} integrity=${verifiedDist.integrity} provenance=${verifiedDist.attestations.url}`,
    );
    verified.push({
      name: entry.name,
      version: entry.version,
      integrity: verifiedDist.integrity,
      attestationsUrl: verifiedDist.attestations.url,
    });
  }

  return { verifiedCount: verified.length, verified };
}

function parseCliArgs(argv) {
  const [command, ...rest] = argv;
  const flags = {};

  for (let i = 0; i < rest.length; i += 1) {
    const arg = rest[i];
    if (arg === '--dry-run') {
      flags.dryRun = true;
    } else if (arg === '--out-dir' && rest[i + 1]) {
      flags.outDir = rest[++i];
    } else if (arg === '--packages-dir' && rest[i + 1]) {
      flags.packagesDir = rest[++i];
    } else if (arg === '--expected-count' && rest[i + 1]) {
      flags.expectedCount = Number(rest[++i]);
    } else if (arg === '--max-attempts' && rest[i + 1]) {
      flags.maxAttempts = Number(rest[++i]);
    } else if (arg === '--retry-delay-ms' && rest[i + 1]) {
      flags.retryDelayMs = Number(rest[++i]);
    } else {
      throw new Error(`Unknown or incomplete argument: ${arg}`);
    }
  }

  return { command, flags };
}

function main() {
  const { command, flags } = parseCliArgs(process.argv.slice(2));

  switch (command) {
    case 'pack': {
      const { manifest } = packStudioPackages({
        packagesDir: flags.packagesDir,
        outDir: flags.outDir,
        expectedCount: flags.expectedCount,
      });
      console.log(JSON.stringify(manifest, null, 2));
      return;
    }
    case 'verify-artifacts': {
      const { verifiedCount } = verifyArtifacts(flags.outDir ?? 'release-artifacts');
      console.log(`Verified ${verifiedCount} packed tarballs against manifest, SHA256SUMS.txt, and SRI-SHA512.txt.`);
      return;
    }
    case 'publish': {
      const { results } = publishVerifiedTarballs({
        outDir: flags.outDir ?? 'release-artifacts',
        dryRun: flags.dryRun ?? false,
      });
      const publishedCount = results.filter((r) => r.action === 'published').length;
      const skippedCount = results.filter((r) => r.action === 'skipped').length;
      const dryRunCount = results.filter((r) => r.action === 'dry_run').length;
      console.log(
        `Publish summary: published=${publishedCount}, skipped=${skippedCount}, dry_run=${dryRunCount}, total=${results.length}`,
      );
      return;
    }
    case 'verify-registry': {
      const { verifiedCount } = verifyRegistryPostPublish({
        outDir: flags.outDir ?? 'release-artifacts',
        maxAttempts: flags.maxAttempts,
        retryDelayMs: flags.retryDelayMs,
      });
      console.log(`Post-publish registry verification passed for all ${verifiedCount} packages.`);
      return;
    }
    default: {
      console.error(
        'Usage: node scripts/studio-release-publish.mjs <pack|verify-artifacts|publish|verify-registry> [--out-dir <dir>] [--packages-dir <dir>] [--dry-run]',
      );
      process.exitCode = 1;
    }
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : '';
if (invokedPath === import.meta.url) {
  try {
    main();
  } catch (error) {
    console.error(`[studio-release-publish] ERROR: ${error instanceof Error ? error.message : String(error)}`);
    process.exit(1);
  }
}
