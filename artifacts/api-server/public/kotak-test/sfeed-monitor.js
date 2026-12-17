const statusNode = document.getElementById("status");
const feedsNode = document.getElementById("feeds");
const refreshButton = document.getElementById("refresh");

function makeNode(tag, className, text) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function formatTime(value) {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? "—" : date.toLocaleString();
}

function getFeedLabel(feed) {
  if (!feed.endpointConfigured) return "Not configured";
  if (feed.lifecycle === "not_running") return "Not running";
  if (feed.connected && feed.authenticated) {
    return feed.status === "healthy" && feed.subscriptions > 0 && feed.heartbeatStatus === "healthy"
      ? "Market data OK"
      : "Authenticated · needs attention";
  }
  if (feed.connected) return "Awaiting authentication";
  if (feed.connecting || feed.reconnecting) return "Connecting";
  return "Disconnected";
}

function getBadgeClass(feed) {
  if (!feed.endpointConfigured || feed.lifecycle === "not_running") return "badge muted";
  if (feed.connected && feed.authenticated && feed.status === "healthy" && feed.subscriptions > 0 && feed.heartbeatStatus === "healthy") {
    return "badge good";
  }
  if (feed.connected || feed.connecting || feed.reconnecting) return "badge warn";
  return "badge bad";
}

function addRow(list, label, value) {
  list.append(makeNode("dt", "", label), makeNode("dd", "", value));
}

function renderFeed(feed) {
  const card = makeNode("article", "feed");
  const heading = makeNode("div", "feed-heading");
  heading.append(
    makeNode("div", "feed-name", feed.brokerProfileName || "Unnamed Kotak profile"),
    makeNode("span", getBadgeClass(feed), getFeedLabel(feed)),
  );

  const details = document.createElement("dl");
  addRow(details, "Lifecycle", feed.lifecycle);
  addRow(details, "Authentication", feed.authenticated ? "Confirmed" : "Not confirmed");
  addRow(details, "Heartbeat", String(feed.heartbeatStatus || "unknown").replaceAll("_", " "));
  addRow(details, "Last heartbeat", formatTime(feed.lastHeartbeatAt));
  addRow(details, "Last market tick", formatTime(feed.lastTickAt));
  addRow(details, "Subscriptions", `${feed.confirmedSubscriptions ?? 0} confirmed / ${feed.subscriptions ?? 0} requested`);
  addRow(details, "Endpoint", feed.endpointConfigured ? "Kotak SFeed (hidden)" : "Not configured");

  card.append(heading, details);
  if (feed.lastError) card.append(makeNode("p", "error", feed.lastError));
  return card;
}

function renderStatus(data) {
  const feeds = Array.isArray(data?.feeds) ? data.feeds : [];
  feedsNode.replaceChildren();
  if (feeds.length === 0) {
    feedsNode.append(makeNode("p", "empty", "No Kotak SFeed profiles are available."));
  } else {
    feeds.forEach(feed => feedsNode.append(renderFeed(feed)));
  }
  statusNode.textContent = `${data?.authenticatedInstanceCount ?? 0} of ${feeds.length} profile(s) authenticated · updated ${new Date().toLocaleTimeString()}`;
}

async function refreshStatus() {
  refreshButton.disabled = true;
  statusNode.textContent = "Refreshing SFeed status…";
  try {
    const response = await fetch("/api/kotak-native-feed/status", {
      credentials: "same-origin",
      cache: "no-store",
      headers: { Accept: "application/json" },
    });
    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new Error("Sign in with a permitted account to view SFeed status.");
      }
      throw new Error(`Status request failed (HTTP ${response.status}).`);
    }
    renderStatus(await response.json());
  } catch (error) {
    feedsNode.replaceChildren(makeNode("p", "empty", error instanceof Error ? error.message : "Could not load SFeed status."));
    statusNode.textContent = "SFeed status unavailable";
  } finally {
    refreshButton.disabled = false;
  }
}

refreshButton.addEventListener("click", refreshStatus);
refreshStatus();
window.setInterval(refreshStatus, 10_000);
