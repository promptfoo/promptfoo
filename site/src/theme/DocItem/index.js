import React from 'react';

import { DocProvider } from '@docusaurus/plugin-content-docs/client';
import { HtmlClassNameProvider } from '@docusaurus/theme-common';
import EnterpriseBanner from '@site/src/components/EnterpriseBanner';
import DocItemLayout from '@theme/DocItem/Layout';
import DocItemMetadata from '@theme/DocItem/Metadata';

export default function DocItem(props) {
  const { id } = props.content.metadata;
  const docHtmlClassName = `docs-doc-id-${id}`;
  const MDXComponent = props.content;
  const showEnterpriseBanner = id.startsWith('enterprise/') && id !== 'enterprise/index';
  return (
    <DocProvider content={props.content}>
      <HtmlClassNameProvider className={docHtmlClassName}>
        <DocItemMetadata />
        <DocItemLayout>
          <div style={{ position: 'relative' }}>
            {showEnterpriseBanner && <EnterpriseBanner />}
            <MDXComponent />
          </div>
        </DocItemLayout>
      </HtmlClassNameProvider>
    </DocProvider>
  );
}
