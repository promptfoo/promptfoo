const path = require('path');
const fs = require('fs').promises;
const { default: satori } = require('satori');
const matter = require('gray-matter');

// Constants for image generation
const WIDTH = 1200;
const HEIGHT = 630;

// Asset cache to avoid repeated file reads (logo, fonts)
const assetCache = {
  logo: null,
  satoriFont: null, // Satori font buffer (not base64)
};

let sharpModule = null;

function getSharp() {
  if (sharpModule) {
    return sharpModule;
  }

  try {
    sharpModule = require('sharp');
    return sharpModule;
  } catch (_error) {
    throw new Error(
      "OG image generation requires the optional 'sharp' dependency. Install it with `npm install --prefix site sharp` or set SKIP_OG_GENERATION=true.",
    );
  }
}

function resolveImageFullPath(imagePath) {
  const cwd = process.cwd();
  const inSiteDir = path.basename(cwd) === 'site';
  const siteRoot = inSiteDir ? cwd : path.join(cwd, 'site');

  if (imagePath.startsWith('/')) {
    // Treat as site-root-relative, not filesystem-root
    const rel = imagePath.replace(/^\/+/, '');
    const full = path.resolve(siteRoot, 'static', rel);
    const staticRoot = path.resolve(siteRoot, 'static');
    if (!full.startsWith(staticRoot + path.sep)) {
      throw new Error(`Invalid image path (outside static): ${imagePath}`);
    }
    return full;
  }

  // Relative path: resolve under site root
  const full = path.resolve(siteRoot, imagePath);
  if (!full.startsWith(siteRoot + path.sep)) {
    throw new Error(`Invalid relative image path: ${imagePath}`);
  }
  return full;
}

// Helper function to truncate text with ellipsis
function truncateText(text, maxLength) {
  if (text.length <= maxLength) {
    return text;
  }
  return text.substring(0, maxLength - 3) + '...';
}

// The standalone generator runs from either the repository root or site/.
async function readStaticAsset(file) {
  try {
    return await fs.readFile(path.join(process.cwd(), 'site/static', file));
  } catch {
    return fs.readFile(path.join(process.cwd(), 'static', file));
  }
}

async function getLogoAsBase64() {
  if (assetCache.logo === null) {
    try {
      const logo = await readStaticAsset('img/logo-panda.svg');
      assetCache.logo = `data:image/svg+xml;base64,${logo.toString('base64')}`;
    } catch {
      assetCache.logo = '';
    }
  }
  return assetCache.logo;
}

async function getSatoriFonts() {
  if (assetCache.satoriFont === null) {
    try {
      const data = await readStaticAsset('fonts/Inter-SemiBold.ttf');
      assetCache.satoriFont = [{ name: 'Inter', data, weight: 600, style: 'normal' }];
    } catch (error) {
      console.warn('Could not load Inter font for Satori:', error);
      assetCache.satoriFont = [];
    }
  }
  return assetCache.satoriFont;
}

// Helper function to convert image to base64 (no caching to avoid memory leaks)
async function getImageAsBase64(imagePath, maxWidth = 400, maxHeight = 390) {
  try {
    const fullPath = resolveImageFullPath(imagePath);

    // Check if file exists first
    try {
      await fs.access(fullPath);
    } catch {
      console.warn(`❌ Image file not found: ${imagePath} (resolved to: ${fullPath})`);
      return null;
    }

    const ext = path.extname(fullPath).toLowerCase().replace('.', '');

    // For SVG files, don't use sharp
    if (ext === 'svg') {
      const imageBuffer = await fs.readFile(fullPath);
      return `data:image/svg+xml;base64,${imageBuffer.toString('base64')}`;
    }

    // Use sharp to resize and resample images with high quality
    const sharp = getSharp();
    const resizedBuffer = await sharp(fullPath)
      .resize(maxWidth, maxHeight, {
        fit: 'inside',
        withoutEnlargement: true,
        kernel: sharp.kernel.lanczos3, // High-quality resampling
      })
      .png({
        quality: 95,
        compressionLevel: 6,
      })
      .toBuffer();

    return `data:image/png;base64,${resizedBuffer.toString('base64')}`;
  } catch (error) {
    console.warn(`❌ Failed to process image ${imagePath}: ${error.message}`);
    return null;
  }
}

// Get page type label
function getPageTypeLabel(routePath) {
  if (routePath.includes('/blog/')) {
    return 'Posts';
  }
  if (routePath.includes('/guides/')) {
    return 'Guide';
  }
  if (routePath.includes('/red-team')) {
    return 'Security';
  }
  if (routePath.includes('/providers/')) {
    return 'Provider';
  }
  if (routePath.includes('/integrations/')) {
    return 'Integration';
  }
  if (routePath.includes('/enterprise/')) {
    return 'Enterprise';
  }
  if (routePath.includes('/api-reference/')) {
    return 'API Reference';
  }
  return 'Documentation';
}

// Site constants loaded from JSON, with generated stats merged over fallbacks.
// Mirrors the merge logic in site/src/constants.ts.
const siteStats = require('../../site-stats.json');
let generatedStats = {};
try {
  generatedStats = require('../../.generated-stats.json');
} catch {
  // File may not exist if fetch-stats was skipped; fallback values are fine.
}
const SITE_STATS = { ...siteStats, ...generatedStats };

const pageStyle = {
  width: WIDTH,
  height: HEIGHT,
  display: 'flex',
  flexDirection: 'column',
  background: 'linear-gradient(135deg, #10191c 0%, #17252b 100%)',
  fontFamily: 'Inter',
};
const blueGradient = 'linear-gradient(135deg, #1a1a2e 0%, #16213e 50%, #0f3460 100%)';

function div(style, children) {
  return { type: 'div', props: children === undefined ? { style } : { style, children } };
}

function brandLogo(src, size = 56, marginRight = 16) {
  return src
    ? { type: 'img', props: { src, width: size, height: size, style: { marginRight } } }
    : null;
}

function card(children) {
  return div(
    {
      ...pageStyle,
    },
    [
      // Top accent bar
      div({
        width: '100%',
        height: 4,
        background: 'linear-gradient(90deg, #e53a3a 0%, #cb3434 100%)',
      }),
      // Main content card
      div(
        {
          display: 'flex',
          flexDirection: 'column',
          margin: 40,
          padding: 40,
          borderRadius: 12,
          backgroundColor: 'rgba(23, 37, 43, 0.4)',
          borderLeft: '6px solid #e53a3a',
          flex: 1,
        },
        children.filter(Boolean),
      ),
    ],
  );
}

function cardHeader(logo, label, fontSize, marginBottom) {
  return div(
    {
      display: 'flex',
      alignItems: 'center',
      marginBottom,
    },
    [
      logo,
      // Brand name
      div(
        {
          fontSize,
          fontWeight: 600,
          color: '#ff7a7a',
          marginRight: 'auto',
        },
        'promptfoo',
      ),
      // Page badge
      div(
        {
          padding: '8px 20px',
          borderRadius: 16,
          backgroundColor: 'rgba(229, 58, 58, 0.15)',
          border: '1px solid #e53a3a',
          fontSize: 14,
          fontWeight: 600,
          color: '#ff7a7a',
        },
        label,
      ),
    ].filter(Boolean),
  );
}

function createBrandHeader(logoBase64, marginBottom = 50) {
  return div(
    {
      display: 'flex',
      alignItems: 'center',
      marginBottom,
    },
    [
      brandLogo(logoBase64),
      div(
        {
          fontSize: 28,
          fontWeight: 600,
          color: '#ff7a7a',
        },
        'promptfoo',
      ),
    ].filter(Boolean),
  );
}

function createTrustFooter() {
  return div(
    {
      marginTop: 'auto',
      display: 'flex',
      alignItems: 'baseline',
      gap: 8,
    },
    [
      div(
        {
          fontSize: 20,
          color: 'rgba(255, 255, 255, 0.6)',
        },
        'Trusted by',
      ),
      div(
        {
          fontSize: 24,
          fontWeight: 600,
          color: 'white',
        },
        `${SITE_STATS.FORTUNE_500_COUNT} Fortune 500 companies`,
      ),
      div(
        {
          fontSize: 20,
          color: 'rgba(255, 255, 255, 0.6)',
        },
        `and ${SITE_STATS.USER_COUNT_SHORT}+ developers`,
      ),
    ],
  );
}

// Generate Satori JSX template for Pricing page OG image
async function generatePricingTemplate() {
  const logoBase64 = await getLogoAsBase64();

  return div(
    {
      ...pageStyle,
      padding: 60,
    },
    [
      // Header row (logo + brand)
      createBrandHeader(logoBase64),
      // Main headline - big and bold
      div(
        {
          fontSize: 56,
          fontWeight: 600,
          color: 'white',
          lineHeight: 1.15,
          marginBottom: 40,
        },
        'LLM Security for Every Team',
      ),
      // Simple plan line
      div(
        {
          display: 'flex',
          alignItems: 'center',
          gap: 16,
          marginBottom: 50,
        },
        [
          div(
            {
              fontSize: 24,
              color: '#4ade80',
              fontWeight: 600,
            },
            'Free Open Source',
          ),
          div(
            {
              fontSize: 24,
              color: 'rgba(255, 255, 255, 0.4)',
            },
            '•',
          ),
          div(
            {
              fontSize: 24,
              color: 'rgba(255, 255, 255, 0.8)',
            },
            'Cloud & On-Prem Plans',
          ),
        ],
      ),
      // Trust signal - pushed to bottom
      createTrustFooter(),
    ],
  );
}

async function createCompanyPageTemplate(headline, subtitle) {
  const logoBase64 = await getLogoAsBase64();

  return div(
    {
      ...pageStyle,
      padding: 60,
    },
    [
      // Header row (logo + brand)
      createBrandHeader(logoBase64),
      // Main headline
      div(
        {
          fontSize: 56,
          fontWeight: 600,
          color: 'white',
          lineHeight: 1.15,
          marginBottom: 30,
        },
        headline,
      ),
      // Subtitle
      div(
        {
          fontSize: 24,
          color: 'rgba(255, 255, 255, 0.7)',
          marginBottom: 50,
        },
        subtitle,
      ),
      // Trust signal - consistent with other pages
      createTrustFooter(),
    ],
  );
}

// Generate Satori JSX template for Store page OG image
async function generateStoreTemplate() {
  const logoBase64 = await getLogoAsBase64();
  const tshirtImage = await getImageAsBase64('/img/store-tshirt.webp', 320, 400);

  return div(
    {
      ...pageStyle,
      background: blueGradient,
    },
    [
      // Top accent bar with gradient
      div({
        width: '100%',
        height: 4,
        background: 'linear-gradient(90deg, #e53a3a 0%, #ff6b6b 50%, #e53a3a 100%)',
      }),
      // Main content
      div(
        {
          display: 'flex',
          flex: 1,
          padding: 60,
        },
        [
          // Left side - text content
          div(
            {
              display: 'flex',
              flexDirection: 'column',
              flex: 1,
            },
            [
              // Header (logo + brand)
              createBrandHeader(logoBase64, 40),
              // Main headline
              div(
                {
                  fontSize: 64,
                  fontWeight: 600,
                  color: 'white',
                  lineHeight: 1.1,
                  marginBottom: 16,
                },
                'The Prompt',
              ),
              div(
                {
                  fontSize: 64,
                  fontWeight: 600,
                  color: '#ff7a7a',
                  lineHeight: 1.1,
                  marginBottom: 30,
                },
                'Shop',
              ),
              // Subtitle
              div(
                {
                  fontSize: 24,
                  color: 'rgba(255, 255, 255, 0.7)',
                  marginBottom: 40,
                },
                'Official Promptfoo Merchandise',
              ),
              // Tags row
              div(
                {
                  display: 'flex',
                  gap: 12,
                  marginTop: 'auto',
                },
                ['Apparel', 'Accessories', 'Swag'].map((label) =>
                  div(
                    {
                      padding: '10px 20px',
                      borderRadius: 20,
                      backgroundColor: 'rgba(255, 122, 122, 0.15)',
                      border: '1px solid rgba(255, 122, 122, 0.3)',
                      fontSize: 16,
                      fontWeight: 600,
                      color: '#ff7a7a',
                    },
                    label,
                  ),
                ),
              ),
            ],
          ),
          // Right side - t-shirt product image
          div(
            {
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              width: 350,
            },
            [
              tshirtImage
                ? {
                    type: 'img',
                    props: {
                      src: tshirtImage,
                      width: 320,
                      height: 400,
                      style: {
                        objectFit: 'contain',
                      },
                    },
                  }
                : null,
            ].filter(Boolean),
          ),
        ],
      ),
    ],
  );
}

// Generate Satori JSX template for Events page OG image
async function generateEventsTemplate() {
  const logoBase64 = await getLogoAsBase64();

  return div(
    {
      ...pageStyle,
      background: blueGradient,
      padding: 60,
    },
    [
      // Header row (logo + brand)
      createBrandHeader(logoBase64),
      // Main headline
      div(
        {
          fontSize: 56,
          fontWeight: 600,
          color: 'white',
          lineHeight: 1.15,
          marginBottom: 30,
        },
        'Events & Conferences',
      ),
      // Subtitle
      div(
        {
          fontSize: 24,
          color: 'rgba(255, 255, 255, 0.7)',
          marginBottom: 40,
        },
        'Meet our team and see live AI security demos',
      ),
      // Event type badges
      div(
        {
          display: 'flex',
          gap: 16,
          marginTop: 'auto',
        },
        ['🎪 Conferences', '🛠️ Workshops', '🤝 Networking'].map((label) =>
          div(
            {
              padding: '12px 24px',
              borderRadius: 24,
              backgroundColor: 'rgba(255, 122, 122, 0.15)',
              border: '1px solid rgba(255, 122, 122, 0.3)',
              fontSize: 18,
              fontWeight: 600,
              color: '#ff7a7a',
              display: 'flex',
              alignItems: 'center',
              gap: 8,
            },
            label,
          ),
        ),
      ),
    ],
  );
}

// Generate Satori JSX template for Solutions pages OG image
async function generateSolutionTemplate(options) {
  const { vertical, headline, subtitle, badges = [] } = options;

  const logoBase64 = await getLogoAsBase64();

  return card([
    cardHeader(brandLogo(logoBase64), vertical, 24, 30),
    // Main headline
    div(
      {
        fontSize: 48,
        fontWeight: 600,
        color: 'white',
        lineHeight: 1.2,
        marginBottom: 20,
      },
      headline,
    ),
    // Subtitle
    div(
      {
        fontSize: 22,
        color: 'rgba(255, 255, 255, 0.7)',
        marginBottom: 30,
        lineHeight: 1.4,
      },
      subtitle,
    ),
    // Bottom section (badges + trust signal)
    div(
      {
        marginTop: 'auto',
        display: 'flex',
        flexDirection: 'column',
        gap: 20,
      },
      [
        // Compliance badges row
        div(
          {
            display: 'flex',
            gap: 12,
          },
          badges.map((badge) =>
            div(
              {
                padding: '10px 18px',
                borderRadius: 8,
                backgroundColor: 'rgba(255, 255, 255, 0.08)',
                border: '1px solid rgba(255, 255, 255, 0.15)',
                fontSize: 14,
                fontWeight: 600,
                color: 'rgba(255, 255, 255, 0.9)',
              },
              badge,
            ),
          ),
        ),
        // Trust signal
        div(
          {
            display: 'flex',
            alignItems: 'baseline',
            gap: 8,
          },
          [
            div(
              {
                fontSize: 18,
                color: 'rgba(255, 255, 255, 0.6)',
              },
              'Trusted by',
            ),
            div(
              {
                fontSize: 22,
                fontWeight: 600,
                color: 'white',
              },
              `${SITE_STATS.FORTUNE_500_COUNT} Fortune 500`,
            ),
            div(
              {
                fontSize: 18,
                color: 'rgba(255, 255, 255, 0.6)',
              },
              `and ${SITE_STATS.USER_COUNT_SHORT}+ developers`,
            ),
          ],
        ),
      ],
    ),
  ]);
}

// Finance solutions page template
async function generateFinanceTemplate() {
  return generateSolutionTemplate({
    vertical: 'Financial Services',
    headline: 'AI Security for Financial Services',
    subtitle: 'Red team AI for MNPI disclosure, market manipulation, and model risk compliance',
    badges: ['FINRA', 'SEC', 'SR 11-7', 'GLBA'],
  });
}

// Insurance solutions page template
async function generateInsuranceTemplate() {
  return generateSolutionTemplate({
    vertical: 'Insurance',
    headline: 'AI Security for Insurance',
    subtitle:
      'Red team AI for policyholder data protection, network accuracy, and coverage discrimination',
    badges: ['PHI', 'GLBA', 'FCRA', 'State DOI'],
  });
}

// Telecom solutions page template
async function generateTelecomTemplate() {
  return generateSolutionTemplate({
    vertical: 'Telecommunications',
    headline: 'AI Security for Telecommunications',
    subtitle: 'Red team voice and text AI agents at carrier scale with audio-to-audio testing',
    badges: ['FCC/CPNI', 'TCPA', 'CALEA', 'E911'],
  });
}

const SPECIAL_PAGES = [
  {
    label: 'Pricing',
    route: '/pricing/',
    filename: 'pricing-og.png',
    templateFactory: generatePricingTemplate,
  },
  {
    label: 'About',
    route: '/about/',
    filename: 'about-og.png',
    templateFactory: () =>
      createCompanyPageTemplate(
        'Securing the Future of AI',
        'Helping developers and enterprises build secure AI applications',
      ),
  },
  {
    label: 'Contact',
    route: '/contact/',
    filename: 'contact-og.png',
    templateFactory: () =>
      createCompanyPageTemplate(
        'Book a Demo',
        'See how Promptfoo can secure your AI infrastructure',
      ),
  },
  {
    label: 'Press',
    route: '/press/',
    filename: 'press-og.png',
    templateFactory: () =>
      createCompanyPageTemplate('Press Center', 'News, resources, and media information'),
  },
  {
    label: 'Store',
    route: '/store/',
    filename: 'store-og.png',
    templateFactory: generateStoreTemplate,
  },
  {
    label: 'Events',
    route: '/events/',
    filename: 'events-og.png',
    templateFactory: generateEventsTemplate,
  },
  {
    label: 'Finance solutions',
    route: '/solutions/finance/',
    filename: 'solutions-finance-og.png',
    templateFactory: generateFinanceTemplate,
  },
  {
    label: 'Insurance solutions',
    route: '/solutions/insurance/',
    filename: 'solutions-insurance-og.png',
    templateFactory: generateInsuranceTemplate,
  },
  {
    label: 'Telecom solutions',
    route: '/solutions/telecom/',
    filename: 'solutions-telecom-og.png',
    templateFactory: generateTelecomTemplate,
  },
];

// Default template for docs and blog posts.
async function generateSatoriTemplate(metadata = {}) {
  const {
    title = 'Promptfoo',
    breadcrumbs = [],
    routePath = '',
    ogTitle = null,
    image = null,
  } = metadata;

  const logoBase64 = await getLogoAsBase64();
  const pageType = getPageTypeLabel(routePath);

  // Use custom OG title if provided
  const displayTitle = ogTitle || title;
  const truncatedTitle = truncateText(displayTitle || 'Promptfoo Documentation', 70);

  // Format breadcrumbs - limit to 2 levels for cleaner look
  const breadcrumbText = breadcrumbs.length > 0 ? breadcrumbs.slice(0, 2).join(' › ') : pageType;

  // Check if we have a valid hero image
  const hasImage = image && !image.startsWith('http');
  const imageBase64 = hasImage ? await getImageAsBase64(image) : null;
  const hasValidImage = Boolean(hasImage && imageBase64);

  // Only log image processing issues
  if (routePath && routePath.includes('/blog/') && image && !imageBase64) {
    console.log(`  Template for ${routePath}: Image failed to load - ${image}`);
  }

  // Adjust font size based on title length
  const fontSize = truncatedTitle.length > 40 ? 40 : 56;

  return card([
    cardHeader(brandLogo(logoBase64, 64, 20), pageType, 28, 40),
    // Breadcrumbs
    div(
      {
        fontSize: 20,
        color: 'rgba(255, 255, 255, 0.5)',
        marginBottom: 30,
      },
      breadcrumbText,
    ),
    // Title
    div(
      {
        fontSize,
        fontWeight: 600,
        color: 'white',
        lineHeight: 1.2,
        marginBottom: 'auto',
        maxWidth: hasValidImage ? 600 : '100%',
      },
      truncatedTitle,
    ),
    // Hero image (if available)
    hasValidImage
      ? {
          type: 'img',
          props: {
            src: imageBase64,
            style: {
              position: 'absolute',
              right: 80,
              top: 140,
              width: 400,
              height: 390,
              borderRadius: 12,
              opacity: 0.9,
              objectFit: 'cover',
              objectPosition: 'center',
            },
          },
        }
      : null,
    // Footer section
    div(
      {
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        marginTop: 40,
      },
      [
        div(
          {
            fontSize: 18,
            color: 'rgba(255, 255, 255, 0.6)',
          },
          'Secure and reliable LLM applications',
        ),
        div(
          {
            fontSize: 16,
            color: 'rgba(255, 122, 122, 0.8)',
          },
          'promptfoo.dev',
        ),
      ],
    ),
  ]);
}

async function writeOgImage(template, fonts, outputPath) {
  // Generate SVG using Satori
  const svg = await satori(template, { width: WIDTH, height: HEIGHT, fonts });

  // Convert SVG to PNG using Sharp
  const sharp = getSharp();
  const pngBuffer = await sharp(Buffer.from(svg))
    .ensureAlpha()
    .png({
      quality: 100,
      compressionLevel: 6,
      palette: false,
    })
    .toBuffer();

  // Ensure directory exists
  await fs.mkdir(path.dirname(outputPath), { recursive: true });

  // Write PNG file
  await fs.writeFile(outputPath, pngBuffer);
}

// Generate OG image using Satori
async function generateOgImage(metadata, outputPath) {
  try {
    const fonts = await getSatoriFonts();
    const template = await generateSatoriTemplate(metadata);

    await writeOgImage(template, fonts, outputPath);

    return true;
  } catch (error) {
    console.error(
      `❌ Failed to generate OG image for "${metadata.title || 'untitled'}" (${metadata.routePath}):`,
      error.message,
    );
    return false;
  }
}

// Generate a special-page OG image using its custom template
async function generateSpecialPageOgImage(specialPage, outputPath) {
  try {
    const fonts = await getSatoriFonts();
    const template = await specialPage.templateFactory();

    await writeOgImage(template, fonts, outputPath);

    return true;
  } catch (error) {
    console.error(`❌ Failed to generate ${specialPage.label} OG image:`, error.message);
    return false;
  }
}

// Extract breadcrumbs from the doc path and sidebar structure
function extractBreadcrumbs(docPath) {
  const breadcrumbs = [];
  const pathParts = docPath.split('/').filter((part) => part && part !== 'docs');

  // Try to build breadcrumbs from the path
  for (let i = 0; i < pathParts.length - 1; i++) {
    const part = pathParts[i];
    // Convert kebab-case to Title Case
    const breadcrumb = part
      .split('-')
      .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
      .join(' ');
    breadcrumbs.push(breadcrumb);
  }

  return breadcrumbs;
}

// Try to read the actual markdown file and extract metadata
async function extractMetadataFromMarkdown(routePath) {
  try {
    const doc = routePath.replace('/docs/', '').replace(/\/$/, '');
    const blog = routePath.replace('/blog/', '').replace(/\/$/, '');
    const possiblePaths = [
      ['site/docs', doc],
      ['site/docs', `${doc}/index`],
      ['site/blog', blog],
      ['site/blog', blog.replace(/-$/, '')],
      // Also support running from the site directory.
      ['docs', doc],
      ['blog', blog],
    ].flatMap(([directory, stem]) => [
      path.join(process.cwd(), directory, `${stem}.md`),
      path.join(process.cwd(), directory, `${stem}.mdx`),
    ]);

    for (const filePath of possiblePaths) {
      try {
        const content = await fs.readFile(filePath, 'utf8');
        const { data, content: markdownContent } = matter(content);

        // Extract metadata used by the image template
        const metadata = {
          title: data.title || null,
          image: data.image || null,
          ogTitle: data.og_title || data.ogTitle || null,
        };

        // If no frontmatter title, try to extract H1 from markdown
        if (!metadata.title) {
          const h1Match = markdownContent.match(/^#\s+(.+)$/m);
          if (h1Match) {
            metadata.title = h1Match[1].trim();
          }
        }

        return metadata;
      } catch (_e) {
        // File doesn't exist, try next
      }
    }
  } catch (_error) {
    // Couldn't read file
  }

  return { title: null };
}

// Standalone test runner - call this directly to test image generation
async function runStandaloneTest() {
  const testCases = [
    {
      title: 'Test OG Image Generation',
      breadcrumbs: ['Documentation', 'Testing'],
      routePath: '/docs/test/',
    },
    {
      title: 'Getting Started with Promptfoo',
      breadcrumbs: ['Guide'],
      routePath: '/guides/getting-started/',
    },
    {
      title: 'Red Team Testing for LLMs',
      breadcrumbs: ['Blog'],
      routePath: '/blog/red-team-testing/',
      image: '/img/blog/ai-red-teaming-hero.jpg',
    },
  ];

  const outputDir = path.join(process.cwd(), 'test-og-output');
  await fs.mkdir(outputDir, { recursive: true });

  console.log('🎨 Generating test OG images with Satori...\n');

  for (let i = 0; i < testCases.length; i++) {
    const testCase = testCases[i];
    const outputPath = path.join(outputDir, `test-${i + 1}.png`);

    console.log(`Generating: ${testCase.title}`);
    const success = await generateOgImage(testCase, outputPath);

    if (success) {
      console.log(`  ✅ Saved to: ${outputPath}\n`);
    } else {
      console.log(`  ❌ Failed\n`);
    }
  }

  console.log(`\n✨ Done! Check the output in: ${outputDir}`);
}

// Run standalone test if called directly
if (require.main === module) {
  runStandaloneTest().catch(console.error);
}

async function injectOgImageMetaTags(outDir, routePath, imageUrl, siteConfig) {
  const htmlPath = path.join(outDir, routePath.slice(1), 'index.html');
  try {
    if (
      await fs
        .stat(htmlPath)
        .then((stat) => stat.isFile())
        .catch(() => false)
    ) {
      let html = await fs.readFile(htmlPath, 'utf8');
      const newOgImageUrl = `${siteConfig.url}${imageUrl}`;
      const defaultThumbnailUrl = 'https://www.promptfoo.dev/img/thumbnail.png';

      // Replace all default thumbnails with the generated OG image.
      if (html.includes(defaultThumbnailUrl)) {
        html = html.replaceAll(defaultThumbnailUrl, newOgImageUrl);
        await fs.writeFile(htmlPath, html);
      }
    }
  } catch (error) {
    console.warn(`Could not inject meta tags for ${routePath}:`, error.message);
  }
}

module.exports = function () {
  return {
    name: 'docusaurus-plugin-og-image',

    async postBuild({ siteConfig, routesPaths, outDir }) {
      // Skip OG image generation if disabled via environment variable
      if (process.env.SKIP_OG_GENERATION === 'true') {
        console.log('⏭️  Skipping OG image generation (SKIP_OG_GENERATION=true)');
        return;
      }

      console.log('Generating OG images for documentation pages...');

      const generatedImages = new Map();
      let successCount = 0;
      let failureCount = 0;

      // Process all documentation routes with improved parallel processing
      // Satori is faster and has no system font bottleneck, so we can increase batch size
      const BATCH_SIZE = Number(process.env.OG_BATCH_SIZE) || 8; // Increased from 2 to 8
      const routesToProcess = routesPaths.filter(
        (routePath) => routePath.startsWith('/docs/') || routePath.startsWith('/blog/'),
      );

      const totalRoutes = routesToProcess.length;
      console.log(`📊 Processing ${totalRoutes} routes in batches of ${BATCH_SIZE}...`);

      for (let i = 0; i < routesToProcess.length; i += BATCH_SIZE) {
        const batch = routesToProcess.slice(i, i + BATCH_SIZE);
        const batchNum = Math.floor(i / BATCH_SIZE) + 1;
        const totalBatches = Math.ceil(totalRoutes / BATCH_SIZE);

        console.log(`⏳ Processing batch ${batchNum}/${totalBatches} (${batch.length} images)...`);

        await Promise.all(
          batch.map(async (routePath) => {
            try {
              const fullMetadata = await extractMetadataFromMarkdown(routePath);

              // Only log if there are image processing issues
              if (
                routePath.includes('/blog/') &&
                fullMetadata.image &&
                !fullMetadata.image.startsWith('http')
              ) {
                const imagePath = resolveImageFullPath(fullMetadata.image);
                try {
                  await fs.access(imagePath);
                } catch {
                  console.log(`⚠️  Missing image for ${routePath}: ${fullMetadata.image}`);
                }
              }

              // Final fallback for title to path parsing
              if (!fullMetadata.title) {
                const pathParts = routePath.split('/').filter(Boolean);
                const lastPart = pathParts[pathParts.length - 1];
                fullMetadata.title = lastPart
                  .split('-')
                  .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
                  .join(' ');
              }

              // Add route path and breadcrumbs to metadata
              fullMetadata.routePath = routePath;
              fullMetadata.breadcrumbs = extractBreadcrumbs(routePath);

              // Generate unique filename for this route
              const imageFileName =
                routePath
                  .replace(/^\//, '')
                  .replace(/\//g, '-')
                  .replace(/[^a-zA-Z0-9-]/g, '') + '-og.png';

              const imagePath = path.join(outDir, 'img', 'og', imageFileName);
              const imageUrl = `/img/og/${imageFileName}`;

              // Generate the OG image with full metadata
              const success = await generateOgImage(fullMetadata, imagePath);

              if (success) {
                generatedImages.set(routePath, imageUrl);
                successCount++;

                // Inject meta tags into the HTML for this route
                await injectOgImageMetaTags(outDir, routePath, imageUrl, siteConfig);
              } else {
                failureCount++;
              }
            } catch (error) {
              console.error(`Error processing route ${routePath}:`, error);
              failureCount++;
            }
          }),
        );
      }

      for (const specialPage of SPECIAL_PAGES) {
        console.log(`🎨 Generating ${specialPage.label} OG image...`);
        const imagePath = path.join(outDir, 'img', 'og', specialPage.filename);
        const success = await generateSpecialPageOgImage(specialPage, imagePath);

        if (success) {
          generatedImages.set(specialPage.route, `/img/og/${specialPage.filename}`);
          successCount++;
          console.log(`  ✅ ${specialPage.label} OG image generated`);
        } else {
          failureCount++;
        }
      }

      // Inject meta tags for special pages (pricing, about, contact, press, store, events, solutions)
      console.log('🔄 Injecting OG image meta tags for special pages...');
      for (const { route: routePath } of SPECIAL_PAGES) {
        const imageUrl = generatedImages.get(routePath);
        if (imageUrl) {
          await injectOgImageMetaTags(outDir, routePath, imageUrl, siteConfig);
        }
      }

      // Create a manifest file for the generated images
      const manifestPath = path.join(outDir, 'og-images-manifest.json');
      await fs.writeFile(
        manifestPath,
        JSON.stringify(Object.fromEntries(generatedImages), null, 2),
      );

      console.log(
        `✅ Generated ${successCount} OG images${failureCount > 0 ? ` (${failureCount} failed)` : ''}`,
      );
    },
  };
};
