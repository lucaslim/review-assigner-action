import { test } from "node:test";
import assert from "node:assert/strict";
import { parseInputs } from "../src/select.js";
import { run } from "../src/run.js";

function fixture(overrides = {}) {
  const calls = [];
  const records = {
    pull: { number: 42, user: { login: "author" }, draft: false, head: { sha: "fresh-head-sha" }, base: { ref: "main" }, labels: [{ name: "needs-review" }], requested_reviewers: [] },
    configFile: "team: frontend",
    reviews: [], members: [{ login: "alice", type: "User" }, { login: "bob", type: "User" }],
    pulls: [], events: [], ...overrides,
  };
  const method = (name, data) => async (params) => {
    calls.push([name, params]);
    if (name === "members" && records.teamError) throw records.teamError;
    if (name === "config" && (records.configError || records.baseConfigError && params.ref === "main")) throw records.configError ?? records.baseConfigError;
    return { data: typeof data === "function" ? data(params) : data };
  };
  const client = {
    rest: {
      repos: { getContent: method("config", records.contentResponse ?? { type: "file", encoding: "base64", content: Buffer.from(records.configFile).toString("base64") }) },
      pulls: {
        get: method("get", records.pull), listReviews: method("reviews", records.reviews),
        list: method("pulls", records.pulls), requestReviewers: method("request", {}),
        removeRequestedReviewers: method("unrequest", {}),
      },
      teams: { listMembersInOrg: method("members", records.members) },
      issues: { listEventsForRepo: method("events", records.events), createComment: method("comment", {}) },
    },
    paginate: async (fn, params) => (await fn(params)).data,
  };
  const core = {
    info: message => calls.push(["info", message]),
    warning: message => calls.push(["warning", message]),
    setOutput: (name, value) => calls.push(["output", name, value]),
  };
  const context = {
    eventName: "pull_request", payload: {
      action: "labeled", number: 42, label: { name: "needs-review" },
      sender: { login: "labeler" },
      pull_request: { draft: true, user: { login: "stale-author" }, labels: [{ name: "needs-review" }] },
    },
  };
  const config = parseInputs({ token: "secret", ...overrides.inputs }, { owner: "acme", repo: "app" });
  return { config, context, client, core, calls };
}
const execute = f => run(f.config, f.context, f.client, f.core, () => 0.999);
const effects = f => f.calls.filter(([name]) => ["comment", "request", "unrequest", "warning", "output"].includes(name));

test("other labels, actions and event names are ignored without API calls", async () => {
  for (const change of [f => f.context.payload.label.name = "other", f => f.context.payload.action = "opened", f => f.context.eventName = "issues"]) {
    const f = fixture();
    change(f);
    assert.deepEqual(await execute(f), { kind: "ignored" });
    assert.deepEqual(f.calls, [["output", "reviewers", ""], ["info", "Ignoring event. Review assignment requires the configured label on a pull_request labeled or ready_for_review event."]]);
  }
});
test("fresh draft state comments without requesting reviews", async () => {
  const f = fixture({ pull: { number: 42, user: { login: "author" }, draft: true, requested_reviewers: [] } });
  f.context.payload.pull_request.draft = false;
  assert.deepEqual(await execute(f), { kind: "draft" });
  assert.deepEqual(f.calls.filter(([name]) => name === "config"), []);
  assert.deepEqual(effects(f), [
    ["output", "reviewers", ""],
    ["comment", { owner: "acme", repo: "app", issue_number: 42, body: "A reviewer will be requested when this pull request is marked ready for review." }],
  ]);
});
test("happy path requests the lowest-load member using fresh state", async () => {
  const f = fixture({ pulls: [{ requested_reviewers: [{ login: "alice" }] }] });
  assert.deepEqual(await execute(f), { kind: "requested", reviewers: ["bob"] });
  assert.deepEqual(effects(f), [
    ["request", { owner: "acme", repo: "app", pull_number: 42, reviewers: ["bob"] }],
    ["output", "reviewers", "bob"],
  ]);
  assert.deepEqual(f.calls.filter(([name]) => !["info", "output"].includes(name)), [
    ["get", { owner: "acme", repo: "app", pull_number: 42 }],
    ["config", { owner: "acme", repo: "app", path: ".github/review-assigner.yml", ref: "main" }],
    ["reviews", { owner: "acme", repo: "app", pull_number: 42, per_page: 100 }],
    ["members", { org: "acme", team_slug: "frontend", per_page: 100 }],
    ["pulls", { owner: "acme", repo: "app", state: "open", per_page: 100 }],
    ["request", { owner: "acme", repo: "app", pull_number: 42, reviewers: ["bob"] }],
  ]);
});
test("author, labeler, requested, reviewed, excluded and bots are never requested", async () => {
  const f = fixture({
    members: ["author", "labeler", "requested", "reviewed", "excluded", "robot[bot]", "bot", "eligible"].map(login => ({ login, type: login === "bot" ? "Bot" : "User" })),
    pull: { number: 42, user: { login: "AUTHOR" }, draft: false, head: { sha: "fresh-head-sha" }, base: { ref: "main" }, requested_reviewers: [{ login: "requested" }] },
    reviews: [{ user: { login: "reviewed" }, submitted_at: "2026-04-01", state: "APPROVED" }, { user: { login: "eligible" }, submitted_at: null, state: "PENDING" }],
    configFile: "team: frontend\nexclude: [EXCLUDED]\ncount: 9",
  });
  assert.deepEqual(await execute(f), { kind: "requested", reviewers: ["eligible"] });
  assert.deepEqual(effects(f), [["request", { owner: "acme", repo: "app", pull_number: 42, reviewers: ["eligible"] }], ["output", "reviewers", "eligible"]]);
});
test("re-adding the label selects a different currently unrequested member", async () => {
  const f = fixture({ pull: { number: 42, user: { login: "author" }, draft: false, head: { sha: "fresh-head-sha" }, base: { ref: "main" }, requested_reviewers: [{ login: "alice" }] } });
  assert.deepEqual(await execute(f), { kind: "requested", reviewers: ["bob"] });
});
test("no candidates posts an explanation and warning", async () => {
  const f = fixture({ configFile: "team: frontend\nexclude: [alice, bob]" });
  assert.deepEqual(await execute(f), { kind: "no-candidates", team: "frontend" });
  const body = "No eligible member of @acme/frontend was found. All members are excluded in .github/review-assigner.yml, already requested, have already reviewed, are the PR author or labeler, or are bots.";
  assert.deepEqual(effects(f), [
    ["output", "reviewers", ""],
    ["comment", { owner: "acme", repo: "app", issue_number: 42, body }],
    ["warning", body],
  ]);
});
test("403 and 404 team failures name the missing permission", async () => {
  for (const status of [403, 404]) {
    const f = fixture({ teamError: Object.assign(new Error("Forbidden"), { status }) });
    await assert.rejects(execute(f), { message: "Cannot list members of @acme/frontend. The token needs organization Members: read permission. Verify the organization and team slug also exist." });
    assert.deepEqual(effects(f), []);
  }
});
test("other API errors propagate without translation or successful output", async () => {
  const f = fixture({ teamError: Object.assign(new Error("Unavailable"), { status: 500 }) });
  await assert.rejects(execute(f), { message: "Unavailable" });
  assert.deepEqual(effects(f), []);
});
test("ready_for_review with the label requests a reviewer and excludes the sender", async () => {
  const f = fixture();
  f.context.payload.action = "ready_for_review";
  f.context.payload.sender.login = "alice";
  assert.deepEqual(await execute(f), { kind: "requested", reviewers: ["bob"] });
  assert.deepEqual(effects(f), [["request", { owner: "acme", repo: "app", pull_number: 42, reviewers: ["bob"] }], ["output", "reviewers", "bob"]]);
});
test("ready_for_review with a requested team member does not assign another reviewer", async () => {
  const f = fixture({ configFile: "team: frontend\nexclude: [alice]" });
  f.context.payload.action = "ready_for_review";
  f.context.payload.sender.login = "alice";
  f.client.rest.pulls.get = async () => ({ data: {
    number: 42, user: { login: "author" }, draft: false,
    head: { sha: "fresh-head-sha" }, base: { ref: "main" },
    labels: [{ name: "needs-review" }], requested_reviewers: [{ login: "ALICE" }],
  } });
  assert.deepEqual(await execute(f), { kind: "already-assigned", reviewers: ["alice"] });
  assert.deepEqual(effects(f), [["output", "reviewers", ""]]);
  assert.deepEqual(f.calls.filter(([name]) => name === "info"), [
    ["info", "Read config .github/review-assigner.yml at main."],
    ["info", "Review already assigned to alice."],
  ]);
});
test("ready_for_review with a submitted team review does not assign another reviewer", async () => {
  const f = fixture({ reviews: [{ user: { login: "ALICE" }, submitted_at: "2026-04-01", state: "COMMENTED" }] });
  f.context.payload.action = "ready_for_review";
  assert.deepEqual(await execute(f), { kind: "already-assigned", reviewers: ["alice"] });
  assert.deepEqual(effects(f), [["output", "reviewers", ""]]);
  assert.deepEqual(f.calls.filter(([name]) => name === "info"), [
    ["info", "Read config .github/review-assigner.yml at main."],
    ["info", "Review already assigned to alice."],
  ]);
});
test("ready_for_review still assigns when only outsiders or the author are requested or reviewed", async () => {
  for (const login of ["outsider", "AUTHOR"]) {
    const f = fixture({
      members: [{ login: "author", type: "User" }, { login: "alice", type: "User" }, { login: "bob", type: "User" }],
      reviews: [{ user: { login }, submitted_at: "2026-04-01", state: "APPROVED" }],
    });
    f.context.payload.action = "ready_for_review";
    f.client.rest.pulls.get = async () => ({ data: {
      number: 42, user: { login: "author" }, draft: false,
      head: { sha: "fresh-head-sha" }, base: { ref: "main" },
      labels: [{ name: "needs-review" }], requested_reviewers: [{ login }],
    } });
    assert.deepEqual(await execute(f), { kind: "requested", reviewers: ["alice"] });
    assert.deepEqual(effects(f), [
      ["request", { owner: "acme", repo: "app", pull_number: 42, reviewers: ["alice"] }],
      ["output", "reviewers", "alice"],
    ]);
  }
});
test("ready_for_review ignores pending unsubmitted reviews", async () => {
  const f = fixture({ reviews: [{ user: { login: "alice" }, submitted_at: null, state: "PENDING" }] });
  f.context.payload.action = "ready_for_review";
  assert.deepEqual(await execute(f), { kind: "requested", reviewers: ["alice"] });
  assert.deepEqual(effects(f), [
    ["request", { owner: "acme", repo: "app", pull_number: 42, reviewers: ["alice"] }],
    ["output", "reviewers", "alice"],
  ]);
});
test("ready_for_review without the payload label is ignored without API calls", async () => {
  const f = fixture();
  f.context.payload.action = "ready_for_review";
  f.context.payload.pull_request.labels = [];
  assert.deepEqual(await execute(f), { kind: "ignored" });
  assert.deepEqual(f.calls, [["output", "reviewers", ""], ["info", "Ignoring event. Review assignment requires the configured label on a pull_request labeled or ready_for_review event."]]);
});
test("ready_for_review confirms the label in fresh state", async () => {
  const f = fixture({ pull: { number: 42, labels: [], draft: false } });
  f.context.payload.action = "ready_for_review";
  assert.deepEqual(await execute(f), { kind: "ignored" });
  assert.deepEqual(f.calls, [
    ["get", { owner: "acme", repo: "app", pull_number: 42 }],
    ["output", "reviewers", ""],
    ["info", "Ignoring event. Review assignment requires the configured label on a pull_request labeled or ready_for_review event."],
  ]);
});
test("requesting a reviewer removes only the rotation team's request", async () => {
  const f = fixture({ pull: { number: 42, user: { login: "author" }, draft: false, head: { sha: "fresh-head-sha" }, base: { ref: "main" }, requested_reviewers: [], requested_teams: [{ slug: "design" }, { slug: "frontend" }] } });
  assert.deepEqual(await execute(f), { kind: "requested", reviewers: ["alice"], teamRequest: "frontend" });
  assert.deepEqual(effects(f), [
    ["request", { owner: "acme", repo: "app", pull_number: 42, reviewers: ["alice"] }],
    ["unrequest", { owner: "acme", repo: "app", pull_number: 42, reviewers: [], team_reviewers: ["frontend"] }],
    ["output", "reviewers", "alice"],
  ]);
  assert.deepEqual(f.calls.filter(([name]) => name === "info").at(-1), ["info", "Requested review from alice. Removed the review request for @acme/frontend."]);
});
test("ready_for_review with an assigned team member removes the rotation team's request", async () => {
  const f = fixture({
    reviews: [{ user: { login: "alice" }, submitted_at: "2026-04-01", state: "COMMENTED" }],
    pull: { number: 42, user: { login: "author" }, draft: false, head: { sha: "fresh-head-sha" }, base: { ref: "main" }, labels: [{ name: "needs-review" }], requested_reviewers: [], requested_teams: [{ slug: "frontend" }] },
  });
  f.context.payload.action = "ready_for_review";
  assert.deepEqual(await execute(f), { kind: "already-assigned", reviewers: ["alice"], teamRequest: "frontend" });
  assert.deepEqual(effects(f), [
    ["unrequest", { owner: "acme", repo: "app", pull_number: 42, reviewers: [], team_reviewers: ["frontend"] }],
    ["output", "reviewers", ""],
  ]);
});
test("a team request that GitHub refuses to remove warns and keeps the requested reviewer", async () => {
  const f = fixture({ pull: { number: 42, user: { login: "author" }, draft: false, head: { sha: "fresh-head-sha" }, base: { ref: "main" }, requested_reviewers: [], requested_teams: [{ slug: "frontend" }] } });
  f.client.rest.pulls.removeRequestedReviewers = async () => { throw Object.assign(new Error("Validation Failed"), { status: 422 }); };
  assert.deepEqual(await execute(f), { kind: "requested", reviewers: ["alice"], teamRequest: "frontend" });
  assert.deepEqual(effects(f), [
    ["request", { owner: "acme", repo: "app", pull_number: 42, reviewers: ["alice"] }],
    ["warning", "Could not remove the review request for @acme/frontend: Validation Failed. A branch protection rule requiring code owner review keeps code owner team requests."],
    ["output", "reviewers", "alice"],
  ]);
  assert.deepEqual(f.calls.filter(([name]) => name === "info").at(-1), ["info", "Requested review from alice."]);
});
test("other team request removal errors fail the run", async () => {
  const f = fixture({ pull: { number: 42, user: { login: "author" }, draft: false, head: { sha: "fresh-head-sha" }, base: { ref: "main" }, requested_reviewers: [], requested_teams: [{ slug: "frontend" }] } });
  f.client.rest.pulls.removeRequestedReviewers = async () => { throw Object.assign(new Error("Unavailable"), { status: 500 }); };
  await assert.rejects(execute(f), { message: "Unavailable" });
  assert.deepEqual(effects(f), [["request", { owner: "acme", repo: "app", pull_number: 42, reviewers: ["alice"] }]]);
});
test("review request failures keep the team request and do not publish successful output", async () => {
  const f = fixture({ pull: { number: 42, user: { login: "author" }, draft: false, head: { sha: "fresh-head-sha" }, base: { ref: "main" }, requested_reviewers: [], requested_teams: [{ slug: "frontend" }] } });
  f.client.rest.pulls.requestReviewers = async () => { throw new Error("Request failed"); };
  await assert.rejects(execute(f), { message: "Request failed" });
  assert.deepEqual(effects(f), []);
});

test("config uses the base copy without fetching the head using the configured path", async () => {
  const f = fixture({ inputs: { configPath: "rotation.yml" }, configFile: "team: frontend\nexclude: [ALICE]" });
  assert.deepEqual(await execute(f), { kind: "requested", reviewers: ["bob"] });
  assert.deepEqual(f.calls.filter(([name]) => name === "config"), [["config", {
    owner: "acme", repo: "app", path: "rotation.yml", ref: "main",
  }]]);
  assert.deepEqual(f.calls.filter(([name]) => name === "info"), [
    ["info", "Read config rotation.yml at main."],
    ["info", "Requested review from bob."],
  ]);
});
test("base 404 falls back to the head commit and logs its ref", async () => {
  const f = fixture({ baseConfigError: Object.assign(new Error("Not Found"), { status: 404 }) });
  assert.deepEqual(await execute(f), { kind: "requested", reviewers: ["alice"] });
  assert.deepEqual(f.calls.filter(([name]) => name === "config"), [
    ["config", { owner: "acme", repo: "app", path: ".github/review-assigner.yml", ref: "main" }],
    ["config", { owner: "acme", repo: "app", path: ".github/review-assigner.yml", ref: "fresh-head-sha" }],
  ]);
  assert.deepEqual(f.calls.filter(([name]) => name === "info"), [
    ["info", "Read config .github/review-assigner.yml at fresh-head-sha."],
    ["info", "Requested review from alice."],
  ]);
});
test("missing config names the path and both refs and requests nobody", async () => {
  const f = fixture({ configError: Object.assign(new Error("Not Found"), { status: 404 }) });
  await assert.rejects(execute(f), { message: "Config file .github/review-assigner.yml was not found at base main or head fresh-head-sha." });
  assert.deepEqual(f.calls, [
    ["get", { owner: "acme", repo: "app", pull_number: 42 }],
    ["config", { owner: "acme", repo: "app", path: ".github/review-assigner.yml", ref: "main" }],
    ["config", { owner: "acme", repo: "app", path: ".github/review-assigner.yml", ref: "fresh-head-sha" }],
  ]);
});
test("non-file config responses fail clearly", async () => {
  for (const contentResponse of [[], { type: "dir" }, { type: "symlink" }, { type: "file", encoding: "none", content: "" }]) {
    const f = fixture({ contentResponse });
    await assert.rejects(execute(f), { message: "Config path .github/review-assigner.yml at main must be a file with base64 content." });
    assert.deepEqual(effects(f), []);
  }
});
test("other config API errors propagate without falling back", async () => {
  for (const status of [403, 500]) {
    const f = fixture({ configError: Object.assign(new Error("Unavailable"), { status }) });
    await assert.rejects(execute(f), { message: "Unavailable" });
    assert.deepEqual(f.calls, [
      ["get", { owner: "acme", repo: "app", pull_number: 42 }],
      ["config", { owner: "acme", repo: "app", path: ".github/review-assigner.yml", ref: "main" }],
    ]);
  }
});
test("a queued label event does not request a second reviewer after the ready event", async () => {
  const f = fixture();
  const { data: pull } = await f.client.rest.pulls.get();
  f.context.payload.pull_request = { ...pull, requested_reviewers: [] };
  f.client.rest.pulls.requestReviewers = async ({ reviewers }) => {
    pull.requested_reviewers.push(...reviewers.map(login => ({ login })));
    return { data: pull };
  };

  f.context.payload.action = "ready_for_review";
  await execute(f);
  f.context.payload.action = "labeled";
  await execute(f);

  assert.equal(pull.requested_reviewers.length, 1);
});
test("re-adding the label requests another reviewer when the first request predates the event", async () => {
  const f = fixture({ pull: { number: 42, user: { login: "author" }, draft: false, head: { sha: "fresh-head-sha" }, base: { ref: "main" }, requested_reviewers: [{ login: "alice" }] } });
  f.context.payload.pull_request.requested_reviewers = [null, { slug: "frontend" }, { login: "ALICE" }];
  assert.deepEqual(await execute(f), { kind: "requested", reviewers: ["bob"] });
});
test("a label event still assigns when only outsiders or the author were requested after it fired", async () => {
  for (const login of ["outsider", "AUTHOR"]) {
    const f = fixture({
      members: [{ login: "author", type: "User" }, { login: "alice", type: "User" }, { login: "bob", type: "User" }],
      pull: { number: 42, user: { login: "author" }, draft: false, head: { sha: "fresh-head-sha" }, base: { ref: "main" }, requested_reviewers: [{ login }] },
    });
    f.context.payload.pull_request.requested_reviewers = [];
    assert.deepEqual(await execute(f), { kind: "requested", reviewers: ["alice"] });
  }
});
test("a queued label event still removes the team request after a member was assigned", async () => {
  const f = fixture({ pull: { number: 42, user: { login: "author" }, draft: false, head: { sha: "fresh-head-sha" }, base: { ref: "main" }, requested_reviewers: [{ login: "alice" }], requested_teams: [{ slug: "frontend" }] } });
  f.context.payload.pull_request.requested_reviewers = [];
  assert.deepEqual(await execute(f), { kind: "already-assigned", reviewers: ["alice"], teamRequest: "frontend" });
  assert.deepEqual(effects(f), [
    ["unrequest", { owner: "acme", repo: "app", pull_number: 42, reviewers: [], team_reviewers: ["frontend"] }],
    ["output", "reviewers", ""],
  ]);
});
