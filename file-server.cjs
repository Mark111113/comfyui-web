const express = require('express');
const cors = require('cors');
const fs = require('fs');
const path = require('path');

const app = express();
const PORT = Number(process.env.FILE_SERVER_PORT || 30002);
const WORKFLOWS_DIR = process.env.WORKFLOWS_DIR || '/mnt/comfyui/user/default/workflows';

app.use(cors());
app.use(express.json());

app.get('/server-files', (req, res) => {
  try {
    const files = fs.readdirSync(WORKFLOWS_DIR, { withFileTypes: true });
    const jsonFiles = files
      .filter((f) => f.name.endsWith('.json') && f.isFile())
      .map((f) => {
        const stat = fs.statSync(path.join(WORKFLOWS_DIR, f.name));
        return {
          name: f.name,
          size: stat.size,
          mtime: stat.mtimeMs,
        };
      });

    res.json(jsonFiles);
  } catch (error) {
    console.error('Error listing workflows:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/server-files/:filename', (req, res) => {
  try {
    const filename = req.params.filename;
    if (!filename.endsWith('.json')) {
      return res.status(400).json({ error: 'Invalid file type' });
    }

    const filePath = path.join(WORKFLOWS_DIR, filename);
    const resolvedPath = path.resolve(filePath);
    const resolvedBase = path.resolve(WORKFLOWS_DIR);
    if (!resolvedPath.startsWith(resolvedBase + path.sep) && resolvedPath !== resolvedBase) {
      return res.status(403).json({ error: 'Access denied' });
    }

    const content = fs.readFileSync(filePath, 'utf-8');
    res.json(JSON.parse(content));
  } catch (error) {
    console.error('Error reading workflow:', error);
    res.status(500).json({ error: error.message });
  }
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok', directory: WORKFLOWS_DIR, port: PORT });
});

app.listen(PORT, () => {
  console.log(`ComfyUI file server running on port ${PORT}`);
  console.log(`Serving workflows from: ${WORKFLOWS_DIR}`);
});
