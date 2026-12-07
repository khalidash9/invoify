const withNextIntl = require("next-intl/plugin")("./i18n/request.ts");

/** @type {import('next').NextConfig} */
const nextConfig = {
    serverExternalPackages: ["@sparticuz/chromium", "puppeteer-core"],
    // The PDF route reads the default official stamp from disk (see
    // services/invoice/server/defaultStamp.ts). public/ is not bundled into
    // serverless functions on its own, so the file is traced in explicitly.
    // The two routes that settle an order make the same PDF for the notice to
    // Make (lib/payments/invoicePdf.ts), so they need the same files.
    outputFileTracingIncludes: {
        "/api/invoice/generate": ["./public/stamp.png", "./public/logo.png"],
        "/api/payments/confirm": ["./public/stamp.png", "./public/logo.png"],
        "/api/webhooks/rajhi": ["./public/stamp.png", "./public/logo.png"],
    },
    webpack: (config) => {
        config.module.rules.push({
            test: /\.map$/,
            use: "ignore-loader",
        });
        return config;
    },
};

// Bundle analyzer
const withBundleAnalyzer = require("@next/bundle-analyzer")({
    enabled: process.env.ANALYZE === "true",
});

module.exports = withBundleAnalyzer(withNextIntl(nextConfig));
