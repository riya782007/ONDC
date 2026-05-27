/** @type {import('next').NextConfig} */
const nextConfig = {
  reactStrictMode: true,
  poweredByHeader: false,
  // ONDC callback bodies must be available raw for signature verification.
  // Route handlers receive raw body via request.text(); no body parser config needed.
  experimental: {
    serverActions: { bodySizeLimit: "2mb" }
  },
  logging: {
    fetches: { fullUrl: false }
  }
};

export default nextConfig;
