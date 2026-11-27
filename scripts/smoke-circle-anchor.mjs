process.env.QQBOT_MASTER_OPENIDS ||= "master-openid";
process.env.QQBOT_MASTER_QQ_IDS ||= "100000000";
process.env.DEEPSEEK_API_KEY ||= "";

const target = process.argv[2] || "185012790";
const plugin = await import("../dsh-plugin/index.mjs");
const tools = new Map();

plugin.apply({
  tools: {
    register(definition) {
      tools.set(definition.name, definition);
      return () => tools.delete(definition.name);
    },
  },
  on() {
    return () => {};
  },
});

const exec = {
  signal: new AbortController().signal,
  concludeTurn() {},
};
const result = await tools.get("dota_player_overview").execute(
  { account: target, recent_limit: 10 },
  exec,
);

console.log(
  JSON.stringify(
    {
      accountId: result.accountId,
      circleAnchor: result.circleAnchor,
      circleVerdict: result.circleVerdict,
      path: result.path,
      markdown: result.markdown,
    },
    null,
    2,
  ),
);
