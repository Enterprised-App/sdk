// Validators: one definition gives a runtime check (at every trust boundary) and the TypeScript type.
// `v.object({ text: v.string(), done: v.boolean() })` checks a value and infers { text: string; done: boolean }.

export type Validator<T> = {
	readonly kind: string;
	readonly optional?: boolean;
	/** Returns an error message, or null when the value fits. */
	check(value: unknown, path: string): string | null;
	/** Type only; never set. */
	readonly _type?: T;
};

export type Infer<V> = V extends Validator<infer T> ? T : never;
export type Shape = Record<string, Validator<any>>;

type OptionalKeys<S extends Shape> = { [K in keyof S]: S[K] extends { optional: true } ? K : never }[keyof S];
type Flatten<T> = { [K in keyof T]: T[K] } & {};
export type InferShape<S extends Shape> = Flatten<
	{ [K in Exclude<keyof S, OptionalKeys<S>>]: Infer<S[K]> } & { [K in OptionalKeys<S>]?: Infer<S[K]> }
>;

const of = <T>(kind: string, test: (x: unknown) => boolean, what: string): Validator<T> => ({
	kind,
	check: (x, path) => (test(x) ? null : `${path || "value"} must be ${what}`),
});

/** A document's id: the table name, a colon, then a random part. */
export type Id<Table extends string> = `${Table}:${string}`;

export const v = {
	string: () => of<string>("string", (x) => typeof x === "string", "a string"),
	number: () => of<number>("number", (x) => typeof x === "number" && Number.isFinite(x), "a number"),
	boolean: () => of<boolean>("boolean", (x) => typeof x === "boolean", "true or false"),
	null: () => of<null>("null", (x) => x === null, "null"),
	any: () => of<unknown>("any", () => true, "anything"),
	id: <T extends string>(table: T) => of<Id<T>>("id", (x) => typeof x === "string" && x.startsWith(`${table}:`), `an id from "${table}"`),
	literal: <L extends string | number | boolean>(value: L) => of<L>("literal", (x) => x === value, JSON.stringify(value)),

	optional<T>(inner: Validator<T>): Validator<T | undefined> & { optional: true } {
		return { kind: "optional", optional: true, check: (x, path) => (x === undefined ? null : inner.check(x, path)) };
	},

	array<T>(item: Validator<T>): Validator<T[]> {
		return {
			kind: "array",
			check(x, path) {
				if (!Array.isArray(x)) return `${path || "value"} must be a list`;
				for (let i = 0; i < x.length; i++) {
					const e = item.check(x[i], `${path}[${i}]`);
					if (e) return e;
				}
				return null;
			},
		};
	},

	object<S extends Shape>(shape: S): Validator<InferShape<S>> & { shape: S } {
		return {
			kind: "object",
			shape,
			check(x, path) {
				if (typeof x !== "object" || x === null || Array.isArray(x)) return `${path || "value"} must be an object`;
				const rec = x as Record<string, unknown>;
				for (const k of Object.keys(rec)) if (!(k in shape)) return `${path ? `${path}.` : ""}${k} is not an allowed field`;
				for (const [k, val] of Object.entries(shape)) {
					const e = val.check(rec[k], path ? `${path}.${k}` : k);
					if (e) return e;
				}
				return null;
			},
		};
	},

	union<T extends Validator<any>[]>(...options: T): Validator<Infer<T[number]>> {
		return {
			kind: "union",
			check: (x, path) => (options.some((o) => o.check(x, path) === null) ? null : `${path || "value"} does not match any allowed shape`),
		};
	},
};

/** Throws a readable error when the value does not fit. */
export function assertValid<T>(validator: Validator<T>, value: unknown, path = ""): asserts value is T {
	const error = validator.check(value, path);
	if (error) throw new ValidationError(error);
}

export class ValidationError extends Error {
	override name = "ValidationError";
}
