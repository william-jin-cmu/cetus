import { describe, expect, test } from "bun:test";
import { isRemote, nsConversation, nsEvent, parseRemote, remoteRef } from "./remote-hosts.ts";
import { workspaceName } from "./paths.ts";
import { groupByWorkspace } from "../components/sidebar/workspace-grouping.tsx";

const HOST = "0123456789abcdef0123456789abcdef";

describe("remote host refs", () => {
  test("round-trip ids and folders, including colons in the path", () => {
    const ref = remoteRef(HOST, "/Users/x/a:b");
    expect(isRemote(ref)).toBe(true);
    expect(parseRemote(ref)).toEqual({ hostId: HOST, local: "/Users/x/a:b" });
    expect(parseRemote("/Users/x/a")).toBe(null);
    expect(parseRemote("rh:short:x")).toBe(null);
  });

  test("folder labels drop the host prefix", () => {
    expect(workspaceName(remoteRef(HOST, "/Users/x/cetus"))).toBe("cetus");
  });

  test("events are namespaced; host-only events are dropped", () => {
    const ev = nsEvent(HOST, { type: "pi_event", conversationId: "c1", event: { type: "agent_end" } });
    expect(ev.conversationId).toBe(remoteRef(HOST, "c1"));
    expect(nsEvent(HOST, { type: "pi_event", conversationId: "c1", event: { type: "cli_rate_limit" } })).toBe(null);
    expect(nsEvent(HOST, { type: "draft_updated" })).toBe(null);
    expect(nsEvent(HOST, { type: "conversation_deleted", id: "c2" }).id).toBe(remoteRef(HOST, "c2"));
    const upd = nsEvent(HOST, { type: "conversation_updated", conversation: { id: "c3", workspaceDir: "/w" } });
    expect(upd.conversation.id).toBe(remoteRef(HOST, "c3"));
    expect(upd.conversation.workspaceDir).toBe(remoteRef(HOST, "/w"));
    expect(upd.conversation.hostId).toBe(HOST);
  });

  test("remote chats group under their own folders after local ones", () => {
    const local = { id: "a", workspaceDir: "/local", createdAt: 1 };
    const remote = nsConversation(HOST, { id: "b", workspaceDir: "/local", createdAt: 2 });
    const groups = groupByWorkspace([local, remote], [], [], "/default");
    expect(groups.map((g) => g.dir)).toEqual(["/default", "/local", remoteRef(HOST, "/local")]);
  });
});
