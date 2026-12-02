import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src/index';
import type { DatabaseConnection } from '../src/db';
import { QueryBuilder } from '../src/db/queries';
import { SynthesisStage } from '../src/db/synthesis-stage';
import type { Edge, Node } from '../src/types';
import { buildTypeHierarchy, MAX_DESCENDANTS } from '../src/graph/type-hierarchy';
import { buildOutlineEntries } from '../src/ui-server/api/file';
import { routeLayouts, routeRoots } from '../src/ui-server/api/route-roots';
import { buildScreens } from '../src/ui-server/api/screens';

function node(id: string, kind: Node['kind'], name = id): Node {
  return {
    id, kind, name, qualifiedName: id, filePath: 'fixture.ts', language: 'typescript',
    startLine: 1, endLine: 4, startColumn: 0, endColumn: 1, updatedAt: 0,
  };
}

function edge(source: string, target: string, kind: Edge['kind'], extra: Partial<Edge> = {}): Edge {
  return { source, target, kind, line: 1, ...extra,
    metadata: { synthesizedBy: 'publication-order-fixture', ...extra.metadata } };
}

describe('graph and viewer choices across retained and fresh synthesis rows', () => {
  let root: string;
  let cg: CodeGraph;
  let db: DatabaseConnection;
  let queries: QueryBuilder;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-viewer-publication-order-'));
    cg = CodeGraph.initSync(root);
    db = (cg as unknown as { db: DatabaseConnection }).db;
    queries = new QueryBuilder(db.getDb());
  });

  afterEach(() => {
    cg.close();
    fs.rmSync(root, { recursive: true, force: true });
  });

  async function publish(edges: Edge[]): Promise<void> {
    const stage = new SynthesisStage(db.getPath());
    try {
      stage.queries.insertEdges(edges);
      await stage.publish();
    } finally {
      stage.close();
    }
  }

  /** The same graph, once retaining reversed old rows and once freshly written. */
  async function generations<T>(edges: Edge[], read: () => T | Promise<T>): Promise<[T, T]> {
    queries.insertEdges([...edges].reverse());
    const physicalRows = () => db.getDb().prepare('SELECT source, target, kind, line, col FROM edges ORDER BY id').all();
    const oldOrder = physicalRows();
    await publish(edges);
    expect(physicalRows()).toEqual(oldOrder);
    const retained = await read();

    db.getDb().exec('DELETE FROM edges');
    await publish(edges);
    expect(physicalRows()).not.toEqual(oldOrder);
    return [retained, await read()];
  }

  it('keeps the same bounded hierarchy fan when old synthesis rows survive', async () => {
    const focus = node('root', 'interface');
    const children = Array.from({ length: MAX_DESCENDANTS + 2 }, (_, index) =>
      node(`child-${String(index).padStart(3, '0')}`, 'class'));
    queries.insertNodes([focus, ...children]);
    const edges = children.map(child => edge(child.id, focus.id, 'implements'));

    const [retained, fresh] = await generations(edges, () => buildTypeHierarchy(cg, focus, { overrides: false })!);

    expect(retained).toEqual(fresh);
    expect(retained.bounded).toBe(true);
    expect(retained.directSubtypes).toBe(children.length);
    expect(retained.descendants.map(entry => entry.node.id))
      .toEqual(children.slice(0, MAX_DESCENDANTS).map(child => child.id));
  });

  it('keeps tied route roots, layout order and the first outline parent stable', async () => {
    const route = node('route', 'route', '/');
    const nodes = [route, node('a-handler', 'function'), node('b-handler', 'function'),
      node('a-layout', 'component'), node('b-layout', 'component'),
      node('a-parent', 'class'), node('b-parent', 'class'), node('member', 'method')];
    queries.insertNodes(nodes);
    const edges = [
      edge(route.id, 'a-handler', 'references'), edge(route.id, 'b-handler', 'references'),
      edge(route.id, 'a-layout', 'references', { metadata: { layout: true } }),
      edge(route.id, 'b-layout', 'references', { metadata: { layout: true } }),
      edge('a-parent', 'member', 'contains'), edge('b-parent', 'member', 'contains'),
    ];

    const [retained, fresh] = await generations(edges, () => ({
      handler: routeRoots(cg, [route]).get(route.id)?.node.id,
      layouts: routeLayouts(cg, [route]).get(route.id),
      member: buildOutlineEntries(cg, nodes).entries.find(entry => entry.id === 'member'),
    }));

    expect(retained).toEqual(fresh);
    expect(retained.handler).toBe('a-handler');
    expect(retained.layouts).toEqual(['a-layout', 'b-layout']);
    expect(retained.member?.parentId).toBe('a-parent');
  });

  it('keeps the same shortest screen path and navigation site order through a diamond', async () => {
    const home = node('home-route', 'route', '/');
    const destination = node('next-route', 'route', '/next');
    queries.insertNodes([home, destination, node('screen', 'component', 'HomeScreen'),
      node('a-helper', 'function'), node('b-helper', 'function'), node('navigate', 'function')]);
    const edges = [
      edge(home.id, 'screen', 'calls'),
      edge('screen', 'a-helper', 'calls'), edge('screen', 'b-helper', 'calls'),
      edge('a-helper', 'navigate', 'calls'), edge('b-helper', 'navigate', 'calls'),
      edge('navigate', destination.id, 'navigates', { line: 2, metadata: { navMethod: 'push' } }),
      edge('navigate', destination.id, 'navigates', { line: 3, metadata: { navMethod: 'replace' } }),
    ];

    const [retained, fresh] = await generations(edges, async () => (await buildScreens(cg, root)).links);

    expect(retained).toEqual(fresh);
    expect(retained).toHaveLength(1);
    expect(retained[0]).toMatchObject({ from: home.id, to: destination.id });
    expect(retained[0]!.via.map(via => via.id)).toEqual(['a-helper', 'navigate']);
    expect(retained[0]!.sites.map(site => site.line)).toEqual([2, 3]);
  });
});
