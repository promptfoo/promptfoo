const fs = require('node:fs');
const path = require('node:path');

module.exports = () => {
  const png = fs.readFileSync(path.join(__dirname, 'assets', 'synthetic-red.png'));
  return JSON.stringify([
    {
      role: 'user',
      content: [
        { type: 'input_text', text: 'Name the color in this synthetic image.' },
        { type: 'input_image', image_url: `data:image/png;base64,${png.toString('base64')}` },
      ],
    },
  ]);
};
