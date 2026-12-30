---
title: "How a Compression Toggle Killed Every WebSocket: Debugging frp Hop by Hop"
date: 2026-12-30 09:45:00 +0800
categories: [Networking, DevOps]
tags: [frp, websocket, reverse-proxy, traefik, troubleshooting, http]
description: "A web app published through an frp tunnel served plain HTTP perfectly but killed every WebSocket connection right after the 101 upgrade. Hop-by-hop isolation, three test modes, and a controlled experiment matrix pinned the root cause on one misleading toggle."
---

> *Sanitized account: all real domains, IP addresses, device models, and application names have been removed. What remains is the general principle, the debugging methodology, and the reusable conclusions.*

## TL;DR

A web app on a home NAS, published to the internet through an frp tunnel, kept dropping its browser WebSocket connections in an endless reconnect loop — while plain HTTP on the same domain worked flawlessly. Hop-by-hop isolation proved the entire local reverse-proxy chain healthy and pinned the breakage on the frp layer. Two controlled experiments — compression on/off crossed with frpc version — ultimately identified the root cause: **`transport.useCompression = true` on the frp proxy corrupts tunnel frame handling the instant the WebSocket upgrade (`101 Switching Protocols`) succeeds, killing the connection immediately.** The bug reproduced on both frpc 0.70.0 and 0.72.0, so it had nothing to do with the frpc/frps version skew that was also present. Turning compression off made WebSockets stable. Along the way, two "obvious suspects" (a version mismatch and a duplicate proxy registration) were eliminated one by one with hard data — a textbook case of *intuitive clues ≠ root cause*.

## The symptom

- A web app reached through the frp tunnel showed browser WebSockets reconnecting endlessly, never staying up.
- In the Traefik access log inside the chain, the WebSocket upgrade request was recorded as `0 0` — zero bytes, zero milliseconds. The connection died the instant it was established.
- Plain HTTP requests on the same domain (pages, APIs) worked perfectly.
- The application already had a WebSocket heartbeat (30-second pings), verified working locally — yet connections still dropped through the tunnel. That ruled out the application layer and pointed at the transport path.

**"HTTP fine, WebSocket dead" is the single most important fingerprint in this case.** The essential difference between a WebSocket and ordinary HTTP is that after the `101` upgrade, the connection becomes a bidirectional, long-lived stream. Any component in the path that makes assumptions about post-upgrade frame handling — compression, buffering, multiplexing — becomes a suspect, while short-lived HTTP requests never touch that code path at all.

## Topology (sanitized)

```
browser
  → frps (public VPS, managed by systemd)
  → frpc (two Docker containers on a home NAS; both register the same proxy)
      proxy "nasmirror": type = https, plugin = https2https
      customDomains = *.example.com
      localAddr = 127.0.0.1:443 (the NAS's built-in nginx)
  → Traefik (non-standard port) → Caddy → web app
```

The relevant frpc configuration — the crime scene:

```toml
[[proxies]]
name = "nasmirror_https2https"
type = "https"
transport.useCompression = true   # ← the root cause
customDomains = ["*.example.com"]
[proxies.plugin]
type = "https2https"
localAddr = "127.0.0.1:443"
```

## Method: hop-by-hop isolation plus three test modes

### Hop-by-hop isolation

I hand-built WebSocket upgrade requests over raw sockets with TLS — no WebSocket library involved, every byte under my control — and tested each hop from the innermost layer outward:

| Path tested | Result |
|---|---|
| NAS host → Traefik (bypassing frp and the front nginx) | `101` + stayed alive ✓ |
| NAS host → front nginx → Traefik → Caddy (bypassing frp) | `101` + stayed alive ✓ |
| From the internet (same vantage point as the browser) → full path via frp | `101`, then **cut at 0.0s** ✗ |

Both local hops passed, which immediately compressed the suspect list to a single layer: frp. The `0 0` entry in the Traefik log also found its explanation at this point — it is what "upgrade request on a reused connection, dead with no response" looks like from the inside.

### Three WebSocket test modes (you need all three)

1. **A — fresh connection + upgrade.** Verifies the upgrade itself can traverse the path.
2. **B — reused connection + upgrade.** Send an ordinary GET first, then send the upgrade request on the same keep-alive socket — mimicking a browser's connection reuse. The most insidious failure mode in this case (dead with no response) only appeared in this mode.
3. **C — post-upgrade persistence.** After receiving the `101`, keep observing for 15–65 seconds — longer than the heartbeat interval — to confirm the connection is genuinely alive. Every piece of decisive data in this case came from mode C: **before the fix, dead at 0.0s; after the fix, alive at 65s with server ping frames received.**

A note: a successful `101` response ≠ a healthy connection. Before the fix, mode A also received a `101` — and the connection was cut a millisecond later. Testing only the upgrade response would have produced the wrong conclusion that "the tunnel works."

## Two red herrings that looked airtight

Mid-investigation, two suspects seemed certain. The data knocked both down.

### Suspect #1: frpc/frps version skew

frps had recently been upgraded from 0.64 to 0.72.0 while frpc stayed at 0.70.0. A version mismatch is absolutely worth fixing — but it was **not** the cause of the WebSocket breakage. The controlled experiments below show frpc 0.72.0 failing identically with compression enabled.

### Suspect #2: duplicate proxy registration

Two frpc containers registered proxies with **the same name and the same domain**, and one of them churned its control connection roughly every ten minutes, re-registering repeatedly. Intuitively, "two clients fighting over one proxy name" sounds exactly like the kind of thing that would destroy a WebSocket, which needs a stable, dedicated tunnel.

A traffic-attribution count from the frps logs settled it: of the ~400 recent connections to that proxy, **400 went to the primary container and 0 to the churning one.** frps was routing everything to whichever client had registered first and stayed stable; the duplicate registration was not splitting traffic at all. A comment in the config then revealed the churning container was a **deliberate off-site failover mirror**, kept to take over during a DNS failover. The thing I had nearly deleted as "redundant cleanup" was a disaster-recovery design.

> Lesson: before "cleaning up" configuration that looks duplicated, use traffic data to confirm whether it actually carries or steals traffic — then read the comments to check whether it was intentional.

## The controlled experiment: one variable at a time decides the root cause

With two variables in play (compression toggle, frpc version), the only trustworthy verdict comes from controlled comparison:

| frpc version | useCompression | WebSocket result |
|---|---|---|
| 0.70.0 | false | ✓ alive at 65s |
| 0.72.0 | false | ✓ all tests pass |
| 0.72.0 | **true** | ✗ **original failure fully reproduced** (dead at 0.0s after `101`; reused-connection requests die with no response) |

The third row is the decisive evidence: after aligning frpc to the exact same version as frps (0.72.0), flipping compression back on brought the original failure right back. **The root cause was compression itself; the version skew was mere coincidence.**

The experiment sequence is worth borrowing: first disable compression and verify the fix (one line, trivially reversible); then upgrade the binary to align versions; finally flip compression back on *alone* to force a reproduction and confirm the causal direction. Only when the reproduction succeeded did the conclusion truly close the loop.

## The fix — and its cost

**Fix:** set `transport.useCompression = false` on the proxy and restart frpc. One line changed, with a timestamped backup and a diff confirming the target line was the only modification.

**Cost:** the app behind this proxy ships a heavy first-screen JS bundle (tens of megabytes), and without tunnel compression the first load is slower. That is the necessary price for WebSocket stability.

**Compensation:** frp tunnel compression and HTTP-layer compression are different things. If bandwidth matters, enable gzip/brotli on the application payload at a reverse proxy inside the chain (Caddy/nginx). HTTP-layer compression does not have the destructive post-upgrade behavior of frp's tunnel compression — the two are not substitutes for each other.

## The reusable checklist

When you see "WebSocket broken through frp/reverse proxies, HTTP fine":

1. Check every **compression toggle** in the chain first (frp `useCompression`, proxy compression directives at each layer). WebSocket is extremely sensitive to post-upgrade frame handling.
2. Use raw sockets for **hop-by-hop isolation**, working from the inside out to locate the broken layer. Test all three modes: **fresh-connection upgrade, reused-connection upgrade, and post-upgrade persistence.**
3. A `101` response does not mean the connection is healthy. **Observation windows for persistence must cover the application's heartbeat interval.**
4. With multiple suspects, run a **single-variable comparison matrix** (three cells of a 2×2 here) and confirm causation through reproduction — never conclude from correlation.
5. Validate or eliminate every "loud" clue — version skew, duplicate registration — with **traffic-attribution data**.
6. Three rules for config changes: **guard-check the target line → timestamped backup → diff to confirm a minimal change.**
7. Write the conclusion back into the config as a comment ("do not enable compression: reason + date"), so the next person doesn't follow a stale comment, flip the toggle back on, and reintroduce the failure.

## Closing

The most counterintuitive part of this hunt: the fingerprint (HTTP fine, WebSocket dead on contact) pointed squarely at post-upgrade frame handling, yet both loud suspects — version skew and duplicate registration — were innocent. The real culprit was a compression toggle switched on to speed up the first page load, a bug that only manifests on long-lived streaming connections. Hop-by-hop isolation scoped the problem, the three-mode tests exposed its shape, and the controlled experiment nailed the cause. Three steps, and the root cause was beyond argument.