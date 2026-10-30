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
