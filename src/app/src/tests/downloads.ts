import { resolveObjectURL } from 'node:buffer';

import { onTestFinished, vi } from 'vitest';

type Download = {
  name: string;
  url: string;
  link: HTMLAnchorElement;
  blob: ReturnType<typeof resolveObjectURL>;
};

export function captureDownloads() {
  const files: Download[] = [];
  vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(function (
    this: HTMLAnchorElement,
  ) {
    files.push({
      name: this.download,
      url: this.href,
      link: this,
      blob: resolveObjectURL(this.href),
    });
  });
  onTestFinished(() => {
    for (const file of files) {
      URL.revokeObjectURL(file.url);
    }
  });
  return files;
}
