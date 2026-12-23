import { renderToStaticMarkup } from "react-dom/server";
import { MemoryRouter } from "react-router";
import { expect, it, vi } from "vitest";
import { DiscordField, Enroll, Streamers } from "./Directory";
import { WorkspaceContext } from "./lib/data";
import { initial } from "./lib/workflow";

const discord_id = "not-a-discord-id-2";
function renderRoster(email: string | null) {
  const context = {
    streamers: [{ id: "one", name: "Test", discord_id, email }],
    campaigns: [{ id: "campaign", name: "Campaign", goal: "Book", workflow_json: initial }],
    enrollments: [], ready: true, live: false, revision: 0,
    toggle: vi.fn(), refresh: vi.fn(), enroll: vi.fn(), inspect: vi.fn(), notify: vi.fn(),
  };
  return renderToStaticMarkup(
    <MemoryRouter>
      <WorkspaceContext value={context}>
        <Streamers />
        <Enroll choice={{ streamer: "one", campaign: "campaign" }} close={vi.fn()} />
      </WorkspaceContext>
    </MemoryRouter>,
  );
}

it("shows inline feedback in the add/edit field before submission", () => {
  const field = (discord: string) => renderToStaticMarkup(<DiscordField discord={discord} setDiscord={vi.fn()} />);
  expect(field(discord_id)).toContain('aria-invalid="true"');
  expect(field(discord_id)).toContain("valid numeric Discord user ID");
  expect(field("123456789012345678")).not.toContain('role="alert"');
  expect(field("")).not.toContain('role="alert"');
});

it("warns and disables enrollment unless the configured backup is usable", () => {
  const blocked = renderRoster(null);
  expect(blocked).toContain("Invalid Discord ID");
  expect(blocked).not.toContain("Discord ready");
  expect(blocked).toContain("valid Discord user ID is required");
  expect(blocked).toMatch(/<button[^>]*disabled[^>]*>Enroll selected/);
  const reachable = renderRoster("backup@example.invalid");
  expect(reachable).not.toContain("valid Discord user ID is required");
  expect(reachable).not.toMatch(/<button[^>]*disabled[^>]*>Enroll selected/);
});
