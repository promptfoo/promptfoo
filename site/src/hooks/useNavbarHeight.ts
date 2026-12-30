import { useEffect } from 'react';

import { ThemeClassNames } from '@docusaurus/theme-common';

// Keep heading jumps, sticky sidebars and keyboard focus clear of a wrapped navbar.
export function useNavbarHeight() {
  useEffect(() => {
    const { navbar, main, footer } = ThemeClassNames.layout;
    const header = document.querySelector<HTMLElement>(`.${navbar.container}`);
    if (!header || typeof ResizeObserver === 'undefined') {
      return;
    }

    const content = document.querySelectorAll<HTMLElement>(
      `.${main.container}, .${footer.container}`,
    );
    let initialTarget = document.querySelector(`.${main.container} :target`);
    const observer = new ResizeObserver(() => {
      const height = header.offsetHeight;
      content.forEach((element) => element.style.setProperty('--ifm-navbar-height', `${height}px`));

      // Native fragment navigation can precede the first measurement. Leave later scrolls alone.
      if (initialTarget) {
        const top = initialTarget.getBoundingClientRect().top;
        if (top >= 0 && top < height) {
          initialTarget.scrollIntoView({ behavior: 'instant' });
        }
        initialTarget = null;
      }
    });
    observer.observe(header, { box: 'border-box' });
    return () => {
      observer.disconnect();
      content.forEach((element) => element.style.removeProperty('--ifm-navbar-height'));
    };
  }, []);
}
