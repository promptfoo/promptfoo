import path from 'node:path';

export default function (vars) {
  const resolve = (file) => path.resolve(import.meta.dirname, file);
  const file = vars.audio_file;
  return { ...vars, audio_file: Array.isArray(file) ? file.map(resolve) : resolve(file) };
}
