import { SpuntlyClient } from "../src/api";
import type { DailyPort } from "../src/daily";
import type { VaultPort } from "../src/sync";
import { createFakeSpuntly, FakeSpuntly } from "./fake-spuntly.mjs";

export class MemoryVault implements VaultPort, DailyPort {
	files = new Map<string, string>();
	writes = 0;

	constructor(
		initial: Record<string, string> = {},
		private readonly name = "My Vault",
	) {
		for (const [k, v] of Object.entries(initial)) this.files.set(k, v);
	}

	vaultName(): string {
		return this.name;
	}
	markdownFiles(): string[] {
		return [...this.files.keys()].filter((p) => p.endsWith(".md"));
	}
	read(path: string): Promise<string> {
		const v = this.files.get(path);
		if (v === undefined) return Promise.reject(new Error(`missing ${path}`));
		return Promise.resolve(v);
	}
	process(path: string, fn: (data: string) => string): Promise<void> {
		const v = this.files.get(path);
		if (v === undefined) return Promise.reject(new Error(`missing ${path}`));
		const next = fn(v);
		if (next !== v) this.writes++;
		this.files.set(path, next);
		return Promise.resolve();
	}
	exists(path: string): boolean {
		return this.files.has(path);
	}
	create(path: string, content: string): Promise<void> {
		if (this.files.has(path)) return Promise.reject(new Error("exists"));
		this.files.set(path, content);
		return Promise.resolve();
	}
	readTemplate(path: string): Promise<string | null> {
		return Promise.resolve(this.files.get(path) ?? this.files.get(`${path}.md`) ?? null);
	}
	rename(oldPath: string, newPath: string): void {
		const v = this.files.get(oldPath);
		if (v === undefined) throw new Error("missing");
		this.files.delete(oldPath);
		this.files.set(newPath, v);
	}
	get(path: string): string {
		return this.files.get(path) ?? "";
	}
}

export async function startFake(token = "tok"): Promise<{ fake: FakeSpuntly; client: SpuntlyClient }> {
	const fake = createFakeSpuntly({ token });
	const port = await fake.listen();
	const client = new SpuntlyClient(() => ({ port, token }));
	return { fake, client };
}

export function liveNotes(fake: FakeSpuntly) {
	return [...fake.state.notes.values()].filter((n) => !n.deleted);
}
