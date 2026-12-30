import React from 'react';

import ScalarApiReference from '../../components/ScalarApiReference';

export default function ApiReference() {
  return (
    <ScalarApiReference
      description="Browse the Promptfoo Cloud and Enterprise HTTP API."
      heading="API Reference"
      specUrl="https://api.promptfoo.app/static/openapi.json"
    >
      <p>
        This page loads the Scalar API reference viewer from jsDelivr and retrieves the API schema
        from Promptfoo. Requests you run in the viewer are sent to the selected API server; enter
        credentials only for a server you trust.
      </p>
    </ScalarApiReference>
  );
}
