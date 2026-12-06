import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { SynthesisStage } from '../src/db/synthesis-stage';
import { createResolver } from '../src/resolution';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import type { Language, Node, NodeKind } from '../src/types';

function node(id: string, kind: NodeKind, language: Language, filePath: string, fields?: Partial<Node>): Node {
  return {
    id, kind, language, name: id, qualifiedName: id, filePath,
    startLine: 1, endLine: 1, startColumn: 0, endColumn: 1, updatedAt: 0, ...fields,
  };
}

describe('override candidate narrowing', () => {
  let dir: string;
  let db: DatabaseConnection;
  let queries: QueryBuilder;
  let stage: SynthesisStage | undefined;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-override-candidates-'));
    db = DatabaseConnection.initialize(path.join(dir, 'index.db'));
    queries = new QueryBuilder(db.getDb());
  });

  afterEach(() => {
    stage?.close();
    stage = undefined;
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  function run(name: string, from: QueryBuilder) {
    const pass = SYNTH_PASSES.find((p) => p.name === name);
    if (!pass) throw new Error(`Missing pass ${name}`);
    return pass.run(from, createResolver(dir, from).getResolutionContext(), () => undefined);
  }

  it('keeps interface kind and super-edge order while using only live staged candidates', async () => {
    queries.insertNodes([
      node('stale', 'class', 'java', 'Stale.java'),
      node('plain', 'class', 'java', 'Plain.java'),
      node('derived', 'class', 'java', 'Z.java'),
      node('union', 'union', 'rust', 'a.rs'),
      node('first-base', 'interface', 'java', 'Base.java'),
      node('second-base', 'interface', 'java', 'Base.java'),
      node('go-interface', 'interface', 'go', 'api.go'),
      node('later-outer', 'struct', 'go', 'z-outer.go'),
      node('outer', 'struct', 'go', 'outer.go'),
      node('embedded', 'struct', 'go', 'embedded.go'),
      node('go-alias', 'type_alias', 'go', 'alias.go'),
      node('non-go-alias', 'type_alias', 'java', 'A.java'),
      ...['stale', 'derived', 'union', 'first-base', 'second-base', 'non-go-alias'].map(
        (id) => node(`${id}-method`, 'method', 'java', `${id}.java`, { name: 'Run' }),
      ),
      ...['go-interface', 'embedded', 'go-alias'].map(
        (id) => node(`${id}-method`, 'method', 'go', `${id}.go`, { name: 'Run' }),
      ),
    ]);
    queries.insertEdges([
      { source: 'derived', target: 'first-base', kind: 'implements' },
      { source: 'derived', target: 'second-base', kind: 'extends' },
      { source: 'union', target: 'first-base', kind: 'extends' },
      { source: 'non-go-alias', target: 'first-base', kind: 'extends' },
      { source: 'stale', target: 'first-base', kind: 'extends', metadata: { synthesizedBy: 'previous' } },
      { source: 'later-outer', target: 'embedded', kind: 'extends', line: 8 },
      { source: 'outer', target: 'embedded', kind: 'extends', line: 7 },
      ...['stale', 'derived', 'union', 'first-base', 'second-base', 'go-interface', 'non-go-alias'].map(
        (id) => ({ source: id, target: `${id}-method`, kind: 'contains' as const }),
      ),
    ]);
    stage = new SynthesisStage(db.getPath());
    stage.queries.insertEdges([
      ...['later-outer', 'go-alias', 'outer'].map((id) => ({
        source: id, target: 'go-interface', kind: 'implements' as const,
        provenance: 'heuristic' as const, metadata: { synthesizedBy: 'go-implements' },
      })),
      ...['embedded', 'go-alias'].map((id) => ({
        source: id, target: `${id}-method`, kind: 'contains' as const, metadata: { synthesizedBy: 'go-contains' },
      })),
    ]);
    const outgoing = vi.spyOn(stage.queries, 'getOutgoingEdges');

    const edges = await run('ifaceEdges', stage.queries);

    expect(edges.map(({ source, target, metadata }) => [source, target, metadata?.registeredAt])).toEqual([
      ['second-base-method', 'derived-method', 'derived.java:1'],
      ['first-base-method', 'derived-method', 'derived.java:1'],
      ['first-base-method', 'union-method', 'union.java:1'],
      ['go-interface-method', 'go-alias-method', 'go-alias.go:1'],
      ['go-interface-method', 'embedded-method', 'outer.go:7'],
    ]);
    expect(outgoing.mock.calls.map(([id]) => id)).not.toContain('plain');
    expect(outgoing.mock.calls.map(([id]) => id)).not.toContain('stale');
  });

  it('keeps ordered, independently capped dispatch when bases reuse or switch keying modes', async () => {
    // Both keying modes on one candidate exercise the pass directly, independent of extraction.
    const names = Array.from({ length: 41 }, (_, i) => `run${String(i).padStart(2, '0')}`);
    const methods = [
      ...names.flatMap((name) => [
        node(`swift-${name}`, 'method', 'swift', 'Protocol.swift', { name }),
        node(`impl-${name}`, 'method', 'go', 'pkg/impl.go', { name }),
      ]),
      ...['go-first', 'go-second', 'go-foreign'].map((id) => node(
        `${id}-method`, 'method', 'go', id === 'go-foreign' ? 'other/api.go' : 'pkg/api.go', { name: 'run40' },
      )),
    ];
    queries.insertNodes([
      node('impl', 'class', 'swift', 'Impl.swift'),
      node('swift-base', 'interface', 'swift', 'Protocol.swift', { name: 'Protocol' }),
      node('swift-extension', 'class', 'swift', 'Protocol.swift', { name: 'Protocol' }),
      ...['go-first', 'go-second', 'go-foreign'].map((id) => node(id, 'interface', 'go', 'api.go')),
      ...methods,
    ]);
    queries.insertEdges([
      { source: 'impl', target: 'swift-base', kind: 'extends' },
      ...['go-second', 'go-foreign', 'go-first'].map((id) => ({
        source: 'impl', target: id, kind: 'implements' as const,
      })),
      ...names.flatMap((name) => [
        { source: 'swift-extension', target: `swift-${name}`, kind: 'contains' as const },
        { source: 'impl', target: `impl-${name}`, kind: 'contains' as const },
      ]),
      ...['go-first', 'go-second', 'go-foreign'].map((id) => ({
        source: id, target: `${id}-method`, kind: 'contains' as const,
      })),
    ]);

    const edges = await run('ifaceEdges', queries);

    expect(edges.map(({ source, target }) => [source, target])).toEqual([
      ...names.slice(0, 40).map((name) => [`swift-${name}`, `impl-${name}`]),
      ['go-first-method', 'impl-run40'],
      ['go-second-method', 'impl-run40'],
    ]);
  });

  it.each([false, true])('preserves C++ containment and overload precedence (staged: %s)', async (staged) => {
    queries.insertNodes([
      node('base', 'class', 'cpp', 'base.h'),
      node('plain', 'class', 'java', 'plain.java'),
      node('last', 'class', 'java', 'b.java'),
      node('first', 'class', 'c', 'a.h'),
      ...Array.from({ length: 500 }, (_, i) => node(`unrelated-${i}`, 'class', 'java', `ab/${i}.java`)),
      ...['base-a', 'base-z', 'base-zz', 'last-method', 'first-method', 'first-special'].map((id) =>
        node(id, 'method', 'cpp', `${id}.h`, {
          name: 'run', signature: id === 'first-special' || id === 'base-zz' ? 'void run<int>()' : 'void run()',
        }),
      ),
      node('plain-method', 'method', 'java', 'plain.java', { name: 'run' }),
    ]);
    queries.insertEdges([
      ...['last', 'first', 'plain'].map((id) => ({ source: id, target: 'base', kind: 'extends' as const })),
      ...['base-zz', 'base-z', 'base-a'].map((id) => ({ source: 'base', target: id, kind: 'contains' as const })),
      ...['last', 'plain'].map((id) => ({ source: id, target: `${id}-method`, kind: 'contains' as const })),
      { source: 'first', target: 'first-special', kind: 'contains' },
    ]);
    if (staged) stage = new SynthesisStage(db.getPath());
    const from = stage?.queries ?? queries;
    from.insertEdge({ source: 'first', target: 'first-method', kind: 'contains' });
    const outgoing = vi.spyOn(from, 'getOutgoingEdges');

    const edges = await run('cppEdges', from);

    expect(edges.map(({ source, target }) => [source, target])).toEqual([
      ['base-z', 'first-method'], ['base-z', 'last-method'],
    ]);
    expect(outgoing.mock.calls.map(([id]) => id)).not.toContain('plain');
    expect(outgoing.mock.calls.map(([id]) => id)).not.toContain('unrelated-0');
  });
});
