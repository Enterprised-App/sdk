// React hooks over EnterprisedClient. useQuery stays live: the component re-renders when the data changes.
//
//   const tasks = useQuery(db, "listTasks", {});        // undefined while loading
//   const addTask = useMutation(db, "addTask");
//   const summarize = useAction(db, "summarize");
import { useCallback, useEffect, useState } from "react";
import type { ActionNames, ArgsOf, ArgsParam, EnterprisedClient, MutationNames, QueryNames, ReturnOf } from "./client.ts";

export function useQuery<F, N extends QueryNames<F>>(client: EnterprisedClient<F>, name: N, args: ArgsOf<F, N>): ReturnOf<F, N> | undefined {
	const [state, setState] = useState<{ value?: ReturnOf<F, N>; error?: Error }>({});
	const key = JSON.stringify(args ?? {});
	useEffect(() => {
		setState({});
		return client.subscribe(name, JSON.parse(key), (value) => setState({ value }), (error) => setState({ error }));
	}, [client, name, key]);
	if (state.error) throw state.error; // let the nearest error boundary show it
	return state.value;
}

export function useMutation<F, N extends MutationNames<F>>(client: EnterprisedClient<F>, name: N) {
	return useCallback((...args: ArgsParam<F, N>) => client.mutation(name, ...args), [client, name]);
}

export function useAction<F, N extends ActionNames<F>>(client: EnterprisedClient<F>, name: N) {
	return useCallback((...args: ArgsParam<F, N>) => client.action(name, ...args), [client, name]);
}
