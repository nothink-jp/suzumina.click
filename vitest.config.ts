/// <reference types="vitest" />
import { defineConfig } from "vitest/config";

// Root Vitest configuration with workspace projects
export default defineConfig({
	test: {
		// Workspace projects configuration
		projects: [
			"apps/functions/vitest.config.mts",
			"apps/web/vitest.config.mts",
			"packages/shared-types/vitest.config.mts",
			"packages/ui/vitest.config.mts",
		],
	},
});
