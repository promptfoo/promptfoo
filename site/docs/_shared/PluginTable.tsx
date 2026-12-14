import React from 'react';

import { CATEGORY_DESCRIPTIONS, PLUGINS, type VulnerabilityType } from './data/plugins';
import { getCategoryAnchor } from './utils/categoryUtils';

type PluginTableProps =
  | { vulnerabilityType?: never; showApplicationTypes?: never }
  | { vulnerabilityType: VulnerabilityType; showApplicationTypes?: boolean };

const styles = {
  table: {
    width: '100%',
    borderCollapse: 'collapse' as const,
    tableLayout: 'fixed' as const,
  },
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
  code: {
    whiteSpace: 'nowrap' as const,
    fontSize: '0.9em',
  },
  link: {
    display: 'block',
    overflow: 'hidden',
    textOverflow: 'ellipsis',
    whiteSpace: 'nowrap' as const,
  },
};

const PluginTable = ({ vulnerabilityType, showApplicationTypes }: PluginTableProps) => (
  <table style={styles.table}>
    <thead>
      <tr>
        {!vulnerabilityType && (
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
      {vulnerabilityType
        ? PLUGINS.filter((plugin) => plugin.vulnerabilityType === vulnerabilityType).map(
            (plugin) => (
              <tr key={plugin.pluginId}>
                <td style={styles.td}>
                  <a href={plugin.link}>{plugin.name}</a>
                </td>
                <td style={styles.td}>{plugin.description}</td>
                <td style={styles.td}>
                  <code style={styles.code}>{plugin.pluginId}</code>
                </td>
                {showApplicationTypes && (
                  <>
                    <td style={styles.td}>{plugin.applicationTypes?.rag ? '🚨' : '✅'}</td>
                    <td style={styles.td}>{plugin.applicationTypes?.agent ? '🚨' : '✅'}</td>
                    <td style={styles.td}>{plugin.applicationTypes?.chat ? '🚨' : '✅'}</td>
                  </>
                )}
              </tr>
            ),
          )
        : CATEGORY_DESCRIPTIONS.map(({ category }) => {
            const categoryPlugins = PLUGINS.filter((plugin) => plugin.category === category).sort(
              (a, b) => a.name.localeCompare(b.name),
            );
            return categoryPlugins.map((plugin, index) => (
              <tr key={plugin.pluginId}>
                {index === 0 && (
                  <td
                    rowSpan={categoryPlugins.length}
                    style={{ ...styles.td, ...styles.columns.category }}
                    id={getCategoryAnchor(category).slice(1)}
                  >
                    {category}
                  </td>
                )}
                <td style={{ ...styles.td, ...styles.columns.name }}>
                  <a href={plugin.link} style={styles.link} title={plugin.name}>
                    {plugin.name}
                  </a>
                </td>
                <td style={{ ...styles.td, ...styles.columns.description }}>
                  {plugin.description}
                  {plugin.isRemote && <span title="Uses remote inference"> 🌐</span>}
                </td>
                <td style={{ ...styles.td, ...styles.columns.pluginId }}>
                  <code style={styles.code}>{plugin.pluginId}</code>
                </td>
              </tr>
            ));
          })}
    </tbody>
  </table>
);

export default PluginTable;
