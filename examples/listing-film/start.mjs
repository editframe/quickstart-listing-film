#!/usr/bin/env node
// Runs the listing-film example: joins one property's walkthrough clips into a
// single upload, runs the pipeline on it and collects the results.
//
//   node examples/listing-film/start.mjs [--fresh] [--upload-only]
//
// A pipeline run processes one input file, and only an llm step that sees
// every room can choose and order them, so the clips that example.json's
// `walkthrough.clips` lists are joined back to back, as an agent's upload app
// would join them, and uploaded to the organization (an earlier upload with
// the same MD5 is reused). The group then runs on that file, and
// run-example.mjs --group polls it, approves reviews and collects the outputs;
// the collected summary names the joined walkthrough as each run's source so
// the judge can watch it. --upload-only prints the walkthrough's file id, for
// render-template.mjs. Requests authenticate with EDITFRAME_TOKEN against
// EDITFRAME_HOST (default https://editframe.com); ffmpeg runs in the
// linuxserver/ffmpeg image.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { mkdir, readFile, rename, stat, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

import { cacheDirectory, fetchSources } from "../scripts/fetch-sources.mjs";
import { resolveTemplates } from "../scripts/run-example.mjs";

const DIRECTORY = path.dirname(fileURLToPath(import.meta.url));
const SLUG = path.basename(DIRECTORY);
const FFMPEG_IMAGE = "linuxserver/ffmpeg:latest";
const CHUNK_BYTES = 8 * 1024 * 1024;

function api(env) {
  const token = env.EDITFRAME_TOKEN;
  if (!token) throw new Error("Set EDITFRAME_TOKEN to an API key of the organization.");
  const host = (env.EDITFRAME_HOST ?? "https://editframe.com").replace(/\/$/, "");
  return async (method, route, body, headers = {}) => {
    const options = {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        ...(body instanceof Uint8Array ? {} : { "Content-Type": "application/json" }),
        ...headers,
      },
      body: body === undefined || body instanceof Uint8Array ? body : JSON.stringify(body),
    };
    for (let attempt = 1; ; attempt++) {
      const response = await fetch(`${host}${route}`, options);
      const text = await response.text();
      if (response.ok) return { status: response.status, data: text ? JSON.parse(text) : null };
      if ((response.status >= 500 || response.status === 429) && attempt < 4) {
        await new Promise((resolve) => setTimeout(resolve, 2000 * attempt));
        continue;
      }
      throw Object.assign(new Error(`${method} ${route}: ${response.status} ${text}`), {
        status: response.status,
      });
    }
  };
}

/** Joins the clips, re-encoded to one H.264 stream without their silent audio. */
async function joinClips(paths, target) {
  if (await stat(target).catch(() => null)) return target;
  const list = `${target}.txt`;
  await writeFile(list, paths.map((file) => `file '${file}'\n`).join(""));
  const directories = [
    ...new Set([path.dirname(target), ...paths.map((file) => path.dirname(file))]),
  ];
  execFileSync(
    "docker",
    [
      "run",
      "--rm",
      "--user",
      `${process.getuid()}:${process.getgid()}`,
      ...directories.flatMap((directory) => ["-v", `${directory}:${directory}`]),
      "--entrypoint",
      "ffmpeg",
      FFMPEG_IMAGE,
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      list,
      "-map",
      "0:v:0",
      "-an",
      "-c:v",
      "libx264",
      "-preset",
      "medium",
      "-crf",
      "16",
      "-pix_fmt",
      "yuv420p",
      "-g",
      "30",
      "-map_metadata",
      "-1",
      "-movflags",
      "+faststart",
      `${target}.partial.mp4`,
    ],
    { stdio: ["ignore", "inherit", "inherit"] },
  );
  await rename(`${target}.partial.mp4`, target);
  return target;
}

/** The organization's file with the walkthrough's MD5, uploaded now when there is none. */
async function uploadWalkthrough(request, file, filename, log) {
  const bytes = await readFile(file);
  const md5 = createHash("md5").update(bytes).digest("hex");
  let record = await request("GET", `/api/v1/files/md5/${md5}`)
    .then(({ data }) => data)
    .catch((error) => {
      if (error.status === 404) return null;
      throw error;
    });
  if (!record || record.status === "failed") {
    ({ data: record } = await request("POST", "/api/v1/files", {
      filename,
      type: "video",
      byte_size: bytes.length,
      md5,
    }));
    log(`uploading ${filename} as file ${record.id}`);
    for (let start = 0; start < bytes.length; start += CHUNK_BYTES) {
      const chunk = bytes.subarray(start, Math.min(bytes.length, start + CHUNK_BYTES));
      await request("POST", `/api/v1/files/${record.id}/upload`, chunk, {
        "Content-Range": `bytes=${start}-${start + chunk.length - 1}/${bytes.length}`,
        "Content-Type": "application/octet-stream",
      });
    }
  }
  for (;;) {
    const { data } = await request("GET", `/api/v1/files/${record.id}`);
    if (data.status === "ready") return data;
    if (data.status === "failed") throw new Error(`File ${record.id} failed to process.`);
    await new Promise((resolve) => setTimeout(resolve, 3000));
  }
}

async function pipelineVersion(request, name, definition, log) {
  const pipelines = [];
  let cursor;
  do {
    const query = cursor ? `?limit=100&cursor=${encodeURIComponent(cursor)}` : "?limit=100";
    const { data } = await request("GET", `/api/v1/pipelines${query}`);
    pipelines.push(...data.pipelines);
    cursor = data.next_cursor;
  } while (cursor);
  const existing = pipelines.find((candidate) => candidate.name === name);
  if (!existing) {
    const { data } = await request("POST", "/api/v1/pipelines", { name, definition });
    log(`created pipeline ${name} ${data.id} version ${data.latest_version.version}`);
    return { pipelineId: data.id, version: data.latest_version.version };
  }
  const { status, data } = await request(
    "POST",
    `/api/v1/pipelines/${existing.id}/versions`,
    definition,
  );
  log(`${status === 201 ? "created" : "reusing"} ${name} version ${data.version}`);
  return { pipelineId: existing.id, version: data.version };
}

async function main() {
  const { values } = parseArgs({
    options: {
      fresh: { type: "boolean", default: false },
      "upload-only": { type: "boolean", default: false },
    },
  });
  const log = (message) => process.stderr.write(`${message}\n`);
  const request = api(process.env);
  const config = JSON.parse(await readFile(path.join(DIRECTORY, "example.json"), "utf8"));
  const sources = JSON.parse(await readFile(path.join(DIRECTORY, "sources.json"), "utf8"));
  const walkthrough = config.walkthrough;
  const clips = walkthrough.clips.map((id) => {
    const item = sources.items.find((candidate) => candidate.id === id);
    if (!item) throw new Error(`sources.json has no ${id}.`);
    return item;
  });
  const { paths, failures } = await fetchSources(clips, { log });
  if (failures.length > 0) throw new Error(JSON.stringify(failures));
  const key = createHash("sha256")
    .update(JSON.stringify(clips.map((item) => item.sha256)))
    .digest("hex")
    .slice(0, 16);
  const joinedDirectory = path.join(cacheDirectory(), "joined");
  await mkdir(joinedDirectory, { recursive: true });
  const joined = await joinClips(
    clips.map((item) => paths[item.id]),
    path.join(joinedDirectory, `${walkthrough.id}-${key}.mp4`),
  );
  const file = await uploadWalkthrough(request, joined, walkthrough.filename, log);
  if (values["upload-only"]) {
    process.stdout.write(`${JSON.stringify({ file_id: file.id, path: joined })}\n`);
    return;
  }

  const definition = JSON.parse(await readFile(path.join(DIRECTORY, "pipeline.json"), "utf8"));
  const resolved = await resolveTemplates(definition, DIRECTORY, async (template) => {
    const { status, data } = await request("POST", "/api/v1/pipelines/templates", {
      ...template,
      name: `${SLUG}-${template.name}-${createHash("sha256")
        .update(JSON.stringify([template.html, template.data_schema]))
        .digest("hex")
        .slice(0, 8)}`,
    });
    log(`${status === 201 ? "registered" : "reusing"} template ${data.name} ${data.id}`);
    return data.id;
  });
  const { pipelineId, version } = await pipelineVersion(request, config.name, resolved, log);
  const groupKey = createHash("sha256")
    .update(JSON.stringify([pipelineId, version, file.id, values.fresh ? Date.now() : null]))
    .digest("hex");
  const { data: group } = await request(
    "POST",
    "/api/v1/pipeline-groups",
    {
      pipeline_id: pipelineId,
      version,
      runs: [{ file_id: file.id, external_id: walkthrough.id }],
      close: true,
      max_in_flight: config.max_in_flight ?? 1,
      metadata: { example: SLUG },
    },
    { "Idempotency-Key": `example:${SLUG}:${groupKey}` },
  );
  log(`group ${group.id}`);

  const runner = path.join(DIRECTORY, "..", "scripts", "run-example.mjs");
  const out = execFileSync(process.execPath, [runner, SLUG, "--group", group.id], {
    encoding: "utf8",
    stdio: ["ignore", "pipe", "inherit"],
  }).trim();
  const summaryPath = path.join(out, "summary.json");
  const summary = JSON.parse(await readFile(summaryPath, "utf8"));
  for (const run of summary.runs) {
    if (run.id !== walkthrough.id) continue;
    run.source = {
      title: walkthrough.title,
      duration_ms: file.tracks?.find((track) => track.type === "video")?.duration_ms ?? null,
      clips: clips.map((item) => ({ id: item.id, attribution: item.attribution })),
      cached_path: joined,
    };
  }
  await writeFile(summaryPath, `${JSON.stringify(summary, null, 2)}\n`);
  process.stdout.write(`${out}\n`);
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) {
  main().catch((error) => {
    process.stderr.write(`${error.message}\n`);
    process.exitCode = 1;
  });
}
