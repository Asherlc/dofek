import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { StorybookConfig } from "@storybook/react-native-web-vite";

const currentDir = dirname(fileURLToPath(import.meta.url));

const config: StorybookConfig = {
  core: { allowedHosts: [".trycloudflare.com"] },
  addons: ["storybook-addon-canvas-comments"],
  stories: ["../components/**/*.stories.@(ts|tsx)", "../app-stories/**/*.stories.@(ts|tsx)"],
  staticDirs: ["../../web/src/public"],
  framework: "@storybook/react-native-web-vite",
  docs: {
    autodocs: "tag",
  },
  viteFinal: (viteConfig) => {
    // Preview bundled provider assets before they exist on the production server.
    viteConfig.define = {
      ...viteConfig.define,
      "process.env.EXPO_PUBLIC_SERVER_URL": JSON.stringify("/"),
    };
    viteConfig.resolve ??= {};
    viteConfig.plugins ??= [];
    const existingAliases = Array.isArray(viteConfig.resolve.alias)
      ? viteConfig.resolve.alias
      : Object.entries(viteConfig.resolve.alias ?? {}).map(([find, replacement]) => ({
          find,
          replacement,
        }));
    viteConfig.resolve.alias = [
      ...existingAliases,
      {
        find: "@react-native-community/datetimepicker",
        replacement: resolve(currentDir, "./mocks/react-native-community-datetimepicker.tsx"),
      },
      {
        find: "expo-modules-core",
        replacement: resolve(currentDir, "./mocks/expo-modules-core.ts"),
      },
      {
        find: /^expo-router$/,
        replacement: resolve(currentDir, "./mocks/expo-router.ts"),
      },
      {
        find: "expo-updates",
        replacement: resolve(currentDir, "./mocks/expo-updates.ts"),
      },
      {
        find: "@maplibre/maplibre-react-native",
        replacement: resolve(currentDir, "./mocks/maplibre-react-native.tsx"),
      },
      {
        find: "react-native-reanimated",
        replacement: resolve(currentDir, "./mocks/react-native-reanimated.tsx"),
      },
      {
        find: /^(?:\.\.\/)+lib\/(auth-context|account-erasure-storage|mobile-account-purge)(?:\.tsx?)?$/,
        replacement: resolve(currentDir, "./mocks/$1"),
      },
      {
        find: resolve(currentDir, "../lib/auth-context"),
        replacement: resolve(currentDir, "./mocks/auth-context"),
      },
      {
        find: resolve(currentDir, "../lib/auth-context.tsx"),
        replacement: resolve(currentDir, "./mocks/auth-context"),
      },
      {
        find: resolve(currentDir, "../lib/account-erasure-storage"),
        replacement: resolve(currentDir, "./mocks/account-erasure-storage"),
      },
      {
        find: resolve(currentDir, "../lib/mobile-account-purge"),
        replacement: resolve(currentDir, "./mocks/mobile-account-purge"),
      },
      {
        find: "../lib/health-kit-manual-checkpoint",
        replacement: resolve(currentDir, "./mocks/mobile-account-purge.ts"),
      },
    ];
    // Configure after the framework alias so asset consumers share the web registry.
    viteConfig.plugins.push({
      name: "storybook-asset-registry",
      enforce: "post",
      config: () => ({
        // React Native's global also needs to work in Vite's module workers.
        define: { global: "globalThis" },
        resolve: {
          alias: [
            {
              find: /^(react-native\/asset-registry|@react-native\/assets-registry\/registry)$/,
              replacement: fileURLToPath(
                import.meta.resolve("react-native-web/dist/modules/AssetRegistry/index.js"),
              ),
            },
          ],
        },
      }),
    });
    viteConfig.plugins.push({
      name: "storybook-health-kit-module-mock",
      enforce: "pre",
      resolveId(source, importer) {
        if (
          (source === "./src/HealthKitModule" || source === "./src/HealthKitModule.ts") &&
          importer?.endsWith("/modules/health-kit/index.ts")
        ) {
          return resolve(currentDir, "./mocks/HealthKitModule.ts");
        }
        return null;
      },
    });
    return viteConfig;
  },
};

export default config;
