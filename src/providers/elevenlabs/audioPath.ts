import path from 'node:path';

/** Use the same absolute path for the upload and any STT cache lookup. */
export function resolveAudioPath(file: string, basePath = ''): string {
  if (path.isAbsolute(file)) {
    return file;
  }
  if (process.platform === 'win32') {
    return path.resolve(basePath, file);
  }
  // On POSIX, the filesystem must follow links and visit missing directories
  // before processing "..". Normalizing first could select another recording.
  const base = path.isAbsolute(basePath) ? basePath : `${process.cwd()}/${basePath}`;
  return base.endsWith('/') ? base + file : `${base}/${file}`;
}
