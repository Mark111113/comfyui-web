import { defineConfig, loadEnv } from 'vite';
import react from '@vitejs/plugin-react';
import { authPlugin } from './auth-plugin';

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), '');

  const port = Number(env.VITE_PORT || 30001);
  const comfyApiBase = env.VITE_COMFYUI_API_BASE || 'http://127.0.0.1:8188';
  const fileServerBase = env.VITE_FILE_SERVER_BASE || `http://127.0.0.1:${env.FILE_SERVER_PORT || 30002}`;
  const allowedHosts = (env.VITE_ALLOWED_HOSTS || 'localhost,127.0.0.1')
    .split(',')
    .map((v) => v.trim())
    .filter(Boolean);

  process.env.USERS_FILE = env.USERS_FILE || process.env.USERS_FILE || 'users.private.json';

  return {
    plugins: [react(), authPlugin()],
    server: {
      port,
      host: true,
      allowedHosts,
      proxy: {
        '/api': {
          target: comfyApiBase,
          changeOrigin: true,
          rewrite: (requestPath) => requestPath.replace(/^\/api/, '')
        },
        '/server-files': {
          target: fileServerBase,
          changeOrigin: true
        }
      }
    }
  };
});
