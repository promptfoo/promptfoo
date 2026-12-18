import React from 'react';

import Head from '@docusaurus/Head';

interface PageHeadProps {
  title: string;
  description: string;
  imageUrl: string;
  canonicalUrl: string;
}

export default function PageHead({ title, description, imageUrl, canonicalUrl }: PageHeadProps) {
  return (
    <Head>
      <meta property="og:title" content={title} />
      <meta property="og:description" content={description} />
      <meta property="og:image" content={imageUrl} />
      <meta property="og:image:width" content="1200" />
      <meta property="og:image:height" content="630" />
      <meta property="og:type" content="website" />
      <meta property="og:url" content={canonicalUrl} />
      <meta name="twitter:card" content="summary_large_image" />
      <meta name="twitter:title" content={title} />
      <meta name="twitter:description" content={description} />
      <meta name="twitter:image" content={imageUrl} />
      <link rel="canonical" href={canonicalUrl} />
    </Head>
  );
}
