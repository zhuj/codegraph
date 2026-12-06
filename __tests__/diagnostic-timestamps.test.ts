import { Writable } from 'node:stream';
import { afterEach, expect, it, vi } from 'vitest';
import { timestampWrites } from '../src/bin/diagnostic-timestamps';

const START = '2026-12-04T12:34:56.001Z';
const NEXT = '2026-12-04T12:34:56.002Z';

function capture() {
  const chunks: Buffer[] = [];
  const stream = new Writable({
    highWaterMark: 1,
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk);
      done();
    },
  });
  timestampWrites(stream);
  return { stream, chunks };
}

afterEach(() => vi.useRealTimers());

it('prefixes only LF line starts across independent and fragmented byte streams', () => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(new Date(START));
  const stdout = capture();
  const stderr = capture();

  stdout.stream.write('a\r');
  stderr.stream.write('error\n');
  vi.setSystemTime(new Date(NEXT));
  stdout.stream.write('');
  stdout.stream.write('\nb\nc\n\n');
  stdout.stream.write(new Uint8Array([0xe2]));
  stdout.stream.write(new Uint8Array([0x82, 0xac, 0xff, 0x0a]));

  expect(Buffer.concat(stdout.chunks)).toEqual(Buffer.concat([
    Buffer.from(`${START} a\r\n${NEXT} b\n${NEXT} c\n${NEXT} \n${NEXT} `),
    Buffer.from([0xe2, 0x82, 0xac, 0xff, 0x0a]),
  ]));
  expect(Buffer.concat(stderr.chunks)).toEqual(Buffer.from(`${START} error\n`));
});

it('preserves write callbacks and backpressure when prefixing an encoded chunk', async () => {
  const chunks: Buffer[] = [];
  const stream = new Writable({
    highWaterMark: 1,
    write(chunk: Buffer, _encoding, done) {
      chunks.push(chunk);
      queueMicrotask(done);
    },
  });
  timestampWrites(stream);
  const onWrite = vi.fn();

  const accepted = stream.write('610a', 'hex', onWrite);
  await new Promise<void>((done) => stream.end(done));

  expect(accepted).toBe(false);
  expect(onWrite).toHaveBeenCalledTimes(1);
  expect(chunks).toHaveLength(1);
  expect(chunks[0]?.toString()).toMatch(/Z a\n$/);
});
