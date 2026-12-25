/** @type {import('next').NextConfig} */
const nextConfig = {
  async rewrites() {
    return {
      // Old desktop agents poll this URL with ?agentId=. Send them to the static
      // 404 page, so that they cannot use up Vercel function invocations.
      beforeFiles: [
        {
          source: "/api/desktop-fax/jobs",
          has: [{ type: "query", key: "agentId" }],
          destination: "/desktop-agent-must-be-reinstalled",
        },
      ],
    };
  },
};

export default nextConfig;
