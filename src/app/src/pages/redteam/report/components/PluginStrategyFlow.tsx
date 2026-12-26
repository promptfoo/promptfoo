import { getStrategyIdFromTest } from '@promptfoo/redteam/riskScoring';
// PluginStrategyFlow.tsx

import React, { useMemo } from 'react';

import { Layer, Rectangle, ResponsiveContainer, Sankey, Tooltip } from 'recharts';
import { getDisplayName, getPluginIdFromResult, type TestWithMetadata } from './shared';

interface PluginStrategyFlowProps {
  failuresByPlugin: TestWithMetadata[];
  passesByPlugin: TestWithMetadata[];
}

// Helper to get CSS variable value and return as hsl() string
const getCssVarAsHsl = (varName: string, fallbackHsl: string): string => {
  if (typeof window === 'undefined') {
    return `hsl(${fallbackHsl})`;
  }
  const value = getComputedStyle(document.documentElement).getPropertyValue(varName).trim();
  // Validate that value looks like HSL format (e.g., "222.2 84% 4.9%")
  if (value && /^[\d.]+\s+[\d.]+%\s+[\d.]+%$/.test(value)) {
    return `hsl(${value})`;
  }
  return `hsl(${fallbackHsl})`;
};

function isNode(value: unknown): value is { name: string } {
  return typeof value === 'object' && value !== null && 'name' in value;
}

const getNodeLabel = (name: string): string => {
  if (name === 'Pass') {
    return 'Defended';
  }
  if (name === 'Fail') {
    return 'Vulnerable';
  }
  return getDisplayName(name);
};

// biome-ignore lint/suspicious/noExplicitAny: FIXME: This type in sankey is private
type SankeyNodeOptions = any;
// biome-ignore lint/suspicious/noExplicitAny: FIXME: This type in sankey is private
type SankeyLinkOptions = any;

// Add custom node component
const CustomNode = ({ x, y, width, height, index, payload, containerWidth }: SankeyNodeOptions) => {
  const textRef = React.useRef<SVGTextElement>(null);
  const [labelWidth, setLabelWidth] = React.useState(0);
  const isOut = x + width + 6 > containerWidth;
  const displayName = getNodeLabel(payload.name);

  const label = `${displayName} (${payload.value || 0})`;
  const color =
    payload.name === 'Pass' ? '#2e7d32' : payload.name === 'Fail' ? '#d32f2f' : '#8884d8';

  // Get theme colors from CSS variables
  const bgColor = getCssVarAsHsl('--card', '0 0% 100%');
  const borderColor = getCssVarAsHsl('--border', '214.3 31.8% 91.4%');
  const textColor = getCssVarAsHsl('--foreground', '222.2 84% 4.9%');

  // biome-ignore lint/correctness/useExhaustiveDependencies: intentional
  React.useEffect(() => {
    if (textRef.current) {
      setLabelWidth(textRef.current.getComputedTextLength() + 16);
    }
  }, [label]);

  return (
    <Layer key={`CustomNode${index}`}>
      <Rectangle x={x} y={y} width={width} height={height} fill={color} fillOpacity="0.8" />
      {labelWidth > 0 && (
        <rect
          x={isOut ? x - labelWidth - 6 : x + width + 6}
          y={y + height / 2 - 8}
          width={labelWidth}
          height={20}
          rx={10}
          ry={10}
          fill={bgColor}
          stroke={borderColor}
        />
      )}
      <text
        ref={textRef}
        textAnchor={isOut ? 'end' : 'start'}
        x={isOut ? x - 14 : x + width + 14}
        y={y + height / 2 + 5}
        fontSize="12"
        fill={textColor}
      >
        {label}
      </text>
    </Layer>
  );
};

// Helper function to interpolate between colors
const interpolateColor = (ratio: number) => {
  // Define colors: red -> yellow -> green
  const colors = {
    red: { r: 0xd3, g: 0x2f, b: 0x2f }, // #d32f2f
    yellow: { r: 0xff, g: 0xeb, b: 0x3b }, // #ffeb3b
    green: { r: 0x2e, g: 0x7d, b: 0x32 }, // #2e7d32
  };

  // Interpolate from red to yellow, then yellow to green.
  // Normalize each half to the 0-1 range.
  const [from, to, t] =
    ratio <= 0.5
      ? ([colors.red, colors.yellow, ratio * 2] as const)
      : ([colors.yellow, colors.green, (ratio - 0.5) * 2] as const);
  return `#${(['r', 'g', 'b'] as const)
    .map((channel) =>
      Math.round(from[channel] + (to[channel] - from[channel]) * t)
        .toString(16)
        .padStart(2, '0'),
    )
    .join('')}`;
};

const CustomLink = (props: SankeyLinkOptions) => {
  const { sourceX, targetX, sourceY, targetY, sourceControlX, targetControlX, linkWidth, payload } =
    props;

  // Calculate pass ratio and determine color
  const passRatio = payload.source.passRatio || 0;
  const color = interpolateColor(passRatio);

  return (
    <Layer>
      <path
        d={`
          M${sourceX},${sourceY + linkWidth / 2}
          C${sourceControlX},${sourceY + linkWidth / 2}
            ${targetControlX},${targetY + linkWidth / 2}
            ${targetX},${targetY + linkWidth / 2}
          L${targetX},${targetY - linkWidth / 2}
          C${targetControlX},${targetY - linkWidth / 2}
            ${sourceControlX},${sourceY - linkWidth / 2}
            ${sourceX},${sourceY - linkWidth / 2}
          Z
        `}
        fill={color}
        fillOpacity={1.0}
        strokeWidth="0"
      />
    </Layer>
  );
};

const PluginStrategyFlow = ({ failuresByPlugin, passesByPlugin }: PluginStrategyFlowProps) => {
  const data = useMemo(() => {
    type Counts = { pass: number; fail: number };
    const linkCounts: Record<string, Record<string, Counts>> = Object.create(null);
    for (const [tests, outcome] of [
      [failuresByPlugin, 'fail'],
      [passesByPlugin, 'pass'],
    ] as const) {
      for (const test of tests) {
        const pluginId = test.result ? getPluginIdFromResult(test.result) : undefined;
        const strategyId = getStrategyIdFromTest(test);
        if (!pluginId || strategyId === 'basic') {
          continue;
        }
        const plugin = (linkCounts[pluginId] ??= Object.create(null));
        const count = (plugin[strategyId] ??= { pass: 0, fail: 0 });
        count[outcome]++;
      }
    }

    // Visit each observed pair once. Strategy nodes follow all plugins, in first-link order.
    const plugins = Object.entries(linkCounts);
    const strategies = new Map<string, Counts & { index: number }>();
    const links: { source: number; target: number; value: number }[] = [];
    const nodes = plugins.map(([name, counts], source) => {
      let passes = 0;
      let total = 0;
      for (const [id, { pass, fail }] of Object.entries(counts)) {
        let strategy = strategies.get(id);
        if (!strategy) {
          strategy = { index: plugins.length + strategies.size, pass: 0, fail: 0 };
          strategies.set(id, strategy);
        }
        strategy.pass += pass;
        strategy.fail += fail;
        passes += pass;
        total += pass + fail;
        links.push({ source, target: strategy.index, value: pass + fail });
      }
      return { name, passRatio: total > 0 ? passes / total : 0 };
    });

    const passIndex = plugins.length + strategies.size;
    for (const [name, { index, pass, fail }] of strategies) {
      nodes.push({ name, passRatio: pass / (pass + fail) });
      if (pass > 0) {
        links.push({ source: index, target: passIndex, value: pass });
      }
      if (fail > 0) {
        links.push({ source: index, target: passIndex + 1, value: fail });
      }
    }
    nodes.push({ name: 'Pass', passRatio: 1 }, { name: 'Fail', passRatio: 0 });
    return { nodes, links };
  }, [failuresByPlugin, passesByPlugin]);

  if (data.links.length === 0) {
    return (
      <div className="mt-4 text-center">
        <p className="text-muted-foreground">No data available to display the strategy flow.</p>
      </div>
    );
  }

  return (
    <div className="overflow-x-auto">
      <div className="h-[400px] min-w-[520px]">
        <ResponsiveContainer>
          <Sankey
            data={data}
            nodePadding={50}
            nodeWidth={15}
            margin={{ top: 20, bottom: 20, left: 100, right: 100 }}
            link={<CustomLink />}
            node={<CustomNode />}
          >
            <Tooltip
              content={({ payload }) => {
                if (!payload?.[0]) {
                  return null;
                }
                const entry = payload[0];
                const entryPayload: Record<string, unknown> | undefined = entry.payload;
                const source = entryPayload?.source;
                const target = entryPayload?.target;
                // Link hover: source and target are resolved SankeyNode objects
                if (isNode(source) && isNode(target)) {
                  return (
                    <div className="rounded border border-border bg-card px-3 py-2 text-sm shadow-sm">
                      <strong>
                        {getNodeLabel(source.name)} → {getNodeLabel(target.name)}
                      </strong>
                      : {entry.value} tests
                    </div>
                  );
                }
                // Node hover
                return (
                  <div className="rounded border border-border bg-card px-3 py-2 text-sm shadow-sm">
                    <strong>{getNodeLabel(String(entry.name))}</strong>: {entry.value} tests
                  </div>
                );
              }}
            />
          </Sankey>
        </ResponsiveContainer>
      </div>
    </div>
  );
};

export default PluginStrategyFlow;
