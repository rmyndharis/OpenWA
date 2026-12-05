import * as fs from 'fs';
import * as http from 'http';
import type { AddressInfo } from 'net';
import * as os from 'os';
import * as path from 'path';
import { Readable } from 'stream';
import { ConfigService } from '@nestjs/config';
import { StorageService } from './storage.service';

// The real SDK, against a local server standing in for the store: the SDK wraps a stream body in a stream of its
// own, which the other S3 specs mock away.
describe('StorageService (s3) stream upload', () => {
  const ENV_KEYS = ['S3_ENDPOINT', 'S3_BUCKET', 'S3_KEY_PREFIX'];
  let tmpRoot: string;
  let server: http.Server;
  let svc: StorageService | undefined;

  beforeEach(async () => {
    tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'owa-s3-stream-'));
    // Every request is answered once its body has arrived; a body that stops short is never answered.
    server = http.createServer((req, res) => {
      req.on('error', () => undefined);
      req.resume();
      req.on('end', () => res.writeHead(200, { ETag: '"etag"' }).end());
    });
    await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
    process.env.S3_ENDPOINT = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    process.env.S3_BUCKET = 'openwa';
  });

  afterEach(async () => {
    await svc?.onModuleDestroy();
    svc = undefined;
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
    for (const key of ENV_KEYS) delete process.env[key];
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  });

  function makeService(): StorageService {
    return new StorageService({
      get: (key: string) => {
        if (key === 'storage.type') return 's3';
        if (key === 'storage.localPath') return path.join(tmpRoot, 'media');
        if (key === 'storage.s3') return { accessKeyId: 'a', secretAccessKey: 'b', region: 'us-east-1' };
        return undefined;
      },
    } as unknown as ConfigService);
  }

  it('fails at once with the read error when the body fails partway, and leaves the process running', async () => {
    svc = makeService();
    const body = new Readable({ read() {} });
    // The archive import listens on its own entry stream; the SDK's wrapper must not re-emit the error unheard.
    body.on('error', () => undefined);
    setTimeout(() => {
      body.push(Buffer.alloc(10));
      setTimeout(() => body.destroy(new Error('EIO: i/o error, read')), 20);
    }, 20);

    const started = Date.now();
    await expect(svc.putStream('media/entry.bin', body, 100)).rejects.toThrow('EIO: i/o error, read');
    // Well inside the socket idle timeout, which a body that stops short would otherwise wait out.
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('fails at once with the error of a body that failed before the upload began', async () => {
    svc = makeService();
    const body = new Readable({ read() {} });
    body.on('error', () => undefined);
    body.destroy(new Error('ENOENT: no such file or directory, open'));
    await new Promise(resolve => setImmediate(resolve));

    const started = Date.now();
    await expect(svc.putStream('media/entry.bin', body, 100)).rejects.toThrow('ENOENT: no such file or directory');
    expect(Date.now() - started).toBeLessThan(3_000);
  });

  it('still uploads a body that reads to its end', async () => {
    svc = makeService();
    await expect(svc.putStream('media/entry.bin', Readable.from([Buffer.alloc(100)]), 100)).resolves.toBeUndefined();
  });
});
