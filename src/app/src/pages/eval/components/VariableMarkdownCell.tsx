import React from 'react';

import { getImageRetryProps, getMediaRefreshKey } from '@app/utils/media';
import ReactMarkdown, { type Components } from 'react-markdown';
import MarkdownErrorBoundary from './MarkdownErrorBoundary';
import { REMARK_PLUGINS } from './markdown-config';
import TruncatedText from './TruncatedText';

interface VariableMarkdownCellProps {
  value: string;
  maxTextLength: number;
}

const components: Components = {
  img: ({ src, alt, title }) => {
    'use no memo';
    const url = typeof src === 'string' ? src : undefined;
    return (
      <img
        src={src}
        alt={alt}
        title={title}
        key={getMediaRefreshKey(url)}
        {...getImageRetryProps(url)}
      />
    );
  },
};

const VariableMarkdownCell = React.memo(
  function VariableMarkdownCell({ value, maxTextLength }: VariableMarkdownCellProps) {
    'use no memo'; // Failed media can change its retry key without changing the Markdown.
    return (
      <MarkdownErrorBoundary fallback={value}>
        <TruncatedText
          text={
            <ReactMarkdown components={components} remarkPlugins={REMARK_PLUGINS}>
              {value}
            </ReactMarkdown>
          }
          maxLength={maxTextLength}
        />
      </MarkdownErrorBoundary>
    );
  },
  (a, b) =>
    a.value === b.value && a.maxTextLength === b.maxTextLength && !b.value.includes('/api/blobs/'),
);

export default VariableMarkdownCell;
