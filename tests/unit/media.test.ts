import { test, expect } from 'bun:test';
import { wavHeader } from '../../src/server/wav';
test('WAV header describes mono 16-bit PCM accurately', () => {
  const header = wavHeader(96000, 48000);
  expect(header.toString('ascii', 0, 4)).toBe('RIFF');
  expect(header.readUInt32LE(4)).toBe(96036);
  expect(header.readUInt16LE(22)).toBe(1);
  expect(header.readUInt32LE(24)).toBe(48000);
  expect(header.readUInt32LE(28)).toBe(96000);
  expect(header.readUInt16LE(34)).toBe(16);
  expect(header.readUInt32LE(40)).toBe(96000);
  expect(() => wavHeader(0xffffffff, 48000)).toThrow();
});

import { byteRange } from '../../src/server/range';
import { dbfs, gainAdvice } from '../../src/client/mic-gain';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
test('media ranges handle open ends, suffixes, clipping and unsatisfiable requests', () => {
  expect(byteRange('bytes=4-', 10)).toEqual({ start: 4, end: 9 });
  expect(byteRange('bytes=-4', 10)).toEqual({ start: 6, end: 9 });
  expect(byteRange('bytes=0-999', 10)).toEqual({ start: 0, end: 9 });
  for (const value of ['bytes=10-', 'bytes=4-2', 'bytes=-0', 'bytes=-', 'bytes=0-2,4-6', 'other=0-2', 'bytes=9007199254740993-']) expect(byteRange(value, 10)).toBeUndefined();
});
test('mic gain retains digital reference levels and headroom guidance', () => {
  expect(dbfs(1)).toBe(0); expect(dbfs(0)).toBe(-60); expect(dbfs(0.5)).toBeCloseTo(-6.02, 2);
  expect(gainAdvice(-9, false).tone).toBe('good'); expect(gainAdvice(-2, false).tone).toBe('bad');
  expect(gainAdvice(-20, false).tone).toBe('warn'); expect(gainAdvice(-9, true).title).toBe('Digital ceiling reached');
});
test('mic-gain worklet observes brief sample peaks without a second capture stream', () => {
  const messages: any[] = []; let Processor: any;
  runInNewContext(readFileSync('src/client/mic-meter-worklet.js', 'utf8'), {
    AudioWorkletProcessor: class { port = { postMessage: (message: any) => messages.push(message) }; },
    sampleRate: 48000, registerProcessor: (_name: string, implementation: any) => { Processor = implementation; },
  });
  const processor = new Processor();
  for (let i = 0; i < 19; i++) { const samples = new Float32Array(128); if (i === 0) samples[10] = -1; processor.process([[samples]]); }
  expect(messages).toHaveLength(1); expect(messages[0].peak).toBe(1); expect(messages[0].rms).toBeCloseTo(Math.sqrt(1 / (19 * 128)), 6);
});
