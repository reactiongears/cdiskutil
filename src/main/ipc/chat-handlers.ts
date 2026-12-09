// chat:send and chat:abort. The chat:event stream is pushed by the chat service's `emit`
// (gateway.emit('chat:event', event)); the composition root (CDU032a) wires both.
import type { ChatService } from '../chat/chat-service';
import type { IpcGateway } from './gateway';

export interface ChatHandlerDeps {
  chat: ChatService;
}

export function registerChatHandlers(
  gateway: Pick<IpcGateway, 'registerHandler'>,
  deps: ChatHandlerDeps,
): void {
  gateway.registerHandler('chat:send', ({ text }) => deps.chat.send(text));
  gateway.registerHandler('chat:abort', ({ messageId }) => deps.chat.abort(messageId));
}
