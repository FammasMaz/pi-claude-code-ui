import { ProcessTerminal, type Terminal } from "@earendil-works/pi-tui";

const key = Symbol.for("pi-claude-code-ui:terminal-forwarder");
const legacy = Symbol.for("pi-claude-style-tools:terminal-write-tag-scrub");

type Filter = (data: string) => string;
type Write = ProcessTerminal["write"];
interface Forwarder {
	version: 1;
	original: Write;
	write: Write;
	owners: WeakMap<Terminal, WeakRef<Filter>>;
	count: number;
}

// Keep the trampoline independent of the installing session and its module's filter.
function createForwarder(original: Write): Forwarder {
	const owners = new WeakMap<Terminal, WeakRef<Filter>>();
	function write(this: ProcessTerminal, data: string, ...rest: unknown[]) {
		const filter = owners.get(this)?.deref();
		if (filter && typeof data === "string") data = filter(data);
		return Reflect.apply(original, this, [data, ...rest]);
	}
	return { version: 1, original, write, owners, count: 0 };
}

export function bindTerminal(terminal: Terminal, filter: Filter): (() => void) | undefined {
	if (!(terminal instanceof ProcessTerminal)) return;
	const proto = ProcessTerminal.prototype as ProcessTerminal & { [key]?: Forwarder; [legacy]?: boolean };
	if (proto[legacy] || !Object.getOwnPropertyDescriptor(proto, "write")?.writable || typeof proto.write !== "function") return;
	let state = proto[key];
	if (!(key in proto)) {
		if (!Object.isExtensible(proto)) return;
		state = createForwarder(proto.write);
		Object.defineProperty(proto, key, { value: state, configurable: true });
	}
	if (state?.version !== 1 || !(state.owners instanceof WeakMap) || typeof state.write !== "function"
		|| typeof state.original !== "function" || !Number.isSafeInteger(state.count) || state.count < 0) return;
	// A third party may still call us through its outer wrapper. Never stack another layer over it.
	if (proto.write === state.original) proto.write = state.write;
	const owner = new WeakRef(filter);
	if (!state.owners.has(terminal)) state.count++;
	state.owners.set(terminal, owner);
	return () => {
		if (state.owners.get(terminal) !== owner) return;
		state.owners.delete(terminal);
		if (--state.count !== 0) return;
		if (proto.write === state.write && Object.getOwnPropertyDescriptor(proto, "write")?.writable) proto.write = state.original;
		if (proto.write === state.original && proto[key] === state) Reflect.deleteProperty(proto, key);
	};
}
