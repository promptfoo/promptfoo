import React from 'react';

import Link from '@docusaurus/Link';
import { useColorMode } from '@docusaurus/theme-common';
import Box from '@mui/material/Box';
import Container from '@mui/material/Container';
import Divider from '@mui/material/Divider';
import Grid from '@mui/material/Grid';
import { createTheme, ThemeProvider } from '@mui/material/styles';
import Typography from '@mui/material/Typography';
import Layout from '@theme/Layout';
import LogoPanda from '../../../static/img/logo-panda.svg';
import PageMetadata from '../../components/PageMetadata';
import { SITE_CONSTANTS } from '../../constants';
import {
  type Article,
  COMPANY_INFO,
  DEEPSEEK_COVERAGE,
  EDUCATIONAL_RESOURCES,
  FEATURED_PODCASTS,
  FOUNDERS,
  TECHNICAL_CONTENT,
} from './_data';
import styles from './styles.module.css';

type PressSectionProps = { id: string; title: string; children: React.ReactNode };

function PressSection({ id, title, children }: PressSectionProps) {
  return (
    <Box id={id} className={styles.section} sx={{ mb: 8 }}>
      <Typography
        variant="h4"
        component="h3"
        gutterBottom
        className={styles.sectionHeading}
        sx={{ fontWeight: 'medium' }}
      >
        {title}
        <a href={`#${id}`} className={styles.anchorLink} aria-label={`Link to ${title}`}>
          #
        </a>
      </Typography>
      {children}
    </Box>
  );
}

const ArticleLink = ({ article }: { article: Article }) => (
  <Grid size={{ xs: 12, md: 6 }} key={article.link}>
    <Link href={article.link} className={styles.articleLink}>
      <Typography variant="subtitle2" component="span" sx={{ color: 'text.secondary' }}>
        {article.publication}
      </Typography>
      <Typography variant="body2">{article.title}</Typography>
    </Link>
  </Grid>
);

const getPodcastLinkText = (link: string): string => {
  try {
    const hostname = new URL(link).hostname;
    if (hostname === 'spotify.com' || hostname === 'open.spotify.com') {
      return 'Listen on Spotify →';
    }
    if (hostname === 'youtube.com' || hostname === 'www.youtube.com' || hostname === 'youtu.be') {
      return 'Watch on YouTube →';
    }
  } catch {
    // Invalid URL, use default text
  }
  return 'Listen to episode →';
};

type CoverageCardProps = {
  item: { title: string; source: string; description: string };
  date: string;
  children: React.ReactNode;
};

function CoverageCard({ item, date, children }: CoverageCardProps) {
  return (
    <Grid size={{ xs: 12, md: 6 }}>
      <Box
        className={styles.coverageItem}
        sx={{ p: 3, height: '100%', display: 'flex', flexDirection: 'column' }}
      >
        <Typography variant="h6" component="h4" gutterBottom>
          {item.title}
        </Typography>
        <Typography variant="subtitle2" component="p" gutterBottom sx={{ color: 'text.secondary' }}>
          {item.source} &bull; {date}
        </Typography>
        <Typography variant="body2" component="p" sx={{ flex: 1, mb: 2 }}>
          {item.description}
        </Typography>
        {children}
      </Box>
    </Grid>
  );
}

const PressContent = () => {
  const { colorMode } = useColorMode();
  const theme = React.useMemo(
    () =>
      createTheme({
        palette: { mode: colorMode === 'dark' ? 'dark' : 'light' },
        typography: { fontFamily: 'var(--ifm-font-family-base)' },
      }),
    [colorMode],
  );

  return (
    <ThemeProvider theme={theme}>
      <Container maxWidth="lg">
        <Box sx={{ py: 8 }}>
          <Typography
            variant="h2"
            component="h1"
            align="center"
            gutterBottom
            sx={{ fontWeight: 'bold' }}
          >
            Press Center
          </Typography>
          <Typography
            variant="h5"
            component="h2"
            align="center"
            sx={{ color: 'text.secondary', mb: 2 }}
          >
            Resources and information for media coverage of Promptfoo
          </Typography>
        </Box>

        {/* Company Overview Section */}
        <PressSection id="about-promptfoo" title="About Promptfoo">
          <Typography variant="body1" component="p" sx={{ mb: 2 }}>
            Promptfoo is a leading provider of AI security solutions, helping developers and
            enterprises build secure, reliable AI applications. Based in {COMPANY_INFO.headquarters}
            , Promptfoo is now part of OpenAI and continues as an open-source AI security project.
          </Typography>
          <Typography variant="body1" component="p" sx={{ mb: 2 }}>
            Our core product is an open-source pentesting and evaluation framework used by{' '}
            {SITE_CONSTANTS.USER_COUNT_DISPLAY}+ developers. Promptfoo is among the most popular
            evaluation frameworks and is the first product to adapt AI-specific pentesting
            techniques to your application.
          </Typography>
        </PressSection>

        <Divider sx={{ my: 8 }} />

        {/* Featured Podcasts Section */}
        <PressSection id="featured-podcasts" title="Podcast Appearances">
          <Grid container spacing={4}>
            {FEATURED_PODCASTS.map((podcast) => (
              <CoverageCard key={podcast.link} item={podcast} date={podcast.date}>
                <Link href={podcast.link} target="_blank" rel="noopener noreferrer">
                  {getPodcastLinkText(podcast.link)}
                </Link>
              </CoverageCard>
            ))}
          </Grid>
        </PressSection>

        <Divider sx={{ my: 8 }} />

        {/* Press Coverage Section */}
        <PressSection id="recent-coverage" title="Press Coverage">
          {/* DeepSeek Research Coverage */}
          <Grid container spacing={4} sx={{ mb: 6 }}>
            <Grid size={12}>
              <Box className={styles.coverageItem} sx={{ p: 3 }}>
                <Typography variant="h6" component="h4" gutterBottom>
                  DeepSeek AI Censorship Research
                </Typography>
                <Typography
                  variant="subtitle2"
                  component="p"
                  gutterBottom
                  sx={{ color: 'text.secondary' }}
                >
                  January 2025
                </Typography>
                <Typography variant="body1" component="p" sx={{ mb: 2 }}>
                  Our groundbreaking research on AI censorship and content filtering in DeepSeek
                  models has been widely covered by major technology and news publications.
                </Typography>
                <Typography variant="body2" component="p" sx={{ mb: 2 }}>
                  <Link to="/blog/deepseek-censorship/">Read the original research →</Link>
                </Typography>
                <Grid container spacing={2} sx={{ mt: 2 }}>
                  {DEEPSEEK_COVERAGE.map((article) => (
                    <ArticleLink key={article.link} article={article} />
                  ))}
                </Grid>
              </Box>
            </Grid>
          </Grid>
        </PressSection>

        <Divider sx={{ my: 8 }} />

        {/* Educational Resources Section */}
        <PressSection id="educational-resources" title="Educational Resources">
          <Typography variant="body1" component="p" sx={{ mb: 2 }}>
            Leading AI platforms have integrated Promptfoo into their official educational
            materials, recognizing it as an essential tool for LLM application development,
            evaluation, and security. These courses and workshops, developed in partnership with
            industry leaders, provide comprehensive training on building reliable AI applications.
          </Typography>
          <Grid container spacing={4}>
            {EDUCATIONAL_RESOURCES.map((resource) => (
              <CoverageCard key={resource.link} item={resource} date={resource.year}>
                <Box sx={{ display: 'flex', gap: 2, alignItems: 'center', mt: 'auto' }}>
                  <Typography variant="caption" sx={{ color: 'text.secondary' }}>
                    {resource.duration}
                  </Typography>
                  <Link href={resource.link}>View course →</Link>
                </Box>
              </CoverageCard>
            ))}
          </Grid>
        </PressSection>

        <Divider sx={{ my: 8 }} />

        {/* Technical Content Section */}
        <PressSection id="technical-content" title="Technical Content & Guides">
          <Grid container spacing={4}>
            {TECHNICAL_CONTENT.map((content) => (
              <CoverageCard key={content.link} item={content} date={content.date}>
                <Link href={content.link}>Read article →</Link>
              </CoverageCard>
            ))}
          </Grid>
        </PressSection>

        <Divider sx={{ my: 8 }} />

        {/* Brand Assets Section */}
        <PressSection id="brand-assets" title="Brand Assets">
          <Typography variant="body1" component="p" sx={{ mb: 2 }}>
            Download official Promptfoo logos and brand assets for media use.
          </Typography>
          <Grid container spacing={4}>
            <Grid size={{ xs: 12, md: 6 }}>
              <Box
                sx={{
                  border: '1px solid',
                  borderColor: 'divider',
                  borderRadius: 1,
                  p: 3,
                  textAlign: 'center',
                }}
              >
                <LogoPanda style={{ maxWidth: '200px', height: 'auto' }} />
                <Typography variant="subtitle1" component="p" sx={{ mt: 2 }}>
                  Promptfoo Logo (SVG)
                </Typography>
                <a href="/img/logo-panda.svg" download>
                  Download
                </a>
              </Box>
            </Grid>
          </Grid>
        </PressSection>

        <Divider sx={{ my: 8 }} />

        {/* Media Contact Section */}
        <PressSection id="media-contact" title="Media Contact">
          <Typography variant="body1" component="p" sx={{ mb: 2 }}>
            For press inquiries, please contact our media relations team:
          </Typography>
          <Typography variant="body1" component="p" sx={{ mb: 2 }}>
            <Link href={`mailto:${COMPANY_INFO.contactEmail}`}>{COMPANY_INFO.contactEmail}</Link>
          </Typography>
          <Typography variant="body1" component="p" sx={{ mb: 2 }}>
            For urgent inquiries, please include "URGENT" in the subject line.
          </Typography>
        </PressSection>

        <Divider sx={{ my: 8 }} />

        {/* Company Facts Section */}
        <PressSection id="quick-facts" title="Quick Facts">
          <Grid container spacing={4}>
            <Grid size={{ xs: 12, md: 6 }}>
              <Typography variant="h6" component="h4" gutterBottom>
                Founded
              </Typography>
              <Typography variant="body1" component="p" sx={{ mb: 2 }}>
                {COMPANY_INFO.founded}
              </Typography>
              <Typography variant="h6" component="h4" gutterBottom>
                Headquarters
              </Typography>
              <Typography variant="body1" component="p" sx={{ mb: 2 }}>
                {COMPANY_INFO.headquarters}
              </Typography>
            </Grid>
            <Grid size={{ xs: 12, md: 6 }}>
              <Typography variant="h6" component="h4" gutterBottom>
                Leadership
              </Typography>
              <Typography variant="body1" component="p" sx={{ mb: 2 }}>
                {FOUNDERS.map((founder, index) => (
                  <React.Fragment key={founder.name}>
                    <Link href={founder.linkedIn} target="_blank" rel="noopener noreferrer">
                      {founder.name}
                    </Link>
                    , {founder.title}
                    {index < FOUNDERS.length - 1 && <br />}
                  </React.Fragment>
                ))}
              </Typography>
              <Typography variant="h6" component="h4" gutterBottom>
                Part of
              </Typography>
              <Typography variant="body1" component="p" sx={{ mb: 2 }}>
                {COMPANY_INFO.affiliation}
              </Typography>
              <Typography variant="h6" component="h4" gutterBottom>
                Early supporters
              </Typography>
              <Typography variant="body1" component="p" sx={{ mb: 2 }}>
                {COMPANY_INFO.earlySupporters}
              </Typography>
            </Grid>
          </Grid>
        </PressSection>
      </Container>
    </ThemeProvider>
  );
};

const PressPage = () => {
  const description =
    'Press resources and media information for Promptfoo - Leading the future of AI security testing.';

  return (
    <Layout title="Press | Promptfoo" description={description}>
      <PageMetadata slug="press" title="Press Center - Promptfoo" description={description} />
      <PressContent />
    </Layout>
  );
};

export default PressPage;
