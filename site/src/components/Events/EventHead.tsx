import React from 'react';

import Head from '@docusaurus/Head';

interface EventHeadProps {
  slug: string;
  title: string;
  description: string;
  keywords: string;
}

export default function EventHead({ slug, title, description, keywords }: EventHeadProps) {
  const url = `https://www.promptfoo.dev/events/${slug}`;
  const image = `https://www.promptfoo.dev/img/events/${slug}.jpg`;

  return (
    <Head>
      <meta property="og:title" content={title} />
      <meta property="og:description" content={description} />
      <meta property="og:type" content="website" />
      <meta property="og:url" content={url} />
      <meta name="twitter:card" content="summary_large_image" />
      <meta property="og:image" content={image} />
      <meta name="twitter:image" content={image} />
      <meta name="keywords" content={keywords} />
      <link rel="canonical" href={url} />
    </Head>
  );
}
