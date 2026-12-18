import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import test from "node:test";
import type { Response } from "express";
import {
  addSseClient,
  broadcastToBrokerConfig,
  getClientCount,
} from "../src/sse-hub";

class FakeSseResponse extends EventEmitter {
  writes: string[] = [];
  write(chunk: string): boolean {
    this.writes.push(chunk);
    return true;
  }
}

test("profile-scoped SSE events do not cross between subscriber profiles", () => {
  const userA = new FakeSseResponse();
  const userB = new FakeSseResponse();
  addSseClient(userA as unknown as Response, { userId: "user-a", brokerConfigId: "profile-a" });
  addSseClient(userB as unknown as Response, { userId: "user-b", brokerConfigId: "profile-b" });

  try {
    broadcastToBrokerConfig("refresh", { brokerConfigId: "profile-a" }, "profile-a");
    assert.equal(userA.writes.length, 1);
    assert.match(userA.writes[0], /profile-a/);
    assert.equal(userB.writes.length, 0);
  } finally {
    userA.emit("close");
    userB.emit("close");
  }

  assert.equal(getClientCount(), 0);
});
