#!/usr/bin/env node
import { runCli } from "../adapters/cli/index.js";

const code = await runCli(process.argv);
process.exit(code);
