import type { NextConfig } from 'next'

const nextConfig: NextConfig = {
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: 'images.unsplash.com',
      },
    ],
  },
  // Ensure Prisma works correctly in Next.js serverless environment
  serverExternalPackages: ['@prisma/client', 'prisma'],
}

export default nextConfig
