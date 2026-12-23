const { App } = require("@microsoft/teams.apps");
const { LocalStorage } = require("@microsoft/teams.common");
const config = require("./config");
const { ManagedIdentityCredential } = require("@azure/identity");
const actions = require("./teamsActions");
const { handleCommand, handleMenuAction, handleCustomPollAction, aiChat } = require("./commands");
// Person B's poll logic (merged 2026-11-22; was ./mocks/poll).
const polls = require("../poll/poll");
const scope = require("../poll/scope");
const groupRouter = require("./groupRouter");

// Handle a click on a poll card button (Action.Submit → message activity with `value`).
async function handleVote(context) {
  const { activity } = context;
  const { pollId } = activity.value;
  // Buttons send optionId; checkbox/radio lists (multi-choice or long polls) send choices: "o1,o3".
  const optionId = activity.value.optionId ?? activity.value.choices;
  if (optionId === undefined || optionId === "") {
    await context.send("Pick an option first, then press Vote.");
    return;
  }
  // The id of the card message being clicked (lets us update it even after a restart).
  actions.rememberPollCard(pollId, activity.conversation.id, activity.replyToId, context.api);

  let poll;
  try {
    // userId = Teams user id (activity.from.id). getMembers() must use the same id.
    poll = await polls.recordVote(pollId, activity.from.id, activity.from.name || "Unknown", optionId);
  } catch (err) {
    context.log.warn(`recordVote failed: ${err.message}`);
    await context.send(/^Unknown poll/.test(err.message)
      ? "Sorry, that poll couldn't be found. It may have been removed."
      : "Sorry, that vote didn't work. Please pick an option and try again.");
    return;
  }
  if (poll.status === "closed") {
    await context.send("Sorry, this poll is closed, so your vote wasn't counted.");
    return;
  }
  actions.updatePollCardSoon(pollId, () => polls.getPoll(pollId)); // batched: see teamsActions
}

// Storage the Teams SDK needs (our own data lives in poll/store.js)
const storage = new LocalStorage();

const createTokenFactory = () => {
  return async (scope, tenantId) => {
    const managedIdentityCredential = new ManagedIdentityCredential({
      clientId: process.env.CLIENT_ID,
    });
    const scopes = Array.isArray(scope) ? scope : [scope];
    const tokenResponse = await managedIdentityCredential.getToken(scopes, {
      tenantId: tenantId,
    });

    return tokenResponse.token;
  };
};

// Configure authentication using TokenCredentials
const tokenCredentials = {
  clientId: process.env.CLIENT_ID || "",
  token: createTokenFactory(),
};

const credentialOptions =
  config.MicrosoftAppType === "UserAssignedMsi" ? { ...tokenCredentials } : undefined;

// Create the app with storage
const app = new App({
  ...credentialOptions,
  storage,
  skipAuth: !process.env.CLIENT_ID,
});

// Runs one message for the group the router chose (see groupRouter.js). Everything inside uses that group's data.
// choices: set when several groups are possible and none was named (see groupChoice.js).
async function dispatch(context, text, asText, choices) {
  const activity = context.activity;
  // Buttons that act on one group's data carry that group; without it (a card from before a second group was added) don't guess.
  if (!asText && choices && activity.value && /^(vote|menu_\w+|santa_\w+|cpoll_remind|cpoll_close|agent_delete_alert)$/.test(activity.value.action || "")) {
    await context.send("I can't tell which group that card is for. Please ask me again.");
    return;
  }
  // Card button clicks arrive as messages with no text and a `value` payload.
  if (!asText && activity.value && activity.value.action === "vote") {
    await handleVote(context);
    return;
  }
  if (!asText && activity.value && /^cpoll_/.test(activity.value.action || "")) {
    await handleCustomPollAction(context, choices);
    return;
  }
  if (!asText && activity.value && /^santa_/.test(activity.value.action || "")) {
    await require("./santa").handleAction(context);
    return;
  }
  if (!asText && activity.value && /^agent_/.test(activity.value.action || "")) {
    await require("./agent").handleAction(context, choices);
    return;
  }
  if (!asText && activity.value && /^menu_/.test(activity.value.action || "")) {
    await handleMenuAction(context);
    return;
  }

  // Meal poll commands (start weekly poll, start friday poll, close poll, help).
  if (await handleCommand(context, text, choices)) return;

  // Anything else: plain-English question or HR request via Kompass AI (falls back to "type help").
  await aiChat(context, text, choices);
}

app.on("message", async (context) => {
  await actions.noteActivity(context);
  // Which attached group is this about? (a group chat, a card's group, or the group named in a 1:1 chat)
  const r = await groupRouter.route(context);
  if (r.reply) {
    await context.send(r.reply);
    return;
  }
  await scope.run(r.group, () => dispatch(context, r.text, r.asText, r.choices));
});

actions.init(app);

module.exports = app;
