import { liveView, viewConfig, type SessionConfig } from "../session/config";

type Resolve = (receiver: any, first?: any) => SessionConfig | undefined;
type Method = (this: any, ...args: any[]) => any;
interface Forwarder {
	version: 1;
	inherited: boolean;
	original: Method;
	dispatch: Method;
	owners: WeakMap<SessionConfig, Method>;
	count: number;
}

function createForwarder(proto: any, name: string, inherited: boolean, resolve: Resolve): Forwarder {
	// A subclass may inherit Container.render. Follow later parent wrappers too.
	const original = inherited ? function (this: any, ...args: any[]) {
		return Object.getPrototypeOf(proto)[name].apply(this, args);
	} : proto[name];
	const owners = new WeakMap<SessionConfig, Method>();
	function dispatch(this: any, ...args: any[]) {
		const config = resolve(this, args[0]);
		const handler = config && owners.get(config);
		return (handler && config && liveView(config) ? handler : original).apply(this, args);
	}
	return { version: 1, inherited, original, dispatch, owners, count: 0 };
}

export function bindViewMethod(proto: any, name: string, config: SessionConfig, wrap: (original: Method) => Method, resolve: Resolve = viewConfig) {
	const key = Symbol.for(`pi-claude-code-ui:view-method:${name}`);
	const descriptor = Object.getOwnPropertyDescriptor(proto, name);
	if (descriptor ? !descriptor.writable : !Object.isExtensible(proto)) return;
	if (typeof proto[name] !== "function") return;
	let state: Forwarder;
	if (Object.hasOwn(proto, key)) {
		state = proto[key];
		if (state?.version !== 1 || !(state.owners instanceof WeakMap) || typeof state.dispatch !== "function"
			|| typeof state.original !== "function" || !Number.isSafeInteger(state.count) || state.count < 0) return;
	} else {
		if (!Object.isExtensible(proto)) return;
		state = createForwarder(proto, name, !descriptor, resolve);
		Object.defineProperty(proto, key, { value: state, configurable: true });
	}
	// An unknown outer wrapper may already delegate to us. Never wrap it again.
	if (state.inherited ? !descriptor : proto[name] === state.original) {
		Object.defineProperty(proto, name, { ...descriptor, value: state.dispatch, writable: true, configurable: descriptor?.configurable ?? true });
	}
	const handler = wrap(state.original);
	if (!state.owners.has(config)) state.count++;
	state.owners.set(config, handler);
	return () => {
		if (state.owners.get(config) !== handler) return;
		state.owners.delete(config);
		if (--state.count !== 0) return;
		if (proto[name] === state.dispatch && Object.getOwnPropertyDescriptor(proto, name)?.writable) {
			if (state.inherited) Reflect.deleteProperty(proto, name);
			else proto[name] = state.original;
		}
		if ((state.inherited ? !Object.hasOwn(proto, name) : proto[name] === state.original) && proto[key] === state) {
			Reflect.deleteProperty(proto, key);
		}
	};
}

export type BindMethod = (name: string, wrap: Parameters<typeof bindViewMethod>[3], resolve?: Parameters<typeof bindViewMethod>[4]) => void;

type Wrap = Parameters<BindMethod>[1];
/**
 * `look` is for the rows this plugin draws whole. `base` is what its renderers rely on, for every row: another extension may
 * have put its own around them.
 */
export type BindToolMethod = (name: string, look: Wrap, base?: Wrap) => void;
