'use strict';
const { spawnSync } = require('node:child_process');
const path = require('node:path');
test("Open WebUI delivery filter writes only into the named person's chat, once, and acknowledges", () => {
  const result = spawnSync(
    'python3',
    [path.join(__dirname, 'helpers/chat-delivery-filter-check.py')],
    { encoding: 'utf8' }
  );
  expect({ status: result.status, stderr: result.stderr }).toEqual({ status: 0, stderr: '' });
});
