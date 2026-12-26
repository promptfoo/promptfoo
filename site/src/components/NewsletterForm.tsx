import React, { useEffect } from 'react';

import styles from './NewsletterForm.module.css';

const NewsletterForm: React.FC = () => {
  const containerRef = React.useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!containerRef.current) {
      return;
    }

    const script = document.createElement('script');
    script.src = 'https://eocampaign1.com/form/f3ae5b98-452e-11ef-bf73-e58938252fdd.js';
    script.async = true;
    script.setAttribute('data-form', 'f3ae5b98-452e-11ef-bf73-e58938252fdd');
    containerRef.current.appendChild(script);

    return () => {
      if (containerRef.current && script.parentNode === containerRef.current) {
        containerRef.current.removeChild(script);
      }
    };
  }, []);

  return (
    <>
      <p>
        This newsletter form loads a third-party script from eocampaign1.com. That service receives
        the email address and other details you submit. See our{' '}
        <a href="/privacy/">privacy policy</a>.
      </p>
      <div className={styles.container} ref={containerRef}>
        {/* The form will be injected here by the external script */}
      </div>
    </>
  );
};

export default NewsletterForm;
