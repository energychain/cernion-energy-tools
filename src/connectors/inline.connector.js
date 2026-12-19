/**
 * Inline Connector Plugin
 *
 * Serves the rows given in its configuration. For sandbox and acceptance tests of a datasource
 * (for example a mock CRM with synthetic tickets, RFP IR-002) without a connection to any system.
 * It has no write path: a write to it is refused as unsupported.
 */

module.exports = {
  type: 'inline',
  description: 'Serve the rows given in the configuration (sandbox, no external connection).',
  configSchema: {
    type: 'object',
    required: ['rows'],
    properties: {
      rows: { type: 'array' },
    },
  },

  async read(connectorConfig, options = {}) {
    const rows = Array.isArray(connectorConfig.rows) ? connectorConfig.rows : [];
    const limit = Number.isInteger(options.limit) ? options.limit : rows.length;
    return { rows: rows.slice(0, limit).map((row) => ({ ...row })) };
  },
};
