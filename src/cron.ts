// Cron jobs: functions that run on a schedule. Pass them to createProject({ crons }).
//
//   const crons = cronJobs();
//   crons.interval("clear old sessions", { hours: 1 }, "clearSessions");
//   crons.daily("daily report", { hourUTC: 3, minuteUTC: 30 }, "sendReport", { to: "team" });
//   crons.cron("weekday mornings", "0 9 * * 1-5", "remind");
//
// Times are UTC. Each run is a scheduled job, so it shows in the dashboard with its result.

export type CronSchedule = { every: number } | { cron: string };
export type CronSpec = { name: string; schedule: CronSchedule; fn: string; args: Record<string, unknown> };

const DAYS = ["sunday", "monday", "tuesday", "wednesday", "thursday", "friday", "saturday"] as const;

export function cronJobs() {
	const jobs: CronSpec[] = [];
	const add = (name: string, schedule: CronSchedule, fn: string, args: Record<string, unknown> = {}) => {
		if (!name || jobs.some((j) => j.name === name)) throw new Error(`Cron job names must be unique: "${name}"`);
		if ("cron" in schedule) parseCron(schedule.cron); // throws on a bad expression, at deploy time
		jobs.push({ name, schedule, fn, args });
	};
	const at = (minute: number, hour: number | "*", day: number | "*", dow: number | "*") => {
		for (const [n, lo, hi] of [[minute, 0, 59], [hour, 0, 23], [day, 1, 31], [dow, 0, 6]] as const)
			if (n !== "*" && (!Number.isInteger(n) || n < lo || n > hi)) throw new Error(`Cron time out of range: ${n}`);
		return `${minute} ${hour} ${day} * ${dow}`;
	};
	return {
		jobs,
		interval(name: string, every: { seconds?: number; minutes?: number; hours?: number }, fn: string, args?: Record<string, unknown>) {
			const ms = ((every.hours ?? 0) * 3600 + (every.minutes ?? 0) * 60 + (every.seconds ?? 0)) * 1000;
			if (!(ms >= 1000)) throw new Error(`Cron job "${name}": the interval must be at least one second`);
			add(name, { every: ms }, fn, args);
		},
		hourly: (name: string, t: { minuteUTC: number }, fn: string, args?: Record<string, unknown>) => add(name, { cron: at(t.minuteUTC, "*", "*", "*") }, fn, args),
		daily: (name: string, t: { hourUTC: number; minuteUTC: number }, fn: string, args?: Record<string, unknown>) => add(name, { cron: at(t.minuteUTC, t.hourUTC, "*", "*") }, fn, args),
		weekly: (name: string, t: { dayOfWeek: (typeof DAYS)[number]; hourUTC: number; minuteUTC: number }, fn: string, args?: Record<string, unknown>) =>
			add(name, { cron: at(t.minuteUTC, t.hourUTC, "*", DAYS.indexOf(t.dayOfWeek)) }, fn, args),
		monthly: (name: string, t: { day: number; hourUTC: number; minuteUTC: number }, fn: string, args?: Record<string, unknown>) => add(name, { cron: at(t.minuteUTC, t.hourUTC, t.day, "*") }, fn, args),
		/** A standard five-field cron expression: minute hour day-of-month month day-of-week (0 or 7 = Sunday), in UTC. */
		cron: (name: string, expression: string, fn: string, args?: Record<string, unknown>) => add(name, { cron: expression }, fn, args),
	};
}
export type CronJobs = ReturnType<typeof cronJobs>;

type Parsed = { min: Set<number>; hour: Set<number>; dom: Set<number>; month: Set<number>; dow: Set<number>; anyDom: boolean; anyDow: boolean };

/** Parses "*", "5", "1-5", "1,15", "*\/10" and "1-30/5" in each of the five fields. */
export function parseCron(expr: string): Parsed {
	const parts = expr.trim().split(/\s+/);
	if (parts.length !== 5) throw new Error(`"${expr}" is not a cron expression: it needs five fields (minute hour day month weekday)`);
	const field = (text: string, lo: number, hi: number) => {
		const out = new Set<number>();
		for (const piece of text.split(",")) {
			const m = piece.match(/^(\*|\d+)(?:-(\d+))?(?:\/(\d+))?$/);
			if (!m) throw new Error(`Bad cron field "${text}" in "${expr}"`);
			const from = m[1] === "*" ? lo : Number(m[1]);
			const to = m[1] === "*" ? hi : m[2] !== undefined ? Number(m[2]) : m[3] !== undefined ? hi : from;
			const step = m[3] !== undefined ? Number(m[3]) : 1;
			if (from < lo || to > hi || from > to || step < 1) throw new Error(`Cron field "${text}" is out of range ${lo}-${hi} in "${expr}"`);
			for (let n = from; n <= to; n += step) out.add(n);
		}
		return out;
	};
	const dow = field(parts[4], 0, 7);
	if (dow.delete(7)) dow.add(0);
	return { min: field(parts[0], 0, 59), hour: field(parts[1], 0, 23), dom: field(parts[2], 1, 31), month: field(parts[3], 1, 12), dow,
		anyDom: parts[2].startsWith("*"), anyDow: parts[4].startsWith("*") };
}

/** The first time after `after` (ms) that the schedule fires. */
export function nextRun(schedule: CronSchedule, after: number): number {
	if ("every" in schedule) return after + schedule.every;
	const c = parseCron(schedule.cron);
	let t = Math.floor(after / 60_000) * 60_000 + 60_000;
	for (let i = 0; i < 200_000; i++) {
		const d = new Date(t);
		const [y, mo, day, h] = [d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate(), d.getUTCHours()];
		if (!c.month.has(mo + 1)) { t = Date.UTC(y, mo + 1, 1); continue; }
		// Standard cron: when both day fields are restricted, either one matching is enough.
		const domOk = c.dom.has(day), dowOk = c.dow.has(d.getUTCDay());
		if (!(c.anyDom && c.anyDow ? true : c.anyDom ? dowOk : c.anyDow ? domOk : domOk || dowOk)) { t = Date.UTC(y, mo, day + 1); continue; }
		if (!c.hour.has(h)) { t = Date.UTC(y, mo, day, h + 1); continue; }
		if (!c.min.has(d.getUTCMinutes())) { t += 60_000; continue; }
		return t;
	}
	throw new Error(`"${schedule.cron}" never fires`);
}
