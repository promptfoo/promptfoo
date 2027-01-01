import React from 'react';

import Head from '@docusaurus/Head';
import useBaseUrl from '@docusaurus/useBaseUrl';

type SolutionHeadProps = { slug: string; title: string; description: string };

export function SolutionHead({ slug, title, description }: SolutionHeadProps) {
  const canonicalUrl = useBaseUrl(`/solutions/${slug}/`, { absolute: true });
  const image = useBaseUrl(`/img/og/solutions-${slug}-og.png`, { absolute: true });
  const socialTitle = `${title} | Promptfoo`;

  return (
    <Head>
      <meta property="og:title" content={socialTitle} />
      <meta property="og:description" content={description} />
      <meta property="og:image" content={image} />
      <meta property="og:image:width" content="1200" />
      <meta property="og:image:height" content="630" />
      <meta property="og:type" content="website" />
      <meta property="og:url" content={canonicalUrl} />
      <meta name="twitter:card" content="summary_large_image" />
      <meta name="twitter:title" content={socialTitle} />
      <meta name="twitter:description" content={description} />
      <meta name="twitter:image" content={image} />
      <link rel="canonical" href={canonicalUrl} />
    </Head>
  );
}
