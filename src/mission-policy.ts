import { createHash, randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { lstat, mkdir, open, rename, rm } from "node:fs/promises";
import { isAbsolute, join, resolve } from "node:path";
import Ajv from "ajv";
import { z } from "zod";

const launchFile = ".workflow-launch.json";
const resultFile = ".workflow-result.json";
const stopFile = ".swarm-stop";
const maxTimeoutMs = 2_147_483_647;

function isObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const absolutePath = z.string().refine(path => isAbsolute(path) && !path.includes("\0"), "Expected an absolute path");
const policySchema = z.object({
  name: z.string().refine(name => name.trim().length > 0, "Expected a nonempty workflow name"),
  codePath: absolutePath,
  sha256: z.string().regex(/^[0-9a-f]{64}$/i),
  inputSchema: z.union([z.custom<Record<string, unknown>>(isObject), z.boolean()]),
  timeoutMs: z.number().int().min(1).max(maxTimeoutMs),
}).strict();

function hasCode(error: unknown, code: string) {
  return (error as NodeJS.ErrnoException).code === code;
}

async function exists(path: string) {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if (hasCode(error, "ENOENT")) return false;
    throw error;
  }
}

async function requirePrivateDirectory(path: string) {
  const stat = await lstat(path);
  if (!stat.isDirectory() || stat.uid !== process.getuid?.() || (stat.mode & 0o077) !== 0) {
    throw new Error(`Expected a private directory owned by the runner user: ${path}`);
  }
}

async function syncDirectory(path: string) {
  const directory = await open(path, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    await directory.sync();
  } finally {
    await directory.close();
  }
}

async function readCode(path: string, sha256: string) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    if (!(await file.stat()).isFile()) throw new Error("Workflow code must be a regular file");
    const bytes = await file.readFile();
    if (createHash("sha256").update(bytes).digest("hex") !== sha256.toLowerCase()) {
      throw new Error("Workflow code SHA-256 does not match WORKFLOW_MISSION_POLICY");
    }
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
  } finally {
    await file.close();
  }
}

export function loadMissionPolicy(raw: string, root: string | undefined) {
  try {
    const { name, codePath, sha256, inputSchema, timeoutMs } = policySchema.parse(JSON.parse(raw));
    const workspace = resolve(absolutePath.parse(root));
    const ajv = new Ajv({ addUsedSchema: false, ownProperties: true });
    const validate = ajv.compile(inputSchema);
    if ("$async" in validate && validate.$async) throw new Error("inputSchema must validate synchronously");
    const stopRequested = () => exists(join(workspace, stopFile));

    return {
      name,
      workspace,
      timeoutMs,
      stopRequested,
      async prepare(missionId: string, input: Record<string, unknown>) {
        if (!validate(input)) throw new Error(`Invalid workflow input: ${ajv.errorsText(validate.errors)}`);
        // JSON-RPC numbers can overflow JavaScript's finite range on decoding.
        JSON.stringify(input, (_key, value: unknown) => {
          if (typeof value === "number" && !Number.isFinite(value)) {
            throw new Error("Invalid workflow input: expected finite JSON numbers");
          }
          return value;
        });
        await requirePrivateDirectory(workspace);
        const claimPath = join(workspace, launchFile);
        const alreadyClaimed = "Mission launch already claimed for WORKFLOW_WORKSPACE_ROOT";
        if (await exists(claimPath)) throw new Error(alreadyClaimed);
        if (await stopRequested()) throw new Error("Mission launch cancelled by .swarm-stop");
        const code = await readCode(codePath, sha256);

        try {
          const claim = await open(claimPath, "wx", 0o600);
          try {
            await claim.writeFile(JSON.stringify({ missionId }));
            await claim.sync();
          } finally {
            await claim.close();
          }
          await syncDirectory(workspace);
        } catch (error) {
          if (hasCode(error, "EEXIST")) throw new Error(alreadyClaimed);
          throw new Error("Cannot establish mission launch claim; launch is fenced if the claim exists", { cause: error });
        }

        if (await exists(join(workspace, resultFile))) {
          throw new Error("Mission launch fenced by an existing terminal receipt");
        }
        await Promise.all(["notes", "data", "artifacts"].map(async name => {
          const path = join(workspace, name);
          await mkdir(path, { mode: 0o700 }).catch(error => {
            if (!hasCode(error, "EEXIST")) throw error;
          });
          await requirePrivateDirectory(path);
        }));
        if (await stopRequested()) throw new Error("Mission launch cancelled by .swarm-stop");
        return code;
      },
      async recordResult(missionId: string, status: "completed" | "failed" | "interrupted") {
        const temporary = join(workspace, `.${randomUUID()}.workflow-result.tmp`);
        const file = await open(temporary, "wx", 0o600);
        try {
          try {
            await file.writeFile(JSON.stringify({ missionId, status }));
            await file.sync();
          } finally {
            await file.close();
          }
          await rename(temporary, join(workspace, resultFile));
          await syncDirectory(workspace);
        } finally {
          await rm(temporary, { force: true });
        }
      },
    };
  } catch (error) {
    throw new Error(`Invalid WORKFLOW_MISSION_POLICY or WORKFLOW_WORKSPACE_ROOT: ${error}`, { cause: error });
  }
}

export type MissionPolicy = ReturnType<typeof loadMissionPolicy>;
