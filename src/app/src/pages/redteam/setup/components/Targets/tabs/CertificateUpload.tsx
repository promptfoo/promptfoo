import React from 'react';

import { useToast } from '@app/hooks/useToast';

export function CertificateUpload({
  id,
  accept,
  binary,
  onLoad,
}: {
  id: string;
  accept: string;
  binary?: boolean;
  onLoad: (content: string, fileName: string) => void;
}) {
  const { showToast } = useToast();
  const latest = React.useRef(onLoad);
  React.useLayoutEffect(() => {
    latest.current = onLoad;
  });
  return (
    <input
      type="file"
      className="hidden"
      id={id}
      accept={accept}
      onChange={({ currentTarget: input }) => {
        const file = input.files?.[0];
        if (!file) {
          return;
        }
        const reader = new FileReader();
        reader.onload = () => {
          if (!input.isConnected || input.files?.[0] !== file) {
            return;
          }
          input.value = '';
          const result = String(reader.result);
          latest.current(binary ? result.slice(result.indexOf(',') + 1) : result, file.name);
        };
        reader.onerror = () => showToast('Failed to read certificate file', 'error');
        if (binary) {
          reader.readAsDataURL(file);
        } else {
          reader.readAsText(file);
        }
      }}
    />
  );
}
