declare module "@alpinejs/csp" {
	type AlpineInstance = {
		data(name: string, callback: (...args: unknown[]) => Record<string, unknown>): void;
		start(): void;
	};
	const Alpine: AlpineInstance;
	export { Alpine };
	export default Alpine;
}
