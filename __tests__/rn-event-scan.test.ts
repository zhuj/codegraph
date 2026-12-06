import { expect, it, vi } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import { createResolver } from '../src/resolution';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';

it('links supported RN event files without reading unrelated files or loading their nodes', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rn-event-scan-'));
  let cg: CodeGraph | undefined;
  try {
    fs.writeFileSync(path.join(dir, 'Emitter.m'), `@implementation Emitter
- (void)reportLocation { [self sendEventWithName:@"locationUpdate" body:@{}]; }
@end
`);
    fs.writeFileSync(path.join(dir, 'App.js'), `function onLocation() {}
emitter.addListener('locationUpdate', onLocation);
`);
    fs.writeFileSync(path.join(dir, 'unrelated.go'), 'package example\nfunc unrelated() {}\n');
    cg = await CodeGraph.init(dir, { index: true });
    const queries = cg['queries'];
    const ctx = createResolver(dir, queries).getResolutionContext();
    const pass = SYNTH_PASSES.find(({ name }) => name === 'rnEventEdgesList');
    if (!pass) throw new Error('Missing RN event synthesis pass');
    expect(ctx.getAllFiles()).toContain('unrelated.go');
    const readFile = vi.spyOn(ctx, 'readFile');
    const getNodesInFile = vi.spyOn(ctx, 'getNodesInFile');

    const edges = await pass.run(queries, ctx, () => undefined);

    expect(edges.map(({ source, target, metadata }) => ({
      source: queries.getNodeById(source)?.name,
      target: queries.getNodeById(target)?.name,
      metadata,
    }))).toEqual([{
      source: 'reportLocation',
      target: 'onLocation',
      metadata: { synthesizedBy: 'rn-event-channel', event: 'locationUpdate', registeredAt: 'App.js:2' },
    }]);
    expect(readFile).not.toHaveBeenCalledWith('unrelated.go');
    expect(getNodesInFile).not.toHaveBeenCalledWith('unrelated.go');
  } finally {
    cg?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
