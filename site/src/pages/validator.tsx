import React, { useEffect, useRef, useState } from 'react';

import Link from '@docusaurus/Link';
import Box from '@mui/material/Box';
import Container from '@mui/material/Container';
import Grid from '@mui/material/Grid';
import Paper from '@mui/material/Paper';
import Typography from '@mui/material/Typography';
import Layout from '@theme/Layout';

const DEFAULT_INPUT = `prompts:
  - "Write a tweet about {{topic}}"

providers:
  - openai:gpt-4.1-mini
  - anthropic:messages:claude-sonnet-4-6

tests:
  - vars:
      topic: bananas
    assert:
      - type: contains
        value: "banana"
  - vars:
      topic: pineapples
    assert:
      - type: llm-rubric
        value: "mentions health benefits"
        
defaultTest:
  assert:
    - type: javascript
      value: "output.length <= 280"
`;

const ConfigValidator = () => {
  const container = useRef<HTMLDivElement>(null);
  const [validationOutput, setValidationOutput] = useState('Loading validator…');

  useEffect(() => {
    let cancelled = false;
    let dispose: (() => void) | undefined;
    // Monaco needs a browser. Load the locked editor and schema only on this page.
    import('../components/configValidator')
      .then(({ mountValidator }) => {
        if (!cancelled && container.current) {
          dispose = mountValidator(container.current, DEFAULT_INPUT, setValidationOutput);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setValidationOutput('Unable to load the validator. Please reload this page.');
        }
      });

    return () => {
      cancelled = true;
      dispose?.();
    };
  }, []);

  return (
    <Layout title="Config Validator" description="Validate your promptfoo configuration">
      <Container maxWidth="lg" sx={{ mb: 4 }}>
        <Box sx={{ my: 4 }}>
          <Typography variant="h3" component="h1" gutterBottom align="center">
            Promptfoo Config Validator
          </Typography>
          <Typography variant="body1" gutterBottom align="center">
            Enter your YAML or JSON configuration below to validate it against the{' '}
            <Link to="https://github.com/promptfoo/promptfoo/blob/main/site/static/config-schema.json">
              schema
            </Link>
            . Remove API keys and other secrets before pasting.
          </Typography>
          <Typography variant="body2" gutterBottom align="center">
            Use a synthetic or redacted configuration. This page loads editor code from jsDelivr; do
            not paste API keys, private prompts, or other secrets. The validator checks the schema
            in the browser and does not run the configured providers.
          </Typography>
        </Box>
        <Grid container spacing={3}>
          <Grid size={{ xs: 12, md: 6 }}>
            <Paper elevation={3} sx={{ height: '80vh' }}>
              <div ref={container} style={{ height: '100%' }} />
            </Paper>
          </Grid>
          <Grid size={{ xs: 12, md: 6 }}>
            <Paper elevation={3} sx={{ height: '80vh', p: 2, overflow: 'auto' }}>
              <pre style={{ whiteSpace: 'pre-wrap', wordWrap: 'break-word' }}>
                {validationOutput}
              </pre>
            </Paper>
          </Grid>
        </Grid>
      </Container>
    </Layout>
  );
};

export default ConfigValidator;
