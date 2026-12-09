import { handleBrokenLinks } from '@docusaurus/core/lib/server/brokenLinks';
import { expect, it } from 'vitest';
import config from '../../docusaurus.config';

it('accepts a nested docs route but rejects links beyond its last segment in the site build', async () => {
  const check = (link: string) =>
    handleBrokenLinks({
      onBrokenLinks: config.onBrokenLinks!,
      onBrokenAnchors: config.onBrokenAnchors!,
      collectedLinks: { '/': { links: [link], anchors: [] } },
      routes: [
        {
          path: '/docs',
          component: 'layout',
          routes: [{ path: '/docs/:slug', component: 'page', exact: true }],
        },
      ],
    });

  await check('/docs/intro/');
  await expect(check('/docs/intro/extra/')).rejects.toThrow('/docs/intro/extra/');
});
