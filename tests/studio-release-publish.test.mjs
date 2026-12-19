import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  MANIFEST_FILENAME,
  SHA256_FILENAME,
  SRI_FILENAME,
  computeHashes,
  computePublishOrder,
  discoverStudioPackages,
  publishVerifiedTarballs,
  queryRegistryIntegrity,
  verifyArtifacts,
  verifyRegistryPostPublish,
} from '../scripts/studio-release-publish.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PACKAGES_DIR = path.join(REPO_ROOT, 'packages');

function createFixtureArtifacts(entriesInput) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'studio-release-test-'));
  const entries = [];
  const sha256Lines = [];
  const sriLines = [];

  for (const item of entriesInput) {
    const filename = `${item.dir}-${item.version}.tgz`;
    const content = Buffer.from(item.payload ?? `tarball-bytes:${item.name}@${item.version}`, 'utf8');
    fs.writeFileSync(path.join(dir, filename), content);
    const hashes = computeHashes(content);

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
    commit: 'test-commit',
    workflowRunUrl: 'local',
    dryRun: false,
    packageCount: entries.length,
    publishOrder: entries.map((e) => e.name),
    packages: entries,
  };

  fs.writeFileSync(path.join(dir, MANIFEST_FILENAME), `${JSON.stringify(manifest, null, 2)}\n`);
  fs.writeFileSync(path.join(dir, SHA256_FILENAME), `${sha256Lines.join('\n')}\n`);
  fs.writeFileSync(path.join(dir, SRI_FILENAME), `${sriLines.join('\n')}\n`);

  return { dir, manifest };
}

test('computePublishOrder produces strict deterministic topological order for all 13 workspace packages', () => {
  const discovered = discoverStudioPackages(PACKAGES_DIR);
  assert.equal(discovered.length, 13);

  const { publishOrder, orderedPackages } = computePublishOrder(discovered);
  assert.equal(publishOrder.length, 13);
  assert.equal(orderedPackages.length, 13);

  // Every workspace dependency must appear strictly before any package that depends on it.
  const indexByName = new Map(publishOrder.map((name, idx) => [name, idx]));
  for (const pkg of orderedPackages) {
    const pkgIdx = indexByName.get(pkg.name);
    for (const depName of Object.keys(pkg.dependencies)) {
      if (indexByName.has(depName)) {
        assert.ok(
          indexByName.get(depName) < pkgIdx,
          `Expected dependency ${depName} to precede ${pkg.name}`,
        );
      }
    }
  }

  // Leaf package @vibress/studio-utils must be first; top-level aggregator @vibress/studio-react must be last.
  assert.equal(publishOrder[0], '@vibress/studio-utils');
  assert.equal(publishOrder[publishOrder.length - 1], '@vibress/studio-react');
});

test('computePublishOrder fails closed on dependency cycles and self-dependencies', () => {
  assert.throws(
    () =>
      computePublishOrder([
        { name: '@vibress/studio-a', dependencies: { '@vibress/studio-b': 'workspace:*' } },
        { name: '@vibress/studio-b', dependencies: { '@vibress/studio-a': 'workspace:*' } },
      ]),
    /Cyclic workspace dependency detected/,
  );

  assert.throws(
    () =>
      computePublishOrder([
        { name: '@vibress/studio-a', dependencies: { '@vibress/studio-b': 'workspace:*' } },
        { name: '@vibress/studio-b', dependencies: { '@vibress/studio-c': 'workspace:*' } },
        { name: '@vibress/studio-c', dependencies: { '@vibress/studio-a': 'workspace:*' } },
      ]),
    /Cyclic workspace dependency detected/,
  );

  assert.throws(
    () =>
      computePublishOrder([
        { name: '@vibress/studio-self', dependencies: { '@vibress/studio-self': 'workspace:*' } },
      ]),
    /depends on itself/,
  );
});

test('computePublishOrder fails closed on missing workspace dependencies', () => {
  assert.throws(
    () =>
      computePublishOrder([
        { name: '@vibress/studio-a', dependencies: { '@vibress/studio-missing': 'workspace:*' } },
      ]),
    /Missing workspace package dependency/,
  );
});

test('verifyArtifacts passes on intact artifacts and fails closed on tampering or checksum mismatch', () => {
  const { dir } = createFixtureArtifacts([
    { dir: 'studio-utils', name: '@vibress/studio-utils', version: '0.1.0' },
    { dir: 'studio-core', name: '@vibress/studio-core', version: '0.1.0' },
  ]);

  try {
    const ok = verifyArtifacts(dir);
    assert.equal(ok.verifiedCount, 2);

    // Tamper with a tarball after packing.
    fs.appendFileSync(path.join(dir, 'studio-core-0.1.0.tgz'), 'tampered');
    assert.throws(() => verifyArtifacts(dir), /byte length mismatch|SHA-256 mismatch/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('publishVerifiedTarballs publishes exact tarballs in order and skips exact integrity matches on retry', () => {
  const { dir, manifest } = createFixtureArtifacts([
    { dir: 'studio-utils', name: '@vibress/studio-utils', version: '0.1.0' },
    { dir: 'studio-core', name: '@vibress/studio-core', version: '0.1.0' },
    { dir: 'studio-nodes', name: '@vibress/studio-nodes', version: '0.1.0' },
  ]);

  const commands = [];
  const logs = [];
  const alreadyPublishedIntegrity = manifest.packages[0].integrity;

  try {
    const { results } = publishVerifiedTarballs({
      outDir: dir,
      logger: { log: (msg) => logs.push(msg) },
      runCommand: (cmd, args) => {
        commands.push([cmd, ...args]);
        if (cmd === 'npm' && args[0] === 'view') {
          if (args[1] === '@vibress/studio-utils@0.1.0') {
            return { status: 0, stdout: JSON.stringify(alreadyPublishedIntegrity), stderr: '' };
          }
          return {
            status: 1,
            stdout: JSON.stringify({ error: { code: 'E404', summary: 'Not found' } }),
            stderr: 'npm error code E404',
          };
        }
        if (cmd === 'npm' && args[0] === 'publish') {
          return { status: 0, stdout: '+ published', stderr: '' };
        }
        throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
      },
    });

    assert.deepEqual(
      results.map((r) => [r.name, r.action]),
      [
        ['@vibress/studio-utils', 'skipped'],
        ['@vibress/studio-core', 'published'],
        ['@vibress/studio-nodes', 'published'],
      ],
    );

    const publishCalls = commands.filter((c) => c[0] === 'npm' && c[1] === 'publish');
    assert.equal(publishCalls.length, 2);
    assert.deepEqual(publishCalls[0], [
      'npm',
      'publish',
      path.join(dir, 'studio-core-0.1.0.tgz'),
      '--access',
      'public',
      '--provenance',
    ]);
    assert.deepEqual(publishCalls[1], [
      'npm',
      'publish',
      path.join(dir, 'studio-nodes-0.1.0.tgz'),
      '--access',
      'public',
      '--provenance',
    ]);
    assert.ok(logs.some((line) => line.includes('[skip] @vibress/studio-utils@0.1.0')));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('publishVerifiedTarballs fails closed immediately on registry integrity mismatch', () => {
  const { dir } = createFixtureArtifacts([
    { dir: 'studio-utils', name: '@vibress/studio-utils', version: '0.1.0' },
    { dir: 'studio-core', name: '@vibress/studio-core', version: '0.1.0' },
  ]);

  let publishCalled = false;

  try {
    assert.throws(
      () =>
        publishVerifiedTarballs({
          outDir: dir,
          logger: { log: () => {} },
          runCommand: (cmd, args) => {
            if (cmd === 'npm' && args[0] === 'view') {
              return {
                status: 0,
                stdout: JSON.stringify('sha512-DIFFERENTINTEGRITYHASH=='),
                stderr: '',
              };
            }
            if (cmd === 'npm' && args[0] === 'publish') {
              publishCalled = true;
            }
            return { status: 0, stdout: '', stderr: '' };
          },
        }),
      /Integrity mismatch for already-published @vibress\/studio-utils@0\.1\.0/,
    );
    assert.equal(publishCalled, false, 'Must never publish after an integrity mismatch');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('publishVerifiedTarballs fails closed on non-404 registry errors instead of publishing blindly', () => {
  const { dir } = createFixtureArtifacts([
    { dir: 'studio-utils', name: '@vibress/studio-utils', version: '0.1.0' },
  ]);

  try {
    assert.throws(
      () =>
        publishVerifiedTarballs({
          outDir: dir,
          logger: { log: () => {} },
          runCommand: () => ({
            status: 1,
            stdout: '',
            stderr: 'npm error code E503 Service Unavailable',
          }),
        }),
      /Failed to query npm registry integrity/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyRegistryPostPublish verifies matching integrity and provenance attestations', () => {
  const { dir, manifest } = createFixtureArtifacts([
    { dir: 'studio-utils', name: '@vibress/studio-utils', version: '0.1.0' },
    { dir: 'studio-core', name: '@vibress/studio-core', version: '0.1.0' },
  ]);

  const bySpec = new Map(manifest.packages.map((p) => [`${p.name}@${p.version}`, p.integrity]));
  let coreAttempts = 0;

  try {
    const result = verifyRegistryPostPublish({
      outDir: dir,
      maxAttempts: 3,
      retryDelayMs: 0,
      sleep: () => {},
      logger: { log: () => {} },
      runCommand: (_cmd, args) => {
        const spec = args[1];
        if (spec === '@vibress/studio-core@0.1.0') {
          coreAttempts += 1;
          if (coreAttempts === 1) {
            // Simulate transient CDN propagation lag before attestations appear.
            return {
              status: 0,
              stdout: JSON.stringify({ integrity: bySpec.get(spec) }),
              stderr: '',
            };
          }
        }
        return {
          status: 0,
          stdout: JSON.stringify({
            integrity: bySpec.get(spec),
            attestations: {
              url: `https://registry.npmjs.org/-/npm/v1/attestations/${encodeURIComponent(spec)}`,
              provenance: { predicateType: 'https://slsa.dev/provenance/v1' },
            },
          }),
          stderr: '',
        };
      },
    });

    assert.equal(result.verifiedCount, 2);
    assert.equal(coreAttempts, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyRegistryPostPublish fails closed on integrity mismatch or missing provenance', () => {
  const { dir, manifest } = createFixtureArtifacts([
    { dir: 'studio-utils', name: '@vibress/studio-utils', version: '0.1.0' },
  ]);

  try {
    // 1. Integrity mismatch fails immediately without retrying.
    let mismatchCalls = 0;
    assert.throws(
      () =>
        verifyRegistryPostPublish({
          outDir: dir,
          maxAttempts: 3,
          retryDelayMs: 0,
          sleep: () => {},
          logger: { log: () => {} },
          runCommand: () => {
            mismatchCalls += 1;
            return {
              status: 0,
              stdout: JSON.stringify({
                integrity: 'sha512-WRONG==',
                attestations: {
                  url: 'https://registry.npmjs.org/-/npm/v1/attestations/x',
                  provenance: { predicateType: 'https://slsa.dev/provenance/v1' },
                },
              }),
              stderr: '',
            };
          },
        }),
      /Post-publish integrity mismatch/,
    );
    assert.equal(mismatchCalls, 1);

    // 2. Missing provenance attestation fails closed after bounded retries.
    assert.throws(
      () =>
        verifyRegistryPostPublish({
          outDir: dir,
          maxAttempts: 2,
          retryDelayMs: 0,
          sleep: () => {},
          logger: { log: () => {} },
          runCommand: () => ({
            status: 0,
            stdout: JSON.stringify({
              integrity: manifest.packages[0].integrity,
            }),
            stderr: '',
          }),
        }),
      /Post-publish provenance attestation missing/,
    );
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyRegistryPostPublish retries bounded E404 propagation and then succeeds', () => {
  const { dir, manifest } = createFixtureArtifacts([
    { dir: 'studio-utils', name: '@vibress/studio-utils', version: '0.1.0' },
  ]);

  let attempts = 0;
  try {
    const result = verifyRegistryPostPublish({
      outDir: dir,
      maxAttempts: 5,
      retryDelayMs: 0,
      sleep: () => {},
      logger: { log: () => {} },
      runCommand: () => {
        attempts += 1;
        if (attempts <= 3) {
          // npm's E404 text can include a permission phrase even when the real
          // cause is transient propagation; it must still be retried, not fail fast.
          return {
            status: 1,
            stdout: '',
            stderr:
              'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@vibress%2fstudio-utils - Not found\nnpm error 404 The requested resource \'@vibress/studio-utils@0.1.0\' could not be found or you do not have permission to access it.',
          };
        }
        return {
          status: 0,
          // npm 12.2.2 returns a one-element array for `npm view <exact-spec> dist --json`.
          stdout: JSON.stringify([
            {
              integrity: manifest.packages[0].integrity,
              attestations: {
                url: 'https://registry.npmjs.org/-/npm/v1/attestations/@vibress%2fstudio-utils@0.1.0',
                provenance: { predicateType: 'https://slsa.dev/provenance/v1' },
              },
            },
          ]),
          stderr: '',
        };
      },
    });

    assert.equal(result.verifiedCount, 1);
    assert.equal(attempts, 4, 'Expected three E404 propagation retries then success');
    assert.equal(result.verified[0].integrity, manifest.packages[0].integrity);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyRegistryPostPublish fails closed on persistent E404 after bounded retries', () => {
  const { dir } = createFixtureArtifacts([
    { dir: 'studio-utils', name: '@vibress/studio-utils', version: '0.1.0' },
  ]);

  let attempts = 0;
  try {
    assert.throws(
      () =>
        verifyRegistryPostPublish({
          outDir: dir,
          maxAttempts: 4,
          retryDelayMs: 0,
          sleep: () => {},
          logger: { log: () => {} },
          runCommand: () => {
            attempts += 1;
            return {
              status: 1,
              stdout: '',
              stderr: 'npm error code E404\nnpm error 404 Not Found - GET https://registry.npmjs.org/@vibress%2fstudio-utils - Not found',
            };
          },
        }),
      /bounded attempts|E404|Refusing to treat/,
    );
    assert.equal(attempts, 4, 'Persistent E404 must exhaust the bounded retry window');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyRegistryPostPublish fails fast on explicit auth/permission errors', () => {
  const { dir } = createFixtureArtifacts([
    { dir: 'studio-utils', name: '@vibress/studio-utils', version: '0.1.0' },
  ]);

  let attempts = 0;
  try {
    assert.throws(
      () =>
        verifyRegistryPostPublish({
          outDir: dir,
          maxAttempts: 5,
          retryDelayMs: 0,
          sleep: () => {},
          logger: { log: () => {} },
          runCommand: () => {
            attempts += 1;
            return {
              status: 1,
              stdout: '',
              stderr: 'npm error code E403\nnpm error 403 Forbidden - GET https://registry.npmjs.org/@vibress%2fstudio-utils - Forbidden',
            };
          },
        }),
      /authorization\/permission|E403/,
    );
    assert.equal(attempts, 1, 'E403 must fail immediately without bounded retries');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('verifyRegistryPostPublish fails closed when npm view returns multiple dist documents', () => {
  const { dir, manifest } = createFixtureArtifacts([
    { dir: 'studio-utils', name: '@vibress/studio-utils', version: '0.1.0' },
  ]);

  let attempts = 0;
  try {
    assert.throws(
      () =>
        verifyRegistryPostPublish({
          outDir: dir,
          maxAttempts: 2,
          retryDelayMs: 0,
          sleep: () => {},
          logger: { log: () => {} },
          runCommand: () => {
            attempts += 1;
            const dist = {
              integrity: manifest.packages[0].integrity,
              attestations: {
                url: 'https://registry.npmjs.org/-/npm/v1/attestations/@vibress%2fstudio-utils@0.1.0',
                provenance: { predicateType: 'https://slsa.dev/provenance/v1' },
              },
            };
            // Ambiguous multi-document response must not be guessed at.
            return { status: 0, stdout: JSON.stringify([dist, dist]), stderr: '' };
          },
        }),
      /Expected exactly one dist document|refusing to guess/,
    );
    assert.equal(attempts, 2, 'Ambiguous dist response must exhaust bounded retries and fail closed');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('queryRegistryIntegrity accepts npm 12.2.2 one-element array and rejects ambiguous multi-value responses', () => {
  const integrity = 'sha512-' + 'AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
  const spec = '@vibress/studio-utils@0.1.0';

  // npm 12.2.2 returns a one-element array for `dist.integrity --json`.
  assert.deepEqual(
    queryRegistryIntegrity(spec, {
      runCommand: (_cmd, args) => {
        assert.deepEqual(args, ['view', spec, 'dist.integrity', '--json']);
        return { status: 0, stdout: JSON.stringify([integrity]), stderr: '' };
      },
    }),
    { status: 'found', integrity },
  );

  // Legacy string output still works.
  assert.deepEqual(
    queryRegistryIntegrity(spec, {
      runCommand: () => ({ status: 0, stdout: JSON.stringify(integrity), stderr: '' }),
    }),
    { status: 'found', integrity },
  );

  // Ambiguous multi-value response must fail closed, not pick the first element.
  assert.throws(
    () =>
      queryRegistryIntegrity(spec, {
        runCommand: () => ({ status: 0, stdout: JSON.stringify([integrity, integrity]), stderr: '' }),
      }),
    /Expected exactly one dist\.integrity value|refusing to guess/,
  );

  // Explicit auth/permission failures fail closed instead of being treated as not-found.
  assert.throws(
    () =>
      queryRegistryIntegrity(spec, {
        runCommand: () => ({
          status: 1,
          stdout: '',
          stderr: 'npm error code E403\nnpm error 403 Forbidden - GET https://registry.npmjs.org/@vibress%2fstudio-utils - Forbidden',
        }),
      }),
    /Failed to query npm registry integrity/,
  );
});

test('publishVerifiedTarballs skips when npm 12.2.2 returns array integrity', () => {
  const { dir, manifest } = createFixtureArtifacts([
    { dir: 'studio-utils', name: '@vibress/studio-utils', version: '0.1.0' },
    { dir: 'studio-core', name: '@vibress/studio-core', version: '0.1.0' },
  ]);

  let publishCalls = 0;
  try {
    const { results } = publishVerifiedTarballs({
      outDir: dir,
      logger: { log: () => {} },
      runCommand: (cmd, args) => {
        if (cmd === 'npm' && args[0] === 'view') {
          const entry = manifest.packages.find((p) => `${p.name}@${p.version}` === args[1]);
          assert.ok(entry, `Unexpected spec: ${args[1]}`);
          return { status: 0, stdout: JSON.stringify([entry.integrity]), stderr: '' };
        }
        if (cmd === 'npm' && args[0] === 'publish') {
          publishCalls += 1;
          return { status: 0, stdout: '+ published', stderr: '' };
        }
        throw new Error(`Unexpected command: ${cmd} ${args.join(' ')}`);
      },
    });

    assert.deepEqual(
      results.map((r) => [r.name, r.action]),
      [
        ['@vibress/studio-utils', 'skipped'],
        ['@vibress/studio-core', 'skipped'],
      ],
    );
    assert.equal(publishCalls, 0, 'Must not republish when array integrity matches');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('publishVerifiedTarballs fails closed on npm 12.2.2 array integrity mismatch', () => {
  const { dir } = createFixtureArtifacts([
    { dir: 'studio-utils', name: '@vibress/studio-utils', version: '0.1.0' },
  ]);

  let publishCalled = false;
  try {
    assert.throws(
      () =>
        publishVerifiedTarballs({
          outDir: dir,
          logger: { log: () => {} },
          runCommand: (cmd, args) => {
            if (cmd === 'npm' && args[0] === 'view') {
              return { status: 0, stdout: JSON.stringify(['sha512-WRONG==']), stderr: '' };
            }
            if (cmd === 'npm' && args[0] === 'publish') {
              publishCalled = true;
            }
            return { status: 0, stdout: '', stderr: '' };
          },
        }),
      /Integrity mismatch for already-published @vibress\/studio-utils@0\.1\.0/,
    );
    assert.equal(publishCalled, false, 'Must never publish after an array integrity mismatch');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
