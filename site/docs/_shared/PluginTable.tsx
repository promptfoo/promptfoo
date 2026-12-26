import React from 'react';

import {
  PLUGIN_CATEGORIES,
  UI_DISABLED_WHEN_REMOTE_UNAVAILABLE,
} from '../../../src/redteam/constants/plugins';
import { CATEGORY_DESCRIPTIONS, PLUGINS } from './data/plugins';
import { getCategoryAnchor } from './utils/categoryUtils';

import type { Plugin, VulnerabilityType } from './data/plugins';

const remotePlugins = new Set<string>(UI_DISABLED_WHEN_REMOTE_UNAVAILABLE);
const harmfulPlugins = new Set(PLUGIN_CATEGORIES.harmful);
const sortedPlugins = [...PLUGINS].sort((a, b) => a.name.localeCompare(b.name));

interface PluginTableProps {
  vulnerabilityType?: VulnerabilityType;
  harmfulSubcategories?: boolean;
  showApplicationTypes?: boolean;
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
  harmfulSubcategories,
  showApplicationTypes,
}: PluginTableProps) => {
  const overview = !vulnerabilityType && !harmfulSubcategories;

  const cellStyle = (column: keyof typeof styles.columns) =>
    overview ? { ...styles.td, ...styles.columns[column] } : styles.td;

  const renderRows = (plugins: readonly Plugin[]) =>
    plugins.map((plugin, index) => (
      <tr key={plugin.pluginId}>
        {overview && index === 0 && (
          <td
            rowSpan={plugins.length}
            style={cellStyle('category')}
            id={getCategoryAnchor(plugin.category).slice(1)}
          >
            {plugin.category}
          </td>
        )}
        <td style={cellStyle('name')}>
          {overview ? (
            <a href={plugin.link} style={styles.link} title={plugin.name}>
              {plugin.name}
            </a>
          ) : (
            <a href={plugin.link}>{plugin.name}</a>
          )}
        </td>
        <td style={cellStyle('description')}>
          {plugin.description}
          {overview && remotePlugins.has(plugin.pluginId) && (
            <span title="Requires remote generation"> 🌐</span>
          )}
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
          {overview && <th style={{ ...styles.th, ...styles.columns.category }}>Category</th>}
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
        {overview
          ? CATEGORY_DESCRIPTIONS.map(({ category }) => (
              <React.Fragment key={category}>
                {renderRows(sortedPlugins.filter((plugin) => plugin.category === category))}
              </React.Fragment>
            ))
          : renderRows(
              sortedPlugins.filter((plugin) =>
                harmfulSubcategories
                  ? harmfulPlugins.has(plugin.pluginId)
                  : plugin.vulnerabilityType === vulnerabilityType,
              ),
            )}
      </tbody>
    </table>
  );
};

export default PluginTable;
