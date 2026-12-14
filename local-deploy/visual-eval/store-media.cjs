const fs = require('node:fs/promises');
const path = require('node:path');
const { pathToFileURL } = require('node:url');
const { createRequire } = require('node:module');
const stores = new Map();

// Use the same local blob store as Promptfoo's native image/video providers.
// Keep inline data as a portable fallback when running without the local source build.
module.exports = async function storeMedia(projectRoot, filename, mimeType, evaluationId, kind) {
  const bytes = await fs.readFile(filename);
  const modulePath = projectRoot && path.join(projectRoot, 'src', 'blobs', 'index.ts');
  let available = false;
  if (modulePath) {
    try {
      await fs.access(modulePath);
      available = true;
    } catch {}
  }
  if (!available) {
    return 'data:' + mimeType + ';base64,' + bytes.toString('base64');
  }
  if (!stores.has(modulePath)) {
    const { tsImport } = createRequire(path.join(projectRoot, 'package.json'))('tsx/esm/api');
    stores.set(
      modulePath,
      tsImport(pathToFileURL(modulePath).href, {
        parentURL: pathToFileURL(__filename).href,
        tsconfig: path.join(projectRoot, 'tsconfig.json'),
      }),
    );
  }
  const { storeBlob } = await stores.get(modulePath);
  const { ref } = await storeBlob(bytes, mimeType, {
    evalId: evaluationId,
    kind,
    location: 'native-visual.' + kind,
  });
  return ref.uri;
};
