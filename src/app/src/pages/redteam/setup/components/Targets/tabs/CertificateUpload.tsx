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
        reader.onloadend = () => {
          if (!input.isConnected || input.files?.[0] !== file) {
            return;
          }
          input.value = '';
          const result = reader.result;
          if (typeof result !== 'string') {
            showToast('Failed to read certificate file', 'error');
            return;
          }
          latest.current(binary ? result.slice(result.indexOf(',') + 1) : result, file.name);
        };
        if (binary) {
          reader.readAsDataURL(file);
        } else {
          reader.readAsText(file);
        }
      }}
    />
  );
}
