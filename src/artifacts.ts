import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, rename, unlink } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { Artifacts } from "./contract";

const simpleName = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,254}$/;
const referencePattern = /^artifact:([0-9a-f]{64}):([A-Za-z0-9_-]{1,340})$/;

function validName(name: unknown): name is string {
  return typeof name === "string" && simpleName.test(name) && !name.endsWith(".") &&
    !/^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(name);
}

function artifactStore(workspace: string, missionId: string) {
  if (typeof missionId !== "string" || !missionId.trim() ||
      typeof workspace !== "string" || !workspace.trim() || workspace.includes("\0")) {
    throw new TypeError("Artifact workspace and mission ID are required");
  }
  const mission = resolve(workspace);
  const root = join(mission, "artifacts");
  const scope = createHash("sha256").update(JSON.stringify([root, missionId])).digest("hex");
  const reference = (name: string) => `artifact:${scope}:${Buffer.from(name).toString("base64url")}`;

  async function withRoot<T>(operation: (directory: string, verify: () => Promise<void>) => Promise<T>) {
    const originalMission = await lstat(mission);
    const original = await lstat(root);
    if (!originalMission.isDirectory() || !original.isDirectory()) {
      throw new Error("Mission workspace and artifact root must be directories");
    }

    async function verify() {
      const currentMission = await lstat(mission);
      const current = await lstat(root);
      if (!currentMission.isDirectory() || currentMission.dev !== originalMission.dev ||
          currentMission.ino !== originalMission.ino ||
          !current.isDirectory() || current.dev !== original.dev || current.ino !== original.ino) {
        throw new Error("Mission workspace or artifact root changed during access");
      }
    }

    if (process.platform !== "linux") {
      const result = await operation(root, verify);
      await verify();
      return result;
    }

    // Pin both directories so replacements cannot redirect file operations.
    const flags = constants.O_DIRECTORY | constants.O_NOFOLLOW;
    const workspaceDirectory = await open(mission, flags);
    try {
      const actualMission = await workspaceDirectory.stat();
      if (actualMission.dev !== originalMission.dev || actualMission.ino !== originalMission.ino) {
        throw new Error("Mission workspace changed during access");
      }
      const directory = await open(`/proc/self/fd/${workspaceDirectory.fd}/artifacts`, flags);
      try {
        const actual = await directory.stat();
        if (actual.dev !== original.dev || actual.ino !== original.ino) {
          throw new Error("Artifact root changed during access");
        }
        await verify();
        const result = await operation(`/proc/self/fd/${directory.fd}`, verify);
        await verify();
        return result;
      } finally {
        await directory.close();
      }
    } finally {
      await workspaceDirectory.close();
    }
  }

  async function read(name: string, contents: boolean) {
    if (!validName(name)) throw new TypeError("Invalid artifact name");
    return withRoot(async (directory, verify) => {
      const path = join(directory, name);
      const original = await lstat(path);
      if (!original.isFile()) throw new Error("Artifact must be a regular file");
      await verify();
      const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const actual = await file.stat();
        if (!actual.isFile() || original.dev !== actual.dev || original.ino !== actual.ino) {
          throw new Error("Artifact changed during access");
        }
        return contents ? await file.readFile() : undefined;
      } finally {
        await file.close();
      }
    });
  }

  const artifacts: Artifacts = {
    async id(name) {
      await read(name, false);
      return reference(name);
    },
    async get(id) {
      const match = typeof id === "string" ? referencePattern.exec(id) : null;
      if (!match || match[1] !== scope) throw new TypeError("Invalid artifact reference for this mission");
      const name = Buffer.from(match[2], "base64url").toString("utf8");
      if (reference(name) !== id) throw new TypeError("Invalid artifact reference");
      return (await read(name, true))!;
    },
    async put(name, data) {
      if (!validName(name)) throw new TypeError("Invalid artifact name");
      if (typeof data !== "string" && !(data instanceof Uint8Array)) {
        throw new TypeError("Artifact data must be text or bytes");
      }
      return withRoot(async (directory, verify) => {
        const path = join(directory, name);
        const temp = join(directory, `.workflow-${randomUUID()}.tmp`);
        await verify();
        const file = await open(temp, "wx", 0o600);
        try {
          try {
            await file.writeFile(data);
          } finally {
            await file.close();
          }
          const current = await lstat(path).catch(error => {
            if (error.code === "ENOENT") return undefined;
            throw error;
          });
          if (current && !current.isFile()) throw new Error("Artifact must be a regular file");
          await verify();
          await rename(temp, path);
          return reference(name);
        } finally {
          await unlink(temp).catch(error => {
            if (error.code !== "ENOENT") throw error;
          });
        }
      });
    },
  };

  async function list() {
    return withRoot(async directory => {
      const entries = await readdir(directory, { withFileTypes: true });
      return entries.filter(entry => validName(entry.name) && entry.isFile())
        .map(({ name }) => ({ name, id: reference(name) }))
        .sort((a, b) => a.name < b.name ? -1 : a.name === b.name ? 0 : 1);
    });
  }

  return { artifacts, list };
}

export function createArtifacts(workspace: string, id: string): Artifacts {
  return artifactStore(workspace, id).artifacts;
}

export function listArtifacts(workspace: string, id: string): Promise<{ name: string; id: string }[]> {
  return artifactStore(workspace, id).list();
}
