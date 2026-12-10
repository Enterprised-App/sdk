import { createProject, cronJobs, httpRouter } from "../src/server.ts";
import * as functions from "./functions.ts";
import schema from "./schema.ts";

const crons = cronJobs();
crons.interval("tick", { minutes: 1 }, "tick");

const http = httpRouter();
http.route({ path: "/hooks/task", method: "POST", handler: functions.webhook });

const { Project, worker } = createProject({ schema, functions, crons, http });
export { Project };
export default worker;
