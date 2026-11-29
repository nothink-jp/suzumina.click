import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
	checkBiomeSchema,
	checkDockerfile,
	checkDockerfilePnpm,
	checkPackageJsonPnpmCopies,
	checkWorkflow,
	readCanonicalBiomeVersion,
	readCanonicalPnpmVersion,
	readCanonicalVersion,
} from "../lint-node-version.mjs";

describe("readCanonicalVersion", () => {
	it("devEngines.runtime.version を返す", () => {
		assert.equal(
			readCanonicalVersion({ devEngines: { runtime: { version: "24.22.1" } } }),
			"24.22.1",
		);
	});

	it("無い・x.y.z でないときは throw する（fail-closed）", () => {
		assert.throws(() => readCanonicalVersion({}));
		assert.throws(() => readCanonicalVersion({ devEngines: { runtime: { version: "24" } } }));
		assert.throws(() => readCanonicalVersion({ devEngines: { runtime: { version: ">=24" } } }));
	});
});

describe("checkDockerfile", () => {
	it("FROM node:<正本>-alpine なら通す", () => {
		assert.deepEqual(
			checkDockerfile(
				"apps/web/Dockerfile",
				"FROM node:24.22.1-alpine AS base\nFROM base AS runner\n",
				"24.22.1",
			),
			[],
		);
	});

	it("Dependabot が Dockerfile だけ上げた状態を弾く", () => {
		assert.equal(
			checkDockerfile("apps/web/Dockerfile", "FROM node:24.23.0-alpine AS base\n", "24.22.1")
				.length,
			1,
		);
	});

	it("サフィックスなしのタグも比べる", () => {
		assert.deepEqual(checkDockerfile("apps/web/Dockerfile", "FROM node:24.22.1\n", "24.22.1"), []);
		assert.equal(checkDockerfile("apps/web/Dockerfile", "FROM node:24\n", "24.22.1").length, 1);
	});

	it("FROM の --platform などのフラグを挟んでも比べる", () => {
		assert.deepEqual(
			checkDockerfile(
				"apps/web/Dockerfile",
				"FROM --platform=linux/amd64 node:24.22.1-alpine AS base\n",
				"24.22.1",
			),
			[],
		);
		assert.equal(
			checkDockerfile(
				"apps/web/Dockerfile",
				"FROM --platform=linux/amd64 node:24.23.0-alpine AS base\n",
				"24.22.1",
			).length,
			1,
		);
	});

	it("FROM node: が無いのは不一致として扱う", () => {
		assert.equal(checkDockerfile("apps/web/Dockerfile", "FROM alpine:3\n", "24.22.1").length, 1);
	});
});

describe("readCanonicalPnpmVersion", () => {
	it("packageManager の pnpm@x.y.z を返す（+sha512 は捨てる）", () => {
		assert.equal(
			readCanonicalPnpmVersion({ packageManager: "pnpm@12.16.1+sha512.abc" }),
			"12.16.1",
		);
		assert.equal(readCanonicalPnpmVersion({ packageManager: "pnpm@12.16.1" }), "12.16.1");
	});

	it("無い・pnpm でない・x.y.z でないときは throw する（fail-closed）", () => {
		assert.throws(() => readCanonicalPnpmVersion({}));
		assert.throws(() => readCanonicalPnpmVersion({ packageManager: "yarn@4.0.0" }));
		assert.throws(() => readCanonicalPnpmVersion({ packageManager: "pnpm@12" }));
	});
});

describe("checkDockerfilePnpm", () => {
	const copy = (tag) => `COPY --from=ghcr.io/pnpm/pnpm:${tag} /opt/pnpm /opt/pnpm\n`;

	it("正本と同じ版のタグなら通す", () => {
		assert.deepEqual(
			checkDockerfilePnpm("apps/web/Dockerfile", copy("12.16.1-alpine"), "12.16.1"),
			[],
		);
	});

	it("Dependabot がタグだけ上げた状態を弾く", () => {
		assert.equal(
			checkDockerfilePnpm("apps/web/Dockerfile", copy("12.17.0-alpine"), "12.16.1").length,
			1,
		);
	});

	it("major だけのタグ（中身が動く）も弾く", () => {
		assert.equal(
			checkDockerfilePnpm("apps/web/Dockerfile", copy("12-alpine"), "12.16.1").length,
			1,
		);
	});

	it("公式イメージからのコピーが無いのは不一致として扱う（corepack に戻した等）", () => {
		assert.equal(
			checkDockerfilePnpm("apps/web/Dockerfile", "RUN corepack enable pnpm\n", "12.16.1").length,
			1,
		);
	});
});

describe("checkPackageJsonPnpmCopies", () => {
	const pkg = (engines, devVersion) => ({
		engines: engines === undefined ? undefined : { pnpm: engines },
		devEngines: { packageManager: { name: "pnpm", version: devVersion } },
	});

	it("両方の写しが正本と一致すれば通す", () => {
		assert.deepEqual(checkPackageJsonPnpmCopies(pkg("12.16.1", "12.16.1"), "12.16.1"), []);
	});

	it("packageManager だけ上げて engines.pnpm が古いままなのを弾く（buildpack が古い版になる）", () => {
		const errors = checkPackageJsonPnpmCopies(pkg("12.16.1", "12.17.0"), "12.17.0");
		assert.equal(errors.length, 1);
		assert.match(errors[0], /engines\.pnpm/);
	});

	it("devEngines.packageManager.version のずれも弾く", () => {
		const errors = checkPackageJsonPnpmCopies(pkg("12.17.0", "12.16.1"), "12.17.0");
		assert.equal(errors.length, 1);
		assert.match(errors[0], /devEngines\.packageManager\.version/);
	});

	it("範囲指定は完全一致ではないので弾く", () => {
		assert.equal(checkPackageJsonPnpmCopies(pkg("^12.16.1", "12.16.1"), "12.16.1").length, 1);
	});

	it("写しの欠落は不一致として扱う", () => {
		assert.equal(checkPackageJsonPnpmCopies(pkg(undefined, "12.16.1"), "12.16.1").length, 1);
		assert.equal(checkPackageJsonPnpmCopies({}, "12.16.1").length, 2);
	});
});

describe("readCanonicalBiomeVersion", () => {
	it("devDependencies の x.y.z を返す", () => {
		assert.equal(
			readCanonicalBiomeVersion({ devDependencies: { "@biomejs/biome": "2.6.8" } }),
			"2.6.8",
		);
	});

	it("範囲指定・欠落は throw する（fail-closed）", () => {
		assert.throws(() =>
			readCanonicalBiomeVersion({ devDependencies: { "@biomejs/biome": "^2.6.8" } }),
		);
		assert.throws(() => readCanonicalBiomeVersion({}));
	});
});

describe("checkBiomeSchema", () => {
	const biome = (ver) =>
		`{\n\t"$schema": "https://biomejs.dev/schemas/${ver}/schema.json",\n\t"vcs": {}\n}\n`;

	it("正本と同じ版なら通す", () => {
		assert.deepEqual(checkBiomeSchema("biome.json", biome("2.6.8"), "2.6.8"), []);
	});

	it("Dependabot が package.json だけ上げた状態を弾く", () => {
		assert.equal(checkBiomeSchema("biome.json", biome("2.6.4"), "2.6.8").length, 1);
	});

	it("$schema が無いのは不一致として扱う", () => {
		assert.equal(checkBiomeSchema("biome.json", '{ "extends": "//" }', "2.6.8").length, 1);
	});
});

describe("checkWorkflow", () => {
	it("正本から導いた値は通す", () => {
		assert.deepEqual(
			checkWorkflow(
				"x.yml",
				'            --runtime "$NODE_RUNTIME" \\\n          node-version-file: package.json\n',
			),
			[],
		);
	});

	it("--runtime nodejsNN と node-version: NN を弾く", () => {
		assert.equal(checkWorkflow("x.yml", "            --runtime nodejs24 \\\n").length, 1);
		assert.equal(checkWorkflow("x.yml", "          node-version: 24\n").length, 1);
		assert.equal(checkWorkflow("x.yml", "          node-version: '24.22.1'\n").length, 1);
	});

	it("メッセージに渡したパスと行番号を出す", () => {
		const [msg] = checkWorkflow(
			".github/actions/setup-pnpm/action.yml",
			"a: 1\n    node-version: 24\n",
		);
		assert.match(msg, /^\.github\/actions\/setup-pnpm\/action\.yml:2: /);
	});

	it("コメント行は見ない", () => {
		assert.deepEqual(checkWorkflow("x.yml", "          # 以前は --runtime nodejs22 だった\n"), []);
	});

	it("行末コメントの中の版は見ない（引用符の中の # はコメント扱いしない）", () => {
		assert.deepEqual(
			checkWorkflow(
				"x.yml",
				"          node-version-file: package.json # 以前は node-version: 24\n",
			),
			[],
		);
		assert.equal(checkWorkflow("x.yml", "          node-version: 24 # 固定\n").length, 1);
		assert.equal(checkWorkflow("x.yml", '          run: echo "#" && node-version: 24\n').length, 1);
	});

	it("空白の直後でない # はコメントとして扱わない（${#ARGS} の後ろの版も見る）", () => {
		assert.equal(
			checkWorkflow(
				"x.yml",
				"          run: test ${#ARGS} -gt 0 && gcloud functions deploy x --runtime nodejs22\n",
			).length,
			1,
		);
	});
});
