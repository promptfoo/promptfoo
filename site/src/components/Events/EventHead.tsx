import React from 'react';

import Head from '@docusaurus/Head';

type EventHeadProps = { slug: string; title: string; description: string; keywords: string };

const eventUrls = (slug: string) => ({
  url: `https://www.promptfoo.dev/events/${slug}`,
  image: `https://www.promptfoo.dev/img/events/${slug}.jpg`,
});

export function EventHead({ slug, title, description, keywords }: EventHeadProps) {
  const { url, image } = eventUrls(slug);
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

interface VegasEventHeadProps extends EventHeadProps {
  twitterTitle?: string;
  twitterDescription?: string;
}

// Black Hat and DEF CON also publish image dimensions and dedicated Twitter copy.
export function VegasEventHead(props: VegasEventHeadProps) {
  const { slug, title, description, keywords, twitterTitle, twitterDescription } = {
    twitterTitle: props.title,
    twitterDescription: props.description,
    ...props,
  };
  const { url, image } = eventUrls(slug);
  return (
    <Head>
      <meta property="og:title" content={title} />
      <meta property="og:description" content={description} />
      <meta property="og:image" content={image} />
      <meta property="og:image:width" content="1536" />
      <meta property="og:image:height" content="1024" />
      <meta property="og:url" content={url} />
      <meta property="og:type" content="website" />
      <meta property="og:site_name" content="Promptfoo" />
      <meta name="twitter:card" content="summary_large_image" />
      <meta name="twitter:title" content={twitterTitle} />
      <meta name="twitter:description" content={twitterDescription} />
      <meta name="twitter:image" content={image} />
      <meta name="twitter:site" content="@promptfoo" />
      <meta name="keywords" content={keywords} />
      <link rel="canonical" href={url} />
    </Head>
  );
}
