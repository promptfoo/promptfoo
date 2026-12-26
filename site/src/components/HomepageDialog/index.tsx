import React, { useId } from 'react';

import { X } from 'lucide-react';
import styles from './styles.module.css';

type Props = {
  dialog: React.RefObject<HTMLDialogElement | null>;
  category: string;
  title: string;
  children: React.ReactNode;
  actions?: React.ReactNode;
  onClose?: () => void;
};

export default function HomepageDialog({
  dialog,
  category,
  title,
  children,
  actions,
  onClose,
}: Props) {
  const titleId = useId();

  return (
    <dialog
      ref={dialog}
      className={styles.dialog}
      aria-labelledby={titleId}
      closedby="any"
      onClose={onClose}
    >
      <div className={styles.content}>
        <header className={styles.header}>
          {category}
          <button
            type="button"
            className={styles.close}
            aria-label="Close"
            onClick={() => dialog.current?.close()}
          >
            <X size={18} aria-hidden="true" />
          </button>
        </header>
        <h2 id={titleId}>{title}</h2>
        {children}
      </div>
      {actions && <div className={styles.actions}>{actions}</div>}
    </dialog>
  );
}
