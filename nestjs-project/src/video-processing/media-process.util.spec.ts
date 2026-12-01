import { MediaProcessError, runCommand } from './media-process.util';

describe('media-process.util', () => {
  describe('runCommand', () => {
    it('resolves with stdout on success', async () => {
      await expect(
        runCommand('node', ['-e', "process.stdout.write('probe output')"]),
      ).resolves.toBe('probe output');
    });

    it('rejects with stderr on non-zero exit', async () => {
      await expect(
        runCommand('node', [
          '-e',
          "process.stderr.write('boom'); process.exit(1)",
        ]),
      ).rejects.toThrow(MediaProcessError);
      await expect(
        runCommand('node', [
          '-e',
          "process.stderr.write('boom'); process.exit(1)",
        ]),
      ).rejects.toThrow(/boom/);
    });

    it('rejects when the binary does not exist', async () => {
      await expect(
        runCommand('definitely-not-a-real-binary-123', []),
      ).rejects.toThrow();
    });

    it('kills long-running children on timeout', async () => {
      await expect(
        runCommand('node', ['-e', 'setTimeout(() => {}, 60000)'], {
          timeoutMs: 300,
        }),
      ).rejects.toThrow(/timed out/);
    });
  });
});
