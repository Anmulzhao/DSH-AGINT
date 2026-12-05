import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { scanZstdFrames, readEvents, toolSchemaBytes } from './tool-prompt-budget.mjs';

test('toolSchemaBytes counts exactly the DeepSeek adapter field set', () => {
  const tool = {
    name: 'sample',
    description: 'A short description',
    parameters: { type: 'object', properties: { id: { type: 'string' } } },
  };
  const expected = Buffer.byteLength(JSON.stringify({
    name: 'sample',
    description: 'A short description',
    input_schema: tool.parameters,
  }));
  assert.equal(toolSchemaBytes(tool), expected);
  assert.equal(toolSchemaBytes({ name: 'x' }), toolSchemaBytes({ name: 'x', description: '', parameters: {} }));
});

test('scanZstdFrames locates frame boundaries without magic scanning', () => {
  const plain = Buffer.from('first\nsecond\nthird\n', 'utf8');
  const buf = zlib.zstdCompressSync(plain);
  const { frames, tornStart } = scanZstdFrames(buf);
  assert.equal(tornStart, undefined);
  assert.equal(frames.length, 1);
  assert.equal(
    zlib.zstdDecompressSync(buf.subarray(frames[0].start, frames[0].end)).toString('utf8'),
    plain.toString('utf8'),
  );
});

test('readEvents decodes header and tool/call events from a zstd log', () => {
  const lines = [
    { type: 'session', version: 4, agentPreset: 'preset-a' },
    { type: 'request/header', data: { header: { tools: [{ name: 'demo', description: 'd', parameters: {} }] } } },
    { type: 'tool/call', data: { turn: 1, step: 1, callId: 'c1', name: 'demo', arguments: '{}' } },
  ].map(x => JSON.stringify(x));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tpb-'));
  const file = path.join(dir, 'session.test.jsonl.zstd');
  fs.writeFileSync(file, zlib.zstdCompressSync(Buffer.from(`${lines.join('\n')}\n`, 'utf8')));
  const events = [...readEvents(file)];
  assert.deepEqual(events.map(e => e.type), ['session', 'request/header', 'tool/call']);
  assert.equal(events[0].agentPreset, 'preset-a');
  assert.equal(events[1].data.header.tools[0].name, 'demo');
  assert.equal(events[2].data.name, 'demo');
});
