const path = require('path');
const fs = require('fs');
const dotenv = require('dotenv');

const envPath = path.join(__dirname, '.env');
if (fs.existsSync(envPath)) {
  dotenv.config({ path: envPath });
}

const projectRoot = process.env.COMFYUI_WEB_CWD || __dirname;
const webPort = process.env.VITE_PORT || 30001;
const fileServerPort = process.env.FILE_SERVER_PORT || 30002;

module.exports = {
  apps: [
    {
      name: 'comfyui-web',
      script: 'node_modules/.bin/vite',
      args: `--host 0.0.0.0 --port ${webPort}`,
      cwd: projectRoot,
      env: {
        NODE_ENV: 'development',
        VITE_PORT: String(webPort),
        VITE_COMFYUI_API_BASE: process.env.VITE_COMFYUI_API_BASE || 'http://127.0.0.1:8188',
        VITE_ALLOWED_HOSTS: process.env.VITE_ALLOWED_HOSTS || 'localhost,127.0.0.1',
        VITE_FILE_SERVER_BASE: process.env.VITE_FILE_SERVER_BASE || `http://127.0.0.1:${fileServerPort}`,
        USERS_FILE: process.env.USERS_FILE || 'users.private.json',
        FILE_SERVER_PORT: String(fileServerPort)
      }
    },
    {
      name: 'comfyui-file-server',
      script: path.join(projectRoot, 'file-server.cjs'),
      cwd: projectRoot,
      env: {
        NODE_ENV: 'production',
        FILE_SERVER_PORT: String(fileServerPort),
        WORKFLOWS_DIR: process.env.WORKFLOWS_DIR || '/mnt/comfyui/user/default/workflows'
      }
    }
  ]
};
