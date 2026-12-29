import React, { createContext, useContext } from 'react';

import DefaultNavbarItem, { type Props } from '@theme/NavbarItem/DefaultNavbarItem';
import clsx from 'clsx';

export const OpenHostedSetup = createContext<(() => void) | null>(null);

export function SetupButton({ className, onClick }: { className: string; onClick?: () => void }) {
  const showSetup = useContext(OpenHostedSetup);
  return (
    <button
      type="button"
      className={className}
      aria-haspopup="dialog"
      onClick={() => {
        onClick?.();
        showSetup?.();
      }}
    >
      Request hosted access
    </button>
  );
}

type ContactProps = Omit<Props, 'onClick'> & { onClick?: () => void };

export function ContactNavbarItem(props: ContactProps) {
  // Only the homepage provides the setup dialog. Preserve the contact link elsewhere.
  const showSetup = useContext(OpenHostedSetup);
  if (!showSetup) {
    return <DefaultNavbarItem {...props} />;
  }

  const button = (
    <SetupButton
      className={clsx(
        props.mobile ? 'menu__link' : 'navbar__item navbar__link',
        props.className,
        'header-setup-link',
      )}
      onClick={() => {
        props.onClick?.();
        if (props.mobile) {
          // showModal restores focus here when the sidebar button is no longer visible.
          document.querySelector<HTMLButtonElement>('.navbar__toggle')?.focus();
        }
      }}
    />
  );
  return props.mobile ? <li className="menu__list-item">{button}</li> : button;
}
