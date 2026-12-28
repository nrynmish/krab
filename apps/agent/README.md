# KRAB Worker prototype

The desktop app requires a current Rust toolchain, Tauri 2 platform dependencies and a working Docker Engine with Linux containers and CPU and memory enforcement. Use a local engine. Build from `apps/agent/src-tauri` with `cargo build --release --features custom-protocol`. No installer or signed releases are provided.

1. Start Docker and open KRAB Worker. Choose **Install managed TeX Live** to build a full Debian TeX Live image. Host TeX detection is informative. A host installation cannot yet be reused inside the sandbox.
2. In the web project, go to **Builds → Manage workers → Pair computer**. Paste the entire private pairing code into the app. Never send it to another person. The credential authorizes fetching project snapshots and returning build results. Pair only trusted machines.
3. Choose **Contribute**. The app checks all three engines, polls while running and retries after connection failures. Leave the app minimized to contribute. Pause stops polling and requests termination of active work. Disconnect clears the code in memory. The project owner can revoke it on the server. Restarting the app requires the code again.
4. To test with a real image, run the manual TeX Live workflow or follow its commands locally. Use only test projects until resource isolation, network restrictions, timeouts and platform compatibility have been verified on the actual host.

Compilation uses a fixed Python entrypoint inside the container. The Rust host passes JSON over standard input. There are no host project mounts. Output is a log and optionally a PDF. The container runs as an unprivileged user with a read-only root filesystem, a bounded temporary filesystem, no external networking, no extra capabilities, a 0.4-core quota, a 1 GiB memory cap and a 64-process cap. The inner build times out after 110 seconds. The host also monitors the lease and Linux thermal zones. The agent never falls back to running TeX on the host.
