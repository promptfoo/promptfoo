import React from 'react';

import Head from '@docusaurus/Head';
import useDocusaurusContext from '@docusaurus/useDocusaurusContext';

type PageMetadataProps = { slug: string; title: string; description: string };

/** Social cards for top-level pages with a matching 1200×630 image. */
export default function PageMetadata({ slug, title, description }: PageMetadataProps) {
  const { siteConfig } = useDocusaurusContext();
  const url = `${siteConfig.url}/${slug}`;
  const image = `${siteConfig.url}/img/og/${slug}-og.png`;

  return (
    <Head>
      <meta property="og:title" content={title} />
      <meta property="og:description" content={description} />
      <meta property="og:image" content={image} />
      <meta property="og:image:width" content="1200" />
      <meta property="og:image:height" content="630" />
      <meta property="og:type" content="website" />
      <meta property="og:url" content={url} />
      <meta name="twitter:card" content="summary_large_image" />
      <meta name="twitter:title" content={title} />
      <meta name="twitter:description" content={description} />
      <meta name="twitter:image" content={image} />
      <link rel="canonical" href={url} />
    </Head>
  );
}
