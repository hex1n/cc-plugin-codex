#!/usr/bin/env node
import { runWorker } from "./job-worker-runtime.mjs";
import { readJob, takeJobRequest, transitionJob } from "./lib/state.mjs";

const [cwd, id] = process.argv.slice(2);
if (!cwd || !id) process.exitCode = 2;
else await runWorker(cwd, id, {
  readJob, takeJobRequest,
  transitionJob: (root, key, states, update) => transitionJob(root, key, states,
    current => current.stopIntent || current.cancellationRequestedAt ? current : update(current))
});
