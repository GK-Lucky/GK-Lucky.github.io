---
title: "Self-Hosted LLM Inference on AMD RDNA3: Radiance TP2 Across Two RX 7900 XTXs"
date: 2026-12-30 10:30:00 +0800
categories: [AI Infrastructure, LLM Inference]
tags: [radiance, rdna3, rocm, tensor-parallelism, p2p, rx-7900-xtx, quantization, troubleshooting]
description: "A production deployment log: Radiance 2.9.0 serving Qwen4-35B-A3B (IQ5R-MTP) on 2x RX 7900 XTX with tensor parallelism over PCIe P2P - no NCCL, no NVLink. Source build pinned to gfx1100, rad-convert container workflow, the radiance.yaml that fit in 24 GB per card, five real failures with root causes, and first-tier public benchmark numbers."
---

> *Sanitized account: all real IPs, ports, domains, hostnames, internal service names, and home paths have been replaced with placeholders. What remains is the deployment recipe, the failure history, and the reusable conclusions. Version baseline: Radiance 2.9.0 / ROCm 7.2.1 / Linux kernel 6.8.0-138.*

## TL;DR

A production deployment of **Radiance 2.9.0** serving **Qwen4-35B-A3B (IQ5R-MTP quantization)** on **2x AMD RX 7900 XTX (gfx1100, 24 GB each)** with **TP2 tensor parallelism over PCIe P2P** - no NCCL, no NVLink, no XGMI. The official Docker image is a dead end (the bundled `gfx11-generic` target costs ~3x on long contexts), so the engine is built from source with gfx1100 pinned; the HF checkpoint cannot be served directly and goes through `rad-convert` into a RAD2 container; and the ~38 GiB PLE n-gram table is streamed from disk instead of being mlocked. The post closes with five deployment failures and their root causes, plus benchmarks that sit in the first tier of public 7900 XTX results: 9.1-9.8k tok/s prefill, ~806 tok/s aggregate across 8 streams, 128K context.

## Background

**Radiance** is a self-hosted LLM inference framework (upstream: `StillDeadcode/radiance`) built around `libr3d`, a kernel library targeting AMD RDNA3. In practice `libr3d` covers `gfx1100..1103` (introduced in v1.14.0, rewritten to the RDNA3 wave-matrix spec in v1.16.0), and upstream has shipped native RDNA3 support since v2.7.0 (2026-12-08).

The deployment documented here: **Radiance 2.9.0, 2x RX 7900 XTX, TP2 + PCIe P2P, systemd-managed, OpenAI-compatible endpoint**, serving Qwen4-35B-A3B at IQ5R-MTP.

Why this shape - every point below is measured, not guessed:

- The Q5 trunk weights run 25.9-27.8 GB - more than a single 24 GB card holds. Single-GPU was never an option.
- On gfx1100, tensor-split pays off (~30% faster than single-card); layer-split is 32% *slower*. TP2 it is.
- Radiance's TP rides PCIe P2P directly - the all-reduce pushes into the peer's VRAM - with no NCCL / NVLink / XGMI dependency.
- Against another RDNA3 inference engine (PolyStrata), Radiance prefill is ~5.3x faster (fast HIP GDN prefill kernels). TP2 scaling efficiency: prefill ~2.0x (near-linear), decode ~1.56x (bounded by all-reduce communication).

Two version traps worth knowing up front:

- Official Radiance 2.5.0 / 2.6.0 **cannot serve this model on RDNA3** - the `libr3d` ops `trellis`, `hc_write_read`, `qsa_score`, and `mtp_enter` are missing.
- The official Docker image bundles only the `gfx11-generic` target, and libr3d built that way loses ~3x performance on long contexts. Upstream fixed this in v2.10.0 / v2.10.1, but issue #1339 reports a v2.10.0 regression on 2x gfx1100 TP2, and v2.11.0 carries a separate ~12% decode regression (issue #1481). Hence this deployment: **2.9.0 from source, gfx1100 pinned.**

## Hardware and software requirements

### Hardware

| Item | Requirement / measured |
|---|---|
| GPU | 2x AMD RX 7900 XTX (gfx1100 / RDNA3, 24 GB), ReBAR enabled (BAR Region 0 = 32 GB) |
| Interconnect | PCIe P2P (Gen4 x16), measured 23.8 GB/s read / 19.0 GB/s write |
| System RAM | 128 GB (the PLE table streams from disk and depends on page-cache hits) |
| Kernel prerequisites | `iommu=pt`, `CONFIG_HSA_AMD_P2P=y`, `PCI_P2PDMA=y`, large-BAR support |

### Software

- Ubuntu + ROCm 7.2.1 + HIP (Radiance 2.9.0 built from source, linking `libamdhip64.so.7`);
- cmake >= 3.24 - the distro's 3.22.1 lacks the `LINK_LIBRARY:WHOLE_ARCHIVE` genex and the build fails;
- glibc 2.35 + kernel 6.8 UAPI needs KFD header shims (see below);
- a self-built FFmpeg 6.1.2 - the engine's media/vision features depend on it, and a build configured with FFmpeg OFF rejects all media;
- CPU governor set to `performance` - this does not survive reboots, so it needs a boot-time script.

### A word on kernel versions

An unattended upgrade once installed kernel 6.8.0-149, whose AMDGPU regressions took the inference service down for ~8 minutes. The fix: make the known-good 6.8.0-138 the persistent GRUB default. **Pin your kernel in production; treat automatic upgrades with suspicion.**

## Deployment, step by step

### 1. Build from source

The official image ships `gfx11-generic` only, so you build from source with the RDNA3 target spelled out. The key parameters of the build script (sanitized):

```text
-DRAD_GPU_TARGETS='gfx1100'   # target architecture (libr3d supports gfx1100..1103)
FFmpeg OFF                    # media support instead comes from a self-built FFmpeg at runtime
-j8                           # parallel build
cmake --install build --prefix /opt/radiance
```

Three things that matter:

- **Install with `cmake --install` to `/opt/radiance`.** The engine's default plugin path is `/usr/local/share/radiance`; skipping the install step leaves you with a plugin-path error (troubleshooting #1 below).
- If the system ROCm lacks KFD headers (kernel-6.8 UAPI `stat.h` / `io_uring.h` are incompatible with glibc 2.35), drop three header shims (KFD symbols + UAPI headers) under `build/kfd-shim/linux`.
- **Do not upgrade the system ROCm to a new major (e.g. 10.x) just to build.** Other services on this machine are bound to ROCm 7.2.1, and an upgrade destabilizes all of them. The KFD shim is the low-risk alternative.

### 2. Convert the model

An HF checkpoint **cannot be served directly** - this model's PLE n-gram table (~38 GiB) needs container mapping, so the weights must first go through `rad-convert` into the `.rad` container format (RAD2):

```bash
rad-convert --max-ctx 8192 --max-tok 6144 ...
```

- Without `--max-ctx` / `--max-tok`, the defaults (max-num-batched-tokens 8192 x max-model-len 1048576/4 = 8192 MiB QSA plane) are unsupported and the conversion fails.
- `rad-convert --cpu` builds a BF16 reference container separately. This deployment keeps a 104 GiB BF16 reference around for future quantization-divergence re-measurements on other corpora; a re-measurement is just `kld-ref`, ~1 minute, no service downtime.

The container actually served here is a third-party conversion pack (with updated MTP weights): 63.64 GiB in RAD2, loaded as 2 weights / 76.30 GiB.

Quantization choice, measured on 201 wikitext-2 documents with the same engine: **IQ5R-MTP is the production pick** - KL mean 0.0293 nats, top-1 agreement 93.02%, PPL ratio 0.9995 (IQ5R 7.479 vs BF16 7.483): negligible loss. IQ8R (54.19 GiB, KL 0.1689) was rejected.

### 3. Service configuration (radiance.yaml)

The production-final configuration (deployed 2026-12-13; context window unified on 2026-12-21):

```yaml
# radiance.yaml (production-final values)
cards: [1, 3]              # GPU indices participating in TP (match your topology)
tp: 2                      # tensor parallelism
p2p: on                    # PCIe P2P
kv-cache-dtype: bf16       # BF16 KV cache
max-model-len: 131072      # 128K context (was 295000; unified to 128K for concurrency)
max-num-seqs: 8            # at most 8 concurrent streams
max-num-batched-tokens: 6144
num-speculative-tokens: 6  # MTP speculative decoding
draft-depth: adaptive
prefix-cache-mib: 4096
mm-max-patches: 2048
ngram-placement: disk      # PLE table streamed from disk (io_uring + page cache)
```

Notes on the non-obvious knobs:

- **`ngram-placement` must be `disk`.** The PLE table is ~38 GiB; `ram` (mlock) placement needs ~53 GiB of free memory, which the ~50 GiB used by another resident service on this machine rules out. Disk streaming (io_uring + page cache) works; the price is prose-heavy decode below the RAM-placement reference (~144-163 vs 224 tok/s).
- **`kv-cache-dtype: bf16`** sidesteps int8 cascade-error concerns entirely. If you ever want 262K context, you would need i8 KV - but first verify i8 KV support with `--check` and run the 262k probe (measured i8 quality cost is small: median KL 0.00309, top-1 91.95%), *then* change `max-model-len`, and keep the client-side window declaration in sync.
- **Window x concurrency is roughly constant.** The KV pool is ~845K tokens (bf16 KV + QSA sparse attention + GDN linear layers carried in recurrent state rather than per-token KV - ~23 KiB/token all-in). A 131K window fits ~6 full-window streams; 262K fits ~3.
- **VRAM sits at ~98.7%** (25.43 / 25.75 GB per card) - there is no headroom. If you see OOM, lower `max-model-len` first.

### 4. The systemd unit

```ini
# radiance.service (key environment variables, sanitized)
[Service]
Environment="LD_LIBRARY_PATH=/opt/rocm/lib:<FFMPEG_INSTALL>/lib"
Environment="RADIANCE_HOME=/opt/radiance/share/radiance"
# ExecStart points at the engine binary installed in step 1; -c takes the radiance.yaml path
```

- The service binds `<GPU_SERVER_IP>:<SERVICE_PORT>` - keep it on the LAN address and let a gateway face outward.
- `/metrics` (Prometheus) requires **Bearer authentication** by default (unlike vLLM); the monitoring side needs a token configured.
- The engine also exposes `/diagnostics`, a dashboard, and `POST /admin/max-in-flight` (dynamically adjust max in-flight concurrency) for ops tuning.
- Before go-live, confirm the CPU governor is `performance`.

### 5. Validate the deployment

- **Numerical correctness**: the RDNA3 kernels pass all four autodiagnose divergence tests (`greedy_determinism`, `op_repeat`, `op_oracle`, `prefix_cache`).
- **Quality**: WikiText-2 PPL = 7.48, 1.002x the BF16 reference.
- **Performance** (2x RX 7900 XTX, TP2, P2P):

| Metric | Measured |
|---|---|
| P2P bandwidth | 25.8 GB/s unidirectional mean |
| Prefill | 9.1-9.8k tok/s (cold 64K: 9,350 tok/s) |
| Single-stream decode | code 256 / reasoning 281 / prose 202 / json 226 / file_edit 260 / summarization 236 tok/s |
| 128K-deep decode | ~208 tok/s |
| Aggregate concurrency | 1 stream 261 / 2 streams 336 / 4 streams 494 / 8 streams 806 tok/s |
| TTFT | 3.1s (30K-token needle); 37ms on prefix-cache hit |
| Power | dual-card idle 16.6 W / load 495 W |

Against the public 2x R9700 (RDNA4) TP2 reference numbers this is parity or slightly ahead (single-stream decode ~235 vs 228.9; 8 streams 806 vs 876.6; 64K prefill 9,350 vs 9,976) - solidly first tier among public 7900 XTX results.

### 6. Rollback plan

The old inference container is kept for rollback:

```bash
systemctl stop radiance && docker start <LEGACY_CONTAINER>
```

Caveat: this deployment later **deleted the old model's rollback weights**, so one-click rollback to the old model is no longer possible. Before deleting old weights, make sure the new stack has run stably for long enough.

## Troubleshooting: what actually went wrong

Five real failures from the deployment:

| # | Symptom | Root cause | Fix |
|---|---|---|---|
| 1 | Engine reports a plugin-path error | Default plugin path is `/usr/local/share/radiance` | `cmake --install` to `/opt/radiance` + set `RADIANCE_HOME` |
| 2 | OOM while loading the model | `ram` placement for the PLE table needs ~38 GiB mlock; not enough free memory | `ngram-placement: disk` (io_uring + page-cache streaming) |
| 3 | All vision/media features missing | Build had FFmpeg OFF, which rejects all media | Self-built FFmpeg 6.1.2 added to `LD_LIBRARY_PATH` |
| 4 | Prometheus scrape returns 401 | `/metrics` requires Bearer auth | Configure a Bearer token on the monitoring side |
| 5 | Performance below expectations | CPU governor stuck at powersave | Switch to `performance` (not reboot-persistent; pin at boot) |

Other pitfalls, all hit for real:

- **Offline-mode device mapping.** `cards: [1, 3]` works in serve mode, but offline mode resolves it wrongly to device0+device1 and OOMs. Fix: set `ROCR_VISIBLE_DEVICES=1,3` and change the config to `cards: [0, 1]`.
- **Kernel upgrades can take you down suddenly.** See the kernel-version warning above; pin a known-good kernel.
- **Client-side 422s.** After changing the engine's context window (`-c` / `max-model-len`), the client's model config must change too, or its window check (a fuse) rejects requests with 422. We once had a client allowing 295000 while the engine refused at 131072; the fallback is to align the service window.
- **rad-convert failures.** The default QSA plane size is unsupported; pass `--max-ctx 8192 --max-tok 6144`.
- **Benchmark jitter.** Temperature (35-91 degC), auto performance level, and host load all move the numbers. Clean comparisons need `--diagnose-runs 5+` and a pinned `power_dpm_force_performance_level`.
- **Upstream issue #1239.** AR initialization allocates fine-grained VRAM outside the VRAM budget; OOM becomes `RAD_E_DEVICE` with no retry - expect init failures when VRAM is nearly full.
- **PCIe topology skews the numbers.** When multiple cards hang off a PCIe switch sharing an uplink, treat bandwidth figures as order-of-magnitude guidance, not expectations for a direct-link topology.

## Operational notes

- **Don't tweak the validated config.** TP2, P2P, the MTP speculative parameters, prefix-cache, and checkpoint slots are on an explicit "do not touch" list - further changes have tiny marginal upside and real regression risk.
- **Co-tenant red lines.** The other resident services on this machine (heavy VRAM and RAM users) are untouchable; Radiance's resource plan - especially the PLE placement choice - assumes they stay.
- **ROCm upgrades.** The source build links `libamdhip64.so.7` through `/opt/rocm/lib` alternatives, so it should survive ROCm 7.2.x minor upgrades; a major upgrade (e.g. 10.x) means rebuilding Radiance and a full regression pass.
- **Prefix cache is worth it.** Profile-level tuning (checkpoint-policy, prefix-cache TTL, etc.) cut follow-up TTFT from 0.25-0.33s to 0.067-0.10s (full prefix-cache hit, refills=0). Cold-request decode speed is insensitive to this (differences within noise).
- **TTFT degrades under concurrency.** A 16K prompt arriving during 4-stream decode saw TTFT 3.43s vs 1.68s idle; stalls on concurrent streams can be 10x+. Leave headroom in capacity planning.
- **Long-context prefill reference.** A 129,777-token prompt gave TTFT 14.2s @ 9.1K tok/s; decode at 130K depth runs 208 tok/s (~10% below the ~230 at shallow depth).
- **TP3 has prerequisites.** It needs a free whole card's VRAM and ample host RAM; with three cards at 98% and ~17 GiB of host RAM left, TP3 testing was off the table.

## Sanitization notes

The following categories of sensitive information were sanitized in this document (types only; original values are not listed):

| Category | Treatment |
|---|---|
| Internal server codenames / hostnames | Replaced with generic references ("the GPU inference server") |
| Private IPs and service ports | Replaced with `<GPU_SERVER_IP>`, `<SERVICE_PORT>` placeholders |
| Internal domains (admin UI, gateway) | Removed entirely (not relevant to the topic) |
| Personal usernames and home paths | Replaced with `<USER_HOME>`, `<FFMPEG_INSTALL>` placeholders |
| Internal service names (other resident inference services, legacy container names) | Genericized ("the legacy inference container", "another resident service") |
| Third-party model-pack provenance | Genericized to "a third-party conversion pack" |
| Auth credentials (Bearer tokens, etc.) | Only the fact that auth is required is kept; no credential values |