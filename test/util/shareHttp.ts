import { gunzipSync } from 'node:zlib';

export async function readUpload(request: Request) {
  const bytes = Buffer.from(await request.clone().arrayBuffer());
  return JSON.parse(
    (request.headers.get('content-encoding') === 'gzip' ? gunzipSync(bytes) : bytes).toString(),
  );
}
