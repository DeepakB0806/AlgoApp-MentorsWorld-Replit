import assert from "node:assert/strict";
import test from "node:test";
import type { BrokerConfig } from "@workspace/db";
import type { IStorage } from "../src/storage";
import { getDashboardProfiles, resolveDashboardProfile } from "../src/routes/dashboard-access";

const profiles = [
  { id: "profile-a", ownerUserId: "user-a", name: "A", brokerName: "Kotak Neo", environment: "Live", isConnected: true, isArchived: false },
  { id: "profile-b", ownerUserId: "user-b", name: "B", brokerName: "Kotak Neo", environment: "Live", isConnected: true, isArchived: false },
  { id: "profile-unassigned", ownerUserId: null, name: "Unassigned", brokerName: "Kotak Neo", environment: "Sandbox", isConnected: false, isArchived: false },
] as BrokerConfig[];

const storage = {
  getBrokerConfigs: async () => profiles,
  getBrokerConfigsByOwnerUserId: async (ownerUserId: string) =>
    profiles.filter((profile) => profile.ownerUserId === ownerUserId),
} as unknown as IStorage;

function request(userId: string, role: string, brokerConfigId?: string) {
  return {
    teamUser: { id: userId, role },
    query: brokerConfigId === undefined ? {} : { brokerConfigId },
  } as any;
}

test("customers can resolve only profiles assigned to their own user id", async () => {
  const userAProfiles = await getDashboardProfiles(request("user-a", "customer"), storage);
  assert.equal(userAProfiles.status, "ok");
  if (userAProfiles.status !== "ok") return;
  assert.deepEqual(userAProfiles.profiles.map((profile) => profile.id), ["profile-a"]);

  const ownProfile = await resolveDashboardProfile(request("user-a", "customer", "profile-a"), storage);
  assert.equal(ownProfile.status, "ok");
  if (ownProfile.status === "ok") assert.equal(ownProfile.profile.ownerUserId, "user-a");

  const otherProfile = await resolveDashboardProfile(request("user-a", "customer", "profile-b"), storage);
  assert.deepEqual(otherProfile, { status: "not-found" });
});

test("unassigned profiles are staff-only and multiple staff profiles require selection", async () => {
  const customerProfiles = await getDashboardProfiles(request("user-c", "customer"), storage);
  assert.equal(customerProfiles.status, "ok");
  if (customerProfiles.status === "ok") assert.deepEqual(customerProfiles.profiles, []);

  const staffProfiles = await getDashboardProfiles(request("staff-1", "super_admin"), storage);
  assert.equal(staffProfiles.status, "ok");
  if (staffProfiles.status === "ok") {
    assert.deepEqual(staffProfiles.profiles.map((profile) => profile.id), [
      "profile-a",
      "profile-b",
      "profile-unassigned",
    ]);
  }

  const selectionRequired = await resolveDashboardProfile(request("staff-1", "super_admin"), storage);
  assert.equal(selectionRequired.status, "selection-required");
});

test("a customer with one assigned profile does not need a selector", async () => {
  const result = await resolveDashboardProfile(request("user-b", "customer"), storage);
  assert.equal(result.status, "ok");
  if (result.status === "ok") assert.equal(result.profile.id, "profile-b");
});
