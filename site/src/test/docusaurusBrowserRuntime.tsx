import React, { createContext, useContext } from 'react';
import type { ReactNode } from 'react';

import type { InitializeConfig } from 'mermaid';

declare const __MERMAID_SITE_CONFIG__: {
  theme: { light: string; dark: string };
  options: InitializeConfig;
};

export const ThemeClassNames = {
  layout: {
    navbar: { container: 'theme-layout-navbar' },
    main: { container: 'theme-layout-main' },
    footer: { container: 'theme-layout-footer' },
  },
};

// Only generated Docusaurus context inputs are supplied here. The browser tests
// retain the installed theme component, loader, renderer and core ErrorBoundary.
const ColorMode = createContext<'light' | 'dark'>('light');
export const mermaidSiteConfig = __MERMAID_SITE_CONFIG__;
const themeConfig = { mermaid: mermaidSiteConfig };

export function MermaidTestProvider({
  mode,
  children,
}: {
  mode: 'light' | 'dark';
  children: ReactNode;
}) {
  return <ColorMode.Provider value={mode}>{children}</ColorMode.Provider>;
}

export function useColorMode() {
  return { colorMode: useContext(ColorMode) };
}

export function useThemeConfig() {
  return themeConfig;
}

export function ErrorBoundaryErrorMessageFallback({
  error,
  tryAgain,
}: {
  error: Error;
  tryAgain: () => void;
}) {
  return (
    <div role="alert">
      <p>{error.message}</p>
      <button type="button" onClick={tryAgain}>
        Try again
      </button>
    </div>
  );
}

export default function UnexpectedThemeError() {
  throw new Error('Mermaid must supply its own ErrorBoundary fallback');
}
