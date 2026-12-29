import { AssistantMessageComponent, CustomMessageComponent, UserMessageComponent } from "@earendil-works/pi-coding-agent";
import type { SessionConfig } from "../session/config";
import { bindViewMethod } from "./view-method";

type Render = UserMessageComponent["render"];
type MessageRenderer<T> = (this: T, original: Render, width: number, config: SessionConfig) => ReturnType<Render>;
export interface MessageRenderers {
	user: MessageRenderer<UserMessageComponent>;
	custom: MessageRenderer<CustomMessageComponent>;
	assistant: MessageRenderer<AssistantMessageComponent>;
	/** The message ends, or all it has drawn is out of date. */
	release: (this: AssistantMessageComponent) => void;
	mouse: (this: any, original: Function, event: any) => any;
}

export function bindMessages(config: SessionConfig, renderers: MessageRenderers) {
	function bind<T>(proto: T, name: string, decorate: MessageRenderer<T>) {
		// Versions up to 1.0.119 replace the method itself, and that stays until Pi is started anew.
		if ((proto as any)[Symbol.for(`pi-claude-style-tools:patched-${name}-message-render`)]) return;
		return bindViewMethod(proto, "render", config, original => function (this: T, width: number) {
			return decorate.call(this, original, width, config);
		});
	}
	const user = bind(UserMessageComponent.prototype, "user", renderers.user);
	const custom = bind(CustomMessageComponent.prototype, "custom", renderers.custom);
	const assistant = bind(AssistantMessageComponent.prototype, "assistant", renderers.assistant);
	const mouse = bindViewMethod(AssistantMessageComponent.prototype, "handleMouse", config, original => function (event) {
		return renderers.mouse.call(this, original, event);
	});
	const invalidate = bindViewMethod(AssistantMessageComponent.prototype, "invalidate", config, original => function () {
		renderers.release.call(this);
		return original.call(this);
	});
	// Not left to the next drawing: a message whose thinking is merged into another's is not drawn again.
	const update = bindViewMethod(AssistantMessageComponent.prototype, "updateContent", config, original => function (...args) {
		original.apply(this, args);
		if (!this.isStreaming) renderers.release.call(this);
	});
	return () => {
		update?.();
		invalidate?.();
		mouse?.();
		assistant?.();
		custom?.();
		user?.();
	};
}
