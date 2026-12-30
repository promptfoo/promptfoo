import React from 'react';

import { PLUGIN_CATEGORIES, PLUGINS } from './data/plugins';
import { getCategoryAnchor } from './utils/categoryUtils';

import type { Plugin } from './data/plugins';

interface PluginTableProps {
  vulnerabilityType?: string;
  shouldRenderCategory?: boolean;
  shouldGroupByCategory?: boolean;
  showApplicationTypes?: boolean;
  showRemoteStatus?: boolean;
}

const styles = {
  table: { width: '100%', borderCollapse: 'collapse' as const, tableLayout: 'fixed' as const },
  th: {
    padding: '12px 8px',
    textAlign: 'left' as const,
    whiteSpace: 'nowrap' as const,
    borderBottom: '2px solid var(--ifm-table-border-color)',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  td: {
    padding: '8px',
    borderBottom: '1px solid var(--ifm-table-border-color)',
    verticalAlign: 'top' as const,
    overflow: 'hidden',
    textOverflow: 'ellipsis',
  },
  // Column-specific widths
  columns: {
    category: { width: '15%', fontWeight: 'bold' },
    name: { width: '20%', fontWeight: 'bold' },
    description: { width: '40%', whiteSpace: 'normal' as const },
    pluginId: { width: '15%' },
    indicator: { width: '5%', textAlign: 'center' as const },
  },
  code: { whiteSpace: 'nowrap' as const, fontSize: '0.9em' },
  link: {
    display: 'block',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap' as const,
  },
};

const PluginTable = ({
  vulnerabilityType,
  shouldRenderCategory = true,
  shouldGroupByCategory = false,
  showApplicationTypes = false,
  showRemoteStatus = false,
}: PluginTableProps) => {
  const filteredPlugins = vulnerabilityType
    ? PLUGINS.filter((plugin) => plugin.vulnerabilityType === vulnerabilityType)
    : PLUGINS;

  const cellStyle = (column: keyof typeof styles.columns) =>
    shouldGroupByCategory ? { ...styles.td, ...styles.columns[column] } : styles.td;

  const renderRows = (plugins: readonly Plugin[]) =>
    plugins.map((plugin, index) => (
      <tr key={plugin.pluginId}>
        {shouldGroupByCategory && shouldRenderCategory && index === 0 && (
          <td
            rowSpan={plugins.length}
            style={cellStyle('category')}
            id={getCategoryAnchor(plugin.category).slice(1)}
          >
            {plugin.category}
          </td>
        )}
        <td style={cellStyle('name')}>
          {shouldGroupByCategory ? (
            <a href={plugin.link} style={styles.link} title={plugin.name}>
              {plugin.name}
            </a>
          ) : (
            <a href={plugin.link}>{plugin.name}</a>
          )}
        </td>
        <td style={cellStyle('description')}>
          {plugin.description}
          {showRemoteStatus && plugin.isRemote && <span title="Uses remote inference"> 🌐</span>}
        </td>
        <td style={cellStyle('pluginId')}>
          <code style={styles.code}>{plugin.pluginId}</code>
        </td>
        {showApplicationTypes && (
          <>
            <td style={cellStyle('indicator')}>{plugin.applicationTypes?.rag ? '🚨' : '✅'}</td>
            <td style={cellStyle('indicator')}>{plugin.applicationTypes?.agent ? '🚨' : '✅'}</td>
            <td style={cellStyle('indicator')}>{plugin.applicationTypes?.chat ? '🚨' : '✅'}</td>
          </>
        )}
      </tr>
    ));

  return (
    <table style={styles.table}>
      <thead>
        <tr>
          {shouldRenderCategory && shouldGroupByCategory && (
            <th style={{ ...styles.th, ...styles.columns.category }}>Category</th>
          )}
          <th style={{ ...styles.th, ...styles.columns.name }}>Plugin Name</th>
          <th style={{ ...styles.th, ...styles.columns.description }}>Description</th>
          <th style={{ ...styles.th, ...styles.columns.pluginId }}>Plugin ID</th>
          {showApplicationTypes && (
            <>
              <th style={{ ...styles.th, ...styles.columns.indicator }}>RAG</th>
              <th style={{ ...styles.th, ...styles.columns.indicator }}>Agent</th>
              <th style={{ ...styles.th, ...styles.columns.indicator }}>Chatbot</th>
            </>
          )}
        </tr>
      </thead>
      <tbody>
        {shouldGroupByCategory
          ? PLUGIN_CATEGORIES.map((category) => {
              const plugins = filteredPlugins
                .filter((plugin) => plugin.category === category)
                .sort((a, b) => a.name.localeCompare(b.name));
              return <React.Fragment key={category}>{renderRows(plugins)}</React.Fragment>;
            })
          : renderRows(filteredPlugins)}
      </tbody>
    </table>
  );
};

export default PluginTable;
