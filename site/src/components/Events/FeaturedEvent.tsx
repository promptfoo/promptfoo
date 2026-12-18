import React from 'react';

import Link from '@docusaurus/Link';
import EventDateAndLocation from './EventDateAndLocation';
import { ChevronRightIcon } from './EventIcons';
import styles from './FeaturedEvent.module.css';

import type { Event } from '../../data/events';

interface FeaturedEventProps {
  event: Event;
}

export default function FeaturedEvent({ event }: FeaturedEventProps): React.ReactElement {
  const externalUrl = event.registrationUrl || event.meetingUrl;

  return (
    <section className={styles.featured}>
      <div className={styles.container}>
        <div className={styles.content}>
          <span className={styles.badge}>Upcoming Event</span>

          <h2 className={styles.title}>{event.name}</h2>

          <div className={styles.meta}>
            <EventDateAndLocation
              event={event}
              itemClassName={styles.metaItem}
              iconClassName={styles.icon}
            />

            {event.booth && (
              <div className={styles.metaItem}>
                <svg
                  className={styles.icon}
                  viewBox="0 0 24 24"
                  fill="none"
                  stroke="currentColor"
                  strokeWidth={2}
                >
                  <path d="M19 21V5a2 2 0 00-2-2H7a2 2 0 00-2 2v16m14 0h2m-2 0h-5m-9 0H3m2 0h5M9 7h1m-1 4h1m4-4h1m-1 4h1m-5 10v-5a1 1 0 011-1h2a1 1 0 011 1v5m-4 0h4" />
                </svg>
                <span>{event.booth}</span>
              </div>
            )}
          </div>

          <p className={styles.description}>{event.fullDescription || event.description}</p>

          <div className={styles.buttons}>
            {event.customPageUrl ? (
              <Link to={event.customPageUrl} className={styles.primaryButton}>
                View event details
                <ChevronRightIcon className={styles.buttonIcon} />
              </Link>
            ) : externalUrl ? (
              <a
                href={externalUrl}
                className={styles.primaryButton}
                target="_blank"
                rel="noopener noreferrer"
              >
                {event.registrationUrl ? 'Register now' : 'Book a meeting'}
                <ChevronRightIcon className={styles.buttonIcon} />
              </a>
            ) : (
              <Link to="/contact" className={styles.primaryButton}>
                Get in touch
                <ChevronRightIcon className={styles.buttonIcon} />
              </Link>
            )}
          </div>
        </div>

        <div className={styles.imageWrapper}>
          <div className={styles.imageContainer}>
            {event.heroImage ? (
              <img src={event.heroImage} alt={event.name} className={styles.image} />
            ) : (
              <div className={styles.placeholderImage}>
                <span className={styles.placeholderIcon}>
                  {event.type === 'conference' ? '🎪' : event.type === 'party' ? '🎉' : '📅'}
                </span>
              </div>
            )}
          </div>
        </div>
      </div>
    </section>
  );
}
