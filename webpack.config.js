const webpack = require("@nativescript/webpack");
const { resolve } = require("path");

module.exports = (env) => {
	webpack.init(env);

	// TweetNaCl probes Node crypto when a NativeScript worker has no browser self.
	webpack.chainWebpack((config) => {
		config.resolve.alias.set("@noble/hashes/crypto$", resolve(__dirname, "node_modules/@noble/hashes/esm/crypto.js"));
		config.resolve.set("fallback", { ...config.resolve.get("fallback"), crypto: false });
	});

	if (env.ios) {
		// iOS explicitly registers its shared onboarding XML pages in
		// onboarding-register.ios.ts. Skip Android's remaining pages and
		// their Android-only service/worker dependencies.
		webpack.chainWebpack((config) => {
			const entry = config.entry('bundle');
			entry.values().forEach((value) => {
				if (value.includes('virtual-entry-typescript')) entry.delete(value);
			});
		});
	}

	// Learn how to customize:
	// https://docs.nativescript.org/webpack

	// Bundle the top-level project docs so the Settings app's About section
	// can display them (see app/ui/dashboard/settings-menus.ts).
	for (const doc of ["README.md", "LICENSE", "PRIVACY", "ACKNOWLEDGEMENTS.md"]) {
		webpack.Utils.addCopyRule({
			from: resolve(__dirname, doc),
			to: "about/",
		});
	}

	return webpack.resolveConfig();
};
