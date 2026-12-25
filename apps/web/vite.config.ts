import adapter from "@sveltejs/adapter-static";
import { sveltekit } from "@sveltejs/kit/vite";
import { defineConfig } from "vite";

// In development the hub runs separately; /api (including the WebSocket) is proxied to it.
export default defineConfig({
  plugins: [
    // SPA mode per https://svelte.dev/docs/kit/single-page-apps: static files, one fallback page, served by the hub.
    sveltekit({
      adapter: adapter({ fallback: "200.html" }),
      serviceWorker: { register: true },
      // The app does not use `updated`; without this Kit 3 asks for _app/version.json every hour.
      version: { pollInterval: 0 },
    }),
  ],
  // Never inline assets as data: URLs: the hub's CSP allows fonts and images from 'self' only.
  build: { assetsInlineLimit: 0 },
  server: { proxy: { "/api": { target: "http://127.0.0.1:8790", ws: true } } },
});
