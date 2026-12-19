// Sandbox fixture: a plugin that mirrors stored messages into an outside index, the shape docs/27 shows for a search
// provider: one awaited call per message:persisted (an index write) and per message:deleted (an index delete).
module.exports = class IndexMirrorPlugin {
  async onEnable(ctx) {
    ctx.registerHook('message:persisted', async hookCtx => {
      await ctx.storage.set('doc:' + hookCtx.data.message.id, { chatId: hookCtx.data.message.chatId });
      return { continue: true };
    });
    ctx.registerHook('message:deleted', async hookCtx => {
      await ctx.storage.delete('doc:' + hookCtx.data.message.id);
      return { continue: true };
    });
  }
};
