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

const PluginTable = ({
  vulnerabilityType,
  harmfulSubcategories,
  showApplicationTypes,
}: PluginTableProps) => {
  const overview = !vulnerabilityType && !harmfulSubcategories;

  const renderRows = (plugins: readonly Plugin[]) =>
    plugins.map((plugin, index) => (
      <tr key={plugin.pluginId}>
        {overview && index === 0 && (
          <th
            scope="rowgroup"
            rowSpan={plugins.length}
            id={getCategoryAnchor(plugin.category).slice(1)}
          >
            {plugin.category}
          </th>
        )}
        <td>
          <a href={plugin.link}>{plugin.name}</a>
        </td>
        <td>
          {plugin.description}
          {overview && remotePlugins.has(plugin.pluginId) && (
            <span title="Requires remote generation"> 🌐</span>
          )}
        </td>
        <td>
          <code style={{ overflowWrap: 'anywhere' }}>{plugin.pluginId}</code>
        </td>
        {showApplicationTypes &&
          (['rag', 'agent', 'chat'] as const).map((app) => (
            <td key={app}>
              <span
                role="img"
                aria-label={
                  plugin.applicationTypes[app] ? 'Typically applies' : 'Typically does not apply'
                }
              >
                {plugin.applicationTypes[app] ? '🚨' : '✅'}
              </span>
            </td>
          ))}
      </tr>
    ));

  return (
    <table>
      <thead>
        <tr>
          {overview && <th scope="col">Category</th>}
          <th scope="col">Plugin Name</th>
          <th scope="col">Description</th>
          <th scope="col">Plugin ID</th>
          {showApplicationTypes && (
            <>
              <th scope="col">RAG</th>
              <th scope="col">Agent</th>
              <th scope="col">Chatbot</th>
            </>
          )}
        </tr>
      </thead>
      {overview ? (
        CATEGORY_DESCRIPTIONS.map(({ category }) => (
          <tbody key={category}>
            {renderRows(sortedPlugins.filter((plugin) => plugin.category === category))}
          </tbody>
        ))
      ) : (
        <tbody>
          {renderRows(
            sortedPlugins.filter((plugin) =>
              harmfulSubcategories
                ? harmfulPlugins.has(plugin.pluginId)
                : plugin.vulnerabilityType === vulnerabilityType,
            ),
          )}
        </tbody>
      )}
    </table>
  );
};

export default PluginTable;
