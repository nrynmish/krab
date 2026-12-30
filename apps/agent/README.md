# KRAB Worker

A desktop app that lets a computer build PDFs for KRAB projects. It asks the KRAB server for work while you allow it, compiles in an isolated Docker container and sends back the log and the PDF.

It is a prototype without signed releases. It has been built and run on Ubuntu 24.04. Nobody has run it on Windows or macOS yet.

## Install

You need a local Docker Engine with Linux containers and with CPU and memory limits. Your user must be allowed to use it.

There are no published downloads. To build a Debian package you need a current Rust toolchain, the [Tauri 2 dependencies](https://v2.tauri.app/start/prerequisites/) and `cargo install tauri-cli --locked`. Then, in `apps/agent/src-tauri`:

```sh
cargo tauri build --bundles deb
sudo apt install "./target/release/bundle/deb/KRAB Worker_0.1.0_amd64.deb"
```

The package needs WebKitGTK 4.1 and GTK 3, which apt installs. It starts only on systems with a C library at least as new as that of the computer that built it. The program contains the paths of the source files on that computer, so share packages from CI rather than your own. The manual workflow **Desktop packages** builds a `.deb` and an AppImage on Ubuntu 22.04 and a Windows installer, all unsigned. It has not run yet.

Open the app and choose **Install managed TeX Live**. This pulls the pinned TeX Live image from public GHCR, which Docker keeps. The image takes about 9 GB of disk space. A TeX installation on the computer itself is only reported, not used.

## Pair

1. Sign in to KRAB in your normal browser and choose **Computers → Connect a computer**. Google and GitHub sign-in happen only there. Google refuses to sign in inside an app's embedded browser, and the app never sees your account.
2. Paste the code into the app and choose **Contribute**.

The code works once, within ten minutes, and only the newest one works. The app exchanges it for a key of its own. The computer then appears under **Computers** with its host name and may build for every project that you own or edit at that moment, one build at a time, oldest first. It gets the sources of these projects, so connect only computers you trust.

A project's **Workers** dialog also offers **Pair computer**. That code is itself a permanent key for this one project. It works on several computers and until an owner of the project revokes it.

## Contribute, pause, disconnect

- **Contribute** checks Docker and all three engines, then asks for work until you pause or close the app. The app never starts to contribute by itself, also not after a restart.
- **Pause** stops a running build and returns it to the queue. The pairing stays, and **Resume** continues.
- **Disconnect** stops as well, removes the computer from your account and deletes the key. If the server cannot be reached, the key is deleted all the same and the app asks you to remove the computer on the website. The code of a single project stays valid until an owner revokes it.
- Removing the computer on the website, or losing the role of owner or editor in a project, ends its build there at once. An owner cannot remove somebody else's computer, only change that person's role. The app is told that it was removed, deletes its key and asks for a new code.

A build continues through short network failures, and a finished PDF is kept and sent again, but only while the server reserves the build for this computer. If that cannot be confirmed for 25 seconds, the build stops. If Docker stops, the image is missing, a container cannot start or the computer is too hot, the build goes back to the queue and the app asks for more work only after a health check has passed. Closing the app releases a running build and removes its container.

## When something is wrong

Only the server's explicit answer that the key was revoked deletes the pairing. Everything else leaves it as it is, on disk too.

| The app says                                          | Meaning                                                                                                         | What to do                                                                |
| ----------------------------------------------------- | --------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------- |
| Pairing revoked                                       | The computer was removed, or an owner revoked the project's code                                                | Connect again with a new code                                             |
| Does not recognize this computer right now            | The server does not know the key at the moment, for example while a new version replaces an old one             | Nothing. The app asks again after 5 to 60 seconds, for about five minutes |
| Does not recognize this computer. The pairing is kept | The same for longer than that. The app has stopped asking                                                       | **Resume** later. If it stays, **Disconnect** and connect again           |
| Does not answer like KRAB                             | Another page answers at this address, or a server that is too old. The app asks for about five minutes here too | The same                                                                  |
| Access denied                                         | The server refuses this computer                                                                                | **Resume** to try again                                                   |
| Coordinator unreachable, or not responding            | The network or the server failed                                                                                | Nothing. The app tries again until you pause, at most once a minute       |

**Disconnect** works in each of these states. It always deletes the key here, and says so if the computer has to be removed on the website as well.

## Where the key is kept

In `pairing.json` in the app's configuration folder: `~/.config/org.krab.worker` on Linux, `%APPDATA%\org.krab.worker` on Windows. It holds the server's address, the key and the computer's name. On Linux only your user can read it (mode 0600). On Windows it has the permissions of your profile. It is not encrypted, so whoever can read your files can use the key until you remove the computer on the website.

The app accepts only `https` servers, except `http://127.0.0.1` for development.

## Isolation and limits

Compilation uses a fixed Python program inside the container. The app passes the sources over standard input and mounts no folder of the computer. The container runs as an unprivileged user with a read-only file system, a temporary file system of 384 MiB, no network, no capabilities, 0.4 CPU cores, 1 GiB of memory and at most 64 processes. The app never runs TeX outside it.

| Limit                                       | Value                    |
| ------------------------------------------- | ------------------------ |
| LaTeX, the container, the app's wait for it | 110, 120 and 125 seconds |
| Inputs of a build                           | 200 files and 48 MiB     |
| Free memory needed to ask for work          | 1.5 GiB                  |
| Temperature at which it stops (Linux only)  | 85 °C                    |

The container ends when the app does, even after a crash, because its input closes. Every other Docker command has a time limit too. The server trusts paired computers to return correct PDFs.

The app writes one line to standard error for each failed request: the operation, the kind of failure, and what happens next. It never writes codes, keys, the server's address or anything from a document. Windows release builds have no console, so these lines are not visible there.

## Tests

- `cargo test` in `src-tauri` runs the app's logic against a local server and a script in place of Docker.
- `cargo test -- --ignored isolation` uses Docker and the managed image.
- `python3 -m unittest discover apps/agent/sandbox` tests the program inside the container.
- `node --import tsx scripts/worker-e2e.ts` runs the worker, a coordinator and Docker with a proxy that injects network failures. One scenario runs an old version from the git history in between. It takes about three minutes.
