import type { NextConfig } from 'next';

// The browser calls /api/* on this server, which forwards to the backend (no CORS needed).
// Next.js reads this at build time.
const apiUrl = process.env.API_URL ?? 'http://localhost:3001';

const config: NextConfig = {
  async rewrites() {
    return [{ source: '/api/:path*', destination: `${apiUrl}/:path*` }];
  },
};

export default config;
