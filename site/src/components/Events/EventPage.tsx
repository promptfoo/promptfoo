import React from 'react';

import Link from '@docusaurus/Link';
import { CalendarIcon, DetailIcon, LocationIcon } from './EventIcons';
import page from './EventPage.module.css';

export function EventFooter(props: { className?: string }) {
  const { className } = { className: page.footerNav, ...props };
  return (
    <section className={className}>
      <div className={page.container}>
        <Link to="/events" className={page.backLink}>
          <DetailIcon name="back" className={page.backIcon} />
          Back to All Events
        </Link>
      </div>
    </section>
  );
}

type EventDetailsProps = { date: string; location: string; children?: React.ReactNode };

export function EventDetails(props: EventDetailsProps) {
  const { date, location, children } = { children: undefined, ...props };
  return (
    <div className={page.eventDetails}>
      <div className={page.detail}>
        <CalendarIcon className={page.icon} />
        <span>{date}</span>
      </div>
      <div className={page.detail}>
        <LocationIcon className={page.icon} />
        <span>{location}</span>
      </div>
      {children}
    </div>
  );
}

interface EventBannerProps {
  image: string;
  alt: string;
  icon: string;
  badge?: string;
  children: React.ReactNode;
}

export function EventBanner(props: EventBannerProps) {
  const { image, alt, icon, badge, children } = { badge: props.alt, ...props };
  return (
    <section className={page.heroBanner}>
      <img src={image} alt={alt} className={page.bannerImage} />
      <div className={page.bannerOverlay} />
      <div className={page.bannerContent}>
        <div className={page.badge}>
          <span className={page.badgeIcon}>{icon}</span>
          {badge}
        </div>
        <h1 className={page.heroTitle}>{children}</h1>
      </div>
    </section>
  );
}

export function SectionHeader(props: { title: string; subtitle?: string }) {
  const { title, subtitle } = { subtitle: undefined, ...props };
  return (
    <div className={page.sectionHeader}>
      <h2 className={page.sectionTitle}>{title}</h2>
      {subtitle && <p className={page.sectionSubtitle}>{subtitle}</p>}
    </div>
  );
}

type EventCardProps = { icon: string; title: string; children: React.ReactNode };

export function EventCard({ icon, title, children }: EventCardProps) {
  return (
    <div className={page.card}>
      <div className={page.cardIcon}>{icon}</div>
      <h3>{title}</h3>
      <p>{children}</p>
    </div>
  );
}

type EventStatProps = { label: string; valueClassName?: string; children: React.ReactNode };

export function EventStat(props: EventStatProps) {
  const { label, valueClassName, children } = { valueClassName: page.statNumber, ...props };
  return (
    <div className={page.stat}>
      <div className={valueClassName}>{children}</div>
      <div className={page.statLabel}>{label}</div>
    </div>
  );
}

type EventPointProps = { number: string; title: string; children: React.ReactNode };

export function EventPoint({ number, title, children }: EventPointProps) {
  return (
    <div className={page.point}>
      <div className={page.pointNumber}>{number}</div>
      <h3>{title}</h3>
      <p>{children}</p>
    </div>
  );
}
