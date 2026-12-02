#!/usr/bin/env node
'use strict';

// Reproduce the line-offset cache threshold with identical output checks:
//   node scripts/benchmark-source-slices.cjs <before/dist> <after/dist>
// One build is also accepted; with no arguments the build is ./dist.
// This measures SourceSlices alone, not whole-project indexing.
const assert = require('node:assert/strict');
const { createHash } = require('node:crypto');
const { resolve, join } = require('node:path');
const { performance } = require('node:perf_hooks');

const builds = process.argv.slice(2);
if (builds.length === 0) builds.push('dist');
const sizes = [0.3, 1.2, 3.9];
const reads = 200;
const samples = 5;
const unit = 'function f() { return 1; }\n';
const expected = unit + unit.slice(0, -1);
const output = [];

for (const megabytes of sizes) {
  const source = unit.repeat(Math.ceil(megabytes * 1024 * 1024 / unit.length));
  const lineCount = source.length / unit.length;
  let referenceDigest;
  for (const build of builds) {
    const dist = resolve(build);
    const { SourceSlices } = require(join(dist, 'resolution', 'source-slices.js'));
    const times = [];
    let retainedBytes;
    let retainedFiles;
    let digest;
    // Each sample starts with a fresh cache. Exclude one warmup sample.
    for (let sample = -1; sample < samples; sample++) {
      const cache = new SourceSlices();
      const hash = createHash('sha256');
      const start = performance.now();
      for (let read = 0; read < reads; read++) {
        const line = 1 + Math.floor(read * (lineCount - 2) / reads);
        const actual = cache.slice('large.ts', source, line, line + 1);
        assert.equal(actual, expected);
        hash.update(actual);
      }
      const elapsed = performance.now() - start;
      digest = hash.digest('hex');
      if (sample >= 0) times.push(elapsed);
      retainedBytes = cache.retainedBytes;
      retainedFiles = cache.retainedFiles;
    }
    referenceDigest ??= digest;
    assert.equal(digest, referenceDigest, 'builds must return identical slices');
    const sorted = [...times].sort((a, b) => a - b);
    output.push({
      dist, megabytes, sourceBytes: Buffer.byteLength(source), reads, samples,
      medianMs: sorted[Math.floor(sorted.length / 2)], minMs: sorted[0],
      retainedBytes, retainedFiles, digest, measuredMs: times,
    });
  }
}
console.log(JSON.stringify({ node: process.version, workload: '200 two-line slices; fresh cache per sample', results: output }, null, 2));
