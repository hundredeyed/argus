## Purpose

`files` shows a folder and what git sees changed in it, on this machine or on any machine herdr-core reaches: a
folder's entries, a text file, the changed files with the lines added and removed, and one file's diff. A client uses
it to show the files an agent works on, wherever the agent runs, without reaching that machine itself.

## Problem

A client that shows an agent's working folder (a file tree, the changed files, a diff) would otherwise need its own
way onto the agent's machine: ssh, a mount, a second daemon. herdr-core already runs commands and reads files on every
machine it reaches; this module puts the few calls a file view needs behind four endpoints, so a remote folder is read
exactly like a local one.

## Concepts

- **Machine.** `on` names a machine of herdr-core's `machine.list`; without it, the machine the Argus server runs on.
  Everything this module does runs there, through the terminals module: `ls`, `git` and herdr-core's `file.read`.
- **Path.** Always absolute, on that machine. Answers give absolute paths too.
- **Change.** A file git sees as different from `HEAD` under the folder asked about (its subtree only): `status` is
  `M` modified, `A` added, `D` deleted, `R` renamed (with `from`), `C` copied, `U` in conflict, `?` untracked;
  `added` and `removed` are lines, left out for binary and untracked files. `root` is the repository's top folder,
  `null` outside a repository.

## Examples

A folder (folders first, dot files included, `.git` left out):

```sh
curl -s -H "Authorization: Bearer $(argus token)" -H 'Content-Type: application/json' \
  -d '{"path":"/home/me/app"}' http://127.0.0.1:7700/api/files/files.list
```

```json
{ "path": "/home/me/app", "entries": [{ "name": "src", "type": "dir" }, { "name": "package.json", "type": "file" }] }
```

What changed under it, on a machine herdr-core reaches:

```sh
curl -s -H "Authorization: Bearer $(argus token)" -H 'Content-Type: application/json' \
  -d '{"path":"/srv/app","on":"box"}' http://127.0.0.1:7700/api/files/files.status
```

```json
{
  "path": "/srv/app",
  "root": "/srv/app",
  "branch": "main",
  "changes": [
    { "path": "/srv/app/src/auth.ts", "status": "M", "added": 12, "removed": 3 },
    { "path": "/srv/app/notes.md", "status": "?" }
  ]
}
```

One file's diff (`{"path":"/srv/app/src/auth.ts","on":"box"}` to `files.diff`) answers
`{ "path", "diff": "diff --git a/src/auth.ts b/src/auth.ts\n...", "truncated": false }`; an untracked file comes as all
added. `files.read` answers a text file's `text`, its `lines` and whether it was cut (`truncated`). `files.image`
answers a picture file (png, jpeg, gif or webp, told by how its bytes begin, 8 MB at most): its `mimeType`, its
`bytes` and its `data` in base64, for a client to show a picture an agent made or names in its answer; 415
`FILES_NOT_AN_IMAGE` for a file that is no picture, 413 `FILES_TOO_LARGE` for a larger one.

## API for other modules

```ts
const { files } = app.modules // with "files" in argus.needs.modules
const listing = await files.list('/home/me/app') // { path, entries: [{ name, type: 'dir' | 'file' }] }
const status = await files.status('/srv/app', 'box') // { path, root, branch, changes: [...] }
```

Both reject as the routes refuse: an error with `statusCode` and `code` (`FILES_NOT_FOUND`, `FILES_MACHINE_UNKNOWN`,
`FILES_UNAVAILABLE`, ...).

## Events

None. A client that wants to follow changes asks `files.status` again, for instance when an agent ends a turn
(`agent.events` of the terminals module).

## Settings

None.

## Storage

None: nothing is kept, every answer is read from the machine when it is asked for.

## Failure modes

- A folder that is not there, or cannot be listed: 404 `FILES_NOT_FOUND` with `ls`'s own words.
- An unknown machine: 404 `FILES_MACHINE_UNKNOWN`; a missing file for `files.read`: 404 `FILES_NOT_FOUND`; a file
  that is not text: 400 `FILES_NOT_TEXT`.
- herdr-core not connected: 503 `FILES_UNAVAILABLE`; any other herdr-core error: 502 `FILES_<KIND>`.
- Outside a repository `files.status` is not an error: `root` and `branch` are `null`, `changes` empty; `files.diff`
  of a file outside one answers an empty diff.
- Each command may run for 20 s on its machine; a diff is cut at 400 000 characters and a file at 5 000 lines
  (`truncated`).
- The terminals module disabled or failed: this module does not start (it needs it).

## Security

It reads any folder and file the user who runs herdr-core can, on every machine herdr-core reaches, for any holder of
the Argus token: the same reach as the terminals module it goes through (whose `machine.exec` and `file.read` could do
it anyway). It writes nothing and runs only `ls` and read-only `git` commands, with the path as an argument, never
through a shell.

## Not for

- Editing files: use the terminals module's `file.write` and `file.edit`, or ask the agent.
- Large or binary files: a file is read as text, 5 000 lines at most.
- Watching a folder: there is no file watching; ask again.
