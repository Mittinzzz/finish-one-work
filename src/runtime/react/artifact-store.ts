import { randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { FinishError } from "../../shared/errors.js";

export interface ArtifactReference {
  id: string;
  path: string;
  bytes: number;
}

export interface ArtifactStore {
  save(taskId: string, kind: string, content: string): Promise<ArtifactReference>;
}

export class ArtifactPathError extends FinishError {
  public constructor(value: string) {
    super(`Invalid artifact path segment: ${value}`, "ARTIFACT_PATH_REJECTED");
  }
}

function safeSegment(value: string): string {
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/.test(value) || value === "." || value === "..") {
    throw new ArtifactPathError(value);
  }
  return value;
}

export class FileArtifactStore implements ArtifactStore {
  public constructor(private readonly rootPath: string) {}

  public async save(taskId: string, kind: string, content: string): Promise<ArtifactReference> {
    const id = randomUUID();
    const directory = join(this.rootPath, "artifacts", safeSegment(taskId));
    await mkdir(directory, { recursive: true });
    const path = join(directory, `${id}-${safeSegment(kind)}.txt`);
    await writeFile(path, content, "utf8");
    return { id, path, bytes: Buffer.byteLength(content) };
  }
}

export interface CompactObservation {
  text: string;
  artifact: ArtifactReference | null;
}

export async function compactObservation(
  store: ArtifactStore,
  taskId: string,
  kind: string,
  content: string,
  limit = 4_096,
): Promise<CompactObservation> {
  if (content.length <= limit) {
    return { text: content, artifact: null };
  }
  const artifact = await store.save(taskId, kind, content);
  const sampleLength = Math.max(256, Math.floor(limit / 2) - 128);
  const text = [
    content.slice(0, sampleLength),
    `\n…[已截断 ${content.length - sampleLength * 2} 字符，Artifact ${artifact.id}]…\n`,
    content.slice(-sampleLength),
  ].join("");
  return { text, artifact };
}
