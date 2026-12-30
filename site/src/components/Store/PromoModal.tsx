import React from 'react';

import CloseIcon from '@mui/icons-material/Close';
import GitHubIcon from '@mui/icons-material/GitHub';
import Box from '@mui/material/Box';
import Button from '@mui/material/Button';
import Dialog from '@mui/material/Dialog';
import IconButton from '@mui/material/IconButton';
import Typography from '@mui/material/Typography';
import DiscordIcon from '../DiscordIcon';

const DISCORD_URL = 'https://discord.gg/gHPS9jjfbs';
const GITHUB_URL = 'https://github.com/promptfoo/promptfoo';

export function PromoModal({ open, onClose }: { open: boolean; onClose: () => void }) {
  const handleDiscordClick = () => {
    window.open(DISCORD_URL, '_blank', 'noopener,noreferrer');
  };

  const handleGitHubClick = () => {
    window.open(GITHUB_URL, '_blank', 'noopener,noreferrer');
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      maxWidth={false}
      slotProps={{
        paper: {
          sx: {
            width: { xs: '100vw', sm: '90vw' },
            maxWidth: { xs: '100vw', sm: '500px' },
            height: { xs: '100vh', sm: 'auto' },
            maxHeight: { xs: '100vh', sm: '90vh' },
            m: 0,
            borderRadius: { xs: 0, sm: '8px' },
            overflow: 'hidden',
            display: 'flex',
            flexDirection: 'column',
            color: 'var(--ifm-font-color-base, #1c1e21)',
          },
        },
      }}
    >
      {/* Header */}
      <Box
        sx={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          px: { xs: 1.5, sm: 2 },
          py: 1.5,
          backgroundColor: 'var(--ifm-color-primary-darker)',
          color: '#fff',
          flexShrink: 0,
        }}
      >
        <Typography
          variant="subtitle1"
          sx={{
            fontWeight: 600,
            textTransform: 'uppercase',
            letterSpacing: '0.05em',
            fontSize: { xs: '0.75rem', sm: '0.875rem' },
          }}
        >
          Contributor Discount
        </Typography>
        <IconButton
          onClick={onClose}
          size="small"
          sx={{ color: '#fff', '&:hover': { backgroundColor: 'rgba(255, 255, 255, 0.15)' } }}
          aria-label="Close"
        >
          <CloseIcon />
        </IconButton>
      </Box>

      {/* Content */}
      <Box
        sx={{
          flex: 1,
          overflow: 'auto',
          WebkitOverflowScrolling: 'touch',
          backgroundColor: 'var(--ifm-background-color, #ffffff)',
        }}
      >
        {/* Headline */}
        <Box sx={{ px: { xs: 2, sm: 3 }, pt: { xs: 2.5, sm: 3 }, pb: { xs: 1.5, sm: 2 } }}>
          <Typography
            variant="h5"
            sx={{
              fontWeight: 800,
              letterSpacing: '-0.02em',
              fontSize: { xs: '1.25rem', sm: '1.5rem' },
              color: 'var(--ifm-heading-color)',
              mb: 0.5,
            }}
          >
            Merge a PR, get a discount code
          </Typography>
          <Typography
            variant="body2"
            sx={{
              color: 'var(--ifm-color-emphasis-600)',
              fontSize: { xs: '0.85rem', sm: '0.9rem' },
            }}
          >
            We give back to open source contributors with exclusive store discounts.
          </Typography>
        </Box>

        {/* Steps */}
        <Box sx={{ px: { xs: 2, sm: 3 }, pb: { xs: 2, sm: 3 } }}>
          <Typography
            variant="subtitle2"
            sx={{
              fontWeight: 600,
              textTransform: 'uppercase',
              letterSpacing: '0.1em',
              color: 'var(--ifm-color-emphasis-500)',
              mb: 2,
              fontSize: '0.7rem',
            }}
          >
            How it works
          </Typography>

          <Box component="ol" sx={{ listStyle: 'none', m: 0, p: 0 }}>
            {[
              {
                title: 'Fork & Fix',
                description: 'Bug fix, feature, docs — all contributions welcome.',
              },
              { title: 'Get Merged', description: 'Work with maintainers to land your PR.' },
              {
                title: 'Claim Perks',
                description: "Drop your merged PR link in Discord #general. We'll DM you a code.",
              },
            ].map((item, index) => (
              <Box
                component="li"
                key={item.title}
                sx={{
                  display: 'flex',
                  gap: 1.5,
                  mb: index < 2 ? 2 : 0,
                  alignItems: 'flex-start',
                }}
              >
                <Box
                  aria-hidden="true"
                  sx={{
                    width: 24,
                    height: 24,
                    borderRadius: '50%',
                    backgroundColor: 'var(--ifm-color-primary-darker)',
                    color: '#fff',
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'center',
                    fontWeight: 700,
                    fontSize: '0.7rem',
                    flexShrink: 0,
                    mt: '2px',
                  }}
                >
                  {index + 1}
                </Box>
                <Box sx={{ flex: 1 }}>
                  <Typography
                    variant="body2"
                    sx={{
                      fontWeight: 600,
                      fontSize: '0.875rem',
                      lineHeight: 1.4,
                      mb: 0.25,
                      color: 'var(--ifm-heading-color)',
                    }}
                  >
                    {item.title}
                  </Typography>
                  <Typography
                    variant="body2"
                    sx={{
                      color: 'var(--ifm-color-emphasis-600)',
                      fontSize: '0.8rem',
                      lineHeight: 1.5,
                    }}
                  >
                    {item.description}
                  </Typography>
                </Box>
              </Box>
            ))}
          </Box>
        </Box>
      </Box>

      {/* Footer CTAs */}
      <Box
        sx={{
          p: { xs: 2, sm: 3 },
          borderTop: '1px solid var(--ifm-color-emphasis-300)',
          backgroundColor: 'var(--ifm-background-color, #ffffff)',
          display: 'flex',
          flexDirection: { xs: 'column-reverse', sm: 'row' },
          gap: 1.5,
        }}
      >
        <Button
          variant="outlined"
          fullWidth
          size="large"
          onClick={handleGitHubClick}
          startIcon={<GitHubIcon />}
          sx={{
            py: { xs: 1.5, sm: 1.25 },
            minHeight: { xs: 48, sm: 44 },
            borderColor: 'var(--ifm-color-emphasis-400)',
            color: 'var(--ifm-font-color-base)',
            borderRadius: '8px',
            textTransform: 'none',
            fontWeight: 600,
            fontSize: { xs: '0.8rem', sm: '0.875rem' },
            touchAction: 'manipulation',
            '&:hover': {
              borderColor: 'var(--ifm-color-emphasis-600)',
              backgroundColor: 'var(--ifm-background-surface-color)',
            },
          }}
        >
          View Repository
        </Button>
        <Button
          variant="contained"
          fullWidth
          size="large"
          onClick={handleDiscordClick}
          startIcon={<DiscordIcon />}
          sx={{
            py: { xs: 1.5, sm: 1.25 },
            minHeight: { xs: 48, sm: 44 },
            backgroundColor: 'var(--ifm-color-primary-darker)',
            color: '#fff',
            borderRadius: '8px',
            textTransform: 'none',
            fontWeight: 600,
            fontSize: { xs: '0.8rem', sm: '0.875rem' },
            touchAction: 'manipulation',
            '&:hover': { backgroundColor: 'var(--ifm-color-primary-darkest)' },
          }}
        >
          Join Discord
        </Button>
      </Box>
    </Dialog>
  );
}
